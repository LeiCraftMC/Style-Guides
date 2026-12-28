import { and, count, desc, eq, gt, isNotNull, isNull, lte, type SQL, sql } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { validator as zValidator } from "hono-openapi";
import { DB } from "../../../../../../db";
import type { DrizzleDB } from "../../../../../../db/utils";
import { APIResponse } from "../../../../../utils/api-res";
import { AuditLog } from "../../../../../utils/auditLog";
import { AuthUtils } from "../../../../../utils/authHandler";
import { Invitations } from "../../../../../utils/invitations";
import { APIResponseSpec, APIRouteSpec } from "../../../../../utils/specHelpers";
import { DOCS_TAGS } from "../../../docs";
import { ActingAdmin } from "../actingAdmin";
import { AdminInvitationsModel } from "./model";

const DAY_MS = 24 * 60 * 60 * 1000;

function toInvitation(
	row: DB.Models.Invitation,
	now = Date.now(),
): AdminInvitationsModel.Invitation {
	return {
		id: row.id,
		email: row.email,
		role: row.role,
		invited_by: row.invited_by,
		created_at: row.created_at,
		expires_at: row.expires_at,
		accepted_at: row.accepted_at,
		accepted_user_id: row.accepted_user_id,
		status: Invitations.statusOf(row, now),
	};
}

/** The id and display name of the admin (or admin API key) making the request. */
function inviter(c: Context) {
	const userID = ActingAdmin.userID(c);
	const name =
		DB.instance()
			.select({ display_name: DB.Tables.users.display_name })
			.from(DB.Tables.users)
			.where(eq(DB.Tables.users.id, userID))
			.get()?.display_name ?? null;
	return { userID, name };
}

/** Whether an account already has `email` (lower-cased), in any case. */
function accountExists(email: string, tx: DrizzleDB) {
	return (
		tx
			.select({ id: DB.Tables.users.id })
			.from(DB.Tables.users)
			.where(eq(sql`lower(${DB.Tables.users.email})`, email))
			.get() !== undefined
	);
}

export const router = new Hono<{ Variables: { invitation: DB.Models.Invitation } }>().basePath(
	"/invitations",
);

router.get(
	"/",

	APIRouteSpec.authenticated({
		summary: "List invitations",
		description: "Invitations, newest first, with their status.",
		tags: [DOCS_TAGS.ADMIN_API.INVITATIONS],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success(
				"Invitations retrieved successfully",
				AdminInvitationsModel.List.Response,
			),
		),
	}),

	zValidator("query", AdminInvitationsModel.List.Query),

	async (c) => {
		const query = c.req.valid("query") as AdminInvitationsModel.List.Query;
		const invitations = DB.Tables.invitations;
		const now = Date.now();

		const byStatus: Record<
			NonNullable<AdminInvitationsModel.List.Query["status"]>,
			SQL | undefined
		> = {
			pending: and(isNull(invitations.accepted_at), gt(invitations.expires_at, now)),
			accepted: isNotNull(invitations.accepted_at),
			expired: and(isNull(invitations.accepted_at), lte(invitations.expires_at, now)),
		};
		const where = query.status ? byStatus[query.status] : undefined;

		const total =
			DB.instance().select({ count: count() }).from(invitations).where(where).get()?.count ?? 0;
		const items = DB.instance()
			.select()
			.from(invitations)
			.where(where)
			.orderBy(desc(invitations.created_at), desc(invitations.id))
			.limit(query.limit)
			.offset(query.offset)
			.all();

		return APIResponse.success(c, "Invitations retrieved successfully", {
			items: items.map((row) => toInvitation(row, now)),
			total,
		} satisfies AdminInvitationsModel.List.Response);
	},
);

