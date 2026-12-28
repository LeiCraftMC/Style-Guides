import { timingSafeEqual as crypto_timingSafeEqual } from "crypto";
import { and, eq, isNull, ne } from "drizzle-orm";
import type { Context } from "hono";
import { DB } from "../../db";
import type { DrizzleDB } from "../../db/utils";
import { ConfigHandler } from "../../utils/config";
import { AppConstants } from "../../utils/constants";
import { LCrypt } from "../../utils/crypto/lcrypt";
import { getCoarseAddress } from "./clientIP";
import type { UserAccountSettings } from "./shared-models/accountData";

// Opaque bearer-token auth. Token shape: `<prefix><id>:<base>`
//   prefix — SESSION_TOKEN_PREFIX or API_KEY_PREFIX (carries the kind)
//   id     — 32 random bytes hex; indexes the DB row
//   base   — 32 random bytes hex; stored ONLY as its SHA3-256 hash (digestTokenBase)
// The full token is handed to the client once at creation; the server re-resolves
// it against the DB on every request (no JWT, no signed claims).
//
// The helpers that write run their statements synchronously (`.run()`/`.get()`), so they stay
// inside a `DB.transaction` callback. Awaiting them, as older callers do, still works.

export class AuthUtils {
	static getUserRole(userID: number, tx: DrizzleDB = DB.instance()) {
		const user = tx
			.select({ role: DB.Tables.users.role })
			.from(DB.Tables.users)
			.where(eq(DB.Tables.users.id, userID))
			.get();
		return user?.role ?? null;
	}

	/**
	 * Whether `userID` is the only active (not disabled) admin, so demoting, disabling or deleting
	 * them would leave no one to run the app. Synchronous on purpose: call it right before the
	 * write, with no `await` in between.
	 */
	static isLastAdmin(userID: number, tx: DrizzleDB = DB.instance()): boolean {
		const admins = tx
			.select({ id: DB.Tables.users.id })
			.from(DB.Tables.users)
			.where(and(eq(DB.Tables.users.role, "admin"), isNull(DB.Tables.users.disabled_at)))
			.limit(2)
			.all();
		return admins.length === 1 && admins[0]?.id === userID;
	}

	static readonly LOCAL_LOGIN_OFF_MESSAGE =
		"Password sign-in is turned off. Sign in with a passkey or a provider.";

	/** Whether users can sign in with a password (`AUTH_LOCAL_LOGIN`, docs/10). */
	static isLocalLoginEnabled(): boolean {
		return ConfigHandler.getConfig()?.AUTH_LOCAL_LOGIN ?? true;
	}

	/** Whether users with `role` must use a second factor (`AUTH_REQUIRE_2FA`). */
	static isSecondFactorRequired(role: UserAccountSettings.Role): boolean {
		const requirement = ConfigHandler.getConfig()?.AUTH_REQUIRE_2FA ?? "none";
		return requirement === "all" || (requirement === "admins" && role === "admin");
	}

	/**
	 * Whether the session's user must use a second factor and the session hasn't proved one, so it
	 * may only set one up (docs/10 › Two-factor authentication).
	 */
	static mustSetUpSecondFactor(
		session: Pick<DB.Models.Session, "user_role" | "second_factor_at">,
	): boolean {
		return session.second_factor_at === null && this.isSecondFactorRequired(session.user_role);
	}

	/** 32 random bytes as a 64-char hex string — used as the token id (DB row key). */
	static createRandomTokenID() {
		return LCrypt.randomBytes(32).toString("hex");
	}

	/** 32 random bytes as a 64-char hex string — the secret half, stored only hashed. */
	static createBaseToken() {
		return LCrypt.randomBytes(32).toString("hex");
	}

	static getFullToken(prefix: AuthHandler.TOKEN_PREFIX, tokenID: string, tokenBase: string) {
		return `${prefix}${tokenID}:${tokenBase}`;
	}

