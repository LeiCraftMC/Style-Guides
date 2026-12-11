import { createSelectSchema } from "drizzle-zod";
import z from "zod";
import { DB } from "../../../../../../db";

export namespace AccountSessionsModel {
	export const Session = createSelectSchema(DB.Tables.sessions)
		.pick({
			id: true,
			created_at: true,
			expires_at: true,
			last_used_at: true,
			user_agent: true,
			ip: true,
		})
		.extend({
			ip: z
				.string()
				.nullable()
				.describe("The client's network, not its exact address: an IPv4 /24 or an IPv6 /48"),
			last_used_at: z
				.number()
				.int()
				.nullable()
				.describe("When the session was last used, to the hour"),
			current: z.boolean().describe("Whether this is the session making the request"),
		});
	export type Session = z.infer<typeof Session>;
}

export namespace AccountSessionsModel.GetAll {
	export const Response = z.array(AccountSessionsModel.Session);
	export type Response = z.infer<typeof Response>;
}

export namespace AccountSessionsModel.RevokeOthers {
	export const Response = z.object({
		revoked: z.number().int().describe("How many sessions were signed out"),
	});
	export type Response = z.infer<typeof Response>;
}

export namespace AccountSessionsModel.SessionId {
	export const Params = z.object({
		sessionId: z.string().min(1).max(128),
	});
	export type Params = z.infer<typeof Params>;
}
