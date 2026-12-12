import { and, eq, isNull } from "drizzle-orm";
import { DB } from "../../db";
import type { DrizzleDB } from "../../db/utils";
import { LCrypt } from "../../utils/crypto/lcrypt";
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

	/** Email the invitation, or hand the link back to the admin when it can't be emailed. */
	static async deliver(
		email: string,
		token: string,
		options: { expiresAt: number; validForMs: number; inviterName: string | null },
	): Promise<Invitations.Delivery> {
		const emailSent =
			EmailService.isEnabled() &&
			(await EmailService.sendInvitationEmail(email, token, {
				inviterName: options.inviterName,
				validForMs: options.validForMs,
			}));
		return {
			email_sent: emailSent,
			link: emailSent ? null : EmailService.invitationLinkURL(token),
			expires_at: options.expiresAt,
		};
	}
}

export namespace Invitations {
	export type Status = "pending" | "accepted" | "expired";

	export interface Delivery {
		email_sent: boolean;
		/** Only when the invitation couldn't be emailed: the admin passes it on. */
		link: string | null;
		expires_at: number;
	}
}