	/** Split a full token into prefix/id/base, or null if the shape is wrong. */
	static getTokenParts(fullToken: string) {
		const parts = fullToken.split(":") as [string, string];
		if (parts.length !== 2) {
			return null;
		}
		if (parts[0].startsWith(SessionHandler.SESSION_TOKEN_PREFIX)) {
			return {
				prefix: SessionHandler.SESSION_TOKEN_PREFIX,
				id: parts[0].substring(SessionHandler.SESSION_TOKEN_PREFIX.length),
				base: parts[1],
			} satisfies AuthHandler.TokenParts;
		} else if (parts[0].startsWith(APIKeyHandler.API_KEY_PREFIX)) {
			return {
				prefix: APIKeyHandler.API_KEY_PREFIX,
				id: parts[0].substring(APIKeyHandler.API_KEY_PREFIX.length),
				base: parts[1],
			} satisfies AuthHandler.TokenParts;
		} else {
			return null;
		}
	}

	/**
	 * SHA3-256 (hex) of a token base, as `createSession` / `createApiKey` store it in `hashed_token`.
	 * A fast hash is enough only because the base is 32 random bytes; passwords and other secrets a
	 * person picks, or short codes, need `Bun.password` instead. See docs/17-decisions.md #30.
	 */
	static digestTokenBase(tokenBase: string) {
		return LCrypt.sha256(tokenBase).toHex();
	}

	/**
	 * @deprecated Use `digestTokenBase`. Still returns an argon2id hash (`Bun.password.hash`), as
	 * before; `verifyHashedTokenBase` accepts it and the handlers convert such a row on first use.
	 */
	static hashTokenBase(tokenBase: string) {
		return Bun.password.hash(tokenBase);
	}

	/**
	 * Whether `hashedToken` is a legacy `Bun.password` hash (argon2id, `$argon2id$…`), as
	 * `hashTokenBase` and template versions before the SHA3-256 switch stored. The handlers rewrite
	 * such a row to `digestTokenBase` the first time its token is used.
	 */
	static isLegacyTokenHash(hashedToken: string) {
		return hashedToken.startsWith("$");
	}

	/** Whether `tokenBase` matches the stored `hashed_token` (SHA3-256, or a legacy hash). */
	static async verifyHashedTokenBase(tokenBase: string, hashedToken: string) {
		if (AuthUtils.isLegacyTokenHash(hashedToken)) {
			return await Bun.password.verify(tokenBase, hashedToken);
		}
		const presented = LCrypt.sha256(tokenBase).getRaw();
		const stored = Buffer.from(hashedToken, "hex");
		return stored.length === presented.length && crypto_timingSafeEqual(stored, presented);
	}
}

export class SessionHandler {
	static readonly SESSION_TOKEN_PREFIX = `${AppConstants.APP_KEYS_PREFIX}_sess_`;

	/** A session ends after this long without a request… */
	static readonly SESSION_IDLE_TIMEOUT_MS = 7 * 24 * 60 * 60 * 1000;
	/** …and this long after login, however active it is. */
	static readonly SESSION_ABSOLUTE_TIMEOUT_MS = 30 * 24 * 60 * 60 * 1000;
	/** `expires_at` moves forward at most this often per session, so most requests don't write. */
	static readonly SESSION_RENEW_INTERVAL_MS = 60 * 60 * 1000;

	/** The maximum length of a stored user agent; longer ones are cut. */
	static readonly USER_AGENT_MAX_LENGTH = 512;

	/**
	 * @param details What the user's session list shows (the browser, and the client's address,
	 * stored coarsely), and whether the session may only change the password (a temporary one).
	 */
	static createSession(
		userID: number,
		tx: DrizzleDB = DB.instance(),
		details: SessionHandler.NewSessionDetails = {},
	) {
		const tokenID = AuthUtils.createRandomTokenID();
		const tokenBase = AuthUtils.createBaseToken();

		const fullToken = AuthUtils.getFullToken(this.SESSION_TOKEN_PREFIX, tokenID, tokenBase);

		const now = Date.now();
		const result = tx
			.insert(DB.Tables.sessions)
			.values({
				id: tokenID,
				hashed_token: AuthUtils.digestTokenBase(tokenBase),
				user_id: userID,
				user_role: AuthUtils.getUserRole(userID, tx) || "user",
				// Set here, in milliseconds: the absolute timeout counts from it.
				created_at: now,
				expires_at: now + this.SESSION_IDLE_TIMEOUT_MS,
				last_used_at: now,
				user_agent: details.userAgent?.slice(0, this.USER_AGENT_MAX_LENGTH) || null,
				ip: details.ip ? getCoarseAddress(details.ip) : null,
				password_change_required: details.passwordChangeRequired ?? false,
				second_factor_at: details.secondFactorAt ?? null,
			})
			.returning()
			.get();

		return {
			token: fullToken,
			user_id: result.user_id,
			user_role: result.user_role,
			created_at: result.created_at,
			expires_at: result.expires_at,
			password_change_required: result.password_change_required,
		} satisfies Pick<
			DB.Models.Session,
			"user_id" | "user_role" | "created_at" | "expires_at" | "password_change_required"
		> & { token: string };
	}

