import { createSelectSchema } from "drizzle-zod";
import { z } from "zod";
import { DB } from "../../../../../db";

export namespace AuthModel.Login {
	export const Body = z.object({
		username: z.string(),
		password: z.string(),
	});
	export type Body = z.infer<typeof Body>;

	// Allow-lists, so a column added to `sessions` later doesn't reach the response by itself.
	export const Response = createSelectSchema(DB.Tables.sessions)
		.pick({
			user_id: true,
			user_role: true,
			created_at: true,
			expires_at: true,
			password_change_required: true,
		})
		.extend({
			token: z.string(),
			password_change_required: z
				.boolean()
				.describe(
					"Signed in with a temporary password: until it is changed, only GET /account, PUT /account/password, GET /auth/session and POST /auth/logout answer",
				),
		});
	export type Response = z.infer<typeof Response>;
}

export namespace AuthModel.Methods {
	export const Response = z.object({
		local_login: z.boolean().describe("Sign-in with username and password"),
		registration: z
			.enum(["closed", "approval", "open"])
			.describe('Who can create an account; "closed" while email is off'),
		email: z.boolean().describe("Whether the server sends email (password reset, confirmations)"),
		altcha: z
			.boolean()
			.describe("Whether signing up needs the ALTCHA bot check (GET /auth/signup/altcha)"),
		passkeys: z.boolean(),
		providers: z
			.array(z.object({ id: z.string(), name: z.string() }))
			.describe("External sign-in providers (OIDC)"),
	});
	export type Response = z.infer<typeof Response>;
}

export namespace AuthModel.Session {
	export const Response = createSelectSchema(DB.Tables.sessions).pick({
		user_id: true,
		user_role: true,
		created_at: true,
		expires_at: true,
	});
	export type Response = z.infer<typeof Response>;
}
