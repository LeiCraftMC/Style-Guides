import { eq, sql } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { validator as zValidator } from "hono-openapi";
import { DB } from "../../../../../../db";
import type { DrizzleDB } from "../../../../../../db/utils";
import { ConfigHandler } from "../../../../../../utils/config";
import { LCrypt } from "../../../../../../utils/crypto/lcrypt";
import { Logger } from "../../../../../../utils/logger";
import { AdminGrants } from "../../../../../utils/adminGrants";
import { APIResponse } from "../../../../../utils/api-res";
import { AuditLog } from "../../../../../utils/auditLog";
import { AuthHandler, AuthUtils, SessionHandler } from "../../../../../utils/authHandler";
import { getClientIP, getClientKey } from "../../../../../utils/clientIP";
import { EmailService } from "../../../../../utils/email";
import { OIDC } from "../../../../../utils/oidc";
import { RateLimiter } from "../../../../../utils/rateLimiter";
import { OIDCModels } from "../../../../../utils/shared-models/oidc";
import { APIResponseSpec, APIRouteSpec } from "../../../../../utils/specHelpers";
import { TwoFactor } from "../../../../../utils/twoFactor";
import { DOCS_TAGS } from "../../../docs";
import { AuthModel } from "../model";

// Each start keeps a flow in memory for 15 minutes (`OIDC.start`): 30 per client and minute.
const startsByClient = new RateLimiter({ windowMs: 60 * 1000, max: 30 });

// Signing in with an OpenID Connect provider (docs/10 › Sign-in with a provider).
export const router = new Hono().basePath("/oidc");

router.post(
	"/:provider/start",

	APIRouteSpec.unauthenticated({
		summary: "Sign in with a provider: start",
		description:
			"Where to send the browser to sign in at the provider. The provider sends it back to <APP_URL>/oidc/callback/<provider>; finish there with POST /auth/oidc/{provider}/callback within 15 minutes. 30 starts per client per minute.",
		tags: [DOCS_TAGS.AUTHENTICATION],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("Sign-in started", OIDCModels.Start),
			APIResponseSpec.forbidden("You are already authenticated"),
			APIResponseSpec.notFound("No such provider"),
			APIResponseSpec.tooManyRequests("Too many requests. Try again later."),
			APIResponseSpec.badGateway("The provider can't be reached"),
		),
	}),

	zValidator("param", OIDCModels.Params),

	async (c) => {
		if (AuthHandler.AuthContext.get(c).type !== "unauthenticated") {
			return APIResponse.forbidden(c, "You are already authenticated");
		}
		// @ts-ignore - hono-openapi does not type "param" yet
		const params = c.req.valid("param") as OIDCModels.Params;
		const provider = OIDC.find(params.provider);
		if (!provider) return APIResponse.notFound(c, "No such provider");

		const clientKey = getClientKey(c);
		if (clientKey !== null && !startsByClient.tryHit(clientKey)) {
			const retrySeconds = startsByClient.retryAfterSeconds(clientKey);
			c.header("Retry-After", retrySeconds.toString());
			return APIResponse.tooManyRequests(c, `Too many requests. Try again in ${retrySeconds}s`);
		}

		let started: OIDC.Started;
		try {
			started = await OIDC.start(provider, { purpose: "sign-in", client: clientKey });
		} catch (error) {
			const { message } = OIDC.describeFailure(provider, OIDC.failureOf(provider, error), "sign-in");
			return APIResponse.badGateway(c, message);
		}
		return APIResponse.success(c, "Sign-in started", started satisfies OIDCModels.Start);
	},
);