	/**
	 * Give the session `sessionID` a new token and return it, keeping everything else: when it
	 * started (so the absolute limit doesn't move), the browser, a proven second factor. After a
	 * password change or the account's first second factor, a copy of the old token that someone
	 * took stops working (docs/10 › Session rotation). Throws when the session is gone: check it
	 * with `isStillActive` in the same transaction.
	 *
	 * The row's `id` changes too. A table of yours that references `sessions.id` needs
	 * `onUpdate: "cascade"` next to its `onDelete`, or a row in it makes this fail.
	 */
	static rotateSession(sessionID: string, tx: DrizzleDB = DB.instance()): string {
		const tokenID = AuthUtils.createRandomTokenID();
		const tokenBase = AuthUtils.createBaseToken();
		const rotated = tx
			.update(DB.Tables.sessions)
			.set({ id: tokenID, hashed_token: AuthUtils.digestTokenBase(tokenBase) })
			.where(eq(DB.Tables.sessions.id, sessionID))
			.returning({ id: DB.Tables.sessions.id })
			.get();
		if (!rotated) throw new Error("Can't rotate a session that no longer exists");
		return AuthUtils.getFullToken(this.SESSION_TOKEN_PREFIX, tokenID, tokenBase);
	}

	static async getSession(tokenParts: AuthHandler.TokenParts, tx: DrizzleDB = DB.instance()) {
		if (!tokenParts.prefix.startsWith(this.SESSION_TOKEN_PREFIX)) {
			return null;
		}

		const session = await tx
			.select()
			.from(DB.Tables.sessions)
			.where(eq(DB.Tables.sessions.id, tokenParts.id))
			.get();
		if (!session) {
			return null;
		}

		if (!(await AuthUtils.verifyHashedTokenBase(tokenParts.base, session.hashed_token))) {
			return null;
		}

		if (AuthUtils.isLegacyTokenHash(session.hashed_token)) {
			session.hashed_token = AuthUtils.digestTokenBase(tokenParts.base);
			tx
				.update(DB.Tables.sessions)
				.set({ hashed_token: session.hashed_token })
				.where(eq(DB.Tables.sessions.id, session.id))
				.run();
		}

		return session;
	}

	/**
	 * Whether the session is still valid: not idle for `SESSION_IDLE_TIMEOUT_MS` and younger than
	 * `SESSION_ABSOLUTE_TIMEOUT_MS`. A valid session is renewed (see `renewSession`), an expired one
	 * deleted.
	 */
	static async isValidSession(session: DB.Models.Session, tx: DrizzleDB = DB.instance()) {
		if (!session) {
			return false;
		}

		const now = Date.now();
		if (session.expires_at <= now || this.getAbsoluteExpiry(session) <= now) {
			tx.delete(DB.Tables.sessions).where(eq(DB.Tables.sessions.id, session.id)).run();
			return false;
		}

		this.renewSession(session, now, tx);
		return true;
	}

	/**
	 * Move `expires_at` to a full idle timeout from now, capped by the absolute timeout, and set
	 * `last_used_at`. Writes at most once per `SESSION_RENEW_INTERVAL_MS`: when `expires_at` would
	 * move by at least that much, or `last_used_at` is that old. Updates `session` in place.
	 */
	static renewSession(
		session: DB.Models.Session,
		now: number = Date.now(),
		tx: DrizzleDB = DB.instance(),
	) {
		const renewedExpiry = Math.min(
			now + this.SESSION_IDLE_TIMEOUT_MS,
			this.getAbsoluteExpiry(session),
		);
		const expiryMoves = renewedExpiry - session.expires_at >= this.SESSION_RENEW_INTERVAL_MS;
		const lastUseIsOld = now - (session.last_used_at ?? 0) >= this.SESSION_RENEW_INTERVAL_MS;
		if (!expiryMoves && !lastUseIsOld) return;

		const values = expiryMoves
			? { expires_at: renewedExpiry, last_used_at: now }
			: { last_used_at: now };
		tx.update(DB.Tables.sessions).set(values).where(eq(DB.Tables.sessions.id, session.id)).run();
		Object.assign(session, values);
	}

