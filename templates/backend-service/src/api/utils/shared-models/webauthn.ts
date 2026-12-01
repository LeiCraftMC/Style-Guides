import { z } from "zod";

// Zod mirrors of the WebAuthn JSON shapes that `@simplewebauthn/server` produces and
// `@simplewebauthn/browser` consumes. They exist for validation and the OpenAPI spec; the library
// does the real checks. The options are loose (the server builds them); the browser responses list
// every field the library reads (unknown ones are stripped, not rejected), so the generated
// client types match `@simplewebauthn/browser`'s.

const CredentialDescriptor = z
	.object({
		id: z.string(),
		type: z.literal("public-key"),
		transports: z.array(z.string()).optional(),
	})
	.loose();

const Extensions = z.record(z.string(), z.unknown());

export namespace WebAuthnModels {
	export const CreationOptions = z
		.object({
			rp: z.object({ id: z.string().optional(), name: z.string() }).loose(),
			user: z.object({ id: z.string(), name: z.string(), displayName: z.string() }).loose(),
			challenge: z.string(),
			pubKeyCredParams: z.array(z.object({ alg: z.number(), type: z.literal("public-key") })),
			timeout: z.number().optional(),
			excludeCredentials: z.array(CredentialDescriptor).optional(),
			authenticatorSelection: z
				.object({
					authenticatorAttachment: z.enum(["cross-platform", "platform"]).optional(),
					requireResidentKey: z.boolean().optional(),
					residentKey: z.enum(["discouraged", "preferred", "required"]).optional(),
					userVerification: z.enum(["discouraged", "preferred", "required"]).optional(),
				})
				.loose()
				.optional(),
			hints: z.array(z.string()).optional(),
			attestation: z.enum(["direct", "enterprise", "indirect", "none"]).optional(),
			extensions: Extensions.optional(),
		})
		.loose();
	export type CreationOptions = z.infer<typeof CreationOptions>;

	export const RequestOptions = z
		.object({
			challenge: z.string(),
			timeout: z.number().optional(),
			rpId: z.string().optional(),
			allowCredentials: z.array(CredentialDescriptor).optional(),
			userVerification: z.enum(["discouraged", "preferred", "required"]).optional(),
			hints: z.array(z.string()).optional(),
			extensions: Extensions.optional(),
		})
		.loose();
	export type RequestOptions = z.infer<typeof RequestOptions>;

	/** Result of `startRegistration()` / `navigator.credentials.create()`. */
	export const RegistrationResponse = z.object({
		id: z.string().min(1).max(1024),
		rawId: z.string().min(1).max(1024),
		type: z.literal("public-key"),
		response: z.object({
			clientDataJSON: z.string(),
			attestationObject: z.string(),
			authenticatorData: z.string().optional(),
			transports: z.array(z.string()).optional(),
			publicKeyAlgorithm: z.number().optional(),
			publicKey: z.string().optional(),
		}),
		authenticatorAttachment: z.enum(["cross-platform", "platform"]).optional(),
		// never read by the library; `unknown` keeps the browser type assignable
		clientExtensionResults: z.unknown(),
	});
	export type RegistrationResponse = z.infer<typeof RegistrationResponse>;

	/** Result of `startAuthentication()` / `navigator.credentials.get()`. */
	export const AuthenticationResponse = z.object({
		id: z.string().min(1).max(1024),
		rawId: z.string().min(1).max(1024),
		type: z.literal("public-key"),
		response: z.object({
			clientDataJSON: z.string(),
			authenticatorData: z.string(),
			signature: z.string(),
			userHandle: z.string().optional(),
		}),
		authenticatorAttachment: z.enum(["cross-platform", "platform"]).optional(),
		// never read by the library; `unknown` keeps the browser type assignable
		clientExtensionResults: z.unknown(),
	});
	export type AuthenticationResponse = z.infer<typeof AuthenticationResponse>;
}
