import { createCipheriv, createDecipheriv, hkdfSync } from "node:crypto";
import { and, count, eq, isNull } from "drizzle-orm";
import { Secret, TOTP } from "otpauth";
import { DB } from "../../db";
import type { DrizzleDB } from "../../db/utils";
import { ConfigHandler } from "../../utils/config";
import { AppConstants } from "../../utils/constants";
import { LCrypt } from "../../utils/crypto/lcrypt";
import { Logger } from "../../utils/logger";
import { Passkeys } from "./passkeys";

const MINUTE_MS = 60 * 1000;

/**
 * Second factors (docs/10 › Two-factor authentication): codes from an authenticator app (TOTP),
 * passkeys (`Passkeys`) and one-time recovery codes. A user with a second factor signs in in two
 * steps: the password gives a pending sign-in, the second factor turns it into a session.
 * Sensitive actions need the second factor confirmed within `CONFIRMATION_TTL_MS` ("sudo mode").
 */
export class TwoFactor {
	/** Recovery codes a user gets; new ones replace all old ones. */
	static readonly RECOVERY_CODE_COUNT = 10;
	/** How long a sign-in waits for its second factor after the password. */
	static readonly SIGN_IN_TTL_MS = 5 * MINUTE_MS;
	/** Wrong second factors per sign-in before it has to start over. */
	static readonly SIGN_IN_MAX_ATTEMPTS = 5;
	/** How long a proven second factor counts for sensitive actions. */
	static readonly CONFIRMATION_TTL_MS = 10 * MINUTE_MS;

	static readonly CONFIRMATION_REQUIRED_MESSAGE = "Confirm it's you with your second factor first";

	// Sign-ins between the password and the second factor, by the SHA3-256 of their token. In
	// memory: a restart only asks for the password again.
	private static readonly pendingSignIns = new Map<string, TwoFactor.PendingSignIn>();
	private static readonly MAX_PENDING_SIGN_INS = 10_000;

	/** Whether TOTP can be used: AUTH_SECRET_KEY encrypts the secrets. */
	static isTotpAvailable(): boolean {
		return Boolean(ConfigHandler.getConfig()?.AUTH_SECRET_KEY);
	}

	/** Log once at startup when a setting can't take effect. */
	static logStatus() {
		const config = ConfigHandler.getConfig();
		if (config && config.AUTH_REQUIRE_2FA !== "none" && !config.AUTH_SECRET_KEY) {
			Logger.info(
				`AUTH_REQUIRE_2FA=${config.AUTH_REQUIRE_2FA} without AUTH_SECRET_KEY: TOTP is off, so the second factor has to be a passkey.`,
			);
		}
	}

	// --- What a user has ---

	/** How many second factors the user has, counting those that can't be checked right now. */
	static factorCount(userID: number, tx: DrizzleDB = DB.instance()): number {
		return (this.hasTotp(userID, tx) ? 1 : 0) + Passkeys.count(userID, tx);
	}

	/** Whether the user has a confirmed authenticator app. */
	static hasTotp(userID: number, tx: DrizzleDB = DB.instance()): boolean {
		return this.confirmedTotp(userID, tx) !== undefined;
	}

	/** Whether the user has a second factor, even one that can't be checked right now. */
	static isEnabled(userID: number, tx: DrizzleDB = DB.instance()): boolean {
		return this.factorCount(userID, tx) > 0;
	}

	/** The ways the user can prove a second factor now. */
	static methods(userID: number, tx: DrizzleDB = DB.instance()): TwoFactor.Method[] {
		const methods: TwoFactor.Method[] = [];
		const totp = this.confirmedTotp(userID, tx);
		if (totp && this.decryptSecret(userID, totp.secret) !== null) methods.push("totp");
		if (Passkeys.count(userID, tx) > 0) methods.push("passkey");
		if (this.recoveryCodesLeft(userID, tx) > 0) methods.push("recovery_code");
		return methods;
	}