	/** When the session ends at the latest, however active it is. */
	static getAbsoluteExpiry(session: Pick<DB.Models.Session, "created_at">) {
		return session.created_at + this.SESSION_ABSOLUTE_TIMEOUT_MS;
	}

	/** Delete all sessions of the user; returns how many there were. */
	static inValidateAllSessionsForUser(userID: number, tx: DrizzleDB = DB.instance()) {
		return tx
			.delete(DB.Tables.sessions)
			.where(eq(DB.Tables.sessions.user_id, userID))
			.returning({ id: DB.Tables.sessions.id })
			.all().length;
	}

	/** Delete the sessions of the user except `keepSessionID`; returns how many there were. */
	static inValidateOtherSessionsForUser(
		userID: number,
		keepSessionID: string,
		tx: DrizzleDB = DB.instance(),
	) {
		return tx
			.delete(DB.Tables.sessions)
			.where(and(eq(DB.Tables.sessions.user_id, userID), ne(DB.Tables.sessions.id, keepSessionID)))
			.returning({ id: DB.Tables.sessions.id })
			.all().length;
	}

	static inValidateSession(tokenID: string, tx: DrizzleDB = DB.instance()) {
		tx.delete(DB.Tables.sessions).where(eq(DB.Tables.sessions.id, tokenID)).run();
	}

	static changeUserRoleInSessions(
		userID: number,
		newRole: UserAccountSettings.Role,
		tx: DrizzleDB = DB.instance(),
	) {
		tx
			.update(DB.Tables.sessions)
			.set({
				user_role: newRole,
			})
			.where(eq(DB.Tables.sessions.user_id, userID))
			.run();
	}
}

export class APIKeyHandler {
	static readonly API_KEY_PREFIX = `${AppConstants.APP_KEYS_PREFIX}_apikey_`;

	static createApiKey(
		userID: number,
		description: string,
		expiresInDays?: number,
		tx: DrizzleDB = DB.instance(),
	) {
		const expiresAt = expiresInDays
			? new Date(Date.now() + expiresInDays * 24 * 60 * 60 * 1000).getTime()
			: null;

		const tokenID = AuthUtils.createRandomTokenID();
		const tokenBase = AuthUtils.createBaseToken();

		const fullToken = AuthUtils.getFullToken(this.API_KEY_PREFIX, tokenID, tokenBase);

		const result = tx
			.insert(DB.Tables.apiKeys)
			.values({
				id: tokenID,
				hashed_token: AuthUtils.digestTokenBase(tokenBase),
				user_id: userID,
				user_role: AuthUtils.getUserRole(userID, tx) || "user",
				description: description,
				expires_at: expiresAt,
				// Copied like the role: a key created while the account is disabled is refused too.
				user_disabled:
					tx
						.select({ disabled_at: DB.Tables.users.disabled_at })
						.from(DB.Tables.users)
						.where(eq(DB.Tables.users.id, userID))
						.get()?.disabled_at != null,
			})
			.returning()
			.get();

		return {
			token: fullToken,
			user_id: result.user_id,
			user_role: result.user_role,
			created_at: result.created_at,
			expires_at: result.expires_at,
			description: result.description,
		} satisfies Pick<
			DB.Models.ApiKey,
			"user_id" | "user_role" | "created_at" | "expires_at" | "description"
		> & { token: string };
	}

