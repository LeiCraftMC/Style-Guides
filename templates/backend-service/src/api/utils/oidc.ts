import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { compile, type ExpressionNode, search } from "@jmespath-community/jmespath";
import { and, asc, eq, ne, sql } from "drizzle-orm";
import type { Context } from "hono";
import * as client from "openid-client";
import { z } from "zod";
import { DB } from "../../db";
import type { DrizzleDB } from "../../db/utils";
import { ConfigHandler } from "../../utils/config";
import { LCrypt } from "../../utils/crypto/lcrypt";
import { Logger } from "../../utils/logger";
import { AuditLog } from "./auditLog";
import { AuthUtils } from "./authHandler";
import { Passkeys } from "./passkeys";
import { Registration } from "./registration";
import { UserAccountSettings, UserDataPolicies } from "./shared-models/accountData";

const MINUTE_MS = 60 * 1000;

/**
 * Sign-in with external providers over OpenID Connect (docs/10 › Sign-in with a provider): the
 * authorization code flow with PKCE, state and nonce (openid-client). Providers come from the
 * AUTH_OIDC_* settings (one) and AUTH_OIDC_PROVIDERS_FILE (several).
 *
 * The provider sends the browser back to the frontend's `/oidc/callback/<id>`, which posts the
 * query to the API with the `binding` it kept since the start: only the browser that started a
 * sign-in can finish it. Accounts are linked by the provider's issuer and subject (`sub`). No
 * provider token is stored; the ID token and the userinfo only tell who signed in.
 */
export class OIDC {
	/** How long a sign-in or a link may take at the provider. */
	static readonly FLOW_TTL_MS = 15 * MINUTE_MS;
	/** Seconds to wait for each answer of a provider. */
	static readonly REQUEST_TIMEOUT_S = 10;

	private static readonly MAX_FLOWS = 10_000;
	// Sign-ins and links on their way through a provider, by the SHA3-256 of their state. In memory:
	// a restart only means starting again.
	private static readonly flows = new Map<string, OIDC.Flow>();

	private static loaded: readonly OIDC.Provider[] | null = null;
	// Discovered when first needed, once per process; a failed discovery is tried again next time.
	private static readonly configurations = new Map<string, Promise<client.Configuration>>();

	// --- Providers ---

	/** The configured providers, read from the settings on first use. Throws on a bad setting. */
	static providers(): readonly OIDC.Provider[] {
		this.loaded ??= this.load();
		return this.loaded;
	}

	static find(id: string): OIDC.Provider | null {
		return this.providers().find((provider) => provider.id === id) ?? null;
	}

	/** The provider a link belongs to, by its issuer; `null` once it is no longer configured. */
	static byIssuer(issuer: string): OIDC.Provider | null {
		return this.providers().find((provider) => provider.issuer === issuer) ?? null;
	}

	/**
	 * Check the settings at startup: a bad one stops the server, like a bad environment variable.
	 * Then discover each provider in the background, so one that can't be reached shows in the log
	 * before anyone tries to sign in with it.
	 */
	static checkConfig() {
		let providers: readonly OIDC.Provider[];
		try {
			providers = this.providers();
		} catch (error: any) {
			Logger.error(`Failed to read the OIDC providers: ${error.message}`);
			process.exit(1);
		}
		for (const provider of providers) {
			Logger.info(
				`Sign-in with ${provider.name} (${provider.issuer}); its callback URL: ${provider.redirectURI}`,
			);
			this.configuration(provider).catch((error) => this.failureOf(provider, error));
		}
		if (!AuthUtils.isLocalLoginEnabled()) {
			Logger.info(
				"AUTH_LOCAL_LOGIN=false: no password sign-in, sign-ups, invitations or password links.",
			);
			if (providers.length === 0) {
				Logger.warn("AUTH_LOCAL_LOGIN=false without an OIDC provider: only passkeys sign in.");
			}
		}
	}

