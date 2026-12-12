import z from "zod";

/**
 * WebAuthn options and answers as JSON, the shape `@simplewebauthn/browser` takes and returns.
 * `@simplewebauthn/server` checks them in full; the options are described loosely.
 */
export namespace WebAuthnModels {
	const Base64URL = z.string().max(16_384);

	export const CreationOptions = z
		.looseObject({ challenge: z.string() })
		.describe(
			"Options for navigator.credentials.create(), as JSON: pass them to startRegistration()",
		);
	export type CreationOptions = z.infer<typeof CreationOptions>;

	export const RequestOptions = z
		.looseObject({ challenge: z.string() })
		.describe("Options for navigator.credentials.get(), as JSON: pass them to startAuthentication()");
	export type RequestOptions = z.infer<typeof RequestOptions>;

	// The answers list what @simplewebauthn/server reads; anything else a browser adds (extension
	// results, for one) is dropped.
	export const RegistrationResponse = z
		.object({
			id: Base64URL,
			rawId: Base64URL,
			type: z.literal("public-key"),
			response: z.object({
				clientDataJSON: Base64URL,
				attestationObject: Base64URL,
				transports: z.array(z.string().max(32)).max(16).optional(),
			}),
			authenticatorAttachment: z.string().max(32).optional(),
		})
		.describe("What startRegistration() returns");
	export type RegistrationResponse = z.infer<typeof RegistrationResponse>;

	export const AuthenticationResponse = z
		.object({
			id: Base64URL,
			rawId: Base64URL,
			type: z.literal("public-key"),
			response: z.object({
				clientDataJSON: Base64URL,
				authenticatorData: Base64URL,
				signature: Base64URL,
				userHandle: Base64URL.optional(),
			}),
			authenticatorAttachment: z.string().max(32).optional(),
		})
		.describe("What startAuthentication() returns");
	export type AuthenticationResponse = z.infer<typeof AuthenticationResponse>;
}
