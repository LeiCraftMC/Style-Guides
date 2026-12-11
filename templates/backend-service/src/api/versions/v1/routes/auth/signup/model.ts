import z from "zod";
import { UserDataPolicies } from "../../../../../utils/shared-models/accountData";
import { AuthModel } from "../model";

export namespace SignupModel.Signup {
	export const Body = z.object({
		username: UserDataPolicies.Username,
		display_name: z.string().trim().min(1).max(64),
		email: z.email(),
		password: UserDataPolicies.Password,
	});
	export type Body = z.infer<typeof Body>;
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
