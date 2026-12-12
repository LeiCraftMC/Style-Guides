import { eq } from "drizzle-orm";
import type { Context } from "hono";
import { DB } from "../../db";
import type { DrizzleDB } from "../../db/utils";
import { Logger } from "../../utils/logger";
import { AuthHandler } from "./authHandler";
import { getClientIP, getClientRateLimitKey } from "./clientIP";
import { RateLimiter } from "./rateLimiter";

/**
 * The security trail: who did what to which account, from where, and with what outcome
 * (docs/10 › Audit log). It records security-relevant actions, not general activity; add your own
 * features' actions to `ACTIONS`.
 *
 * - `record(c, event, tx)` inside the change's `DB.transaction`: the entry commits or rolls back
 *   with the change, and a failed write undoes the change.
 * - `recordFailure(c, event)` for refused or failed attempts (a wrong password, a rate limit),
 *   outside any transaction. It never throws and records at most `FAILURES_PER_CLIENT` entries
 *   per client per `FAILURE_WINDOW_MS`.
 *
 * Every entry is also logged as one JSON line once it has committed, without IP address and user
 * agent: a copy outside the database.
 */
export namespace AuditLog {
	/** Every action the log knows, as `<resource>.<verb>`. */
	export const ACTIONS = [
		"auth.login",
		"auth.logout",
		"session.revoke",
		"password.change",
		"password.reset_request",
		"password.reset",
		"api_key.create",
		"api_key.delete",
		"account.update",
		"account.email_change_request",
		"account.email_change",
		"account.email_change_cancel",
		"account.email_verify",
		"account.signup",
		"account.delete",
		"two_factor.totp_enable",
		"two_factor.totp_disable",
		"two_factor.recovery_codes",
		"two_factor.confirm",
		"passkey.create",
		"passkey.delete",
		"two_factor.oidc_enable",
		"two_factor.oidc_disable",
		"oidc_link.create",
		"oidc_link.delete",
		"user.create",
		"user.update",
		"user.disable",
		"user.enable",
		"user.sign_out",
		"user.password_link",
		"user.password_set",
		"user.two_factor_reset",
		"user.delete",
		"invitation.create",
		"invitation.resend",
		"invitation.revoke",
		"invitation.accept",
		"signup.approve",
		"signup.reject",
	] as const;
	export type Action = (typeof ACTIONS)[number];

	export const OUTCOMES = ["success", "failure", "denied"] as const;
	export type Outcome = (typeof OUTCOMES)[number];

	export const TARGET_TYPES = [
		"user",
		"session",
		"api_key",
		"invitation",
		"signup",
		"passkey",
		"oidc_link",
	] as const;
	export type TargetType = (typeof TARGET_TYPES)[number];

	export interface Target {
		type: TargetType;
		id: string | number;
		/**
		 * A readable snapshot kept after the target is gone. For a user it defaults to the username;
		 * look it up before you delete the user.
		 */
		label?: string | null;
	}

	export type Actor =
		| {
				type: "user" | "api_key";
				userID: number;
				/** Looked up from `userID` when left out. */
				label?: string | null;
				/** The session's or API key's id. */
				authContextID?: string | null;
		  }
		| { type: "system" | "anonymous" };

	export interface Event {
		action: Action;
		/** Defaults to "success" for `record` and "failure" for `recordFailure`. */
		outcome?: Outcome;
		target?: Target;
		/** Defaults to the request's auth context, or "system" without a request. */
		actor?: Actor;
		/**
		 * Allow-listed, non-secret values only. Never a password, token or request body, and never
		 * the username typed into a failed login: it may be a password typed into the wrong field.
		 */
		details?: Record<string, unknown>;
	}

	export const USER_AGENT_MAX_LENGTH = 512;

	export const FAILURE_WINDOW_MS = 15 * 60 * 1000;
	export const FAILURES_PER_CLIENT = 20;

