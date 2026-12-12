import { eq } from "drizzle-orm";
import type { Context } from "hono";
import { DB } from "../../../../../db";
import { APIResponse } from "../../../../utils/api-res";
import { AuditLog } from "../../../../utils/auditLog";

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
 * A response when `password` isn't the user's current one, else `null`. 400, not 401: the frontend
 * signs out on every 401. The failure is audited as `action`.
 */
export async function refuseWrongPassword(
	c: Context,
	user: DB.Models.User,
	password: string,
	action: AuditLog.Action,
) {
	if (await Bun.password.verify(password, user.password_hash)) return null;
	AuditLog.recordFailure(c, {
		action,
		target: { type: "user", id: user.id, label: user.username },
		details: { reason: "wrong_current_password" },
	});
	return APIResponse.badRequest(c, "Current password is incorrect");
}
