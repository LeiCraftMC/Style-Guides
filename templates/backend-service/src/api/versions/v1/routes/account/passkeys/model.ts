import z from "zod";
import { WebAuthnModels } from "../../../../../utils/shared-models/webauthn";

export namespace AccountPasskeysModel {
	// An allow-list: the public key and counter stay out.
	export const Passkey = z.object({
		id: z.string().describe("The credential ID"),
		name: z.string(),
		created_at: z.number().int(),
		last_used_at: z.number().int().nullable(),
		backed_up: z
			.boolean()
			.describe(
				"Synced between devices (a password manager or cloud keychain) rather than bound to one",
			),
	});
	export type Passkey = z.infer<typeof Passkey>;

	export const Name = z.string().trim().min(1).max(64);
}

export namespace AccountPasskeysModel.GetAll {
	export const Response = z.array(AccountPasskeysModel.Passkey);
	export type Response = z.infer<typeof Response>;
}

export namespace AccountPasskeysModel.Options {
	export const Body = z.object({
		current_password: z
			.string()
			.min(1)
			.optional()
			.describe("Current password; an account without one needs a recent sign-in instead"),
	});
	export type Body = z.infer<typeof Body>;
}

export namespace AccountPasskeysModel.Create {
	export const Body = z.object({
		response: WebAuthnModels.RegistrationResponse,
		name: AccountPasskeysModel.Name.optional().describe('Defaults to "Passkey"'),
	});
	export type Body = z.infer<typeof Body>;

	export const Response = z.object({
		passkey: AccountPasskeysModel.Passkey,
		recovery_codes: z
			.array(z.string())
			.nullable()
			.describe("New recovery codes when this is the account's first second factor; shown only now"),
	});
	export type Response = z.infer<typeof Response>;
}

export namespace AccountPasskeysModel.PasskeyId {
	export const Params = z.object({ passkeyId: z.string().min(1).max(1024) });
	export type Params = z.infer<typeof Params>;
}

export namespace AccountPasskeysModel.Rename {
	export const Body = z.object({ name: AccountPasskeysModel.Name });
	export type Body = z.infer<typeof Body>;
}

export namespace AccountPasskeysModel.Remove {
	export const Body = z.object({
		current_password: z
			.string()
			.min(1)
			.optional()
			.describe("Current password; an account without one needs a recent sign-in instead"),
	});
	export type Body = z.infer<typeof Body>;
}