router.post(
	"/",

	APIRouteSpec.authenticated({
		summary: "Invite someone",
		description:
			"Invite an email address to create an account with the given role. The invitation is emailed, or, when it can't be, its link comes back in `delivery` to pass on. Inviting an admin needs a signed-in session (not an API key) and, when the acting admin has a second factor, one confirmed in the last 10 minutes.",
		tags: [DOCS_TAGS.ADMIN_API.INVITATIONS],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.created("Invitation created", AdminInvitationsModel.Create.Response),
			APIResponseSpec.forbidden(
				"Invitations are turned off, like password sign-in / For an admin: Use a signed-in session for this / Confirm it's you with your second factor first",
			),
			APIResponseSpec.conflict(
				"Conflict: An account with this email exists / This email already has an open invitation",
			),
		),
	}),

	zValidator("json", AdminInvitationsModel.Create.Body),

	async (c) => {
		if (!AuthUtils.isLocalLoginEnabled()) {
			return APIResponse.forbidden(c, Invitations.LOCAL_LOGIN_OFF_MESSAGE);
		}
		const body = c.req.valid("json") as AdminInvitationsModel.Create.Body;
		if (body.role === "admin") {
			const unconfirmed = ActingAdmin.refuseUnconfirmed(c);
			if (unconfirmed) return unconfirmed;
		}

		const email = body.email.toLowerCase();
		const validForMs = body.valid_for_days * DAY_MS;
		const token = Invitations.createToken();
		const { userID: inviterID, name: inviterName } = inviter(c);

		const outcome = DB.transaction((tx) => {
			const revoked = ActingAdmin.refuseRevoked(c, tx);
			if (revoked) return revoked;

			const now = Date.now();
			if (accountExists(email, tx)) return { conflict: "account" } as const;

			// An expired invitation would block the new one in the unique index of open invitations.
			tx
				.delete(DB.Tables.invitations)
				.where(
					and(
						eq(sql`lower(${DB.Tables.invitations.email})`, email),
						isNull(DB.Tables.invitations.accepted_at),
						lte(DB.Tables.invitations.expires_at, now),
					),
				)
				.run();

			const open = tx
				.select({ id: DB.Tables.invitations.id })
				.from(DB.Tables.invitations)
				.where(
					and(
						eq(sql`lower(${DB.Tables.invitations.email})`, email),
						isNull(DB.Tables.invitations.accepted_at),
					),
				)
				.get();
			if (open) return { conflict: "invitation" } as const;

			const invitation = tx
				.insert(DB.Tables.invitations)
				.values({
					token_hash: Invitations.hashToken(token),
					email,
					role: body.role,
					invited_by: inviterID,
					valid_for_ms: validForMs,
					expires_at: now + validForMs,
				})
				.returning()
				.get();

			AuditLog.record(
				c,
				{
					action: "invitation.create",
					target: { type: "invitation", id: invitation.id, label: email },
					details: { role: body.role, valid_for_days: body.valid_for_days },
				},
				tx,
			);
			return { invitation } as const;
		});

		if (outcome instanceof Response) return outcome;
		if (outcome.conflict === "account") {
			return APIResponse.conflict(c, "An account with this email already exists");
		}
		if (outcome.conflict === "invitation") {
			return APIResponse.conflict(
				c,
				"This email already has an open invitation; send it again instead",
			);
		}

		const delivery = await Invitations.deliver(email, token, {
			expiresAt: outcome.invitation.expires_at,
			validForMs,
			inviterName,
		});

		return APIResponse.created(c, "Invitation created", {
			...toInvitation(outcome.invitation),
			delivery,
		} satisfies AdminInvitationsModel.Create.Response);
	},
);

router.use(
	"/:invitationId/*",

	zValidator("param", AdminInvitationsModel.InvitationId.Params),

	async (c, next) => {
		// @ts-ignore - hono-openapi does not type "param" yet
		const { invitationId } = c.req.valid("param") as AdminInvitationsModel.InvitationId.Params;

		const invitation = DB.instance()
			.select()
			.from(DB.Tables.invitations)
			.where(eq(DB.Tables.invitations.id, invitationId))
			.get();
		if (!invitation) {
			return APIResponse.notFound(c, "Invitation not found");
		}

		c.set("invitation", invitation);
		await next();
	},
);

