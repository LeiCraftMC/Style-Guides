import { createSelectSchema } from "drizzle-zod";
import { z } from "zod";
import { DB } from "../../../../../db";
import { WebAuthnModels } from "../../../../utils/shared-models/webauthn";

export namespace AuthModel.Login {
	// Bounded, as they become rate-limit keys and a password hash's input. Generous, so names and
	// passwords from older rules still sign in.
	export const Body = z.object({
		username: z.string().max(256),
		password: z.string().max(1024),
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

export namespace AuthModel.SecondFactor {
	export const Method = z.enum(["totp", "passkey", "recovery_code"]);
	/** The second factors that are a typed code. */
	export const CodeMethod = z.enum(["totp", "recovery_code"]);

	/** POST /auth/login answers 202 with this when the account has a second factor. */
	export const Pending = z.object({
		second_factor: z.object({
			token: z.string().describe("Send it with the second factor to POST /auth/login/second-factor"),
			methods: z
				.array(AuthModel.SecondFactor.Method)
				.describe("The second factors the account can use"),
			expires_at: z.number().int().describe("When the sign-in has to start over"),
		}),
	});
	export type Pending = z.infer<typeof Pending>;

	export const Body = z.object({
		token: z.string().min(1).max(256),
		method: AuthModel.SecondFactor.CodeMethod,
		code: z
			.string()
			.trim()
			.min(1)
			.max(64)
			.describe("A code from the authenticator app, or a recovery code"),
	});
	export type Body = z.infer<typeof Body>;
}

export namespace AuthModel.SecondFactor.Passkey {
	export const OptionsBody = z.object({ token: z.string().min(1).max(256) });
	export type OptionsBody = z.infer<typeof OptionsBody>;

	export const Body = z.object({
		token: z.string().min(1).max(256),
		response: WebAuthnModels.AuthenticationResponse,
	});
	export type Body = z.infer<typeof Body>;
}

export namespace AuthModel.Passkey {
	export const Body = z.object({ response: WebAuthnModels.AuthenticationResponse });
	export type Body = z.infer<typeof Body>;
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
