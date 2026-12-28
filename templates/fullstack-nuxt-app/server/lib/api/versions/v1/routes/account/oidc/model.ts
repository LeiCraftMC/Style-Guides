import { z } from "zod";

const CurrentPassword = z
	.string()
	.min(1)
	// Bounded, as a password hash checks it; generous, so passwords from older rules work.
	.max(1024)
	.optional()
	.describe(
		"Current password, while the account asks for it (`asks_current_password`); otherwise a recent sign-in confirms",
	);

export namespace AccountOIDCModel {
	export const Link = z.object({
		id: z.number().int(),
		provider: z
			.string()
			.nullable()
			.describe("The provider's id; null once the provider is no longer configured"),
		name: z.string().describe("The provider's name; its issuer once it is no longer configured"),
		email: z
			.string()
			.nullable()
			.describe("The provider's email address for the user at the last sign-in"),
		created_at: z.number().int(),
		last_used_at: z.number().int().nullable(),
	});
	export type Link = z.infer<typeof Link>;
}

export namespace AccountOIDCModel.GetAll {
	export const Response = z.object({
		links: z.array(AccountOIDCModel.Link),
		second_factor: z.object({
			enabled: z
				.boolean()
				.describe("The user asks for their second factor after a sign-in with a provider too"),
			required: z.boolean().describe("The server asks everyone for it (AUTH_OIDC_REQUIRE_LOCAL_2FA)"),
		}),
	});
	export type Response = z.infer<typeof Response>;
}

export namespace AccountOIDCModel.Start {
	export const Body = z.object({ current_password: CurrentPassword });
	export type Body = z.infer<typeof Body>;
}

export namespace AccountOIDCModel.LinkId {
	export const Params = z.object({ linkId: z.coerce.number().int().positive() });
	export type Params = z.infer<typeof Params>;
}

export namespace AccountOIDCModel.Remove {
	export const Body = z.object({ current_password: CurrentPassword });
	export type Body = z.infer<typeof Body>;
}

export namespace AccountOIDCModel.SecondFactor {
	export const Body = z.object({
		enabled: z.boolean(),
		current_password: CurrentPassword.describe(
			"Needed to turn it off, while the account asks for it (`asks_current_password`); otherwise a recent sign-in confirms",
		),
	});
	export type Body = z.infer<typeof Body>;
}
