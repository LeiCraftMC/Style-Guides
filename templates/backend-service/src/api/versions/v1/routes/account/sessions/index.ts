import { and, desc, eq, gt } from "drizzle-orm";
import { Hono } from "hono";
import { validator as zValidator } from "hono-openapi";
import { DB } from "../../../../../../db";
import { APIResponse } from "../../../../../utils/api-res";
import { AuditLog } from "../../../../../utils/auditLog";
import { AuthHandler, SessionHandler } from "../../../../../utils/authHandler";
import { APIResponseSpec, APIRouteSpec } from "../../../../../utils/specHelpers";
import { DOCS_TAGS } from "../../../docs";
import { AccountSessionsModel } from "./model";

// Session-only, like the rest of /account (see the account router's guard).
export const router = new Hono().basePath("/sessions");

router.get(
	"/",

	APIRouteSpec.authenticated({
		summary: "List sessions",
		description:
			"The account's signed-in sessions, most recently used first, with the browser and network they were signed in from.",
		tags: [DOCS_TAGS.ACCOUNT_SESSIONS],

		responses: APIResponseSpec.describeBasic(
			APIResponseSpec.success("Sessions retrieved successfully", AccountSessionsModel.GetAll.Response),
		),
	}),

	async (c) => {
		const authContext = AuthHandler.AuthContext.getAsSession(c);
		const now = Date.now();

		const sessions = DB.instance()
			.select()
			.from(DB.Tables.sessions)
			.where(
				and(
					eq(DB.Tables.sessions.user_id, authContext.user_id),
					gt(DB.Tables.sessions.expires_at, now),
				),
			)
			.orderBy(desc(DB.Tables.sessions.last_used_at))
			.all()
			// Past the absolute timeout a session is over even if `expires_at` lies ahead.
			.filter((session) => SessionHandler.getAbsoluteExpiry(session) > now);

		return APIResponse.success(
			c,
			"Sessions retrieved successfully",
			sessions.map((session) => ({
				id: session.id,
				created_at: session.created_at,
				expires_at: session.expires_at,
				last_used_at: session.last_used_at,
				user_agent: session.user_agent,
				ip: session.ip,
				current: session.id === authContext.id,
			})) satisfies AccountSessionsModel.GetAll.Response,
		);
	},
);

router.delete(
	"/",

	APIRouteSpec.authenticated({
		summary: "Sign out other sessions",
		description: "Sign out every session of the account except the one making this request.",
		tags: [DOCS_TAGS.ACCOUNT_SESSIONS],

		responses: APIResponseSpec.describeBasic(
			APIResponseSpec.success("Other sessions signed out", AccountSessionsModel.RevokeOthers.Response),
		),
	}),

	async (c) => {
		const authContext = AuthHandler.AuthContext.getAsSession(c);

		const revoked = DB.transaction((tx) => {
			const revoked = SessionHandler.inValidateOtherSessionsForUser(
				authContext.user_id,
				authContext.id,
				tx,
			);
			AuditLog.record(
				c,
				{
					action: "session.revoke",
					target: { type: "user", id: authContext.user_id },
					details: { sessions: "all others", count: revoked },
				},
				tx,
			);
			return revoked;
		});

		return APIResponse.success(c, "Other sessions signed out", {
			revoked,
		} satisfies AccountSessionsModel.RevokeOthers.Response);
	},
);

router.delete(
	"/:sessionId",

	APIRouteSpec.authenticated({
		summary: "Sign out a session",
		description: "Sign out one session of the account. Signing out the current one logs out.",
		tags: [DOCS_TAGS.ACCOUNT_SESSIONS],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.successNoData("Session signed out"),
			APIResponseSpec.notFound("Session not found"),
		),
	}),

	zValidator("param", AccountSessionsModel.SessionId.Params),

	async (c) => {
		const authContext = AuthHandler.AuthContext.getAsSession(c);
		// @ts-ignore - hono-openapi does not type "param" yet
		const { sessionId } = c.req.valid("param") as AccountSessionsModel.SessionId.Params;

		const revoked = DB.transaction((tx) => {
			const session = tx
				.select({ id: DB.Tables.sessions.id })
				.from(DB.Tables.sessions)
				.where(
					and(eq(DB.Tables.sessions.id, sessionId), eq(DB.Tables.sessions.user_id, authContext.user_id)),
				)
				.get();
			if (!session) return false;

			SessionHandler.inValidateSession(session.id, tx);
			AuditLog.record(
				c,
				{ action: "session.revoke", target: { type: "session", id: session.id } },
				tx,
			);
			return true;
		});

		if (!revoked) {
			return APIResponse.notFound(c, "Session not found");
		}

		return APIResponse.successNoData(c, "Session signed out");
	},
);
