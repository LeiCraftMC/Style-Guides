import {
	type AuthenticationResponseJSON,
	generateAuthenticationOptions,
	generateRegistrationOptions,
	type PublicKeyCredentialCreationOptionsJSON,
	type PublicKeyCredentialRequestOptionsJSON,
	type RegistrationResponseJSON,
	verifyAuthenticationResponse,
	verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { and, eq } from "drizzle-orm";
import { DB } from "../../db";
import type { DrizzleDB } from "../../db/utils";
import { ConfigHandler } from "../../utils/config";
import { AppConstants } from "../../utils/constants";
import { Logger } from "../../utils/logger";

// Passkeys (WebAuthn) as a second way to sign in, next to username + password. A passkey login
// ends in the same opaque session token as a password login — nothing else in the auth model
// changes. The relying party is derived from APP_URL: its hostname is the RP ID, its origin the
// only accepted origin. See docs/10-auth.md#passkeys.

type ChallengeEntry = {
	kind: "registration" | "authentication";
	// registration challenges are bound to the user who asked for them
	userID: number | null;
	expiresAt: number;
};

/**
 * One-time WebAuthn challenges in process memory, keyed by the challenge itself — the browser
 * signs it into `clientDataJSON`, so the client never has to send a separate challenge id.
 * `consume` deletes on first use, so a signed response can't be replayed.
 */
export class PasskeyChallengeStore {
	static readonly TTL_MS = 5 * 60 * 1000;
	// Login options are unauthenticated; cap the map so a flood can't grow it without bound.
	static readonly MAX_ENTRIES = 10_000;

	private static readonly entries = new Map<string, ChallengeEntry>();

	static add(challenge: string, kind: ChallengeEntry["kind"], userID: number | null) {
		this.entries.set(challenge, { kind, userID, expiresAt: Date.now() + this.TTL_MS });
		if (this.entries.size > this.MAX_ENTRIES) {
			const oldest = this.entries.keys().next().value;
			if (oldest !== undefined) this.entries.delete(oldest);
		}
	}

	/** True once for a known, unexpired challenge of this kind (and user); always removes it. */
	static consume(challenge: string, kind: ChallengeEntry["kind"], userID: number | null) {
		const entry = this.entries.get(challenge);
		this.entries.delete(challenge);
		return !!entry && entry.expiresAt > Date.now() && entry.kind === kind && entry.userID === userID;
	}

	static purgeExpired(now = Date.now()) {
		for (const [challenge, entry] of this.entries) {
			if (entry.expiresAt <= now) this.entries.delete(challenge);
		}
	}

	static clear() {
		this.entries.clear();
	}
}

// Periodic cleanup of unused challenges; `unref` so it never keeps the process alive.
setInterval(() => PasskeyChallengeStore.purgeExpired(), PasskeyChallengeStore.TTL_MS).unref();

export class PasskeyHandler {
	/** RP ID (hostname) and expected origin, both from APP_URL. */
	static getRelyingParty() {
		const appURL = ConfigHandler.getConfig()?.APP_URL;
		if (!appURL) {
			throw new Error("APP_URL is not configured; passkeys need it as the relying party");
		}
		const url = new URL(appURL);
		return { id: url.hostname, origin: url.origin, name: AppConstants.APP_NAME };
	}

	static async getPasskeysForUser(userID: number, tx: DrizzleDB = DB.instance()) {
		return await tx
			.select()
			.from(DB.Tables.passkeys)
			.where(eq(DB.Tables.passkeys.user_id, userID))
			.all();
	}

	static async getPasskeyForUser(passkeyID: string, userID: number, tx: DrizzleDB = DB.instance()) {
		return (
			(await tx
				.select()
				.from(DB.Tables.passkeys)
				.where(and(eq(DB.Tables.passkeys.id, passkeyID), eq(DB.Tables.passkeys.user_id, userID)))
				.get()) ?? null
		);
	}

	static async renamePasskey(passkeyID: string, name: string, tx: DrizzleDB = DB.instance()) {
		await tx.update(DB.Tables.passkeys).set({ name }).where(eq(DB.Tables.passkeys.id, passkeyID));
	}

	static async deletePasskey(passkeyID: string, tx: DrizzleDB = DB.instance()) {
		await tx.delete(DB.Tables.passkeys).where(eq(DB.Tables.passkeys.id, passkeyID));
	}

	static async deleteAllPasskeysForUser(userID: number, tx: DrizzleDB = DB.instance()) {
		await tx.delete(DB.Tables.passkeys).where(eq(DB.Tables.passkeys.user_id, userID));
	}

	/** Options for `navigator.credentials.create()`; the user's existing passkeys are excluded. */
	static async generateRegistrationOptions(
		user: Pick<DB.Models.User, "id" | "username" | "display_name">,
	): Promise<PublicKeyCredentialCreationOptionsJSON> {
		const rp = this.getRelyingParty();
		const existing = await this.getPasskeysForUser(user.id);

		const options = await generateRegistrationOptions({
			rpName: rp.name,
			rpID: rp.id,
			userName: user.username,
			userDisplayName: user.display_name,
			attestationType: "none",
			excludeCredentials: existing.map((passkey) => ({
				id: passkey.id,
				transports: passkey.transports ?? undefined,
			})),
			authenticatorSelection: {
				// discoverable, so the login page can offer passkeys without asking for a username
				residentKey: "required",
				userVerification: "required",
			},
		});

		PasskeyChallengeStore.add(options.challenge, "registration", user.id);
		return options;
	}

	/** Verify a `navigator.credentials.create()` result and store the passkey; null if invalid. */
	static async verifyRegistration(
		userID: number,
		name: string,
		response: RegistrationResponseJSON,
		tx: DrizzleDB = DB.instance(),
	) {
		const rp = this.getRelyingParty();

		let verification: Awaited<ReturnType<typeof verifyRegistrationResponse>>;
		try {
			verification = await verifyRegistrationResponse({
				response,
				expectedChallenge: (challenge) =>
					PasskeyChallengeStore.consume(challenge, "registration", userID),
				expectedOrigin: rp.origin,
				expectedRPID: rp.id,
				requireUserVerification: true,
			});
		} catch (error: any) {
			Logger.debug("Passkey registration rejected:", error?.message ?? error);
			return null;
		}

		if (!verification.verified) return null;

		const info = verification.registrationInfo;

		return await tx
			.insert(DB.Tables.passkeys)
			.values({
				id: info.credential.id,
				user_id: userID,
				name,
				public_key: Buffer.from(info.credential.publicKey).toString("base64url"),
				counter: info.credential.counter,
				transports: info.credential.transports ?? null,
				device_type: info.credentialDeviceType,
				backed_up: info.credentialBackedUp,
			})
			.returning()
			.get();
	}

	/** Options for `navigator.credentials.get()`. Empty `allowCredentials`: any discoverable passkey. */
	static async generateAuthenticationOptions(): Promise<PublicKeyCredentialRequestOptionsJSON> {
		const rp = this.getRelyingParty();

		const options = await generateAuthenticationOptions({
			rpID: rp.id,
			userVerification: "required",
		});

		PasskeyChallengeStore.add(options.challenge, "authentication", null);
		return options;
	}

	/**
	 * Verify a `navigator.credentials.get()` result. Returns the passkey (with the updated counter)
	 * or null for an unknown passkey, a wrong signature, a reused or expired challenge, or a
	 * counter that went backwards (a cloned authenticator).
	 */
	static async verifyAuthentication(
		response: AuthenticationResponseJSON,
		tx: DrizzleDB = DB.instance(),
	) {
		const rp = this.getRelyingParty();

		const passkey = await tx
			.select()
			.from(DB.Tables.passkeys)
			.where(eq(DB.Tables.passkeys.id, response.id))
			.get();
		if (!passkey) return null;

		let verification: Awaited<ReturnType<typeof verifyAuthenticationResponse>>;
		try {
			verification = await verifyAuthenticationResponse({
				response,
				expectedChallenge: (challenge) =>
					PasskeyChallengeStore.consume(challenge, "authentication", null),
				expectedOrigin: rp.origin,
				expectedRPID: rp.id,
				credential: {
					id: passkey.id,
					publicKey: new Uint8Array(Buffer.from(passkey.public_key, "base64url")),
					counter: passkey.counter,
					transports: passkey.transports ?? undefined,
				},
				requireUserVerification: true,
			});
		} catch (error: any) {
			Logger.debug("Passkey login rejected:", error?.message ?? error);
			return null;
		}

		if (!verification.verified) return null;

		const info = verification.authenticationInfo;

		return await tx
			.update(DB.Tables.passkeys)
			.set({
				counter: info.newCounter,
				backed_up: info.credentialBackedUp,
				last_used_at: Date.now(),
			})
			.where(eq(DB.Tables.passkeys.id, passkey.id))
			.returning()
			.get();
	}
}