	private static load(): OIDC.Provider[] {
		const config = ConfigHandler.getConfig();
		if (!config) throw new Error("The config isn't loaded yet");

		const settings: OIDC.ProviderSettings[] = [];
		if (config.AUTH_OIDC_ISSUER) {
			if (!config.AUTH_OIDC_CLIENT_ID) {
				throw new Error("AUTH_OIDC_ISSUER is set, so AUTH_OIDC_CLIENT_ID is needed too");
			}
			settings.push(
				this.parseSettings("The AUTH_OIDC_* settings", {
					id: config.AUTH_OIDC_ID,
					name: config.AUTH_OIDC_NAME,
					issuer: config.AUTH_OIDC_ISSUER,
					clientId: config.AUTH_OIDC_CLIENT_ID,
					clientSecret: config.AUTH_OIDC_CLIENT_SECRET,
					scopes: config.AUTH_OIDC_SCOPES.split(/[\s,]+/).filter(Boolean),
					createUsers: config.AUTH_OIDC_CREATE_USERS,
					emailDomains: config.AUTH_OIDC_EMAIL_DOMAINS,
					linkByEmail: config.AUTH_OIDC_LINK_BY_EMAIL,
					syncProfile: config.AUTH_OIDC_SYNC_PROFILE,
					roleAttributePath: config.AUTH_OIDC_ROLE_ATTRIBUTE_PATH,
					roleAttributeStrict: config.AUTH_OIDC_ROLE_ATTRIBUTE_STRICT,
					skipRoleSync: config.AUTH_OIDC_SKIP_ROLE_SYNC,
				}),
			);
		}

		const file = config.AUTH_OIDC_PROVIDERS_FILE;
		if (file) {
			let entries: unknown;
			try {
				entries = JSON.parse(readFileSync(file, "utf8"));
			} catch (error: any) {
				throw new Error(`AUTH_OIDC_PROVIDERS_FILE (${file}) can't be read as JSON: ${error.message}`);
			}
			if (!Array.isArray(entries)) {
				throw new Error(`AUTH_OIDC_PROVIDERS_FILE (${file}) must hold a JSON array of providers`);
			}
			entries.forEach((entry, index) => {
				settings.push(this.parseSettings(`Provider ${index + 1} in ${file}`, entry));
			});
		}

		for (const key of ["id", "issuer"] as const) {
			const seen = new Set<string>();
			for (const entry of settings) {
				if (seen.has(entry[key])) throw new Error(`Two OIDC providers have the ${key} "${entry[key]}"`);
				seen.add(entry[key]);
			}
		}

		const appURL = config.APP_URL.replace(/\/+$/, "");
		return settings.map((entry) => {
			let roleExpression: ExpressionNode | null = null;
			if (entry.roleAttributePath) {
				try {
					roleExpression = compile(entry.roleAttributePath);
				} catch (error: any) {
					throw new Error(`The roleAttributePath of ${entry.id} is no JMESPath: ${error.message}`);
				}
			}
			return { ...entry, redirectURI: `${appURL}/oidc/callback/${entry.id}`, roleExpression };
		});
	}

	private static parseSettings(where: string, input: unknown): OIDC.ProviderSettings {
		const result = OIDC.ProviderSettings.safeParse(input);
		if (!result.success) throw new Error(`${where}: ${z.prettifyError(result.error)}`);
		return result.data;
	}

	/** The provider's metadata and client, discovered from its issuer. */
	private static configuration(provider: OIDC.Provider): Promise<client.Configuration> {
		let configuration = this.configurations.get(provider.id);
		if (!configuration) {
			configuration = this.discover(provider);
			this.configurations.set(provider.id, configuration);
			configuration.catch(() => this.configurations.delete(provider.id));
		}
		return configuration;
	}

