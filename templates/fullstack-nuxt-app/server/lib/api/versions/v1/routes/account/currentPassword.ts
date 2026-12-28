import { eq } from "drizzle-orm";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { DB } from "../../../../../db";
import type { DrizzleDB } from "../../../../../db/utils";
import { APIResponse } from "../../../../utils/api-res";
import { AuditLog } from "../../../../utils/auditLog";
import { AuthHandler, AuthUtils } from "../../../../utils/authHandler";
import { EmailService } from "../../../../utils/email";
import { OIDC } from "../../../../utils/oidc";
import { RateLimiter } from "../../../../utils/rateLimiter";
import { TwoFactor } from "../../../../utils/twoFactor";
import { sessionEnded } from "../../middleware/auth";

/** How recent a sign-in has to be to confirm a change where no password is asked for. */
export const RECENT_SIGN_IN_MS = 10 * 60 * 1000;

/** Wrong current passwords per account and window, whichever route asked for it. */
export const CURRENT_PASSWORD_MAX_FAILURES = 5;
export const CURRENT_PASSWORD_WINDOW_MS = 15 * 60 * 1000;

// Per account: whoever guesses holds one of its sessions, so the address doesn't matter. An
// attempt counts from the moment it is checked; a right password takes it back.
const wrongPasswordsByUser = new RateLimiter({
	windowMs: CURRENT_PASSWORD_WINDOW_MS,
	max: CURRENT_PASSWORD_MAX_FAILURES,
});
// The owner hears of it once per window, not for every refused guess.
const failureNoticesByUser = new RateLimiter({ windowMs: CURRENT_PASSWORD_WINDOW_MS, max: 1 });

/**
 * The signed-in user's row. The account may have been deleted since the router checked the session,
 * while the body arrived: that ends the request with the 401 of an ended session.
 */
export function currentUser(c: Context, tx: DrizzleDB = DB.instance()) {
	const { user_id } = AuthHandler.AuthContext.getAsSession(c);
	const user = tx.select().from(DB.Tables.users).where(eq(DB.Tables.users.id, user_id)).get();
	if (!user) throw new HTTPException(401, { res: sessionEnded(c) });
	return user;
}

/**
 * Whether the user confirms changes with their current password. An account without one (it signs
 * in with a passkey or a provider) has none to ask for. Nor does an old one count while password
 * sign-in is off (`AUTH_LOCAL_LOGIN`): who forgot it couldn't reset it.
 */
export function asksCurrentPassword(user: Pick<DB.Models.User, "has_password">): boolean {
	return user.has_password && AuthUtils.isLocalLoginEnabled();
}

/**
 * A response when the user didn't confirm it's them, else `null`: the current password, or, where
 * none is asked for (`asksCurrentPassword`; a `password` sent anyway is ignored), a sign-in or a
 * second factor within `RECENT_SIGN_IN_MS` (docs/10 › Accounts without a password). 400 for a
 * missing or wrong password (not 401: the frontend signs out on every 401), 403 when the sign-in
 * is too old (with another text when the user couldn't sign in again). A wrong password is audited
 * as `action`.
 *
 * Wrong passwords are limited per account (`CURRENT_PASSWORD_MAX_FAILURES` per
 * `CURRENT_PASSWORD_WINDOW_MS`, across all routes that ask): then 429 with `Retry-After`, the
 * session stays signed in, and the owner gets an email once per window.
 */
export async function refuseUnconfirmed(
	c: Context,
	session: Pick<DB.Models.Session, "created_at" | "second_factor_at">,
	user: DB.Models.User,
	password: string | undefined,
	action: AuditLog.Action,
) {
	if (!asksCurrentPassword(user)) {
		const now = Date.now();
		const recent =
			now - session.created_at < RECENT_SIGN_IN_MS || TwoFactor.confirmedUntil(session) > now;
		if (recent) return null;
		// Signing out for it would lock them out, e.g. after password sign-in was turned off.
		if (!OIDC.canSignInWithout(user, {})) {
			return APIResponse.forbidden(
				c,
				"This needs a sign-in from the last 10 minutes, and you have no way to sign in again right now. Ask an administrator.",
			);
		}
		return APIResponse.forbidden(c, "Sign in again to confirm it's you");
	}
	if (password === undefined) {
		return APIResponse.badRequest(c, "Enter your current password");
	}

	const target = { type: "user", id: user.id, label: user.username } as const;
	const userKey = String(user.id);
	// Counted before the hash is checked, so guesses sent at once can't all get past the limit.
	const attempt = wrongPasswordsByUser.tryHit(userKey);
	if (!attempt) {
		AuditLog.recordFailure(c, {
			action,
			outcome: "denied",
			target,
			details: { reason: "rate_limited" },
		});
		const retrySeconds = wrongPasswordsByUser.retryAfterSeconds(userKey);
		c.header("Retry-After", retrySeconds.toString());
		return APIResponse.tooManyRequests(c, `Too many wrong passwords. Try again in ${retrySeconds}s`);
	}

	if (await Bun.password.verify(password, user.password_hash)) {
		wrongPasswordsByUser.release(attempt);
		return null;
	}

	AuditLog.recordFailure(c, { action, target, details: { reason: "wrong_current_password" } });
	// The limit is reached: whoever holds this session may be guessing the password.
	if (wrongPasswordsByUser.isLimited(userKey) && failureNoticesByUser.tryHit(userKey)) {
		void EmailService.sendCurrentPasswordFailureEmail(user.email);
	}
	return APIResponse.badRequest(c, "Current password is incorrect");
}
