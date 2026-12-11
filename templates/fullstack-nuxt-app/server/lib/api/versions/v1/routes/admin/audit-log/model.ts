import { createSelectSchema } from "drizzle-zod";
import z from "zod";
import { DB } from "../../../../../../db";
import { AuditLog } from "../../../../../utils/auditLog";

export namespace AdminAuditLogModel {
	export const Entry = createSelectSchema(DB.Tables.auditLog, {
		action: z.string().describe("`<resource>.<verb>`, e.g. `auth.login`"),
		details: z.record(z.string(), z.unknown()).nullable(),
	});
	export type Entry = z.infer<typeof Entry>;
}

export namespace AdminAuditLogModel.List {
	export const Query = z.object({
		limit: z.coerce.number().int().min(1).max(200).default(50),
		before: z.coerce
			.number()
			.int()
			.positive()
			.optional()
			.describe("Only entries older than this id: the previous page's `next_cursor`"),
		action: z
			.string()
			.min(1)
			.max(64)
			.optional()
			.describe(
				"An action (`auth.login`), or the part before the dot (`auth`) for all of its actions",
			),
		outcome: z.enum(AuditLog.OUTCOMES).optional(),
		user_id: z.coerce.number().int().positive().optional().describe("Entries by or about this user"),
		actor_user_id: z.coerce.number().int().positive().optional(),
		target_type: z.enum(AuditLog.TARGET_TYPES).optional(),
		target_id: z.string().min(1).max(128).optional(),
		from: z.coerce.number().int().min(0).optional().describe("Earliest `created_at`, in ms"),
		to: z.coerce.number().int().min(0).optional().describe("Latest `created_at`, in ms"),
	});
	export type Query = z.infer<typeof Query>;

	export const Response = z.object({
		items: z.array(AdminAuditLogModel.Entry),
		next_cursor: z
			.number()
			.int()
			.nullable()
			.describe("Pass as `before` to get the next page; null on the last page"),
	});
	export type Response = z.infer<typeof Response>;
}
