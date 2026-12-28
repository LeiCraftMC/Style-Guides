import { eq, type SQL, sql } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { validator as zValidator } from "hono-openapi";
import { DB } from "../../../../../../db";
import type { DrizzleDB } from "../../../../../../db/utils";
import { APIResponse } from "../../../../../utils/api-res";
import { AuditLog } from "../../../../../utils/auditLog";
import { AuthHandler, AuthUtils, SessionHandler } from "../../../../../utils/authHandler";
import { getClientIP, getClientKey } from "../../../../../utils/clientIP";
import { Invitations } from "../../../../../utils/invitations";
import { RateLimiter } from "../../../../../utils/rateLimiter";
import { Registration } from "../../../../../utils/registration";
import { UserDataPolicies } from "../../../../../utils/shared-models/accountData";
import { APIResponseSpec, APIRouteSpec } from "../../../../../utils/specHelpers";
import { DOCS_TAGS } from "../../../docs";
import { AuthModel } from "../model";
import { InvitationsModel } from "./model";

// Unknown or expired tokens per client (IPv6 by /64). Tokens are 32 random bytes, so this doesn't
// stop guessing (nothing needs to); it keeps one client from hammering the endpoints.
const failuresByClient = new RateLimiter({ windowMs: 15 * 60 * 1000, max: 10 });
// Password hashes per invitation: one uses it up, so more only come from requests at once.
const hashesByInvitation = new RateLimiter({ windowMs: 15 * 60 * 1000, max: 5 });

const INVALID_MESSAGE = "This invitation is invalid or has expired";
const TAKEN_MESSAGES = {
	username: "Username already in use",
	email: "An account with this email already exists",
};

function tooManyFailures(c: Context, clientKey: string | null) {
	if (clientKey === null || !failuresByClient.isLimited(clientKey)) return null;
	const retrySeconds = failuresByClient.retryAfterSeconds(clientKey);
	c.header("Retry-After", retrySeconds.toString());
	return APIResponse.tooManyRequests(
		c,
		`Too many invalid invitations. Try again in ${retrySeconds}s`,
	);
}

/** The answer to accepting an invitation whose admin can no longer invite; audited as denied. */
function inviterGone(c: Context, invitation: DB.Models.Invitation) {
	AuditLog.recordFailure(c, {
		action: "invitation.accept",
		outcome: "denied",
		target: { type: "invitation", id: invitation.id, label: invitation.email },
		details: { reason: "inviter_not_admin" },
	});
	return APIResponse.conflict(c, Invitations.INVITER_GONE_MESSAGE);
}

/** Which of `username` and `email` (lower-cased) an account has already, or `null`. */
function takenField(username: string, email: string, tx: DrizzleDB = DB.instance()) {
	const { users } = DB.Tables;
	const isTaken = (condition: SQL) =>
		tx.select({ id: users.id }).from(users).where(condition).get() !== undefined;

	if (isTaken(eq(users.username, username))) return "username";
	if (isTaken(eq(sql`lower(${users.email})`, email))) return "email";
	return null;
}

export const router = new Hono().basePath("/invitations");

// Without password sign-in (AUTH_LOCAL_LOGIN=false) there are no passwords to choose
// (docs/10 › Turning password sign-in off).
router.use("*", async (c, next) => {
	if (!AuthUtils.isLocalLoginEnabled()) {
		return APIResponse.forbidden(c, Invitations.LOCAL_LOGIN_OFF_MESSAGE);
	}
	await next();
});

router.post(
	"/inspect",

	APIRouteSpec.unauthenticated({
		summary: "Inspect an invitation",
		description:
			"What an invitation link is for: the address and role the account gets. POST, so the token stays out of logs.",
		tags: [DOCS_TAGS.AUTHENTICATION],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("Invitation found", InvitationsModel.Inspect.Response),
			APIResponseSpec.forbidden("Invitations are turned off, like password sign-in"),
			APIResponseSpec.conflict(
				"Conflict: The administrator who sent this invitation can no longer invite",
			),
			APIResponseSpec.tooManyRequests("Too many invalid invitations. Try again later."),
		),
	}),

	zValidator("json", InvitationsModel.Inspect.Body),

	async (c) => {
		const { token } = c.req.valid("json");
		const clientKey = getClientKey(c);
		const limited = tooManyFailures(c, clientKey);
		if (limited) return limited;

		const invitation = Invitations.findOpen(token);
		if (!invitation?.email) {
			if (clientKey !== null) failuresByClient.hit(clientKey);
			return APIResponse.badRequest(c, INVALID_MESSAGE);
		}
		// Said before the form is filled in, not only when it is sent.
		if (!Invitations.inviterCanInvite(invitation)) {
			return APIResponse.conflict(c, Invitations.INVITER_GONE_MESSAGE);
		}

		const invitedBy = invitation.invited_by
			? (DB.instance()
					.select({ display_name: DB.Tables.users.display_name })
					.from(DB.Tables.users)
					.where(eq(DB.Tables.users.id, invitation.invited_by))
					.get()?.display_name ?? null)
			: null;

		return APIResponse.success(c, "Invitation found", {
			email: invitation.email,
			role: invitation.role,
			expires_at: invitation.expires_at,
			invited_by: invitedBy,
		} satisfies InvitationsModel.Inspect.Response);
	},
);