router.post(
	"/:provider/callback",

	APIRouteSpec.unauthenticated({
		summary: "Sign in with a provider: finish",
		description:
			"Finish the sign-in with the query the provider sent the browser back with. Signs in the linked account; without one, links the account with the same email address or creates one, where the provider's settings allow it. Linking by email needs an address the provider verified, and the account's own verified or entered by an admin. An account that asks for its second factor after a provider sign-in answers 202, like POST /auth/login: the role and profile from the provider apply once that step is done.",
		tags: [DOCS_TAGS.AUTHENTICATION],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("Login successful", AuthModel.Login.Response),
			APIResponseSpec.accepted("Second factor required", AuthModel.SecondFactor.Pending),
			APIResponseSpec.badRequest(
				"The sign-in expired, was cancelled or failed / Syntax or validation error in request",
			),
			APIResponseSpec.forbidden(
				"You are already authenticated / No account is linked and none can be created / The account is disabled / No role",
			),
			APIResponseSpec.notFound("No such provider"),
			APIResponseSpec.conflict("An account with this email address exists"),
			APIResponseSpec.badGateway("The provider can't be reached"),
		),
	}),

	zValidator("param", OIDCModels.Params),
	zValidator("json", OIDCModels.CallbackBody),

	async (c) => {
		if (AuthHandler.AuthContext.get(c).type !== "unauthenticated") {
			return APIResponse.forbidden(c, "You are already authenticated");
		}
		// @ts-ignore - hono-openapi does not type "param" yet
		const params = c.req.valid("param") as OIDCModels.Params;
		const provider = OIDC.find(params.provider);
		if (!provider) return APIResponse.notFound(c, "No such provider");

		const { query, binding } = c.req.valid("json");
		const result = await OIDC.finish(provider, "sign-in", query, binding);
		if (result.refused) {
			AuditLog.recordFailure(c, {
				action: "auth.login",
				details: { method: "oidc", provider: provider.id, reason: `oidc_${result.refused}` },
			});
			const { status, message } = OIDC.describeFailure(provider, result.refused, "sign-in");
			return status === 502 ? APIResponse.badGateway(c, message) : APIResponse.badRequest(c, message);
		}
		const { identity } = result;

		// A new account's unusable password, for a first sign-in only; hashed before the
		// transaction, which must not await.
		const passwordHash =
			provider.createUsers && !OIDC.findLink(identity)
				? await Bun.password.hash(LCrypt.randomBytes(32).toString("hex"))
				: null;

		try {
			const outcome = DB.transaction((tx) => signIn(c, tx, provider, identity, passwordHash));

			if (outcome.refused) {
				return refuse(c, provider, outcome.refused, outcome.user ?? null);
			}
			if (outcome.secondFactor) {
				const { role } = outcome;
				const pending = TwoFactor.startSignIn(
					{
						userID: outcome.user.id,
						passwordHash: outcome.user.password_hash,
						provider: provider.id,
						// Runs once the second factor is proven, in the transaction that creates the session.
						complete: (tx, user, finishing) =>
							completeSignIn(finishing, tx, provider, identity, user, role),
					},
					getClientKey(c),
				);
				return APIResponse.accepted(c, "Second factor required", {
					second_factor: {
						token: pending.token,
						methods: outcome.secondFactor,
						expires_at: pending.expiresAt,
					},
				} satisfies AuthModel.SecondFactor.Pending);
			}
			return APIResponse.success(
				c,
				"Login successful",
				outcome.session satisfies AuthModel.Login.Response,
			);
		} catch (error: any) {
			Logger.error("Failed to sign in with a provider", error.stack || error.message || error);
			return APIResponse.serverError(c, "Failed to create session");
		}
	},
);

/**
 * Who `identity` signs in as: the linked account; else, the first time, an account with the same
 * email (`linkByEmail`) or a new one (`createUsers`). Every refusal comes before the first write.
 * When the account asks for its own second factor, nothing is written until that factor is
 * proven (`completeSignIn`): someone who only has the provider account changes nothing. Otherwise
 * the role and profile follow the provider where it says so, and the sign-in ends in a session.
 */
