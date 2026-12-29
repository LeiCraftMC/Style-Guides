import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { compile, type ExpressionNode, search } from "@jmespath-community/jmespath";
import { and, asc, eq, ne, sql } from "drizzle-orm";
import type { Context } from "hono";
import * as client from "openid-client";
import { z } from "zod";
import { DB } from "../../db";
import type { DrizzleDB } from "../../db/utils";
import { ConfigHandler, type ParsedConfig } from "../../utils/config";
import { LCrypt } from "../../utils/crypto/lcrypt";
import { Logger } from "../../utils/logger";
import { AuditLog } from "./auditLog";
import { AuthUtils } from "./authHandler";
import { BoundedStore } from "./boundedStore";
import { getClientNetwork } from "./clientIP";
import { EmailService } from "./email";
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
	/** Flows kept at once, for sign-ins and for links each. */
	static readonly MAX_FLOWS = 10_000;
	/** Links in progress per session; one more drops that session's oldest. */
	static readonly MAX_LINKS_PER_SESSION = 5;

	// Sign-ins and links on their way through a provider, by the SHA3-256 of their state. In memory:
	// a restart only means starting again. Anyone can start a sign-in, so sign-ins have a store of
	// their own: they can't crowd out the links of signed-in users. A client has no limit there (a
	// shared address may start many), but when the store is full, its network gives way first.
	private static readonly signInFlows = new BoundedStore<OIDC.Flow>({
		ttlMs: OIDC.FLOW_TTL_MS,
		maxSize: OIDC.MAX_FLOWS,
	});
	private static readonly linkFlows = new BoundedStore<OIDC.Flow>({
		ttlMs: OIDC.FLOW_TTL_MS,
		maxSize: OIDC.MAX_FLOWS,
		maxPerOwner: OIDC.MAX_LINKS_PER_SESSION,
	});

	private static loaded: readonly OIDC.Provider[] | null = null;
	// Discovered when first needed, once per process; a failed discovery is tried again next time.
	private static readonly configurations = new Map<string, Promise<client.Configuration>>();

	// --- Providers ---

	/** The configured providers, read from the settings on first use. Throws on a bad setting. */
	static providers(): readonly OIDC.Provider[] {
		this.loaded ??= this.fromConfig(ConfigHandler.getConfig());
		return this.loaded;
	}

	static find(id: string): OIDC.Provider | null {
		return this.providers().find((provider) => provider.id === id) ?? null;
	}

	/**
	 * The provider a link belongs to: the one with the issuer setting the link was last used with,
	 * else the one whose setting is the issuer the provider reports. The two can differ: Entra ID set
	 * up with a tenant's domain name reports the tenant's id. `null` once no setting names it.
	 */
	static providerOf(
		link: Pick<DB.Models.OidcLink, "configured_issuer" | "issuer">,
	): OIDC.Provider | null {
		const withIssuer = (issuer: string) =>
			this.providers().find((entry) => normalizeIssuer(entry.issuer) === normalizeIssuer(issuer));
		return withIssuer(link.configured_issuer) ?? withIssuer(link.issuer) ?? null;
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

	/**
	 * The providers `config` sets up: the AUTH_OIDC_* settings (one), then the entries of
	 * AUTH_OIDC_PROVIDERS_FILE. Throws on a bad setting.
	 */
	static fromConfig(config: ParsedConfig | null): OIDC.Provider[] {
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
					syncUsername: config.AUTH_OIDC_SYNC_USERNAME,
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

		const ids = new Set<string>();
		const issuers = new Set<string>();
		for (const entry of settings) {
			if (ids.has(entry.id)) throw new Error(`Two OIDC providers have the id "${entry.id}"`);
			ids.add(entry.id);
			// The same issuer however it is spelled, e.g. with and without a trailing slash.
			const issuer = normalizeIssuer(entry.issuer);
			if (issuers.has(issuer)) {
				throw new Error(`Two OIDC providers have the issuer "${entry.issuer}"`);
			}
			issuers.add(issuer);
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
	 * Start a sign-in or a link: where to send the browser, and the binding the browser keeps to
	 * finish it. Throws when the provider can't be reached.
	 */
	static async start(provider: OIDC.Provider, owner: OIDC.FlowOwner): Promise<OIDC.Started> {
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

		const flow: OIDC.Flow = {
			provider: provider.id,
			purpose: owner.purpose,
			sessionID: owner.purpose === "link" ? owner.sessionID : null,
			codeVerifier,
			nonce,
			bindingHash: this.hash(binding),
		};
		this.flowsOf(owner.purpose).set(this.hash(state), flow, this.ownerKey(owner));
		return { authorization_url: url.href, binding };
	}

	/** Whom a flow counts against: a link's session, a sign-in's network (`null` when unknown). */
	private static ownerKey(owner: OIDC.FlowOwner): string | null {
		if (owner.purpose === "link") return `session:${owner.sessionID}`;
		return owner.client === null ? null : `network:${getClientNetwork(owner.client)}`;
	}

	private static flowsOf(purpose: OIDC.Purpose) {
		return purpose === "sign-in" ? this.signInFlows : this.linkFlows;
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
		const flows = this.flowsOf(purpose);
		const key = state === null ? null : this.hash(state);
		const flow = key === null ? null : flows.get(key);
		if (key === null || !flow) return { refused: "expired" };
		// Someone else's callback URL, opened in this browser, leaves the flow to its own browser.
		if (
			flow.provider !== provider.id ||
			flow.purpose !== purpose ||
			flow.sessionID !== sessionID ||
			!this.sameHash(flow.bindingHash, this.hash(binding))
		) {
			return { refused: "expired" };
		}
		flows.delete(key);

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
			// The ID token's issuer, which openid-client checked. For a provider with many tenants (Entra
			// ID's "organizations") it names the person's tenant; the metadata has only a placeholder.
			return { identity: this.identityOf(idToken.iss, idToken.sub, claims) };
		} catch (error) {
			return { refused: this.failureOf(provider, error) };
		}
	}

	/**
	 * Log why talking to the provider failed, as the kind of failure the user is told. A provider
	 * that is down (no answer, a timeout, a 5xx) is "unreachable"; an answer that fails the checks
	 * (state, nonce, ID token) is "failed".
	 */
	static failureOf(provider: OIDC.Provider, error: unknown): OIDC.Failure {
		const reason = describeError(error);
		if (isProviderDown(error)) {
			Logger.warn(`${provider.name} (${provider.issuer}) can't be reached: ${reason}`);
			return "unreachable";
		}
		if (error instanceof client.AuthorizationResponseError) {
			// The user cancelled, or the provider turned them away (e.g. `access_denied`).
			Logger.info(`${provider.name} refused a sign-in: ${error.error}`);
			return "denied";
		}
		if (
			error instanceof client.ClientError ||
			error instanceof client.ResponseBodyError ||
			error instanceof client.WWWAuthenticateChallengeError
		) {
			Logger.warn(`A sign-in with ${provider.name} failed: ${reason}`);
			return "failed";
		}
		// A network error: openid-client passes fetch's TypeError on as it is.
		Logger.warn(`${provider.name} (${provider.issuer}) can't be reached: ${reason}`);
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

	/**
	 * Whether the user has linked `provider` already: an account links one identity per provider.
	 * `issuer` is what the provider reported, `null` before it answered: two entries in the settings
	 * can turn out to be one provider, e.g. a tenant by its domain name and by its id.
	 */
	static isLinked(
		userID: number,
		provider: OIDC.Provider,
		issuer: string | null,
		tx: DrizzleDB = DB.instance(),
	): boolean {
		return this.links(userID, tx).some(
			(link) => link.issuer === issuer || this.providerOf(link)?.id === provider.id,
		);
	}

	/** The link of `identity`, by the issuer and subject its ID token names. */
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

	/** Link `identity` of `provider` to the user; `usedAt` when it signed in with it right away. */
	static createLink(
		userID: number,
		provider: OIDC.Provider,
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
				configured_issuer: provider.issuer,
				email: identity.email,
				last_used_at: usedAt,
			})
			.returning()
			.get();
	}

	/**
	 * Remove all of the user's links, for `reason` in the audit log; returns the providers' names.
	 * The caller makes sure that the user can still sign in, and tells them.
	 */
	static unlinkAll(c: Context, userID: number, reason: string, tx: DrizzleDB = DB.instance()) {
		const names: string[] = [];
		for (const link of this.links(userID, tx)) {
			const provider = this.providerOf(link);
			const name = provider?.name ?? link.issuer;
			names.push(name);
			tx.delete(DB.Tables.oidcLinks).where(eq(DB.Tables.oidcLinks.id, link.id)).run();
			AuditLog.record(
				c,
				{
					action: "oidc_link.delete",
					target: { type: "oidc_link", id: link.id, label: name },
					details: { provider: provider?.id ?? null, reason },
				},
				tx,
			);
		}
		return names;
	}

	/**
	 * The profile fields the user's linked providers keep in step (`syncedFields`), which the app
	 * then can't change, and the provider to name: the first that keeps the most of them. No fields
	 * and `null` when none does.
	 */
	static lockedProfileFields(
		userID: number,
		tx: DrizzleDB = DB.instance(),
	): { provider: OIDC.Provider | null; fields: OIDC.ProfileField[] } {
		let provider: OIDC.Provider | null = null;
		let most = 0;
		const locked = new Set<OIDC.ProfileField>();
		for (const link of this.links(userID, tx)) {
			const linked = this.providerOf(link);
			if (!linked) continue;
			// Without an address from the provider there is none to keep in step.
			const fields = this.syncedFields(linked).filter(
				(field) => field !== "email" || link.email !== null,
			);
			if (fields.length > most) {
				provider = linked;
				most = fields.length;
			}
			for (const field of fields) locked.add(field);
		}
		return { provider, fields: OIDC.PROFILE_FIELDS.filter((field) => locked.has(field)) };
	}

	/**
	 * The profile fields `provider` sets at every sign-in: with `syncProfile` the display name and
	 * email, with `syncUsername` the username too.
	 */
	static syncedFields(provider: OIDC.Provider): OIDC.ProfileField[] {
		if (!provider.syncProfile) return [];
		return provider.syncUsername ? ["username", "display_name", "email"] : ["display_name", "email"];
	}

	/**
	 * @deprecated Use `lockedProfileFields`, which also says which fields the provider keeps (the
	 * username only with `syncUsername`).
	 */
	static profileManager(userID: number, tx: DrizzleDB = DB.instance()): OIDC.Provider | null {
		return this.lockedProfileFields(userID, tx).provider;
	}

	/**
	 * Whether a provider may link the account by its address (`linkByEmail`): only one the owner
	 * proved (a confirmation link, an invitation, a sign-up), or an admin entered or confirmed.
	 */
	static hasConfirmedAddress(
		user: Pick<DB.Models.User, "email_verified_at" | "email_set_by_admin">,
	): boolean {
		return user.email_verified_at !== null || user.email_set_by_admin;
	}

	/**
	 * Whether a provider would link an account without a second factor by its address at the next
	 * sign-in; one with a second factor is never linked that way.
	 */
	static canLinkByEmail(
		user: Pick<DB.Models.User, "email_verified_at" | "email_set_by_admin">,
	): boolean {
		return (
			this.hasConfirmedAddress(user) && this.providers().some((provider) => provider.linkByEmail)
		);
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
			(link) => link.id !== without.linkID && this.providerOf(link) !== null,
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
	 * them, and no password of its own (`passwordHash` is of a random one). Its address counts as
	 * verified only if the provider says so.
	 */
	static createUser(
		identity: OIDC.Identity & { email: string },
		role: UserAccountSettings.Role,
		passwordHash: string,
		tx: DrizzleDB = DB.instance(),
	) {
		const username = this.uniqueUsername(this.usernameFrom(identity) ?? "user", null, tx);
		Registration.dropSignup(identity.email, tx);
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
	 * With `syncProfile`, give the account the provider's display name and email, and with
	 * `syncUsername` a username from the provider's. A username another account has gets a number;
	 * an address another account has stays as it was. An address applies when it is new
	 * (`isNewAddress`); it is verified only if the provider says so, its reset links and a requested
	 * change go, and the old address is told. `link` is the user's link as it was before this
	 * sign-in, `null` while the provider is being linked. Returns the user as it is now.
	 */
	static syncProfile(
		c: Context,
		provider: OIDC.Provider,
		user: DB.Models.User,
		identity: OIDC.Identity,
		link: Pick<DB.Models.OidcLink, "id" | "email"> | null,
		tx: DrizzleDB = DB.instance(),
	): DB.Models.User {
		if (!provider.syncProfile) return user;
		// The address is the provider's from now on: a change the user asked for here would undo that.
		if (link === null && identity.email !== null) Registration.cancelEmailChange(user.id, tx);

		const changes: Partial<DB.Models.User> = {};
		const base = provider.syncUsername ? this.usernameFrom(identity) : null;
		if (base !== null) {
			const username = this.uniqueUsername(base, user.id, tx);
			if (username !== user.username) changes.username = username;
		}
		if (identity.name !== null && identity.name !== user.display_name) {
			changes.display_name = identity.name;
		}
		if (identity.email === user.email.toLowerCase()) {
			if (identity.emailVerified && user.email_verified_at === null) {
				changes.email_verified_at = Date.now();
			}
		} else if (identity.email !== null && this.isNewAddress(user, identity.email, link, tx)) {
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
				// The address comes from the provider now, not from an admin.
				changes.email_set_by_admin = false;
			}
		}
		if (Object.keys(changes).length === 0) return user;

		tx.update(DB.Tables.users).set(changes).where(eq(DB.Tables.users.id, user.id)).run();
		const newEmail = changes.email;
		if (newEmail !== undefined) {
			// Reset links and a requested change went to the old address, which learns where the
			// account's mail goes now.
			tx.delete(DB.Tables.passwordResets).where(eq(DB.Tables.passwordResets.user_id, user.id)).run();
			Registration.cancelEmailChange(user.id, tx);
			const oldEmail = user.email;
			DB.afterCommit(
				() =>
					void EmailService.sendSecurityNoticeEmail(oldEmail, {
						kind: link === null ? "provider_linked_email" : "provider_email_changed",
						email: newEmail,
						provider: provider.name,
					}),
			);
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
	 * Whether `email`, the provider's address and not the account's, is news: the provider is being
	 * linked, or it had another one at the last sign-in. If not, the account's own is there on
	 * purpose, from an admin or another linked provider, and stays. Or another account had the
	 * provider's address when it changed: then it is still due.
	 */
	private static isNewAddress(
		user: DB.Models.User,
		email: string,
		link: Pick<DB.Models.OidcLink, "id" | "email"> | null,
		tx: DrizzleDB,
	): boolean {
		if (link === null || link.email !== email) return true;
		if (user.email_set_by_admin) return false;
		const current = user.email.toLowerCase();
		return !this.links(user.id, tx).some((other) => other.id !== link.id && other.email === current);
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
	/** The profile fields a provider can keep in step (`syncProfile`, `syncUsername`). */
	export const PROFILE_FIELDS = ["username", "display_name", "email"] as const;
	export type ProfileField = (typeof PROFILE_FIELDS)[number];

	/** One provider: an entry of AUTH_OIDC_PROVIDERS_FILE, or the AUTH_OIDC_* settings. */
	export const ProviderSettings = z
		.strictObject({
			// In the callback URL, <APP_URL>/oidc/callback/<id>.
			id: z
				.string()
				.regex(/^[a-z0-9][a-z0-9_-]{0,31}$/, "Use 1–32 lower-case letters, digits, '-' and '_'"),
			// On the sign-in button: "Sign in with <name>".
			name: z.string().trim().min(1).max(64),
			// The provider's issuer, or the URL of its .well-known/openid-configuration. Links find their
			// provider by it (`OIDC.providerOf`).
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
			// verified the address and the account's owner verified it or an admin entered it.
			linkByEmail: z.boolean().default(false),
			// The account's display name and email follow the provider at every sign-in, and its user
			// can't change them.
			syncProfile: z.boolean().default(false),
			// With syncProfile, the username follows the provider too. Off by default: the username is
			// how the user signs in with a password, and the provider's may change.
			syncUsername: z.boolean().default(false),
			// A JMESPath expression over the claims that gives the role, like Grafana's
			// role_attribute_path, e.g. "contains(groups[*], 'app-admins') && 'admin' || 'user'".
			roleAttributePath: z.string().min(1).optional(),
			// Refuse the sign-in when the expression gives no role; otherwise the role is "user". With
			// skipRoleSync this only refuses new accounts: existing ones keep the role they have.
			roleAttributeStrict: z.boolean().default(false),
			// Only give new accounts their role: later sign-ins leave it to the app's admins.
			skipRoleSync: z.boolean().default(false),
		})
		.refine((settings) => !settings.syncUsername || settings.syncProfile, {
			message: "syncUsername needs syncProfile",
			path: ["syncUsername"],
		});
	export type ProviderSettings = z.output<typeof OIDC.ProviderSettings>;

	export interface Provider extends ProviderSettings {
		/** <APP_URL>/oidc/callback/<id>: register it at the provider. */
		redirectURI: string;
		roleExpression: ExpressionNode | null;
	}

	export type Purpose = "sign-in" | "link";

	/** Whom a new flow belongs to (`OIDC.start`). */
	export type FlowOwner =
		| {
				purpose: "sign-in";
				/** The client's rate-limit key (`getClientKey`); `null` when its address is unknown. */
				client: string | null;
		  }
		| {
				purpose: "link";
				/** The session that links: the only one that can finish it. */
				sessionID: string;
		  };

	/** Where to send the browser, and what it keeps to finish the flow. */
	export interface Started {
		authorization_url: string;
		binding: string;
	}

	/**
	 * Why a flow didn't finish: "expired" (unknown, used, too old, or from another browser),
	 * "denied" (cancelled or refused at the provider), "failed" (an answer that doesn't check out),
	 * "unreachable" (no answer, or the provider is down).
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

/** `issuer` as discovery compares it: as a URL, so `https://sso.example.com` ends in a slash. */
function normalizeIssuer(issuer: string) {
	try {
		return new URL(issuer).href;
	} catch {
		return issuer;
	}
}

/**
 * Whether `error` says the provider is down, not that its answer is wrong: no answer in time, a
 * server error (5xx), or the authorization endpoint's `server_error` and `temporarily_unavailable`
 * (its 500 and 503, which a redirect can't carry; RFC 6749 §4.1.2.1).
 */
function isProviderDown(error: unknown): boolean {
	if (error instanceof client.AuthorizationResponseError) {
		return error.error === "server_error" || error.error === "temporarily_unavailable";
	}
	if (
		error instanceof client.ResponseBodyError ||
		error instanceof client.WWWAuthenticateChallengeError
	) {
		return error.status >= 500;
	}
	if (error instanceof client.ClientError) {
		// openid-client's codes for a request that timed out or was aborted.
		if (error.code === "OAUTH_TIMEOUT" || error.code === "OAUTH_ABORT") return true;
		// A response that isn't an OAuth answer at all keeps the response as the cause.
		if (error.cause instanceof Response) return error.cause.status >= 500;
		// The answer began, but its body timed out or broke off: a parse error, caused by fetch's.
		const reading: any = error.cause instanceof Error ? error.cause.cause : null;
		return reading?.name === "TimeoutError" || reading?.code === "ECONNRESET";
	}
	return false;
}

/** `error` for the log: its message, with the OAuth error, the status or the causes that say more. */
function describeError(error: unknown) {
	if (!(error instanceof Error)) return String(error);
	if (error instanceof client.AuthorizationResponseError) return `${error.message} (${error.error})`;
	if (error instanceof client.ResponseBodyError) {
		return `${error.message} (HTTP ${error.status}: ${error.error})`;
	}
	if (error.cause instanceof Response) return `${error.message} (HTTP ${error.cause.status})`;
	const causes: string[] = [];
	for (let cause = error.cause; cause instanceof Error; cause = cause.cause) {
		causes.push(cause.message);
	}
	return [error.message, ...causes].join(": ");
}
