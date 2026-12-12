import z from "zod";
import { WebAuthnModels } from "../../../../../utils/shared-models/webauthn";

export namespace TwoFactorModel {
	export const Method = z.enum(["totp", "recovery_code"]);

	export const Code = z
		.string()
		.trim()
		.min(1)
		.max(64)
		.describe("A code from the authenticator app, or a recovery code");

	export const CurrentPassword = z.object({
		current_password: z
			.string()
			.min(1)
			.optional()
			.describe("Current password; an account without one needs a recent sign-in instead"),
	});
	export type CurrentPassword = z.infer<typeof CurrentPassword>;
}

export namespace TwoFactorModel.Status {
	export const Response = z.object({
		enabled: z.boolean().describe("Whether the account has a second factor"),
		required: z.boolean().describe("Whether AUTH_REQUIRE_2FA applies to the account"),
		totp: z.object({
			available: z.boolean().describe("Whether the server offers TOTP (AUTH_SECRET_KEY is set)"),
			enabled: z.boolean(),
		}),
		passkeys: z.number().int().describe("How many passkeys the account has"),
		recovery_codes_left: z.number().int(),
		confirmed_until: z
			.number()
			.int()
			.describe(
				"Until when this session may do sensitive actions without confirming its second factor again; 0: it has to confirm first (only matters while `enabled`)",
			),
	});
	export type Response = z.infer<typeof Response>;
}

export namespace TwoFactorModel.TotpSetup {
	export const Response = z.object({
		secret: z.string().describe("The secret in base32, for typing into an authenticator app"),
		uri: z.string().describe("The otpauth:// URI, for a QR code"),
	});
	export type Response = z.infer<typeof Response>;
}

export namespace TwoFactorModel.TotpConfirm {
	export const Body = z.object({ code: TwoFactorModel.Code });
	export type Body = z.infer<typeof Body>;

	export const Response = z.object({
		recovery_codes: z
			.array(z.string())
			.nullable()
			.describe("New recovery codes when this is the account's first second factor; shown only now"),
	});
	export type Response = z.infer<typeof Response>;
}

export namespace TwoFactorModel.RecoveryCodes {
	export const Response = z.object({
		recovery_codes: z.array(z.string()).describe("Shown only now; the old codes stop working"),
	});
	export type Response = z.infer<typeof Response>;
}

export namespace TwoFactorModel.ConfirmPasskey {
	export const Body = z.object({ response: WebAuthnModels.AuthenticationResponse });
	export type Body = z.infer<typeof Body>;
}

export namespace TwoFactorModel.Confirm {
	export const Body = z.object({ method: TwoFactorModel.Method, code: TwoFactorModel.Code });
	export type Body = z.infer<typeof Body>;

	export const Response = z.object({
		confirmed_until: z
			.number()
			.int()
			.describe("Until when sensitive actions need no new confirmation"),
	});
	export type Response = z.infer<typeof Response>;
}