	/** Whether `code` proves the user's second factor by `method`; a code works once. */
	static check(
		userID: number,
		method: TwoFactor.CodeMethod,
		code: string,
		tx: DrizzleDB = DB.instance(),
	): boolean {
		switch (method) {
			case "totp":
				return this.checkTotp(userID, code, tx);
			case "recovery_code":
				return this.useRecoveryCode(userID, code, tx);
		}
	}

	/** Remove all of the user's second factors (an admin's reset). */
	static removeAll(userID: number, tx: DrizzleDB = DB.instance()) {
		tx
			.delete(DB.Tables.totpAuthenticators)
			.where(eq(DB.Tables.totpAuthenticators.user_id, userID))
			.run();
		Passkeys.removeAll(userID, tx);
		tx.delete(DB.Tables.recoveryCodes).where(eq(DB.Tables.recoveryCodes.user_id, userID)).run();
	}

	// --- TOTP ---

	/** A new random TOTP secret, base32 as authenticator apps take it. */
	static createTotpSecret(): string {
		return new Secret({ size: 20 }).base32;
	}

	/** The `otpauth://` URI an authenticator app scans as a QR code. */
	static totpURI(secret: string, username: string): string {
		return this.totp(secret, username).toString();
	}

	/**
	 * Confirm the user's TOTP being set up with its first code. Returns whether `code` was right;
	 * only then is TOTP on.
	 */
	static confirmTotp(userID: number, code: string, tx: DrizzleDB = DB.instance()): boolean {
		const row = this.totpRow(userID, tx);
		if (!row || row.confirmed_at !== null) return false;
		return this.acceptTotpCode(row, code, tx, { confirm: true });
	}

	private static checkTotp(userID: number, code: string, tx: DrizzleDB): boolean {
		const row = this.confirmedTotp(userID, tx);
		return row !== undefined && this.acceptTotpCode(row, code, tx, { confirm: false });
	}

	/**
	 * Whether `code` is the code of now or of the step before or after (clock drift), and newer
	 * than the last code used; then it is recorded as used.
	 */
	private static acceptTotpCode(
		row: DB.Models.TotpAuthenticator,
		code: string,
		tx: DrizzleDB,
		{ confirm }: { confirm: boolean },
	): boolean {
		const secret = this.decryptSecret(row.user_id, row.secret);
		if (secret === null) return false;

		const totp = this.totp(secret);
		const now = Date.now();
		const delta = totp.validate({
			token: code.replace(/\s/g, ""),
			timestamp: now,
			window: 1,
			afterCounter: row.last_used_step,
		});
		if (delta === null) return false;

		tx
			.update(DB.Tables.totpAuthenticators)
			.set({
				last_used_step: totp.counter({ timestamp: now }) + delta,
				...(confirm ? { confirmed_at: now } : {}),
			})
			.where(eq(DB.Tables.totpAuthenticators.user_id, row.user_id))
			.run();
		return true;
	}

	private static totp(secret: string, label = "") {
		// What authenticator apps expect: SHA-1, 6 digits, 30 seconds.
		return new TOTP({
			issuer: AppConstants.APP_NAME,
			label,
			algorithm: "SHA1",
			digits: 6,
			period: 30,
			secret: Secret.fromBase32(secret),
		});
	}

	private static totpRow(userID: number, tx: DrizzleDB) {
		return tx
			.select()
			.from(DB.Tables.totpAuthenticators)
			.where(eq(DB.Tables.totpAuthenticators.user_id, userID))
			.get();
	}

	private static confirmedTotp(userID: number, tx: DrizzleDB) {
		const row = this.totpRow(userID, tx);
		return row?.confirmed_at != null ? row : undefined;
	}

	// --- Encryption of TOTP secrets ---

	private static encryptionKey(): Buffer | null {
		const secret = ConfigHandler.getConfig()?.AUTH_SECRET_KEY;
		return secret ? Buffer.from(hkdfSync("sha256", secret, "", "totp-secret-v1", 32)) : null;
	}

