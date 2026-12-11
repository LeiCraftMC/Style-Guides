import z from "zod";
import {
	UserAccountSettings,
	UserDataPolicies,
} from "../../../../../utils/shared-models/accountData";

const Token = z.string().min(1).max(256).describe("The token from the invitation link");

export namespace InvitationsModel.Inspect {
	export const Body = z.object({ token: Token });
	export type Body = z.infer<typeof Body>;

	export const Response = z.object({
		email: z.string().describe("The account will be created with this address"),
		role: UserAccountSettings.Role,
		expires_at: z.number().int(),
		invited_by: z.string().nullable().describe("The display name of the admin who invited"),
	});
	export type Response = z.infer<typeof Response>;
}

export namespace InvitationsModel.Accept {
	export const Body = z.object({
		token: Token,
		username: UserDataPolicies.Username,
		display_name: z.string().trim().min(1).max(64),
		password: UserDataPolicies.Password,
	});
	export type Body = z.infer<typeof Body>;
}
