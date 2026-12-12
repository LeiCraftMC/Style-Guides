import { eq } from "drizzle-orm";
import type { Context } from "hono";
import { DB } from "../../../../../db";
import { APIResponse } from "../../../../utils/api-res";
import { AuditLog } from "../../../../utils/auditLog";
import { TwoFactor } from "../../../../utils/twoFactor";

/** How recent a sign-in has to be to stand in for the password of an account without one. */
export const RECENT_SIGN_IN_MS = 10 * 60 * 1000;

/** The signed-in user's row; a session without one is a bug. */
export function currentUser(userID: number) {
	const user = DB.instance()
		.select()
		.from(DB.Tables.users)
		.where(eq(DB.Tables.users.id, userID))
		.get();
	if (!user) {
		throw new Error("User not found but session exists");
	}
	return user;
}

/**
 * A response when the user didn't confirm it's them, else `null`: the current password, or, for an
 * account without one (it signs in with a passkey or a provider), a sign-in or a second factor
 * within `RECENT_SIGN_IN_MS` (docs/10 › Accounts without a password). 400 for a missing or wrong
 * password (not 401: the frontend signs out on every 401), 403 when the sign-in is too old. A
 * wrong password is audited as `action`.
 */
export async function refuseUnconfirmed(
	c: Context,
	session: Pick<DB.Models.Session, "created_at" | "second_factor_at">,
	user: DB.Models.User,
	password: string | undefined,
	action: AuditLog.Action,
) {
	if (!user.has_password) {
		const now = Date.now();
		const recent =
			now - session.created_at < RECENT_SIGN_IN_MS || TwoFactor.confirmedUntil(session) > now;
		return recent ? null : APIResponse.forbidden(c, "Sign in again to confirm it's you");
	}
	if (password === undefined) {
		return APIResponse.badRequest(c, "Enter your current password");
	}
	if (await Bun.password.verify(password, user.password_hash)) return null;
	AuditLog.recordFailure(c, {
		action,
		target: { type: "user", id: user.id, label: user.username },
		details: { reason: "wrong_current_password" },
	});
	return APIResponse.badRequest(c, "Current password is incorrect");
}
