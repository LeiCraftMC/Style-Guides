import {
	type AuthenticationResponseJSON,
	generateAuthenticationOptions,
	generateRegistrationOptions,
	type RegistrationResponseJSON,
	verifyAuthenticationResponse,
	verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { isoBase64URL } from "@simplewebauthn/server/helpers";
import { and, asc, count, eq, isNull } from "drizzle-orm";
import { DB } from "../../db";
import type { DrizzleDB } from "../../db/utils";
import { ConfigHandler } from "../../utils/config";
import { AppConstants } from "../../utils/constants";
import { LCrypt } from "../../utils/crypto/lcrypt";

/**
 * Passkeys (WebAuthn; docs/10 › Passkeys). A passkey signs in on its own, because the
 * authenticator checks the device's PIN or biometrics (user verification), and it is a second
 * factor after a password. Challenges live in memory for `CHALLENGE_TTL_MS`, work once, and are
 * bound to what they are for. Verifying is asynchronous, so it writes nothing: the caller records
 * a new or used passkey in its own transaction.
 */
export class Passkeys {
	static readonly CHALLENGE_TTL_MS = 5 * 60 * 1000;

	private static readonly MAX_CHALLENGES = 10_000;
	private static readonly challenges = new Map<string, { binding: string; expiresAt: number }>();

	/** Who passkeys belong to: AUTH_PASSKEY_RP_ID or APP_URL's host, and the app's origin. */
	static relyingParty() {
		const config = ConfigHandler.getConfig();
		const appURL = new URL(config?.APP_URL ?? "http://localhost");
		return {
			id: config?.AUTH_PASSKEY_RP_ID || appURL.hostname,
			name: AppConstants.APP_NAME,
			origin: appURL.origin,
		};
	}

	// --- The user's passkeys ---

	static list(userID: number, tx: DrizzleDB = DB.instance()) {
		return tx
			.select()
			.from(DB.Tables.passkeys)
			.where(eq(DB.Tables.passkeys.user_id, userID))
			.orderBy(asc(DB.Tables.passkeys.created_at))
			.all();
	}

	static count(userID: number, tx: DrizzleDB = DB.instance()): number {
		return (
			tx
				.select({ count: count() })
				.from(DB.Tables.passkeys)
				.where(eq(DB.Tables.passkeys.user_id, userID))
				.get()?.count ?? 0
		);
	}

	static removeAll(userID: number, tx: DrizzleDB = DB.instance()) {
		tx.delete(DB.Tables.passkeys).where(eq(DB.Tables.passkeys.user_id, userID)).run();
	}

	// --- Adding a passkey ---

	/** Options for `navigator.credentials.create()`; the challenge belongs to this session. */
	static async registrationOptions(user: DB.Models.User, sessionID: string) {
		const rp = this.relyingParty();
		const options = await generateRegistrationOptions({
			rpName: rp.name,
			rpID: rp.id,
			userName: user.username,
			userDisplayName: user.display_name,
			userID: isoBase64URL.toBuffer(this.userHandle(user)),
			attestationType: "none",
			// The same authenticator twice would be one passkey under two names.
			excludeCredentials: this.list(user.id).map((passkey) => ({
				id: passkey.id,
				transports: this.transportsOf(passkey),
			})),
			// A passkey: findable without a username, and only with the device's PIN or biometrics.
			authenticatorSelection: { residentKey: "required", userVerification: "required" },
		});
		this.remember(options.challenge, { purpose: "register", userID: user.id, sessionID });
		return options;
	}

	/** Check a new passkey against its challenge; what to store, or `null`. */
	static async verifyRegistration(
		response: RegistrationResponseJSON,
		binding: { userID: number; sessionID: string },
	) {
		const challenge = this.take(response.response.clientDataJSON, {
			purpose: "register",
			...binding,
		});
		if (!challenge) return null;

		const rp = this.relyingParty();
		try {
			const result = await verifyRegistrationResponse({
				response,
				expectedChallenge: challenge,
				expectedOrigin: rp.origin,
				expectedRPID: rp.id,
				requireUserVerification: true,
			});
			if (!result.verified) return null;

			const { credential, credentialBackedUp } = result.registrationInfo;
			return {
				id: credential.id,
				public_key: isoBase64URL.fromBuffer(credential.publicKey),
				counter: credential.counter,
				transports: credential.transports ? JSON.stringify(credential.transports) : null,
				backed_up: credentialBackedUp,
			};
		} catch {
			return null;
		}
	}

	// --- Signing in with a passkey ---

	/**
	 * Options for `navigator.credentials.get()`. Without `userID` any passkey may answer (signing
	 * in); with it, only that user's (a second factor, a confirmation, a password reset).
	 */
	static async authenticationOptions(binding: Passkeys.Binding, userID?: number) {
		const rp = this.relyingParty();
		const options = await generateAuthenticationOptions({
			rpID: rp.id,
			userVerification: "required",
			allowCredentials:
				userID === undefined
					? undefined
					: this.list(userID).map((passkey) => ({
							id: passkey.id,
							transports: this.transportsOf(passkey),
						})),
		});
		this.remember(options.challenge, binding);
		return options;
	}

	/**
	 * Check a passkey's answer to a challenge bound to `binding`; with `userID`, it must be that
	 * user's passkey. Record the use with `recordUse` in the transaction that acts on it.
	 */
	static async verifyAuthentication(
		response: AuthenticationResponseJSON,
		binding: Passkeys.Binding,
		userID?: number,
	): Promise<Passkeys.Verified | null> {
		const challenge = this.take(response.response.clientDataJSON, binding);
		if (!challenge) return null;

		const passkey = DB.instance()
			.select()
			.from(DB.Tables.passkeys)
			.where(eq(DB.Tables.passkeys.id, response.id))
			.get();
		if (!passkey || (userID !== undefined && passkey.user_id !== userID)) return null;

		// A passkey found without a username names its user; it has to be the passkey's.
		const userHandle = response.response.userHandle;
		if (userHandle) {
			const owner = DB.instance()
				.select({ handle: DB.Tables.users.webauthn_user_id })
				.from(DB.Tables.users)
				.where(eq(DB.Tables.users.id, passkey.user_id))
				.get();
			if (owner?.handle !== userHandle) return null;
		}

		const rp = this.relyingParty();
		try {
			const result = await verifyAuthenticationResponse({
				response,
				expectedChallenge: challenge,
				expectedOrigin: rp.origin,
				expectedRPID: rp.id,
				credential: {
					id: passkey.id,
					publicKey: isoBase64URL.toBuffer(passkey.public_key),
					counter: passkey.counter,
					transports: this.transportsOf(passkey),
				},
				requireUserVerification: true,
			});
			if (!result.verified) return null;
			return {
				passkey,
				counter: result.authenticationInfo.newCounter,
				backedUp: result.authenticationInfo.credentialBackedUp,
			};
		} catch {
			// A wrong signature, or a counter lower than before (a cloned authenticator).
			return null;
		}
	}

	/** Record a verified use, unless the passkey was removed meanwhile; returns whether it exists. */
	static recordUse(verified: Passkeys.Verified, tx: DrizzleDB = DB.instance()): boolean {
		return (
			tx
				.update(DB.Tables.passkeys)
				.set({ counter: verified.counter, backed_up: verified.backedUp, last_used_at: Date.now() })
				.where(eq(DB.Tables.passkeys.id, verified.passkey.id))
				.returning({ id: DB.Tables.passkeys.id })
				.all().length > 0
		);
	}

	// --- Internals ---

	/** The user's handle (WebAuthn `user.id`), random, created with the first passkey. */
	private static userHandle(user: DB.Models.User): string {
		if (user.webauthn_user_id) return user.webauthn_user_id;
		DB.instance()
			.update(DB.Tables.users)
			.set({ webauthn_user_id: isoBase64URL.fromBuffer(LCrypt.randomBytes(32)) })
			.where(and(eq(DB.Tables.users.id, user.id), isNull(DB.Tables.users.webauthn_user_id)))
			.run();
		// Read back: another request may have set it first.
		const stored = DB.instance()
			.select({ handle: DB.Tables.users.webauthn_user_id })
			.from(DB.Tables.users)
			.where(eq(DB.Tables.users.id, user.id))
			.get()?.handle;
		if (!stored) throw new Error("The user has no passkey handle");
		return stored;
	}

	private static transportsOf(passkey: DB.Models.Passkey): string[] | undefined {
		return passkey.transports ? (JSON.parse(passkey.transports) as string[]) : undefined;
	}

	private static bindingKey(binding: Passkeys.Binding) {
		return JSON.stringify([
			binding.purpose,
			"userID" in binding ? binding.userID : null,
			"sessionID" in binding ? binding.sessionID : null,
			"signInToken" in binding ? binding.signInToken : null,
			"resetToken" in binding ? binding.resetToken : null,
		]);
	}

	private static remember(challenge: string, binding: Passkeys.Binding) {
		if (this.challenges.size >= this.MAX_CHALLENGES) {
			const now = Date.now();
			for (const [key, entry] of this.challenges) {
				if (entry.expiresAt <= now) this.challenges.delete(key);
			}
			// Still full: drop the oldest (a Map keeps insertion order).
			for (const key of this.challenges.keys()) {
				if (this.challenges.size < this.MAX_CHALLENGES) break;
				this.challenges.delete(key);
			}
		}
		this.challenges.set(challenge, {
			binding: this.bindingKey(binding),
			expiresAt: Date.now() + this.CHALLENGE_TTL_MS,
		});
	}

	/**
	 * The challenge the client answered (from its signed client data), if it is ours, unexpired and
	 * bound to `binding`. It is used up either way.
	 */
	private static take(clientDataJSON: string, binding: Passkeys.Binding): string | null {
		let challenge: unknown;
		try {
			challenge = JSON.parse(isoBase64URL.toUTF8String(clientDataJSON)).challenge;
		} catch {
			return null;
		}
		if (typeof challenge !== "string") return null;

		const entry = this.challenges.get(challenge);
		this.challenges.delete(challenge);
		if (!entry || entry.expiresAt <= Date.now() || entry.binding !== this.bindingKey(binding)) {
			return null;
		}
		return challenge;
	}
}

export namespace Passkeys {
	/** What a challenge is for; an answer only counts for that. */
	export type Binding =
		| { purpose: "register"; userID: number; sessionID: string }
		| { purpose: "sign-in" }
		| { purpose: "second-factor"; signInToken: string }
		| { purpose: "confirm"; sessionID: string }
		/** `resetToken`: the reset link's token, hashed as stored. */
		| { purpose: "password-reset"; resetToken: string };

	export interface Verified {
		passkey: DB.Models.Passkey;
		counter: number;
		backedUp: boolean;
	}
}