	private static async discover(provider: OIDC.Provider) {
		// Plain http only for a provider on this machine (checked with the settings), in development.
		const insecure = new URL(provider.issuer).protocol === "http:";
		const discover = (auth: client.ClientAuth) =>
			client.discovery(new URL(provider.issuer), provider.clientId, provider.clientSecret, auth, {
				timeout: this.REQUEST_TIMEOUT_S,
				execute: insecure ? [client.allowInsecureRequests] : [],
			});

		const secret = provider.clientSecret;
		if (!secret) return discover(client.None());

		// The secret goes in the Authorization header (client_secret_basic, OIDC's default), or in the
		// request body for a provider that only takes it there.
		const configuration = await discover(client.ClientSecretBasic(secret));
		const methods = configuration.serverMetadata().token_endpoint_auth_methods_supported;
		if (
			methods &&
			!methods.includes("client_secret_basic") &&
			methods.includes("client_secret_post")
		) {
			return discover(client.ClientSecretPost(secret));
		}
		return configuration;
	}

	// --- Sign-ins and links ---

	/**
	 * Start a sign-in, or a link to the account of the session `sessionID`: where to send the
	 * browser, and the binding the browser keeps to finish it. Throws when the provider can't be
	 * reached.
	 */
	static async start(
		provider: OIDC.Provider,
		purpose: OIDC.Purpose,
		sessionID: string | null = null,
	) {
		const configuration = await this.configuration(provider);
		const state = client.randomState();
		const nonce = client.randomNonce();
		const codeVerifier = client.randomPKCECodeVerifier();
		const binding = LCrypt.randomBytes(32).toString("base64url");

		const url = client.buildAuthorizationUrl(configuration, {
			redirect_uri: provider.redirectURI,
			scope: provider.scopes.join(" "),
			state,
			nonce,
			code_challenge: await client.calculatePKCECodeChallenge(codeVerifier),
			code_challenge_method: "S256",
		});

		this.pruneFlows();
		this.flows.set(this.hash(state), {
			provider: provider.id,
			purpose,
			sessionID,
			codeVerifier,
			nonce,
			bindingHash: this.hash(binding),
			expiresAt: Date.now() + this.FLOW_TTL_MS,
		});
		return { authorization_url: url.href, binding };
	}

	/**
	 * Finish a flow with the query the provider sent the browser back with: who signed in, or why
	 * not. A flow works once, for the browser that started it (`binding`) and, for a link, the
	 * session that started it.
	 */
	static async finish(
		provider: OIDC.Provider,
		purpose: OIDC.Purpose,
		query: string,
		binding: string,
		sessionID: string | null = null,
	): Promise<{ identity: OIDC.Identity; refused?: undefined } | { refused: OIDC.Failure }> {
		const params = new URLSearchParams(query);
		const state = params.get("state");
		const key = state === null ? null : this.hash(state);
		const flow = key === null ? undefined : this.flows.get(key);
		if (key === null || !flow) return { refused: "expired" };
		if (flow.expiresAt <= Date.now()) {
			this.flows.delete(key);
			return { refused: "expired" };
		}
		if (
			flow.provider !== provider.id ||
			flow.purpose !== purpose ||
			flow.sessionID !== sessionID ||
			!this.sameHash(flow.bindingHash, this.hash(binding))
		) {
			return { refused: "expired" };
		}
		this.flows.delete(key);

		try {
			const configuration = await this.configuration(provider);
			const callbackURL = new URL(provider.redirectURI);
			callbackURL.search = params.toString();

			const tokens = await client.authorizationCodeGrant(configuration, callbackURL, {
				pkceCodeVerifier: flow.codeVerifier,
				expectedState: state ?? undefined,
				expectedNonce: flow.nonce,
				idTokenExpected: true,
			});
			const idToken = tokens.claims();
			if (!idToken) return { refused: "failed" };

			let claims: Record<string, unknown> = { ...idToken };
			if (configuration.serverMetadata().userinfo_endpoint) {
				const userinfo = await client.fetchUserInfo(configuration, tokens.access_token, idToken.sub);
				// What only the userinfo has (often `groups`) is added; the ID token wins where both answer.
				claims = { ...userinfo, ...idToken };
			}
			return { identity: this.identityOf(configuration.serverMetadata().issuer, idToken.sub, claims) };
		} catch (error) {
			return { refused: this.failureOf(provider, error) };
		}
	}

