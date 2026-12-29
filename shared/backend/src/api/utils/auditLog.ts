import { eq } from "drizzle-orm";
import type { Context } from "hono";
import { DB } from "../../db";
import type { DrizzleDB } from "../../db/utils";
import { Logger } from "../../utils/logger";
import { AuthHandler } from "./authHandler";
import { getClientIP, getClientKey } from "./clientIP";
import { RateLimiter } from "./rateLimiter";

/**
 * The security trail: who did what to which account, from where, and with what outcome
 * (docs/10 › Audit log). It records security-relevant actions, not general activity; add your own
 * features' actions to `ACTIONS`.
 *
 * - `record(c, event, tx)` inside the change's `DB.transaction`: the entry commits or rolls back
 *   with the change, and a failed write undoes the change.
 * - `recordFailure(c, event)` for refused or failed attempts (a wrong password, a rate limit),
 *   outside any transaction. It never throws. A client that keeps failing can't fill the table:
 *   past `FAILURES_PER_CLIENT` within `FAILURE_WINDOW_MS`, only new kinds of failure are written.
 *
 * Every entry is also logged as one JSON line once it has committed, with ids, codes and types
 * only: a copy outside the database that holds no personal data. A failure that isn't written is
 * logged the same way, without an entry id.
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
		"user.password_link_revoke",
		"user.password_set",
		"user.two_factor_reset",
		"user.email_confirm",
		"user.oidc_unlink",
		"user.delete",
		"invitation.create",
		"invitation.resend",
		"invitation.revoke",
		"invitation.accept",
		"signup.approve",
		"signup.reject",
		"audit.failures_suppressed",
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
	/** Failures written per client and window, whatever they are. */
	export const FAILURES_PER_CLIENT = 20;
	/** Past that, how many more are written, each the first of its kind (actor, action, target). */
	export const EXTRA_KINDS_PER_CLIENT = 50;

	const failures = new RateLimiter({ windowMs: FAILURE_WINDOW_MS, max: FAILURES_PER_CLIENT });
	// What each client window has written. Keyed by the window itself, so it goes away with it.
	const windows = new WeakMap<
		RateLimiter.Entry,
		{ written: number; kinds: Set<string>; noted: boolean }
	>();

	/**
	 * Write `event` with `tx`. Call it inside the `DB.transaction` that makes the change, so both
	 * commit together. Synchronous; a failed write throws, which rolls the transaction back.
	 */
	export function record(c: Context | null, event: Event, tx: DrizzleDB = DB.instance()) {
		insert(buildRow(c, { outcome: "success", ...event }, tx), tx);
	}

	/**
	 * Record a refused or failed attempt, outside any transaction. Never throws.
	 *
	 * Per client (or, without a known address, for all such clients together) and window,
	 * `FAILURES_PER_CLIENT` failures are written. After that a failure is written only when the
	 * window has none with the same actor, action and target yet, up to `EXTRA_KINDS_PER_CLIENT`
	 * more: a flood of one kind can't hide an attack on another account. What is left out goes to
	 * the application log only, and one `audit.failures_suppressed` entry per window says so.
	 */
	export function recordFailure(c: Context, event: Event) {
		try {
			const row = buildRow(c, { outcome: "failure", ...event }, DB.instance());
			const window = failureWindow(c);
			const kind = JSON.stringify([
				row.actor_type,
				row.actor_user_id,
				row.action,
				row.target_type,
				row.target_id,
			]);
			const limit = FAILURES_PER_CLIENT + (window.kinds.has(kind) ? 0 : EXTRA_KINDS_PER_CLIENT);
			if (window.written < limit) {
				window.written += 1;
				window.kinds.add(kind);
				insert(row, DB.instance());
				return;
			}

			logEntry(row);
			if (window.noted) return;
			window.noted = true;
			record(c, {
				action: "audit.failures_suppressed",
				outcome: "failure",
				// Not this request's user: others may share the address.
				actor: { type: "system" },
				details: { limit: FAILURES_PER_CLIENT, window_minutes: FAILURE_WINDOW_MS / 60_000 },
			});
		} catch (error: any) {
			Logger.error("Failed to write an audit log entry:", error?.stack || error?.message || error);
		}
	}

	/** What the client of `c` has written in its current window. */
	function failureWindow(c: Context) {
		const entry = failures.hit(getClientKey(c) ?? "unknown");
		const known = windows.get(entry);
		if (known) return known;
		const window = { written: 0, kinds: new Set<string>(), noted: false };
		windows.set(entry, window);
		return window;
	}

	type Row = typeof DB.Tables.auditLog.$inferInsert;

	function insert(row: Row, tx: DrizzleDB) {
		const { id } = tx
			.insert(DB.Tables.auditLog)
			.values(row)
			.returning({ id: DB.Tables.auditLog.id })
			.get();
		DB.afterCommit(() => logEntry(row, id));
	}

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

	/**
	 * The log line of an entry (without `id`: of a failure that wasn't written): ids, codes and
	 * types only. Labels and details can hold personal data (an invitation's label is an email
	 * address), and IP address and user agent stay in the database, which clears them after
	 * `AUDIT_LOG_IP_RETENTION_DAYS`; a log keeps what it got.
	 */
	function logEntry(row: Row, id?: number) {
		const line = {
			id,
			created_at: row.created_at,
			actor_type: row.actor_type,
			actor_user_id: row.actor_user_id,
			auth_context_id: row.auth_context_id,
			action: row.action,
			outcome: row.outcome,
			target_type: row.target_type,
			target_id: row.target_id,
		};
		Logger.info(`[audit] ${JSON.stringify(line)}`);
	}
}