router.post(
	"/:invitationId/resend",

	APIRouteSpec.authenticated({
		summary: "Send an invitation again",
		description:
			"Send the invitation again with a new link, valid as long as the admin first chose; the old link stops working. Works for expired invitations too, not for an address that has an account by now. The admin who sends it again becomes its inviter (`invited_by`). An admin's invitation needs the same confirmation as inviting one.",
		tags: [DOCS_TAGS.ADMIN_API.INVITATIONS],

		responses: APIResponseSpec.describeBasic(
			APIResponseSpec.success("Invitation sent again", AdminInvitationsModel.Delivery),
			APIResponseSpec.forbidden(
				"Invitations are turned off, like password sign-in / For an admin: Use a signed-in session for this / Confirm it's you with your second factor first",
			),
			APIResponseSpec.notFound("Invitation not found"),
			APIResponseSpec.conflict(
				"Conflict: The invitation was already accepted / An account with this email exists",
			),
		),
	}),

	async (c) => {
		if (!AuthUtils.isLocalLoginEnabled()) {
			return APIResponse.forbidden(c, Invitations.LOCAL_LOGIN_OFF_MESSAGE);
		}
		const { id } = c.get("invitation");
		const token = Invitations.createToken();
		const { userID: inviterID, name: inviterName } = inviter(c);

		const outcome = DB.transaction((tx) => {
			const revoked = ActingAdmin.refuseRevoked(c, tx);
			if (revoked) return revoked;

			const current = tx
				.select()
				.from(DB.Tables.invitations)
				.where(eq(DB.Tables.invitations.id, id))
				.get();
			if (!current) return { conflict: "gone" } as const;
			if (current.accepted_at !== null || current.email === null) {
				return { conflict: "accepted" } as const;
			}
			if (current.role === "admin") {
				const unconfirmed = ActingAdmin.refuseUnconfirmed(c);
				if (unconfirmed) return unconfirmed;
			}
			// Someone may have signed up, or been created, with the address since it was invited.
			if (accountExists(current.email, tx)) return { conflict: "account" } as const;

			const renewed = tx
				.update(DB.Tables.invitations)
				.set({
					token_hash: Invitations.hashToken(token),
					expires_at: Date.now() + current.valid_for_ms,
					// For the old link; the new one isn't sent yet.
					emailed_at: null,
					// The mail names this admin, and accepting checks that they can still invite.
					invited_by: inviterID,
				})
				.where(eq(DB.Tables.invitations.id, id))
				.returning()
				.get();

			AuditLog.record(
				c,
				{
					action: "invitation.resend",
					target: { type: "invitation", id, label: current.email },
				},
				tx,
			);
			return { invitation: renewed } as const;
		});

		if (outcome instanceof Response) return outcome;
		switch (outcome.conflict) {
			case "gone":
				return APIResponse.notFound(c, "Invitation not found");
			case "accepted":
				return APIResponse.conflict(c, "The invitation was already accepted");
			case "account":
				return APIResponse.conflict(c, "An account with this email already exists");
		}

		const { invitation } = outcome;
		if (!invitation?.email) {
			throw new Error("Invitation not found after renewing it");
		}

		const delivery = await Invitations.deliver(invitation.email, token, {
			expiresAt: invitation.expires_at,
			validForMs: invitation.valid_for_ms,
			inviterName,
		});

		return APIResponse.success(c, "Invitation sent again", delivery);
	},
);

router.delete(
	"/:invitationId",

	APIRouteSpec.authenticated({
		summary: "Revoke an invitation",
		description: "Delete an invitation that hasn't been accepted; its link stops working.",
		tags: [DOCS_TAGS.ADMIN_API.INVITATIONS],

		responses: APIResponseSpec.describeBasic(
			APIResponseSpec.successNoData("Invitation revoked"),
			APIResponseSpec.notFound("Invitation not found"),
			APIResponseSpec.conflict("Conflict: The invitation was already accepted"),
		),
	}),

	async (c) => {
		const { id } = c.get("invitation");

		const revoked = DB.transaction((tx) => {
			const adminRevoked = ActingAdmin.refuseRevoked(c, tx);
			if (adminRevoked) return adminRevoked;

			const current = tx
				.select()
				.from(DB.Tables.invitations)
				.where(eq(DB.Tables.invitations.id, id))
				.get();
			if (!current || current.accepted_at !== null) return false;

			tx.delete(DB.Tables.invitations).where(eq(DB.Tables.invitations.id, id)).run();
			AuditLog.record(
				c,
				{
					action: "invitation.revoke",
					target: { type: "invitation", id, label: current.email },
				},
				tx,
			);
			return true;
		});

		if (revoked instanceof Response) return revoked;
		if (!revoked) {
			return APIResponse.conflict(c, "The invitation was already accepted");
		}

		return APIResponse.successNoData(c, "Invitation revoked");
	},
);