	/** Log why talking to the provider failed, as the kind of failure the user is told. */
	static failureOf(provider: OIDC.Provider, error: unknown): OIDC.Failure {
		if (error instanceof client.AuthorizationResponseError) {
			// The user cancelled, or the provider turned them away (e.g. `access_denied`).
			Logger.info(`${provider.name} refused a sign-in: ${error.error}`);
			return "denied";
		}
		const message = error instanceof Error ? error.message : String(error);
		const cause =
			error instanceof Error && error.cause instanceof Error ? ` (${error.cause.message})` : "";
		if (
			error instanceof client.ClientError ||
			error instanceof client.ResponseBodyError ||
			error instanceof client.WWWAuthenticateChallengeError
		) {
			Logger.warn(`A sign-in with ${provider.name} failed: ${message}${cause}`);
			return "failed";
		}
		Logger.warn(`${provider.name} (${provider.issuer}) can't be reached: ${message}${cause}`);
		return "unreachable";
	}

	/** What to tell the user about `failure`: 502 when the provider didn't answer, else 400. */
	static describeFailure(provider: OIDC.Provider, failure: OIDC.Failure, purpose: OIDC.Purpose) {
		const doing =
			purpose === "sign-in" ? `Signing in with ${provider.name}` : `Linking ${provider.name}`;
		switch (failure) {
			case "expired":
				return {
					status: 400,
					message: `This ${purpose === "sign-in" ? "sign-in" : "link"} has expired or was started in another browser. Start again.`,
				} as const;
			case "denied":
				return { status: 400, message: `${doing} was cancelled or refused.` } as const;
			case "failed":
				return { status: 400, message: `${doing} didn't work. Try again.` } as const;
			case "unreachable":
				return {
					status: 502,
					message: `${provider.name} can't be reached right now. Try again later.`,
				} as const;
		}
	}

	private static identityOf(
		issuer: string,
		subject: string,
		claims: Record<string, unknown>,
	): OIDC.Identity {
		const text = (value: unknown) =>
			typeof value === "string" && value.trim() !== "" ? value.trim() : null;
		const claimedEmail = text(claims.email)?.toLowerCase() ?? null;
		const email =
			claimedEmail !== null && z.email().safeParse(claimedEmail).success ? claimedEmail : null;
		const fullName = [text(claims.given_name), text(claims.family_name)].filter(Boolean).join(" ");
		return {
			issuer,
			subject,
			email,
			// Some providers send it as a string.
			emailVerified:
				email !== null && (claims.email_verified === true || claims.email_verified === "true"),
			preferredUsername: text(claims.preferred_username),
			name: (text(claims.name) ?? (fullName || null))?.slice(0, 64) ?? null,
			claims,
		};
	}

	private static pruneFlows() {
		if (this.flows.size < this.MAX_FLOWS) return;
		const now = Date.now();
		for (const [key, flow] of this.flows) {
			if (flow.expiresAt <= now) this.flows.delete(key);
		}
		// Still full: drop the oldest (a Map keeps insertion order).
		for (const key of this.flows.keys()) {
			if (this.flows.size < this.MAX_FLOWS) break;
			this.flows.delete(key);
		}
	}

	private static hash(value: string) {
		return LCrypt.sha256(value).toHex();
	}

	private static sameHash(a: string, b: string) {
		const left = Buffer.from(a, "hex");
		const right = Buffer.from(b, "hex");
		return left.length === right.length && timingSafeEqual(left, right);
	}

	// --- Accounts ---

	/** The user's links, oldest first. */
	static links(userID: number, tx: DrizzleDB = DB.instance()) {
		return tx
			.select()
			.from(DB.Tables.oidcLinks)
			.where(eq(DB.Tables.oidcLinks.user_id, userID))
			.orderBy(asc(DB.Tables.oidcLinks.created_at), asc(DB.Tables.oidcLinks.id))
			.all();
	}

	static findLink(
		identity: Pick<OIDC.Identity, "issuer" | "subject">,
		tx: DrizzleDB = DB.instance(),
	) {
		return tx
			.select()
			.from(DB.Tables.oidcLinks)
			.where(
				and(
					eq(DB.Tables.oidcLinks.issuer, identity.issuer),
					eq(DB.Tables.oidcLinks.subject, identity.subject),
				),
			)
			.get();
	}

