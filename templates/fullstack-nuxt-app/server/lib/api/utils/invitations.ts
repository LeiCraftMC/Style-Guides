import { and, eq, isNull } from "drizzle-orm";
import type { Context } from "hono";
import { DB } from "../../db";
import type { DrizzleDB } from "../../db/utils";
import { LCrypt } from "../../utils/crypto/lcrypt";
import { AuditLog } from "./auditLog";
import { EmailService } from "./email";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Admin invitations to create an account (docs/10 › Invitations). The link carries a token of 32
 * random bytes; the row keeps its SHA3-256, like reset links.
 */
export class Invitations {
	/** Invitations create password accounts, so they are off with password sign-in. */
	static readonly LOCAL_LOGIN_OFF_MESSAGE =
		"Invitations are turned off, like password sign-in. Sign in with a provider instead.";

	/** Accepting an invitation whose admin can't invite any more (`inviterCanInvite`). */
	static readonly INVITER_GONE_MESSAGE =
		"The administrator who sent this invitation can no longer invite. Ask an administrator for a new one.";

	static readonly DEFAULT_VALID_FOR_DAYS = 7;
	static readonly MAX_VALID_FOR_DAYS = 30;
	/** How long housekeeping keeps expired invitations, and the address of accepted ones. */
	static readonly RETENTION_MS = 30 * DAY_MS;

	static createToken() {
		return LCrypt.randomBytes(32).toString("hex");
	}

	static hashToken(token: string) {
		return LCrypt.sha256(token).toHex();
	}

	static statusOf(
		invitation: Pick<DB.Models.Invitation, "accepted_at" | "expires_at">,
		now = Date.now(),
	): Invitations.Status {
		if (invitation.accepted_at !== null) return "accepted";
		return invitation.expires_at > now ? "pending" : "expired";
	}

	/** The invitation `token` belongs to, if it is neither accepted nor expired. */
	static findOpen(token: string, tx: DrizzleDB = DB.instance(), now = Date.now()) {
		const invitation = tx
			.select()
			.from(DB.Tables.invitations)
			.where(
				and(
					eq(DB.Tables.invitations.token_hash, this.hashToken(token)),
					isNull(DB.Tables.invitations.accepted_at),
				),
			)
			.get();
		return invitation && invitation.expires_at > now ? invitation : null;
	}

	/**
	 * Whether the admin who sent `invitation` may still grant what it grants: they exist, are an
	 * admin and aren't disabled. Losing that revokes their invitations (`revokeSentBy`); this
	 * check also covers a change made some other way, e.g. in the database.
	 */
	static inviterCanInvite(
		invitation: Pick<DB.Models.Invitation, "invited_by">,
		tx: DrizzleDB = DB.instance(),
	): boolean {
		if (invitation.invited_by === null) return false;
		const inviter = tx
			.select({ role: DB.Tables.users.role, disabled_at: DB.Tables.users.disabled_at })
			.from(DB.Tables.users)
			.where(eq(DB.Tables.users.id, invitation.invited_by))
			.get();
		return inviter?.role === "admin" && inviter.disabled_at === null;
	}

	/**
	 * Revoke the invitations `adminID` sent that aren't accepted yet, expired ones included, each
	 * audited as `invitation.revoke` with `reason`. Called by `AdminGrants.revoke`. Returns how many
	 * there were.
	 */
	static revokeSentBy(
		c: Context | null,
		adminID: number,
		reason: Invitations.RevokeReason,
		tx: DrizzleDB = DB.instance(),
	): number {
		const revoked = tx
			.delete(DB.Tables.invitations)
			.where(
				and(eq(DB.Tables.invitations.invited_by, adminID), isNull(DB.Tables.invitations.accepted_at)),
			)
			.returning({ id: DB.Tables.invitations.id, email: DB.Tables.invitations.email })
			.all();
		for (const invitation of revoked) {
			AuditLog.record(
				c,
				{
					action: "invitation.revoke",
					target: { type: "invitation", id: invitation.id, label: invitation.email },
					details: { reason },
				},
				tx,
			);
		}
		return revoked.length;
	}

	/** Email the invitation, or hand the link back to the admin when it can't be emailed. */
	static async deliver(
		email: string,
		token: string,
		options: { expiresAt: number; validForMs: number; inviterName: string | null },
	): Promise<Invitations.Delivery> {
		const emailSent =
			EmailService.isEnabled() &&
			(await EmailService.sentInTime(
				EmailService.sendInvitationEmail(email, token, {
					inviterName: options.inviterName,
					validForMs: options.validForMs,
				}),
			));
		if (emailSent) {
			// By the token: the invitation may have been sent again, with another link, since.
			DB.instance()
				.update(DB.Tables.invitations)
				.set({ emailed_at: Date.now() })
				.where(eq(DB.Tables.invitations.token_hash, this.hashToken(token)))
				.run();
		}
		return {
			email_sent: emailSent,
			link: emailSent ? null : EmailService.invitationLinkURL(token),
			expires_at: options.expiresAt,
		};
	}
}

export namespace Invitations {
	export type Status = "pending" | "accepted" | "expired";

	/** Why the server revoked an admin's invitations: they stopped being an active admin. */
	export type RevokeReason = "inviter_demoted" | "inviter_disabled" | "inviter_deleted";

	export interface Delivery {
		email_sent: boolean;
		/** Only when the invitation couldn't be emailed: the admin passes it on. */
		link: string | null;
		expires_at: number;
	}
}