	static async getApiKey(tokenParts: AuthHandler.TokenParts, tx: DrizzleDB = DB.instance()) {
		if (!tokenParts.prefix.startsWith(this.API_KEY_PREFIX)) {
			return null;
		}

		const key = await tx
			.select()
			.from(DB.Tables.apiKeys)
			.where(eq(DB.Tables.apiKeys.id, tokenParts.id))
			.get();

		if (!key) {
			return null;
		}

		if (!(await AuthUtils.verifyHashedTokenBase(tokenParts.base, key.hashed_token))) {
			return null;
		}

		if (AuthUtils.isLegacyTokenHash(key.hashed_token)) {
			key.hashed_token = AuthUtils.digestTokenBase(tokenParts.base);
			tx
				.update(DB.Tables.apiKeys)
				.set({ hashed_token: key.hashed_token })
				.where(eq(DB.Tables.apiKeys.id, key.id))
				.run();
		}

		return key;
	}

	static async isValidApiKey(key: Omit<DB.Models.ApiKey, "id">, tx: DrizzleDB = DB.instance()) {
		if (!key) {
			return false;
		}

		if (key.expires_at && key.expires_at < Date.now()) {
			return false;
		}

		// Kept while the user is disabled, but refused.
		if (key.user_disabled) {
			return false;
		}

		return true;
	}

	/** Delete all API keys of the user; returns how many there were. */
	static deleteAllApiKeysForUser(userID: number, tx: DrizzleDB = DB.instance()) {
		return tx
			.delete(DB.Tables.apiKeys)
			.where(eq(DB.Tables.apiKeys.user_id, userID))
			.returning({ id: DB.Tables.apiKeys.id })
			.all().length;
	}

	/** Copy whether the user is disabled onto their API keys: the keys of a disabled user are refused. */
	static changeUserDisabledInApiKeys(
		userID: number,
		disabled: boolean,
		tx: DrizzleDB = DB.instance(),
	) {
		tx
			.update(DB.Tables.apiKeys)
			.set({ user_disabled: disabled })
			.where(eq(DB.Tables.apiKeys.user_id, userID))
			.run();
	}

	static deleteApiKey(apiKeyID: string, tx: DrizzleDB = DB.instance()) {
		tx.delete(DB.Tables.apiKeys).where(eq(DB.Tables.apiKeys.id, apiKeyID)).run();
	}

	static changeUserRoleInApiKeys(
		userID: number,
		newRole: UserAccountSettings.Role,
		tx: DrizzleDB = DB.instance(),
	) {
		tx
			.update(DB.Tables.apiKeys)
			.set({
				user_role: newRole,
			})
			.where(eq(DB.Tables.apiKeys.user_id, userID))
			.run();
	}
}

export class AuthHandler {
	static getTokenType(token: string) {
		if (token.startsWith(SessionHandler.SESSION_TOKEN_PREFIX)) {
			return "session";
		} else if (token.startsWith(APIKeyHandler.API_KEY_PREFIX)) {
			return "apiKey";
		} else {
			return "unknown";
		}
	}

	/** Resolve a bearer token into a session or apiKey auth context, or null. */
	static async getAuthContext(
		fullToken: string,
		tx: DrizzleDB = DB.instance(),
	): Promise<AuthHandler.AuthenticatedAuthContext | null> {
		const tokenParts = AuthUtils.getTokenParts(fullToken);
		if (!tokenParts) {
			return null;
		}

		switch (this.getTokenType(fullToken)) {
			case "session": {
				const session = await SessionHandler.getSession(tokenParts, tx);
				if (!session) {
					return null;
				}
				return {
					type: "session" as const,
					...session,
				};
			}
			case "apiKey": {
				const apiKey = await APIKeyHandler.getApiKey(tokenParts, tx);
				if (!apiKey) {
					return null;
				}
				return {
					type: "apiKey" as const,
					...apiKey,
				};
			}
			default:
				return null;
		}
	}

	static async isValidAuthContext(
		authContext: AuthHandler.AuthContext,
		tx: DrizzleDB = DB.instance(),
	): Promise<boolean> {
		switch (authContext.type) {
			case "session":
				return await SessionHandler.isValidSession(authContext, tx);
			case "apiKey":
				return await APIKeyHandler.isValidApiKey(authContext, tx);
			default:
				return false;
		}
	}