function signIn(
	c: Context,
	tx: DrizzleDB,
	provider: OIDC.Provider,
	identity: OIDC.Identity,
	passwordHash: string | null,
) {
	const users = DB.Tables.users;
	const link = OIDC.findLink(identity, tx);
	let user = link ? tx.select().from(users).where(eq(users.id, link.user_id)).get() : undefined;
	let linkedByEmail = false;

	if (!user && provider.linkByEmail && identity.email !== null && identity.emailVerified) {
		const match = tx
			.select()
			.from(users)
			.where(eq(sql`lower(${users.email})`, identity.email))
			.get();
		if (match) {
			// Only an address the owner proved (a confirmation link, an invitation) or an admin entered.
			// Anyone can type in any other (a change while email is off), and nobody chose the first
			// admin's placeholder: linking it would hand the account to whoever has that address at
			// the provider.
			if (match.email_verified_at === null && !match.email_set_by_admin) {
				return { refused: "account_email_unverified", user: match } as const;
			}
			// The provider can't stand in for a second factor the owner set up: they link it themselves.
			if (TwoFactor.isEnabled(match.id, tx)) {
				return { refused: "has_second_factor", user: match } as const;
			}
			if (OIDC.isLinked(match.id, provider, identity.issuer, tx)) {
				return { refused: "linked_elsewhere", user: match } as const;
			}
			user = match;
			linkedByEmail = true;
		}
	}
	if (user?.disabled_at != null) return { refused: "disabled", user } as const;

	// The role from the claims, or `null` where the provider leaves it alone. With skipRoleSync an
	// existing account keeps its role, so roleAttributeStrict only refuses a new account.
	const mappedRole = OIDC.roleFrom(provider, identity);
	const syncsRole = mappedRole !== undefined && (!user || !provider.skipRoleSync);
	if (syncsRole && mappedRole === null && provider.roleAttributeStrict) {
		return { refused: "no_role", user } as const;
	}
	const role = syncsRole ? (mappedRole ?? "user") : null;

	// The account's own second factor, after the provider's sign-in: for everyone, or if it asks.
	const asksSecondFactor = Boolean(
		ConfigHandler.getConfig()?.AUTH_OIDC_REQUIRE_LOCAL_2FA || user?.second_factor_after_oidc,
	);
	if (user && asksSecondFactor && TwoFactor.isEnabled(user.id, tx)) {
		const methods = TwoFactor.methods(user.id, tx);
		if (methods.length === 0) return { refused: "second_factor_unavailable", user } as const;
		return { secondFactor: methods, user, role } as const;
	}

	if (!user) {
		if (!provider.createUsers || passwordHash === null) return { refused: "not_linked" } as const;
		const email = identity.email;
		if (email === null) return { refused: "no_email" } as const;
		const domain = email.slice(email.lastIndexOf("@") + 1);
		if (
			provider.emailDomains.length > 0 &&
			!(identity.emailVerified && provider.emailDomains.includes(domain))
		) {
			return { refused: "email_domain" } as const;
		}
		const taken = tx
			.select({ id: users.id })
			.from(users)
			.where(eq(sql`lower(${users.email})`, email))
			.get();
		if (taken) return { refused: "email_taken" } as const;

		user = OIDC.createUser({ ...identity, email }, role ?? "user", passwordHash, tx);
		AuditLog.record(
			c,
			{
				action: "account.signup",
				actor: { type: "user", userID: user.id, label: user.username },
				target: { type: "user", id: user.id, label: user.username },
				details: { method: "oidc", provider: provider.id, role: user.role },
			},
			tx,
		);
	} else {
		user = applyProvider(c, tx, provider, identity, user, role, link ?? null);
	}

	const now = Date.now();
	if (link) {
		recordLinkUse(tx, link.id, provider, identity, now);
	} else {
		const created = OIDC.createLink(user.id, provider, identity, tx, now);
		AuditLog.record(
			c,
			{
				action: "oidc_link.create",
				actor: { type: "user", userID: user.id, label: user.username },
				target: { type: "oidc_link", id: created.id, label: provider.name },
				details: { provider: provider.id, ...(linkedByEmail ? { by_email: true } : {}) },
			},
			tx,
		);
		// An existing account just got a new way in; a new account needs no notice.
		if (linkedByEmail) {
			EmailService.notifySecurityChange(
				user.id,
				{ kind: "provider_linked", provider: provider.name },
				tx,
			);
		}
	}

	const session = SessionHandler.createSession(user.id, tx, {
		userAgent: c.req.header("User-Agent"),
		ip: getClientIP(c),
		// The provider's sign-in counts as the second factor, unless the account's own is asked for.
		secondFactorAt: asksSecondFactor ? null : now,
	});
	tx.update(users).set({ last_login_at: now }).where(eq(users.id, user.id)).run();
	AuditLog.record(
		c,
		{
			action: "auth.login",
			actor: {
				type: "user",
				userID: user.id,
				label: user.username,
				authContextID: AuthUtils.getTokenParts(session.token)?.id,
			},
			details: { method: "oidc", provider: provider.id },
		},
		tx,
	);
	return { session, user } as const;
}

/**
 * The rest of a sign-in that waited for the account's own second factor, in the transaction that
 * finishes it (`c` is that request): the role and profile from the provider and the link's last
 * use, against the account as it is now. `null` ends the sign-in when the link is gone since: the
 * provider no longer signs in to this account.
 */
function completeSignIn(
	c: Context,
	tx: DrizzleDB,
	provider: OIDC.Provider,
	identity: OIDC.Identity,
	user: DB.Models.User,
	role: DB.Models.User["role"] | null,
): DB.Models.User | null {
	const link = OIDC.findLink(identity, tx);
	if (!link || link.user_id !== user.id) return null;
	const updated = applyProvider(c, tx, provider, identity, user, role, link);
	recordLinkUse(tx, link.id, provider, identity, Date.now());
	return updated;
}

