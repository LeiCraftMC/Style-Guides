import { z } from "zod";

/** What the sign-in (`/auth/oidc`) and the link (`/account/oidc`) routes share. */
export namespace OIDCModels {
	export const Params = z.object({
		provider: z.string().min(1).max(64).describe("The provider's id, as GET /auth/methods lists it"),
	});
	export type Params = z.infer<typeof Params>;

	export const Start = z.object({
		authorization_url: z.string().describe("Send the browser here"),
		binding: z
			.string()
			.describe(
				"Keep it in this browser (e.g. in sessionStorage) and send it with the callback: only this browser can finish",
			),
	});
	export type Start = z.infer<typeof Start>;

	export const CallbackBody = z.object({
		// A code, the state, the issuer and maybe an error's description: well under this.
		query: z
			.string()
			.max(8192)
			.describe("The query of the URL the provider sent the browser back to (`?code=…&state=…`)"),
		// 43 characters (32 random bytes, base64url); the bound leaves room to change that.
		binding: z.string().min(1).max(256).describe("What the start returned"),
	});
	export type CallbackBody = z.infer<typeof CallbackBody>;
}