	/** AES-256-GCM, bound to the user: `v1.<iv>.<ciphertext>.<tag>` in base64url. */
	static encryptSecret(userID: number, secret: string): string {
		const key = this.encryptionKey();
		if (!key) throw new Error("AUTH_SECRET_KEY is not set");

		const iv = LCrypt.randomBytes(12);
		const cipher = createCipheriv("aes-256-gcm", key, iv);
		cipher.setAAD(Buffer.from(`totp:${userID}`));
		const ciphertext = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
		return ["v1", iv, ciphertext, cipher.getAuthTag()]
			.map((part) => (typeof part === "string" ? part : part.toString("base64url")))
			.join(".");
	}

	/** The secret, or `null` without AUTH_SECRET_KEY or when it changed since. */
	static decryptSecret(userID: number, stored: string): string | null {
		const key = this.encryptionKey();
		const [version, iv, ciphertext, tag] = stored.split(".");
		if (!key || version !== "v1" || !iv || !ciphertext || !tag) return null;

		try {
			const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
			decipher.setAAD(Buffer.from(`totp:${userID}`));
			decipher.setAuthTag(Buffer.from(tag, "base64url"));
			return Buffer.concat([
				decipher.update(Buffer.from(ciphertext, "base64url")),
				decipher.final(),
			]).toString("utf8");
		} catch {
			Logger.error(
				`The TOTP secret of user ${userID} can't be decrypted: did AUTH_SECRET_KEY change?`,
			);
			return null;
		}
	}

	// --- Recovery codes ---

	/** New recovery codes, replacing the old ones. Shown once; only their hashes are kept. */
	static createRecoveryCodes(userID: number, tx: DrizzleDB = DB.instance()): string[] {
		tx.delete(DB.Tables.recoveryCodes).where(eq(DB.Tables.recoveryCodes.user_id, userID)).run();

		// 10 random bytes: 16 base32 characters, 80 bits; as xxxx-xxxx-xxxx-xxxx.
		const codes = Array.from({ length: this.RECOVERY_CODE_COUNT }, () =>
			(new Secret({ size: 10 }).base32.toLowerCase().match(/.{4}/g) ?? []).join("-"),
		);
		tx
			.insert(DB.Tables.recoveryCodes)
			.values(codes.map((code) => ({ user_id: userID, code_hash: this.hashRecoveryCode(code) })))
			.run();
		return codes;
	}

	static recoveryCodesLeft(userID: number, tx: DrizzleDB = DB.instance()): number {
		return (
			tx
				.select({ count: count() })
				.from(DB.Tables.recoveryCodes)
				.where(
					and(eq(DB.Tables.recoveryCodes.user_id, userID), isNull(DB.Tables.recoveryCodes.used_at)),
				)
				.get()?.count ?? 0
		);
	}

	/** Remove the recovery codes once the user has no second factor left. */
	static removeRecoveryCodesIfUnused(userID: number, tx: DrizzleDB = DB.instance()) {
		if (this.isEnabled(userID, tx)) return;
		tx.delete(DB.Tables.recoveryCodes).where(eq(DB.Tables.recoveryCodes.user_id, userID)).run();
	}

	private static useRecoveryCode(userID: number, code: string, tx: DrizzleDB): boolean {
		return (
			tx
				.update(DB.Tables.recoveryCodes)
				.set({ used_at: Date.now() })
				.where(
					and(
						eq(DB.Tables.recoveryCodes.user_id, userID),
						eq(DB.Tables.recoveryCodes.code_hash, this.hashRecoveryCode(code)),
						isNull(DB.Tables.recoveryCodes.used_at),
					),
				)
				.returning({ id: DB.Tables.recoveryCodes.id })
				.all().length > 0
		);
	}

	private static hashRecoveryCode(code: string) {
		// Case and dashes don't matter when typed in.
		return LCrypt.sha256(code.toLowerCase().replace(/[^a-z0-9]/g, "")).toHex();
	}

	// --- Pending sign-ins ---