router.post(
	"/accept",

	APIRouteSpec.unauthenticated({
		summary: "Accept an invitation",
		description:
			"Create the invited account with the invitation's address (verified by accepting) and role, and sign in. Refused while signed in, and when the admin who sent it is no longer an active admin.",
		tags: [DOCS_TAGS.AUTHENTICATION],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("Invitation accepted", AuthModel.Login.Response),
			APIResponseSpec.forbidden(
				"You are signed in. Sign out to accept the invitation. / Invitations are turned off, like password sign-in",
			),
			APIResponseSpec.conflict(
				"Conflict: Username already in use / An account with this email already exists / The administrator who sent this invitation can no longer invite",
			),
			APIResponseSpec.tooManyRequests(
				"Too many invalid invitations from this client, or requests for this invitation. Try again later.",
			),
		),
	}),

	zValidator("json", InvitationsModel.Accept.Body),

	async (c) => {
		if (AuthHandler.AuthContext.get(c).type !== "unauthenticated") {
			return APIResponse.forbidden(c, "You are signed in. Sign out to accept the invitation.");
		}

		const body = c.req.valid("json");
		const clientKey = getClientKey(c);
		const limited = tooManyFailures(c, clientKey);
		if (limited) return limited;

		// Everything that can refuse comes before the password hash, which is slow on purpose. The
		// token first.
		const found = Invitations.findOpen(body.token);
		if (!found?.email) {
			if (clientKey !== null) failuresByClient.hit(clientKey);
			AuditLog.recordFailure(c, {
				action: "invitation.accept",
				details: { reason: "invalid_token" },
			});
			return APIResponse.badRequest(c, INVALID_MESSAGE);
		}
		// The role is granted by the admin who invited: they must still be one.
		if (!Invitations.inviterCanInvite(found)) return inviterGone(c, found);
		if (UserDataPolicies.isCommonPassword(body.password)) {
			return APIResponse.badRequest(c, UserDataPolicies.COMMON_PASSWORD_MESSAGE);
		}
		const taken = takenField(body.username, found.email);
		if (taken) return APIResponse.conflict(c, TAKEN_MESSAGES[taken]);

		const invitationKey = String(found.id);
		if (!hashesByInvitation.tryHit(invitationKey)) {
			const retrySeconds = hashesByInvitation.retryAfterSeconds(invitationKey);
			c.header("Retry-After", retrySeconds.toString());
			return APIResponse.tooManyRequests(c, `Too many requests. Try again in ${retrySeconds}s`);
		}

		// Hashed before the transaction, which must not await; the rest is checked again inside.
		const passwordHash = await Bun.password.hash(body.password);

		const outcome = DB.transaction((tx) => {
			const now = Date.now();
			const invitation = Invitations.findOpen(body.token, tx, now);
			if (!invitation?.email) return { refused: "invalid" } as const;
			if (!Invitations.inviterCanInvite(invitation, tx)) {
				return { refused: "inviter", invitation } as const;
			}
			const taken = takenField(body.username, invitation.email, tx);
			if (taken) return { refused: taken } as const;

			const user = tx
				.insert(DB.Tables.users)
				.values({
					username: body.username,
					display_name: body.display_name,
					email: invitation.email,
					password_hash: passwordHash,
					role: invitation.role,
					// Accepting proves the address only if the link was mailed to it; otherwise the admin
					// who typed it passed the link on.
					email_verified_at: invitation.emailed_at === null ? null : now,
					email_set_by_admin: invitation.emailed_at === null,
					last_login_at: now,
				})
				.returning()
				.get();

			Registration.dropSignup(invitation.email, tx);

			tx
				.update(DB.Tables.invitations)
				.set({ accepted_at: now, accepted_user_id: user.id })
				.where(eq(DB.Tables.invitations.id, invitation.id))
				.run();

			const session = SessionHandler.createSession(user.id, tx, {
				userAgent: c.req.header("User-Agent"),
				ip: getClientIP(c),
			});

			AuditLog.record(
				c,
				{
					action: "invitation.accept",
					actor: {
						type: "user",
						userID: user.id,
						label: user.username,
						authContextID: AuthUtils.getTokenParts(session.token)?.id,
					},
					target: { type: "invitation", id: invitation.id, label: invitation.email },
					details: { role: invitation.role },
				},
				tx,
			);
			return { session } as const;
		});

		switch (outcome.refused) {
			case "invalid":
				return APIResponse.badRequest(c, INVALID_MESSAGE);
			case "inviter":
				return inviterGone(c, outcome.invitation);
			case "username":
			case "email":
				return APIResponse.conflict(c, TAKEN_MESSAGES[outcome.refused]);
		}

		return APIResponse.success(
			c,
			"Invitation accepted",
			outcome.session satisfies AuthModel.Login.Response,
		);
	},
);
