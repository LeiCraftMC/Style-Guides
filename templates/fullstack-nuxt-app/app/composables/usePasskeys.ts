/**
 * usePasskeys — the browser's half of passkeys (docs/10 › Passkeys). Each step asks the API for
 * options, lets the browser ask the authenticator (`@simplewebauthn/browser`), and sends the answer
 * back: signing in (also through the browser's autofill), the second sign-in step, confirming a
 * sensitive action, and adding a passkey. A step ends `done` with the API's data, `cancelled` when
 * the user closed the prompt, or `failed` with a message, and the API's status code when the API
 * refused it. A password reset's second factor ends with the passkey's answer, which the reset page
 * sends itself.
 */
import {
	browserSupportsWebAuthn,
	browserSupportsWebAuthnAutofill,
	type PublicKeyCredentialCreationOptionsJSON,
	type PublicKeyCredentialRequestOptionsJSON,
	startAuthentication,
	startRegistration,
	WebAuthnAbortService,
} from "@simplewebauthn/browser";

/** How long the autofill waits with one set of options: the API takes their answer for 5 minutes. */
const AUTOFILL_RENEWAL_MS = 4 * 60_000;

/** `code` of a failed step: the API's status code, missing when the browser's part failed. */
export type PasskeyOutcome<T> =
	| { status: "done"; data: T }
	| { status: "cancelled" }
	| { status: "failed"; message: string; code?: number };

const cancelled = { status: "cancelled" } as const;
const failed = (message: string, code?: number) => ({ status: "failed", message, code }) as const;
const done = <T>(data: T) => ({ status: "done", data }) as const;

function browserFailure(error: unknown) {
	// The user closed the prompt, or a newer prompt replaced this one.
	if (error instanceof Error && (error.name === "NotAllowedError" || error.name === "AbortError")) {
		return cancelled;
	}
	return failed(error instanceof Error ? error.message : "The passkey didn't work");
}

/**
 * The authenticator's answer to `options` (the API's JSON), with the fields the API checks. With
 * the autofill, a convenience, a prompt that can't start counts as cancelled: the button works.
 */
async function assertion(options: unknown, useBrowserAutofill = false) {
	try {
		const answer = await startAuthentication({
			optionsJSON: options as PublicKeyCredentialRequestOptionsJSON,
			useBrowserAutofill,
		});
		const { clientDataJSON, authenticatorData, signature, userHandle } = answer.response;
		return {
			response: {
				id: answer.id,
				rawId: answer.rawId,
				type: answer.type,
				response: { clientDataJSON, authenticatorData, signature, userHandle },
				authenticatorAttachment: answer.authenticatorAttachment,
			},
		};
	} catch (error) {
		return { outcome: useBrowserAutofill ? cancelled : browserFailure(error) };
	}
}

/** The new passkey for `options` (the API's JSON), with the fields the API checks. */
async function registration(options: unknown) {
	try {
		const answer = await startRegistration({
			optionsJSON: options as PublicKeyCredentialCreationOptionsJSON,
		});
		const { clientDataJSON, attestationObject, transports } = answer.response;
		return {
			response: {
				id: answer.id,
				rawId: answer.rawId,
				type: answer.type,
				response: { clientDataJSON, attestationObject, transports },
				authenticatorAttachment: answer.authenticatorAttachment,
			},
		};
	} catch (error) {
		return { outcome: browserFailure(error) };
	}
}

/** Sends the authenticator's answer to a sign-in with a passkey alone. */
async function sendSignIn(
	response: NonNullable<Awaited<ReturnType<typeof assertion>>["response"]>,
) {
	const result = await useAPI((api) => api.postAuthPasskey({ body: { response } }), true);
	return result.success ? done(result.data) : failed(result.message, result.code);
}

export function usePasskeys() {
	let left = false;

	return {
		/** Whether this browser can use passkeys at all (false while rendering on the server). */
		isSupported: () => import.meta.client && browserSupportsWebAuthn(),

		/** Whether the browser offers passkeys in a field with `autocomplete="username webauthn"`. */
		isAutofillSupported: () =>
			import.meta.client ? browserSupportsWebAuthnAutofill() : Promise.resolve(false),

		/** Leaving the page: close a pending prompt, such as the autofill's, which ends for good. */
		cancel: () => {
			left = true;
			WebAuthnAbortService.cancelCeremony();
		},

		/** Sign in with a passkey alone. */
		async signIn() {
			const options = await useAPI((api) => api.postAuthPasskeyOptions({}), true);
			if (!options.success) return failed(options.message, options.code);
			const answer = await assertion(options.data);
			return answer.outcome ?? sendSignIn(answer.response);
		},

		/**
		 * The same through the browser's autofill: waits, however long, until the user picks a passkey
		 * in the username field. `cancelled` when another prompt replaced it, on leaving the page, and
		 * when it can't start: the button works.
		 */
		async signInByAutofill() {
			while (!left) {
				const options = await useAPI((api) => api.postAuthPasskeyOptions({}), true);
				if (!options.success || left) break;

				let expired = false;
				const renewal = setTimeout(() => {
					expired = true;
					WebAuthnAbortService.cancelCeremony();
				}, AUTOFILL_RENEWAL_MS);
				const answer = await assertion(options.data, true);
				clearTimeout(renewal);

				if (answer.response) return sendSignIn(answer.response);
				if (!expired) break;
			}
			return cancelled;
		},

		/** The second step of a sign-in that answered 202. */
		async secondFactor(token: string) {
			const options = await useAPI(
				(api) => api.postAuthLoginSecondFactorPasskeyOptions({ body: { token } }),
				true,
			);
			if (!options.success) return failed(options.message, options.code);
			const answer = await assertion(options.data);
			if (answer.outcome) return answer.outcome;

			const result = await useAPI(
				(api) => api.postAuthLoginSecondFactorPasskey({ body: { token, response: answer.response } }),
				true,
			);
			return result.success ? done(result.data) : failed(result.message, result.code);
		},

		/**
		 * The second factor of a password reset that answered 202: the passkey's answer, for the
		 * reset's `second_factor`.
		 */
		async passwordReset(resetToken: string) {
			const options = await useAPI(
				(api) =>
					api.postAuthResetPasswordSecondFactorPasskeyOptions({ body: { reset_token: resetToken } }),
				true,
			);
			if (!options.success) return failed(options.message, options.code);
			const answer = await assertion(options.data);
			if (answer.outcome) return answer.outcome;
			return done(answer.response);
		},

		/** Confirm a sensitive action ("sudo mode"). */
		async confirm() {
			const options = await useAPI((api) => api.postAccount2FaConfirmPasskeyOptions({}));
			if (!options.success) return failed(options.message, options.code);
			const answer = await assertion(options.data);
			if (answer.outcome) return answer.outcome;

			const result = await useAPI((api) =>
				api.postAccount2FaConfirmPasskey({ body: { response: answer.response } }),
			);
			return result.success ? done(result.data) : failed(result.message, result.code);
		},

		/** Add a passkey; needs the current password, unless the account has none. */
		async add(currentPassword: string | undefined, name: string) {
			const options = await useAPI((api) =>
				api.postAccountPasskeysOptions({ body: { current_password: currentPassword } }),
			);
			if (!options.success) return failed(options.message, options.code);
			const answer = await registration(options.data);
			if (answer.outcome) return answer.outcome;

			const result = await useAPI((api) =>
				api.postAccountPasskeys({ body: { response: answer.response, name } }),
			);
			return result.success ? done(result.data) : failed(result.message, result.code);
		},
	};
}