	/**
	 * Whether `authContext` still stands: its session or API key still exists and hasn't expired,
	 * and a key's user isn't disabled. Check it in the transaction of a write that follows slow
	 * work (a password hash, a request body that arrived slowly): the context was checked when the
	 * request started and may have been ended since, by a sign-out or an admin
	 * (docs/08 › Transaction boundaries).
	 */
	static isStillActive(
		authContext: AuthHandler.AuthenticatedAuthContext,
		tx: DrizzleDB = DB.instance(),
	): boolean {
		const now = Date.now();
		if (authContext.type === "session") {
			const session = tx
				.select({
					created_at: DB.Tables.sessions.created_at,
					expires_at: DB.Tables.sessions.expires_at,
				})
				.from(DB.Tables.sessions)
				.where(eq(DB.Tables.sessions.id, authContext.id))
				.get();
			return (
				session !== undefined &&
				session.expires_at > now &&
				SessionHandler.getAbsoluteExpiry(session) > now
			);
		}
		const key = tx
			.select({
				expires_at: DB.Tables.apiKeys.expires_at,
				user_disabled: DB.Tables.apiKeys.user_disabled,
			})
			.from(DB.Tables.apiKeys)
			.where(eq(DB.Tables.apiKeys.id, authContext.id))
			.get();
		return (
			key !== undefined && !key.user_disabled && (key.expires_at === null || key.expires_at > now)
		);
	}

	static invalidateAuthContext(authContext: AuthHandler.AuthContext, tx: DrizzleDB = DB.instance()) {
		switch (authContext.type) {
			case "session":
				SessionHandler.inValidateSession(authContext.id, tx);
				break;
			case "apiKey":
				APIKeyHandler.deleteApiKey(authContext.id, tx);
				break;
		}
	}

	/** Delete all sessions and API keys of the user; returns how many of each there were. */
	static invalidateAllAuthContextsForUser(userID: number, tx: DrizzleDB = DB.instance()) {
		return {
			sessions: SessionHandler.inValidateAllSessionsForUser(userID, tx),
			apiKeys: APIKeyHandler.deleteAllApiKeysForUser(userID, tx),
		};
	}

	static changeUserRoleInAuthContexts(
		userID: number,
		newRole: UserAccountSettings.Role,
		tx: DrizzleDB = DB.instance(),
	) {
		SessionHandler.changeUserRoleInSessions(userID, newRole, tx);
		APIKeyHandler.changeUserRoleInApiKeys(userID, newRole, tx);
	}
}

export namespace SessionHandler {
	export interface NewSessionDetails {
		userAgent?: string | null;
		/** The client's address; the session stores only its network (`getCoarseAddress`). */
		ip?: string | null;
		passwordChangeRequired?: boolean;
		/** When the sign-in proved a second factor (docs/10 › Two-factor authentication). */
		secondFactorAt?: number | null;
	}
}

export namespace AuthHandler {
	export type TOKEN_PREFIX =
		| typeof SessionHandler.SESSION_TOKEN_PREFIX
		| typeof APIKeyHandler.API_KEY_PREFIX;

	export type AuthenticatedAuthContext = SessionAuthContext | ApiKeyAuthContext;
	export type AuthContext = AuthenticatedAuthContext | UnauthenticatedAuthContext;

	export interface SessionAuthContext extends DB.Models.Session {
		readonly type: "session";
	}

	export interface ApiKeyAuthContext extends DB.Models.ApiKey {
		readonly type: "apiKey";
	}

	export interface UnauthenticatedAuthContext {
		readonly type: "unauthenticated";
	}

	export interface TokenParts {
		readonly prefix: TOKEN_PREFIX;
		readonly id: string;
		readonly base: string;
	}
}

export namespace AuthHandler.AuthContext {
	export function get(c: Context): AuthHandler.AuthContext {
		// @ts-ignore
		const authContext = c.get("authContext") as AuthHandler.AuthContext | undefined;
		if (!authContext) {
			throw new Error("Auth context not set in context");
		}
		return authContext;
	}

	export function getAsSession(c: Context): AuthHandler.SessionAuthContext {
		return AuthHandler.AuthContext.get(c) as AuthHandler.SessionAuthContext;
	}

	export function getAsApiKey(c: Context): AuthHandler.ApiKeyAuthContext {
		return AuthHandler.AuthContext.get(c) as AuthHandler.ApiKeyAuthContext;
	}

	export function set(c: Context, authContext: AuthHandler.AuthContext) {
		return c.set("authContext", authContext);
	}
}
