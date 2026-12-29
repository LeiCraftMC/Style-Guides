import { eq } from "drizzle-orm";
import type { Context } from "hono";
import { DB } from "../../../../../db";
import type { DrizzleDB } from "../../../../../db/utils";
import { APIResponse } from "../../../../utils/api-res";
import { AuthHandler } from "../../../../utils/authHandler";
import { TwoFactor } from "../../../../utils/twoFactor";
import { sessionEnded } from "../../middleware/auth";

/**
 * The admin making a request to the admin routes, with a session or an API key. The admin router
 * checked them when the request started (docs/10 › Authorization).
 */
export namespace ActingAdmin {
	/** Their session or API key. */
	export function authContext(c: Context) {
		return AuthHandler.AuthContext.get(c) as AuthHandler.AuthenticatedAuthContext;
	}

	/** Their user id. */
	export function userID(c: Context) {
		return authContext(c).user_id;
	}

	/**
	 * A response when the admin can no longer act, else `null`: 401 when their session or API key
	 * ended, 403 when it lost the admin role. Call it first in every write's transaction, and
	 * return the response from there: a sign-out, a disable or a demotion may have committed since
	 * the router checked, while the body arrived or a password was hashed
	 * (docs/08 › Transaction boundaries).
	 */
	export function refuseRevoked(c: Context, tx: DrizzleDB) {
		const context = authContext(c);
		if (!AuthHandler.isStillActive(context, tx)) {
			return sessionEnded(c);
		}
		// The role copied onto the session or key, as the router read it.
		const role =
			context.type === "session"
				? tx
						.select({ role: DB.Tables.sessions.user_role })
						.from(DB.Tables.sessions)
						.where(eq(DB.Tables.sessions.id, context.id))
						.get()?.role
				: tx
						.select({ role: DB.Tables.apiKeys.user_role })
						.from(DB.Tables.apiKeys)
						.where(eq(DB.Tables.apiKeys.id, context.id))
						.get()?.role;
		if (role !== "admin") {
			return APIResponse.forbidden(c, "This endpoint is restricted to administrators");
		}
		return null;
	}

	/**
	 * A response unless the admin acts from a signed-in session whose second factor, if they have
	 * one, was confirmed in the last 10 minutes ("sudo mode"), else `null`. For what can end in
	 * control of an account: making an admin (create, promote, invite), another account's email
	 * address (also confirming it for a provider), a temporary password, a password link the admin
	 * may receive, removing the account's second factors or a provider. An API key signs in without
	 * a second factor, so it can't do these.
	 */
	export function refuseUnconfirmed(c: Context) {
		const context = authContext(c);
		if (context.type !== "session") {
			return APIResponse.forbidden(c, "Use a signed-in session for this");
		}
		if (!TwoFactor.isConfirmed(context)) {
			return APIResponse.forbidden(c, TwoFactor.CONFIRMATION_REQUIRED_MESSAGE);
		}
		return null;
	}
}