	/** Link `identity` to the user; `usedAt` when it signed in with it right away. */
	static createLink(
		userID: number,
		identity: OIDC.Identity,
		tx: DrizzleDB = DB.instance(),
		usedAt: number | null = null,
	) {
		return tx
			.insert(DB.Tables.oidcLinks)
			.values({
				user_id: userID,
				issuer: identity.issuer,
				subject: identity.subject,
				email: identity.email,
				last_used_at: usedAt,
			})
			.returning()
			.get();
	}

	/**
	 * The profile fields a linked provider keeps (`syncProfile`), which the app then can't change,
	 * and that provider; no fields and `null` when none does.
	 */
	static lockedProfileFields(
		userID: number,
		tx: DrizzleDB = DB.instance(),
	): { provider: OIDC.Provider | null; fields: OIDC.ProfileField[] } {
		const provider = this.profileManager(userID, tx);
		return provider
			? { provider, fields: ["username", "display_name", "email"] }
			: { provider: null, fields: [] };
	}

	/** The provider that keeps the user's profile (`syncProfile`), if a linked one does. */
	static profileManager(userID: number, tx: DrizzleDB = DB.instance()): OIDC.Provider | null {
		for (const link of this.links(userID, tx)) {
			const provider = this.byIssuer(link.issuer);
			if (provider?.syncProfile) return provider;
		}
		return null;
	}

	/**
	 * Whether the user can still sign in without the link or passkey in `without`: with their
	 * password (while password sign-in is on), another passkey, or another link to a configured
	 * provider.
	 */
	static canSignInWithout(
		user: Pick<DB.Models.User, "id" | "has_password">,
		without: { linkID?: number; passkeyID?: string },
		tx: DrizzleDB = DB.instance(),
	): boolean {
		if (user.has_password && AuthUtils.isLocalLoginEnabled()) return true;
		if (Passkeys.list(user.id, tx).some((passkey) => passkey.id !== without.passkeyID)) return true;
		return this.links(user.id, tx).some(
			(link) => link.id !== without.linkID && this.byIssuer(link.issuer) !== null,
		);
	}

	/**
	 * The role the provider gives with `roleAttributePath`: `undefined` when it sets no roles, `null`
	 * when the claims give none of the app's roles.
	 */
	static roleFrom(
		provider: OIDC.Provider,
		identity: OIDC.Identity,
	): UserAccountSettings.Role | null | undefined {
		if (!provider.roleExpression) return undefined;
		let value: unknown;
		try {
			value = search(identity.claims, provider.roleExpression);
		} catch {
			return null;
		}
		if (typeof value !== "string") return null;
		const role = UserAccountSettings.Role.safeParse(value.trim().toLowerCase());
		return role.success ? role.data : null;
	}

	/**
	 * A new account for `identity` (`createUsers`): the provider's name and email, a username from
	 * them, and no password of its own (`passwordHash` is of a random one).
	 */
	static createUser(
		identity: OIDC.Identity & { email: string },
		role: UserAccountSettings.Role,
		passwordHash: string,
		tx: DrizzleDB = DB.instance(),
	) {
		const username = this.uniqueUsername(this.usernameFrom(identity) ?? "user", null, tx);
		return tx
			.insert(DB.Tables.users)
			.values({
				username,
				display_name: identity.name ?? username,
				email: identity.email,
				password_hash: passwordHash,
				has_password: false,
				role,
				email_verified_at: identity.emailVerified ? Date.now() : null,
			})
			.returning()
			.get();
	}

