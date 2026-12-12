import z from "zod";
import { UserDataPolicies } from "../../../../../utils/shared-models/accountData";
import { AuthModel } from "../model";

export namespace SignupModel.Signup {
	export const Body = z.object({
		username: UserDataPolicies.Username,
		display_name: z.string().trim().min(1).max(64),
		email: z.email(),
		password: UserDataPolicies.Password,
		altcha: z
			.string()
			.max(4096)
			.optional()
			.describe("The ALTCHA widget's answer; required while `altcha` in GET /auth/methods is true"),
	});
	export type Body = z.infer<typeof Body>;
}

export namespace SignupModel.Altcha {
	// An ALTCHA challenge, as the widget takes it (`configure({ challenge })`).
	export const Response = z.object({
		parameters: z.object({
			algorithm: z.string(),
			nonce: z.string(),
			salt: z.string(),
			cost: z.number(),
			keyLength: z.number(),
			keyPrefix: z.string(),
			keySignature: z.string().optional(),
			memoryCost: z.number().optional(),
			parallelism: z.number().optional(),
			expiresAt: z.number().optional(),
			data: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
		}),
		signature: z.string().optional(),
	});
	export type Response = z.infer<typeof Response>;
}

export namespace SignupModel.Confirm {
	export const Body = z.object({
		token: z.string().min(1).max(256).describe("The token from the confirmation link"),
	});
	export type Body = z.infer<typeof Body>;

	export const Response = z.object({
		awaiting_approval: z
			.boolean()
			.describe('The address is confirmed and an administrator decides next (mode "approval")'),
		session: AuthModel.Login.Response.nullable().describe(
			"The new account's session, when the account was created",
		),
	});
	export type Response = z.infer<typeof Response>;
}

export namespace SignupModel.Resend {
	export const Body = z.object({
		email: z.email(),
	});
	export type Body = z.infer<typeof Body>;
}
