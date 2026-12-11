import { and, desc, eq, gte, lt, lte, or, type SQL, sql } from "drizzle-orm";
import { Hono } from "hono";
import { validator as zValidator } from "hono-openapi";
import { DB } from "../../../../../../db";
import { APIResponse } from "../../../../../utils/api-res";
import { APIResponseSpec, APIRouteSpec } from "../../../../../utils/specHelpers";
import { DOCS_TAGS } from "../../../docs";
import { AdminAuditLogModel } from "./model";

export const router = new Hono().basePath("/audit-log");

router.get(
	"/",

	APIRouteSpec.authenticated({
		summary: "List audit log entries",
		description:
			"Newest first, one page at a time: pass `next_cursor` as `before` to get the next page.",
		tags: [DOCS_TAGS.ADMIN_API.AUDIT_LOG],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success(
				"Audit log entries retrieved successfully",
				AdminAuditLogModel.List.Response,
			),
		),
	}),

	zValidator("query", AdminAuditLogModel.List.Query),

	async (c) => {
		const query = c.req.valid("query") as AdminAuditLogModel.List.Query;
		const log = DB.Tables.auditLog;

		const conditions: (SQL | undefined)[] = [];
		if (query.before) conditions.push(lt(log.id, query.before));
		if (query.action) {
			// `auth` matches `auth.login` and `auth.logout`, but not `authors.create`.
			const prefix = `${query.action}.`;
			conditions.push(
				or(eq(log.action, query.action), sql`substr(${log.action}, 1, ${prefix.length}) = ${prefix}`),
			);
		}
		if (query.outcome) conditions.push(eq(log.outcome, query.outcome));
		if (query.user_id) {
			conditions.push(
				or(
					eq(log.actor_user_id, query.user_id),
					and(eq(log.target_type, "user"), eq(log.target_id, String(query.user_id))),
				),
			);
		}
		if (query.actor_user_id) conditions.push(eq(log.actor_user_id, query.actor_user_id));
		if (query.target_type) conditions.push(eq(log.target_type, query.target_type));
		if (query.target_id) conditions.push(eq(log.target_id, query.target_id));
		if (query.from !== undefined) conditions.push(gte(log.created_at, query.from));
		if (query.to !== undefined) conditions.push(lte(log.created_at, query.to));

		// One row more than the page, to know whether another page follows.
		const rows = DB.instance()
			.select()
			.from(log)
			.where(and(...conditions))
			.orderBy(desc(log.id))
			.limit(query.limit + 1)
			.all();

		const items = rows.slice(0, query.limit);
		const nextCursor = rows.length > query.limit ? (items.at(-1)?.id ?? null) : null;

		return APIResponse.success(c, "Audit log entries retrieved successfully", {
			items,
			next_cursor: nextCursor,
		} satisfies AdminAuditLogModel.List.Response);
	},
);