	const failures = new RateLimiter({ windowMs: FAILURE_WINDOW_MS, max: FAILURES_PER_CLIENT });
	const suppressionNotices = new RateLimiter({ windowMs: FAILURE_WINDOW_MS, max: 1 });

	/**
	 * Write `event` with `tx`. Call it inside the `DB.transaction` that makes the change, so both
	 * commit together. Synchronous; a failed write throws, which rolls the transaction back.
	 */
	export function record(c: Context | null, event: Event, tx: DrizzleDB = DB.instance()) {
		const row = buildRow(c, { outcome: "success", ...event }, tx);
		const { id } = tx
			.insert(DB.Tables.auditLog)
			.values(row)
			.returning({ id: DB.Tables.auditLog.id })
			.get();
		DB.afterCommit(() => logEntry(id, row));
	}

	/**
	 * Record a refused or failed attempt, outside any transaction. Never throws. Past
	 * `FAILURES_PER_CLIENT` entries per client (or, without a known address, for all such clients
	 * together) within `FAILURE_WINDOW_MS`, further attempts are dropped instead of filling the table.
	 */
	export function recordFailure(c: Context, event: Event) {
		try {
			const ip = getClientIP(c);
			const clientKey = ip === null ? "unknown" : getClientRateLimitKey(ip);

			if (!failures.tryHit(clientKey)) {
				if (suppressionNotices.tryHit(clientKey)) {
					Logger.warn(
						`[audit] More than ${FAILURES_PER_CLIENT} failed attempts from one client in ${FAILURE_WINDOW_MS / 60_000} minutes; the rest of this window is not recorded.`,
					);
				}
				return;
			}

			record(c, { outcome: "failure", ...event });
		} catch (error: any) {
			Logger.error("Failed to write an audit log entry:", error?.stack || error?.message || error);
		}
	}

	type Row = typeof DB.Tables.auditLog.$inferInsert;

	function buildRow(c: Context | null, event: Event, tx: DrizzleDB): Row {
		const actor = event.actor ?? actorOf(c);
		const isUser = actor.type === "user" || actor.type === "api_key";

		return {
			created_at: Date.now(),

			actor_type: actor.type,
			actor_user_id: isUser ? actor.userID : null,
			actor_label: isUser ? (actor.label ?? usernameOf(actor.userID, tx)) : null,
			auth_context_id: isUser ? (actor.authContextID ?? null) : null,

			action: event.action,
			outcome: event.outcome ?? "success",

			target_type: event.target?.type ?? null,
			target_id: event.target ? String(event.target.id) : null,
			target_label: targetLabelOf(event.target, tx),

			ip: c ? getClientIP(c) : null,
			user_agent: c?.req.header("User-Agent")?.slice(0, USER_AGENT_MAX_LENGTH) || null,

			details: event.details ?? null,
		};
	}

	function actorOf(c: Context | null): Actor {
		if (!c) return { type: "system" };

		let authContext: AuthHandler.AuthContext;
		try {
			authContext = AuthHandler.AuthContext.get(c);
		} catch {
			return { type: "anonymous" };
		}

		if (authContext.type === "unauthenticated") return { type: "anonymous" };
		return {
			type: authContext.type === "session" ? "user" : "api_key",
			userID: authContext.user_id,
			authContextID: authContext.id,
		};
	}

	function targetLabelOf(target: Target | undefined, tx: DrizzleDB) {
		if (!target) return null;
		if (target.label !== undefined) return target.label;
		return target.type === "user" ? usernameOf(Number(target.id), tx) : null;
	}

	function usernameOf(userID: number, tx: DrizzleDB) {
		return (
			tx
				.select({ username: DB.Tables.users.username })
				.from(DB.Tables.users)
				.where(eq(DB.Tables.users.id, userID))
				.get()?.username ?? null
		);
	}

	function logEntry(id: number, row: Row) {
		const { ip: _ip, user_agent: _userAgent, ...entry } = row;
		Logger.info(`[audit] ${JSON.stringify({ id, ...entry })}`);
	}
}
