import z from "zod";
import { UserDataPolicies } from "../../../../../utils/shared-models/accountData";
import { WebAuthnModels } from "../../../../../utils/shared-models/webauthn";
import { AuthModel } from "../model";

export namespace ResetPasswordModel {
	/** A link's token (128 hex characters); bounded, as it is hashed and becomes a rate-limit key. */
	export const ResetToken = z.string().min(1).max(512);
}

export namespace ResetPasswordModel.RequestReset {
	export const Body = z.object({
		// The longest address there can be; it becomes a rate-limit key.
		email: z.email().max(254),
	});
	export type Body = z.infer<typeof Body>;
}

export namespace ResetPasswordModel.Reset {
	/** The second factor of an account that has one (docs/10 › Password reset). */
	export const SecondFactor = z.discriminatedUnion("method", [
		z.object({
			method: AuthModel.SecondFactor.CodeMethod,
			code: z
				.string()
				.trim()
				.min(1)
				.max(64)
				.describe("A code from the authenticator app, or a recovery code"),
		}),
		z.object({
			method: z.literal("passkey"),
			response: WebAuthnModels.AuthenticationResponse.describe(
				"What startAuthentication() returned for the options of POST /auth/reset-password/second-factor/passkey/options",
			),
		}),
	]);
	export type SecondFactor = z.infer<typeof SecondFactor>;

	export const Body = z.object({
		reset_token: ResetPasswordModel.ResetToken,
		new_password: UserDataPolicies.Password,
		second_factor: SecondFactor.optional().describe(
			"Needed when the account has a second factor; without it the reset answers 202 with the account's methods",
		),
	});

	export type Body = z.infer<typeof Body>;

	/** The 202 answer: the account has a second factor, and the link alone sets no password. */
	export const SecondFactorRequired = z.object({
		second_factor: z.object({
			methods: z
				.array(AuthModel.SecondFactor.Method)
				.describe("The second factors the account can use; send one as `second_factor`"),
		}),
	});
	export type SecondFactorRequired = z.infer<typeof SecondFactorRequired>;
}

export namespace ResetPasswordModel.Reset.Passkey {
	export const OptionsBody = z.object({ reset_token: ResetPasswordModel.ResetToken });
	export type OptionsBody = z.infer<typeof OptionsBody>;
}