/**
 * What the provider keeps of an account it signs in to: `role` (`null`: the role stays) and, with
 * `syncProfile`, the profile. `link` is the link before this sign-in, `null` when it makes it.
 * Returns the user as it is now.
 */
function applyProvider(
	c: Context,
	tx: DrizzleDB,
	provider: OIDC.Provider,
	identity: OIDC.Identity,
	user: DB.Models.User,
	role: DB.Models.User["role"] | null,
	link: DB.Models.OidcLink | null,
): DB.Models.User {
	const withRole =
		role !== null && role !== user.role ? syncRole(c, tx, provider, user, role) : user;
	return OIDC.syncProfile(c, provider, withRole, identity, link, tx);
}

function recordLinkUse(
	tx: DrizzleDB,
	linkID: number,
	provider: OIDC.Provider,
	identity: OIDC.Identity,
	now: number,
) {
	tx
		.update(DB.Tables.oidcLinks)
		.set({ last_used_at: now, email: identity.email, configured_issuer: provider.issuer })
		.where(eq(DB.Tables.oidcLinks.id, linkID))
		.run();
}

/** Give the user the role the provider maps them to; the last active admin stays one. */
function syncRole(
	c: Context,
	tx: DrizzleDB,
	provider: OIDC.Provider,
	user: DB.Models.User,
	role: DB.Models.User["role"],
): DB.Models.User {
	if (user.role === "admin" && AuthUtils.isLastAdmin(user.id, tx)) {
		Logger.warn(
			`${provider.name} gives the last active administrator (user ${user.id}) the role "${role}"; they stay an admin.`,
		);
		return user;
	}
	tx.update(DB.Tables.users).set({ role }).where(eq(DB.Tables.users.id, user.id)).run();
	AuthHandler.changeUserRoleInAuthContexts(user.id, role, tx);
	AuditLog.record(
		c,
		{
			action: "user.update",
			actor: { type: "system" },
			target: { type: "user", id: user.id, label: user.username },
			details: { role: { from: user.role, to: role }, provider: provider.id },
		},
		tx,
	);
	if (user.role === "admin") AdminGrants.revoke(null, user.id, "demoted", tx);
	return { ...user, role };
}

type Refusal =
	| "not_linked"
	| "no_email"
	| "email_domain"
	| "email_taken"
	| "account_email_unverified"
	| "has_second_factor"
	| "linked_elsewhere"
	| "disabled"
	| "no_role"
	| "second_factor_unavailable";

function refuse(c: Context, provider: OIDC.Provider, reason: Refusal, user: DB.Models.User | null) {
	const denied = ["disabled", "no_role", "email_domain", "second_factor_unavailable"].includes(
		reason,
	);
	AuditLog.recordFailure(c, {
		action: "auth.login",
		outcome: denied ? "denied" : "failure",
		...(user ? { target: { type: "user", id: user.id, label: user.username } } : {}),
		details: { method: "oidc", provider: provider.id, reason },
	});

	// With password sign-in off there may be no other way: an administrator has to help then.
	const linkInstead = `Sign in another way and link ${provider.name} in your security settings, or ask an administrator.`;
	switch (reason) {
		case "not_linked":
			return APIResponse.forbidden(
				c,
				`No account is linked to this ${provider.name} account. ${linkInstead}`,
			);
		case "no_email":
			return APIResponse.forbidden(
				c,
				`${provider.name} didn't share an email address, which a new account needs.`,
			);
		case "email_domain":
			return APIResponse.forbidden(c, "Accounts can't be created for this email address.");
		case "email_taken":
		case "account_email_unverified":
		case "has_second_factor":
			return APIResponse.conflict(c, `An account with this email address exists. ${linkInstead}`);
		case "linked_elsewhere":
			return APIResponse.conflict(
				c,
				`The account with this email address is linked to another ${provider.name} account. Ask an administrator.`,
			);
		case "disabled":
			return APIResponse.forbidden(c, "This account is disabled. Contact an administrator.");
		case "no_role":
			return APIResponse.forbidden(c, `Your ${provider.name} account has no access to this app.`);
		case "second_factor_unavailable":
			return APIResponse.forbidden(
				c,
				"Your second factor can't be checked right now. Ask an administrator to reset it.",
			);
	}
}