	/**
	 * With `syncProfile`, give the account the provider's username, display name and email. A
	 * username or email another account has stays as it was. Returns the user as it is now.
	 */
	static syncProfile(
		c: Context,
		provider: OIDC.Provider,
		user: DB.Models.User,
		identity: OIDC.Identity,
		tx: DrizzleDB = DB.instance(),
	): DB.Models.User {
		if (!provider.syncProfile) return user;

		const changes: Partial<DB.Models.User> = {};
		const base = this.usernameFrom(identity);
		if (base !== null) {
			const username = this.uniqueUsername(base, user.id, tx);
			if (username !== user.username) changes.username = username;
		}
		if (identity.name !== null && identity.name !== user.display_name) {
			changes.display_name = identity.name;
		}
		if (identity.email !== null && identity.email !== user.email.toLowerCase()) {
			const taken = tx
				.select({ id: DB.Tables.users.id })
				.from(DB.Tables.users)
				.where(
					and(eq(sql`lower(${DB.Tables.users.email})`, identity.email), ne(DB.Tables.users.id, user.id)),
				)
				.get();
			if (taken) {
				Logger.warn(
					`${provider.name} gives user ${user.id} an email address another account has; it keeps its own.`,
				);
			} else {
				changes.email = identity.email;
				changes.email_verified_at = identity.emailVerified ? Date.now() : null;
			}
		} else if (identity.emailVerified && user.email_verified_at === null) {
			changes.email_verified_at = Date.now();
		}
		if (Object.keys(changes).length === 0) return user;

		tx.update(DB.Tables.users).set(changes).where(eq(DB.Tables.users.id, user.id)).run();
		if (changes.email !== undefined) {
			// Reset links and a requested change went to the old address.
			tx.delete(DB.Tables.passwordResets).where(eq(DB.Tables.passwordResets.user_id, user.id)).run();
			Registration.cancelEmailChange(user.id, tx);
		}

		const details: Record<string, unknown> = { provider: provider.id };
		for (const field of ["username", "display_name", "email"] as const) {
			const value = changes[field];
			if (value === undefined) continue;
			details[field] = field === "display_name" ? "changed" : { from: user[field], to: value };
		}
		if (Object.keys(details).length > 1) {
			AuditLog.record(
				c,
				{
					action: "account.update",
					actor: { type: "user", userID: user.id, label: user.username },
					target: { type: "user", id: user.id, label: changes.username ?? user.username },
					details,
				},
				tx,
			);
		}
		return { ...user, ...changes };
	}

	/**
	 * The username `identity` suggests, from its `preferred_username`, its email or its name; `null`
	 * if none gives one. It may still be too short or taken (see `uniqueUsername`).
	 */
	static usernameFrom(identity: Pick<OIDC.Identity, "preferredUsername" | "email" | "name">) {
		// The part before an "@": some providers send an email address as the username.
		const local = (value: string | null) => value?.split("@")[0] ?? null;
		for (const candidate of [
			local(identity.preferredUsername),
			local(identity.email),
			identity.name,
		]) {
			const base = candidate === null ? "" : this.sanitizeUsername(candidate);
			if (base !== "") return base;
		}
		return null;
	}

	/** `raw` as far as usernames allow: lower-case ASCII letters, digits, `.`, `_` and `-`. */
	static sanitizeUsername(raw: string) {
		return raw
			.normalize("NFKD")
			.replace(/[̀-ͯ]/g, "")
			.toLowerCase()
			.replace(/[^a-z0-9._-]+/g, "-")
			.replace(/[.-]{2,}/g, (run) => run.charAt(0))
			.replace(/^[^a-z0-9]+/, "")
			.slice(0, 40)
			.replace(/[.-]+$/, "");
	}

	/**
	 * `base`, or `base-2`, `base-3`, …: the first that is a valid username no other account has. A
	 * name shorter than the minimum starts at `-1`; the user `ownID` may keep its own.
	 */
	private static uniqueUsername(base: string, ownID: number | null, tx: DrizzleDB) {
		const stem = base.length < 3 ? `${base}-user` : base;
		const isFree = (candidate: string) => {
			if (!UserDataPolicies.Username.safeParse(candidate).success) return false;
			const owner = tx
				.select({ id: DB.Tables.users.id })
				.from(DB.Tables.users)
				.where(eq(DB.Tables.users.username, candidate))
				.get();
			return !owner || owner.id === ownID;
		};

		if (isFree(stem)) return stem;
		const first = stem.length < 5 ? 1 : 2;
		for (let n = first; n < first + 1000; n++) {
			const suffix = `-${n}`;
			const candidate = `${stem.slice(0, 40 - suffix.length).replace(/[.-]+$/, "")}${suffix}`;
			if (isFree(candidate)) return candidate;
		}
		return `user-${LCrypt.randomBytes(6).toString("hex")}`;
	}
}

