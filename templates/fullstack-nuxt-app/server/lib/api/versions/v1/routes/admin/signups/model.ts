import { createSelectSchema } from "drizzle-zod";
import z from "zod";
import { DB } from "../../../../../../db";

export namespace AdminSignupsModel {
	// An allow-list: the password hash and the token stay out.
	export const Signup = createSelectSchema(DB.Tables.signups).pick({
		id: true,
		username: true,
		display_name: true,
		email: true,
		status: true,
		created_at: true,
		confirmed_at: true,
		expires_at: true,
	});
	export type Signup = z.infer<typeof Signup>;
}

export namespace AdminSignupsModel.List {
	export const Query = z.object({
		limit: z.coerce.number().int().min(1).max(100).default(25),
		offset: z.coerce.number().int().min(0).default(0),
		status: z.enum(["unconfirmed", "awaiting_approval"]).optional(),
	});
	export type Query = z.infer<typeof Query>;

	export const Response = z.object({
		items: z.array(AdminSignupsModel.Signup),
		total: z.number().int(),
	});
	export type Response = z.infer<typeof Response>;
}

export namespace AdminSignupsModel.SignupId {
	export const Params = z.object({
		signupId: z.coerce.number().int().positive(),
	});
	export type Params = z.infer<typeof Params>;
}