	/** Start a sign-in that waits for the second factor; the token goes to the client. */
	static startSignIn(
		entry: Pick<TwoFactor.PendingSignIn, "userID" | "passwordHash" | "provider" | "complete">,
	) {
		this.prunePendingSignIns();
		const token = LCrypt.randomBytes(32).toString("hex");
		const expiresAt = Date.now() + this.SIGN_IN_TTL_MS;
		this.pendingSignIns.set(this.hashToken(token), { ...entry, expiresAt, attempts: 0 });
		return { token, expiresAt };
	}

	/** The pending sign-in of `token`, unless it expired or used up its attempts. */
	static findSignIn(token: string): TwoFactor.PendingSignIn | null {
		const key = this.hashToken(token);
		const entry = this.pendingSignIns.get(key);
		if (!entry || entry.expiresAt <= Date.now()) {
			this.pendingSignIns.delete(key);
			return null;
		}
		return entry;
	}

	/** Count a wrong second factor; after the last attempt the sign-in has to start over. */
	static failSignIn(token: string) {
		const key = this.hashToken(token);
		const entry = this.pendingSignIns.get(key);
		if (!entry) return;
		entry.attempts++;
		if (entry.attempts >= this.SIGN_IN_MAX_ATTEMPTS) this.pendingSignIns.delete(key);
	}

	static finishSignIn(token: string) {
		this.pendingSignIns.delete(this.hashToken(token));
	}

	private static prunePendingSignIns() {
		if (this.pendingSignIns.size < this.MAX_PENDING_SIGN_INS) return;
		const now = Date.now();
		for (const [key, entry] of this.pendingSignIns) {
			if (entry.expiresAt <= now) this.pendingSignIns.delete(key);
		}
		// Still full: drop the oldest (a Map keeps insertion order).
		for (const key of this.pendingSignIns.keys()) {
			if (this.pendingSignIns.size < this.MAX_PENDING_SIGN_INS) break;
			this.pendingSignIns.delete(key);
		}
	}

	private static hashToken(token: string) {
		return LCrypt.sha256(token).toHex();
	}

	// --- Sensitive actions ("sudo mode") ---

	/** Whether the session may do a sensitive action: its second factor is recent, or there is none. */
	static isConfirmed(
		session: Pick<DB.Models.Session, "user_id" | "second_factor_at">,
		tx: DrizzleDB = DB.instance(),
	): boolean {
		if (!this.isEnabled(session.user_id, tx)) return true;
		return this.confirmedUntil(session) > Date.now();
	}

	/** Until when the session counts as confirmed; 0 if it never proved a second factor. */
	static confirmedUntil(session: Pick<DB.Models.Session, "second_factor_at">): number {
		return session.second_factor_at === null
			? 0
			: session.second_factor_at + this.CONFIRMATION_TTL_MS;
	}

	/** Record that the session just proved a second factor. */
	static markConfirmed(sessionID: string, tx: DrizzleDB = DB.instance(), now = Date.now()) {
		tx
			.update(DB.Tables.sessions)
			.set({ second_factor_at: now })
			.where(eq(DB.Tables.sessions.id, sessionID))
			.run();
		return now;
	}
}

export namespace TwoFactor {
	/** The second factors that are a typed code. */
	export const CODE_METHODS = ["totp", "recovery_code"] as const;
	export type CodeMethod = (typeof CODE_METHODS)[number];
	export type Method = CodeMethod | "passkey";

	export interface PendingSignIn {
		userID: number;
		// The hash the password was checked against: a password changed meanwhile ends the sign-in.
		passwordHash: string;
		// The OIDC provider the user signed in with, instead of the password.
		provider?: string;
		/**
		 * Runs in the transaction that finishes the sign-in, once the second factor is proven and
		 * before the session is created: changes the sign-in must not make before that, such as a
		 * provider's role and profile. Returns the user as it is then.
		 */
		complete?: (tx: DrizzleDB, user: DB.Models.User) => DB.Models.User;
		expiresAt: number;
		attempts: number;
	}
}