export namespace OIDC {
	/** A profile field a provider can keep in step (`syncProfile`). */
	export type ProfileField = "username" | "display_name" | "email";

	/** One provider: an entry of AUTH_OIDC_PROVIDERS_FILE, or the AUTH_OIDC_* settings. */
	export const ProviderSettings = z.strictObject({
		// In the callback URL, <APP_URL>/oidc/callback/<id>.
		id: z
			.string()
			.regex(/^[a-z0-9][a-z0-9_-]{0,31}$/, "Use 1–32 lower-case letters, digits, '-' and '_'"),
		// On the sign-in button: "Sign in with <name>".
		name: z.string().trim().min(1).max(64),
		// Links store it: changing it unlinks every account.
		issuer: z
			.string()
			.refine(
				isAllowedIssuer,
				"Must be an https:// URL (http:// only for localhost, 127.0.0.1 and [::1])",
			),
		clientId: z.string().min(1),
		clientSecret: z.string().min(1).optional(),
		// "openid" is always asked for.
		scopes: z
			.array(z.string().min(1))
			.default(["openid", "profile", "email"])
			.transform((scopes) => (scopes.includes("openid") ? scopes : ["openid", ...scopes])),
		// Create an account for someone without one (just-in-time), whatever AUTH_REGISTRATION says.
		createUsers: z.boolean().default(false),
		// Only create accounts for verified addresses at these domains; empty: any.
		emailDomains: z
			.array(z.string().min(1))
			.default([])
			.transform((domains) => domains.map((domain) => domain.toLowerCase())),
		// Link an account with the same email address on its first sign-in, if the provider says it
		// verified the address.
		linkByEmail: z.boolean().default(false),
		// The account's username, display name and email follow the provider at every sign-in, and
		// its user can't change them.
		syncProfile: z.boolean().default(false),
		// A JMESPath expression over the claims that gives the role, like Grafana's
		// role_attribute_path, e.g. "contains(groups[*], 'app-admins') && 'admin' || 'user'".
		roleAttributePath: z.string().min(1).optional(),
		// Refuse the sign-in when the expression gives no role; otherwise the role is "user".
		roleAttributeStrict: z.boolean().default(false),
		// Only give new accounts their role: later sign-ins leave it to the app's admins.
		skipRoleSync: z.boolean().default(false),
	});
	export type ProviderSettings = z.output<typeof OIDC.ProviderSettings>;

	export interface Provider extends ProviderSettings {
		/** <APP_URL>/oidc/callback/<id>: register it at the provider. */
		redirectURI: string;
		roleExpression: ExpressionNode | null;
	}

	export type Purpose = "sign-in" | "link";

	/**
	 * Why a flow didn't finish: "expired" (unknown, used, too old, or from another browser),
	 * "denied" (cancelled or refused at the provider), "failed" (an answer that doesn't check out),
	 * "unreachable" (no answer).
	 */
	export type Failure = "expired" | "denied" | "failed" | "unreachable";

	export interface Flow {
		provider: string;
		purpose: Purpose;
		// A link: the session that started it.
		sessionID: string | null;
		codeVerifier: string;
		nonce: string;
		bindingHash: string;
		expiresAt: number;
	}

	/** Who signed in at the provider. */
	export interface Identity {
		issuer: string;
		subject: string;
		/** Lower-cased; `null` if the provider gave no valid one. */
		email: string | null;
		emailVerified: boolean;
		preferredUsername: string | null;
		name: string | null;
		/** The ID token's claims and the userinfo, for `roleAttributePath`. */
		claims: Record<string, unknown>;
	}
}

function isAllowedIssuer(value: string) {
	try {
		const url = new URL(value);
		if (url.protocol === "https:") return true;
		return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
	} catch {
		return false;
	}
}
