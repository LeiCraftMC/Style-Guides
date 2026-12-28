import { and, eq, gt, sql } from "drizzle-orm";
import { DB } from "../../db";
import type { DrizzleDB } from "../../db/utils";
import { ConfigHandler } from "../../utils/config";
import { LCrypt } from "../../utils/crypto/lcrypt";
import { Logger } from "../../utils/logger";
import { EmailService } from "./email";

const HOUR_MS = 60 * 60 * 1000;

/**
 * Self-service registration and email confirmation (docs/10 › Registration, › Email addresses).
 * Links carry 32 random bytes; the rows keep their SHA3-256, like reset links.
 */
export class Registration {
	/** How long the link that finishes a sign-up works. */
	static readonly SIGNUP_LINK_TTL_MS = 24 * HOUR_MS;
	/** How long a sign-up waits for an admin (mode "approval"). */
	static readonly APPROVAL_TTL_MS = 30 * 24 * HOUR_MS;
	/** How long a link that confirms an account's new or current address works. */
	static readonly EMAIL_LINK_TTL_MS = 24 * HOUR_MS;

	/**
	 * The registration mode in effect. "approval" and "open" confirm addresses by email, and the
	 * account signs in with its password, so without email or without password sign-in
	 * (`AUTH_LOCAL_LOGIN`) the mode is "closed", whatever `AUTH_REGISTRATION` says.
	 */
	static mode(): Registration.Mode {
		const config = ConfigHandler.getConfig();
		const configured = config?.AUTH_REGISTRATION ?? "closed";
		const localLogin = config?.AUTH_LOCAL_LOGIN ?? true;
		return EmailService.isEnabled() && localLogin ? configured : "closed";
	}

	/** Log once at startup when `AUTH_REGISTRATION` can't take effect. */
	static logStatus() {
		const config = ConfigHandler.getConfig();
		const configured = config?.AUTH_REGISTRATION ?? "closed";
		if (configured !== "closed" && config?.AUTH_LOCAL_LOGIN === false) {
			Logger.warn(
				`AUTH_REGISTRATION=${configured} needs password sign-in; with AUTH_LOCAL_LOGIN=false registration stays closed.`,
			);
		} else if (configured !== "closed" && !EmailService.isEnabled()) {
			Logger.warn(
				`AUTH_REGISTRATION=${configured} needs email (SMTP_HOST); registration stays closed until it is configured.`,
			);
		}
	}

	/** Whether `email` may sign up: its domain is in AUTH_REGISTRATION_EMAIL_DOMAINS, or that is unset. */
	static isAllowedEmail(email: string): boolean {
		const domains = ConfigHandler.getConfig()?.AUTH_REGISTRATION_EMAIL_DOMAINS ?? [];
		if (domains.length === 0) return true;
		const domain = email.slice(email.lastIndexOf("@") + 1).toLowerCase();
		return domains.some((allowed) => allowed.toLowerCase() === domain);
	}

	/** The sign-up link `token` belongs to, unless it has expired. */
	static findSignupLink(token: string, tx: DrizzleDB = DB.instance()) {
		return tx
			.select()
			.from(DB.Tables.signupLinks)
			.where(
				and(
					eq(DB.Tables.signupLinks.token_hash, Registration.hashToken(token)),
					gt(DB.Tables.signupLinks.expires_at, Date.now()),
				),
			)
			.get();
	}

	/** Condition for the sign-ups that wait for an admin's decision: an expired one counts as gone. */
	static awaitingApproval() {
		return gt(DB.Tables.signups.expires_at, Date.now());
	}

	/**
	 * Drop the user's pending change of address, so its link stops working. Also done on a password
	 * change or reset, and when an admin disables the user, signs them out or sets a temporary
	 * password: whoever asked for the change may be why. Returns whether one was pending.
	 */
	static cancelEmailChange(userID: number, tx: DrizzleDB = DB.instance()): boolean {
		return (
			tx
				.delete(DB.Tables.emailVerifications)
				.where(
					and(
						eq(DB.Tables.emailVerifications.user_id, userID),
						eq(DB.Tables.emailVerifications.purpose, "change"),
					),
				)
				.returning({ email: DB.Tables.emailVerifications.email })
				.all().length > 0
		);
	}

	/**
	 * Drop a sign-up of `email` that waits for an admin: its address gets an account another way.
	 * Call it in the transaction that creates that account.
	 */
	static dropSignup(email: string, tx: DrizzleDB = DB.instance()) {
		tx
			.delete(DB.Tables.signups)
			.where(eq(sql`lower(${DB.Tables.signups.email})`, email.toLowerCase()))
			.run();
	}

	static createToken() {
		return LCrypt.randomBytes(32).toString("hex");
	}

	static hashToken(token: string) {
		return LCrypt.sha256(token).toHex();
	}
}

export namespace Registration {
	export type Mode = "closed" | "approval" | "open";
}
