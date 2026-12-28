import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { eq } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { validator as zValidator } from "hono-openapi";
import { DB } from "../../../../../db";
import type { DrizzleDB } from "../../../../../db/utils";
import { Logger } from "../../../../../utils/logger";
import { Altcha } from "../../../../utils/altcha";
import { APIResponse } from "../../../../utils/api-res";
import { AuditLog } from "../../../../utils/auditLog";
import { AuthHandler, AuthUtils, SessionHandler } from "../../../../utils/authHandler";
import { getClientIP, getClientKey, getClientRateLimitKey } from "../../../../utils/clientIP";
import { EmailService } from "../../../../utils/email";
import { OIDC } from "../../../../utils/oidc";
import { Passkeys } from "../../../../utils/passkeys";
import { RateLimiter } from "../../../../utils/rateLimiter";
import { Registration } from "../../../../utils/registration";
import { WebAuthnModels } from "../../../../utils/shared-models/webauthn";
import { APIResponseSpec, APIRouteSpec } from "../../../../utils/specHelpers";
import { TwoFactor } from "../../../../utils/twoFactor";
import { DOCS_TAGS } from "../../docs";
import { AuthModel } from "./model";

// A password hash (argon2id, like real ones) to check against when the username is unknown, so a
// missing account takes as long as a wrong password and usernames can't be told apart by timing.
// Made once at module load, with the same cost as the stored hashes.
const DUMMY_PASSWORD_HASH = await Bun.password.hash("dummy-timing-constant");

// In-memory login rate limiting. An attempt is registered before the password check, so concurrent
// requests cannot all slip under a limit, and taken back when the login succeeds — the counters
// effectively count failures. Clients are counted by `getClientRateLimitKey`: IPv4 addresses as
// is, IPv6 addresses by /64.
const LOGIN_WINDOW_MS = 5 * 60 * 1000; // 5 minutes
const LOGIN_MAX_ATTEMPTS = 5; // per client + username
const LOGIN_MAX_CLIENT_ATTEMPTS = 20; // per client, across usernames
// Per username across clients. Past this, only clients without a failure for that username may
// try: a distributed attack gets one guess per new client, and the owner can still log in from a
// client where they have not mistyped in this window.
const LOGIN_USERNAME_ALERT_ATTEMPTS = 15;

const attemptsByClientAndUser = new RateLimiter({
	windowMs: LOGIN_WINDOW_MS,
	max: LOGIN_MAX_ATTEMPTS,
});
const attemptsByClient = new RateLimiter({
	windowMs: LOGIN_WINDOW_MS,
	max: LOGIN_MAX_CLIENT_ATTEMPTS,
});
const attemptsByUsername = new RateLimiter({
	windowMs: LOGIN_WINDOW_MS,
	max: LOGIN_USERNAME_ALERT_ATTEMPTS,
});

// Passkey options for the second step, per pending sign-in. Each sign-in also keeps at most a few
// open challenges (Passkeys.MAX_CHALLENGES_PER_OWNER).
const secondFactorOptionsBySignIn = new RateLimiter({ windowMs: 60 * 1000, max: 30 });

let warnedAboutMissingClientIP = false;

/**
 * Check the limits and register the attempt in one synchronous step (no await in between).
 * Returns `null` when the attempt is rate limited, otherwise a function that takes the attempt
 * back — call it once the login has succeeded.
 */
function tryRegisterLoginAttempt(clientIP: string | null, username: string): (() => void) | null {
	if (clientIP === null && !warnedAboutMissingClientIP) {
		warnedAboutMissingClientIP = true;
		Logger.warn(
			"Client IP unknown (no address, or a loopback peer such as a same-host reverse proxy): these logins share one rate-limit client. Behind a reverse proxy, set APPPREFIX_API_TRUST_PROXY=true and have the proxy append X-Forwarded-For.",
		);
	}

	const clientKey = clientIP === null ? null : getClientRateLimitKey(clientIP);
	// JSON keeps the pair unambiguous: IPv6 keys contain ':' and a login username can be any string.
	const clientUserKey = JSON.stringify([clientKey, username]);
	const clientUserAttempts = attemptsByClientAndUser.count(clientUserKey);

	const limited =
		clientUserAttempts >= LOGIN_MAX_ATTEMPTS ||
		// Without an address every visitor shares one client, so a per-client limit would block everyone.
		(clientKey !== null && attemptsByClient.isLimited(clientKey)) ||
		(clientUserAttempts > 0 && attemptsByUsername.isLimited(username));
	if (limited) return null;

	const clientUserEntry = attemptsByClientAndUser.hit(clientUserKey);
	const clientEntry = clientKey === null ? null : attemptsByClient.hit(clientKey);
	const usernameEntry = attemptsByUsername.hit(username);

	return () => {
		attemptsByClientAndUser.clear(clientUserEntry);
		if (clientEntry) attemptsByClient.release(clientEntry);
		attemptsByUsername.release(usernameEntry);
	};
}

export const router = new Hono().basePath("/auth");

const SIGN_IN_EXPIRED_MESSAGE = "This sign-in has expired. Sign in again.";

function refuseTooManyRequests(c: Context, retrySeconds: number, message: string) {
	c.header("Retry-After", retrySeconds.toString());
	return APIResponse.tooManyRequests(c, `${message} Try again in ${retrySeconds}s`);
}

/** Rolls back the transaction of a sign-in whose `complete` says it can't finish any more. */
class SignInGoneError extends Error {}

/**
 * Finish a sign-in that waits for its second factor: `prove` checks it in the transaction that
 * creates the session. A wrong one counts against the sign-in and, for a typed code, fails
 * `codeAttempt` (the account and the client); the caller releases the attempt otherwise.
 */
function finishPendingSignIn(
	c: Context,
	token: string,
	pending: TwoFactor.PendingSignIn,
	method: TwoFactor.Method,
	prove: (tx: DrizzleDB, user: DB.Models.User) => boolean,
	codeAttempt: TwoFactor.CodeAttempt | null = null,
) {
	const clientIP = getClientIP(c);

	const finish = (tx: DrizzleDB) => {
		const user = tx
			.select()
			.from(DB.Tables.users)
			.where(eq(DB.Tables.users.id, pending.userID))
			.get();
		// The password changed since: start over.
		if (!user || user.password_hash !== pending.passwordHash) return { refused: "restart" } as const;
		if (user.disabled_at !== null) return { refused: "disabled", user } as const;

		const now = Date.now();
		// A temporary password only matters when the sign-in started with it, not with a provider.
		const temporaryPassword =
			pending.provider === undefined && user.temporary_password_expires_at !== null;
		if (temporaryPassword && (user.temporary_password_expires_at ?? 0) <= now) {
			return { refused: "temporary_password_expired", user } as const;
		}

		if (!prove(tx, user)) return { refused: "invalid_code", user } as const;
		// What the sign-in left for after the second factor, e.g. a provider's role and profile;
		// `null` when what it relied on is gone since (the provider's link). Throwing rolls back, so
		// the code or passkey that `prove` just recorded isn't used up for nothing.
		const signedIn = pending.complete ? pending.complete(tx, user, c) : user;
		if (!signedIn) throw new SignInGoneError();

		const session = SessionHandler.createSession(signedIn.id, tx, {
			userAgent: c.req.header("User-Agent"),
			ip: clientIP,
			passwordChangeRequired: temporaryPassword,
			secondFactorAt: now,
		});
		tx
			.update(DB.Tables.users)
			.set({ last_login_at: now })
			.where(eq(DB.Tables.users.id, signedIn.id))
			.run();

		AuditLog.record(
			c,
			{
				action: "auth.login",
				actor: {
					type: "user",
					userID: signedIn.id,
					label: signedIn.username,
					authContextID: AuthUtils.getTokenParts(session.token)?.id,
				},
				details: {
					second_factor: method,
					...(pending.provider === undefined ? {} : { method: "oidc", provider: pending.provider }),
					...(temporaryPassword ? { temporary_password: true } : {}),
				},
			},
			tx,
		);
		return { session } as const;
	};

	let outcome: ReturnType<typeof finish>;
	try {
		outcome = DB.transaction(finish);
	} catch (error) {
		if (!(error instanceof SignInGoneError)) throw error;
		TwoFactor.finishSignIn(token);
		AuditLog.recordFailure(c, {
			action: "auth.login",
			outcome: "denied",
			target: { type: "user", id: pending.userID },
			details: { method: "oidc", provider: pending.provider, reason: "provider_link_gone" },
		});
		return APIResponse.badRequest(c, SIGN_IN_EXPIRED_MESSAGE);
	}

	if (outcome.refused) {
		if (outcome.refused === "restart") {
			TwoFactor.finishSignIn(token);
			return APIResponse.badRequest(c, SIGN_IN_EXPIRED_MESSAGE);
		}

		const target = { type: "user", id: outcome.user.id, label: outcome.user.username } as const;
		if (outcome.refused === "invalid_code") {
			TwoFactor.failSignIn(token);
			// Reaching the account's limit emails its owner.
			codeAttempt?.fail();
			AuditLog.recordFailure(c, {
				action: "auth.login",
				target,
				details: { reason: "invalid_second_factor", second_factor: method },
			});
			return APIResponse.unauthorized(
				c,
				method === "passkey" ? "The passkey couldn't be verified" : "Invalid code",
			);
		}

		TwoFactor.finishSignIn(token);
		AuditLog.recordFailure(c, {
			action: "auth.login",
			outcome: "denied",
			target,
			details: { reason: outcome.refused },
		});
		return outcome.refused === "disabled"
			? APIResponse.forbidden(c, "This account is disabled. Contact an administrator.")
			: APIResponse.forbidden(
					c,
					"This temporary password has expired. Ask an administrator for a new one.",
				);
	}

	TwoFactor.finishSignIn(token);
	return APIResponse.success(
		c,
		"Login successful",
		outcome.session satisfies AuthModel.Login.Response,
	);
}

router.post(
	"/login",

	APIRouteSpec.unauthenticated({
		summary: "User Login",
		description:
			"Authenticate a user with their username and password. An account with a second factor answers 202 instead: finish with POST /auth/login/second-factor.",
		tags: [DOCS_TAGS.AUTHENTICATION],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("Login successful", AuthModel.Login.Response),
			APIResponseSpec.accepted("Second factor required", AuthModel.SecondFactor.Pending),
			APIResponseSpec.unauthorized("Unauthorized: Invalid username or password"),
			APIResponseSpec.forbidden(
				"Password sign-in is turned off / The account is disabled / The temporary password has expired / The second factor can't be checked (only after the right password)",
			),
			APIResponseSpec.tooManyRequests("Too many login attempts. Try again later."),
		),
	}),

	zValidator("json", AuthModel.Login.Body),

	async (c) => {
		const authContext = AuthHandler.AuthContext.get(c) as AuthHandler.UnauthenticatedAuthContext;
		if (authContext.type !== "unauthenticated") {
			return APIResponse.forbidden(c, "You are already authenticated");
		}
		if (!AuthUtils.isLocalLoginEnabled()) {
			return APIResponse.forbidden(c, AuthUtils.LOCAL_LOGIN_OFF_MESSAGE);
		}

		const { username, password } = c.req.valid("json");

		try {
			const clientIP = getClientIP(c);
			const usernameKey = username.toLowerCase();

			const releaseLoginAttempt = tryRegisterLoginAttempt(clientIP, usernameKey);
			if (!releaseLoginAttempt) {
				AuditLog.recordFailure(c, {
					action: "auth.login",
					outcome: "denied",
					details: { reason: "rate_limited" },
				});
				const retrySeconds = Math.max(1, Math.ceil(LOGIN_WINDOW_MS / 1000));
				c.header("Retry-After", retrySeconds.toString());
				return APIResponse.tooManyRequests(c, `Too many login attempts. Try again in ${retrySeconds}s`);
			}

			const user = DB.instance()
				.select()
				.from(DB.Tables.users)
				.where(eq(DB.Tables.users.username, username))
				.get();
			if (!user || !user.has_password) {
				// The same password check as for a known account, so timing doesn't tell them apart.
				await Bun.password.verify("dummy-timing-constant", DUMMY_PASSWORD_HASH);
				// No target for an unknown name: it may be a password typed into the wrong field.
				AuditLog.recordFailure(c, {
					action: "auth.login",
					...(user ? { target: { type: "user", id: user.id, label: user.username } } : {}),
					details: { reason: user ? "no_password" : "invalid_credentials" },
				});
				return APIResponse.unauthorized(c, "Invalid username or password");
			}

			const passwordMatch = await Bun.password.verify(password, user.password_hash);
			if (!passwordMatch) {
				AuditLog.recordFailure(c, {
					action: "auth.login",
					target: { type: "user", id: user.id, label: user.username },
					details: { reason: "invalid_credentials" },
				});
				return APIResponse.unauthorized(c, "Invalid username or password");
			}

			// Checked again in the transaction that creates the session: a change committed while the
			// password hash ran (the account disabled, the password changed) is not skipped.
			const outcome = DB.transaction((tx) => {
				const current = tx.select().from(DB.Tables.users).where(eq(DB.Tables.users.id, user.id)).get();
				if (!current || current.password_hash !== user.password_hash) {
					return { refused: "invalid_credentials" } as const;
				}
				if (current.disabled_at !== null) {
					return { refused: "disabled" } as const;
				}

				const now = Date.now();
				const temporaryPassword = current.temporary_password_expires_at !== null;
				if (temporaryPassword && (current.temporary_password_expires_at ?? 0) <= now) {
					return { refused: "temporary_password_expired" } as const;
				}

				// With a second factor, the password only starts the sign-in.
				if (TwoFactor.isEnabled(user.id, tx)) {
					const methods = TwoFactor.methods(user.id, tx);
					if (methods.length === 0) return { refused: "second_factor_unavailable" } as const;
					return { secondFactor: methods } as const;
				}

				const session = SessionHandler.createSession(user.id, tx, {
					userAgent: c.req.header("User-Agent"),
					ip: clientIP,
					passwordChangeRequired: temporaryPassword,
				});

				tx
					.update(DB.Tables.users)
					.set({ last_login_at: now })
					.where(eq(DB.Tables.users.id, user.id))
					.run();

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
						details: temporaryPassword ? { temporary_password: true } : undefined,
					},
					tx,
				);
				return { session } as const;
			});

			if ("refused" in outcome) {
				// Only reached with the right password, so these may say what is wrong.
				const target = { type: "user", id: user.id, label: user.username } as const;
				switch (outcome.refused) {
					case "invalid_credentials":
						AuditLog.recordFailure(c, {
							action: "auth.login",
							target,
							details: { reason: "invalid_credentials" },
						});
						return APIResponse.unauthorized(c, "Invalid username or password");
					case "disabled":
						AuditLog.recordFailure(c, {
							action: "auth.login",
							outcome: "denied",
							target,
							details: { reason: "disabled" },
						});
						return APIResponse.forbidden(c, "This account is disabled. Contact an administrator.");
					case "temporary_password_expired":
						AuditLog.recordFailure(c, {
							action: "auth.login",
							outcome: "denied",
							target,
							details: { reason: "temporary_password_expired" },
						});
						return APIResponse.forbidden(
							c,
							"This temporary password has expired. Ask an administrator for a new one.",
						);
					case "second_factor_unavailable":
						// TOTP without AUTH_SECRET_KEY (or a changed one), and no recovery codes left.
						AuditLog.recordFailure(c, {
							action: "auth.login",
							outcome: "denied",
							target,
							details: { reason: "second_factor_unavailable" },
						});
						return APIResponse.forbidden(
							c,
							"Your second factor can't be checked right now. Ask an administrator to reset it.",
						);
				}
			}

			releaseLoginAttempt();

			if (outcome.secondFactor) {
				const pending = TwoFactor.startSignIn(
					{ userID: user.id, passwordHash: user.password_hash },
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

			const { session } = outcome;

			return APIResponse.success(c, "Login successful", session satisfies AuthModel.Login.Response);
		} catch (error: any) {
			Logger.error("Failed to create session", error.stack || error.message || error);
			return APIResponse.serverError(c, "Failed to create session");
		}
	},
);

router.post(
	"/login/second-factor",

	APIRouteSpec.unauthenticated({
		summary: "Second sign-in step",
		description:
			"Finish a sign-in that POST /auth/login or POST /auth/oidc/{provider}/callback answered with 202: a code from the authenticator app (`totp`) or a recovery code. A sign-in takes 5 wrong second factors. An account takes 5 wrong codes within 15 minutes, counted together with password resets and confirmations; then its owner gets an email, and only a passkey works until the window ends. A client takes 10.",
		tags: [DOCS_TAGS.AUTHENTICATION],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("Login successful", AuthModel.Login.Response),
			APIResponseSpec.unauthorized("Invalid code"),
			APIResponseSpec.forbidden("The account is disabled / The temporary password has expired"),
			APIResponseSpec.tooManyRequests("Too many wrong codes. Try again later."),
		),
	}),

	zValidator("json", AuthModel.SecondFactor.Body),

	async (c) => {
		if (AuthHandler.AuthContext.get(c).type !== "unauthenticated") {
			return APIResponse.forbidden(c, "You are already authenticated");
		}

		const { token, method, code } = c.req.valid("json");
		const pending = TwoFactor.findSignIn(token);
		if (!pending) {
			return APIResponse.badRequest(c, SIGN_IN_EXPIRED_MESSAGE);
		}

		// Counted before the check, so parallel requests can't all get past the limits.
		const clientKey = getClientKey(c);
		const codeAttempt = TwoFactor.tryCodeAttempt(pending.userID, clientKey);
		if (!codeAttempt) {
			const retrySeconds = TwoFactor.codeRetryAfterSeconds(pending.userID, clientKey);
			return refuseTooManyRequests(c, retrySeconds, "Too many wrong codes.");
		}
		try {
			return finishPendingSignIn(
				c,
				token,
				pending,
				method,
				(tx, user) => TwoFactor.check(user.id, method, code, tx),
				codeAttempt,
			);
		} finally {
			// Unless the code was wrong, it doesn't count.
			codeAttempt.release();
		}
	},
);

router.post(
	"/login/second-factor/passkey/options",

	APIRouteSpec.unauthenticated({
		summary: "Passkey for the second sign-in step",
		description:
			"Options for navigator.credentials.get() that only the account's passkeys can answer, for a sign-in that POST /auth/login or POST /auth/oidc/{provider}/callback answered with 202.",
		tags: [DOCS_TAGS.AUTHENTICATION],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("Passkey options created", WebAuthnModels.RequestOptions),
			APIResponseSpec.conflict("Conflict: The account has no passkey"),
			APIResponseSpec.tooManyRequests("Too many requests. Try again later."),
		),
	}),

	zValidator("json", AuthModel.SecondFactor.Passkey.OptionsBody),

	async (c) => {
		if (AuthHandler.AuthContext.get(c).type !== "unauthenticated") {
			return APIResponse.forbidden(c, "You are already authenticated");
		}

		const { token } = c.req.valid("json");
		const pending = TwoFactor.findSignIn(token);
		if (!pending) {
			return APIResponse.badRequest(c, SIGN_IN_EXPIRED_MESSAGE);
		}
		if (Passkeys.count(pending.userID) === 0) {
			return APIResponse.conflict(c, "The account has no passkey");
		}
		const signInKey = TwoFactor.hashSignInToken(token);
		if (!secondFactorOptionsBySignIn.tryHit(signInKey)) {
			const retrySeconds = secondFactorOptionsBySignIn.retryAfterSeconds(signInKey);
			return refuseTooManyRequests(c, retrySeconds, "Too many requests.");
		}

		const options = await Passkeys.authenticationOptions(
			{ purpose: "second-factor", signInToken: signInKey },
			{ userID: pending.userID },
		);
		return APIResponse.success(c, "Passkey options created", options);
	},
);

router.post(
	"/login/second-factor/passkey",

	APIRouteSpec.unauthenticated({
		summary: "Second sign-in step with a passkey",
		description:
			"Finish a sign-in that POST /auth/login or POST /auth/oidc/{provider}/callback answered with 202 with what startAuthentication() returned for the options of POST /auth/login/second-factor/passkey/options. A passkey can't be guessed: it works even when the account's wrong codes are used up, and a failed one counts only against the sign-in.",
		tags: [DOCS_TAGS.AUTHENTICATION],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("Login successful", AuthModel.Login.Response),
			APIResponseSpec.unauthorized("The passkey couldn't be verified"),
			APIResponseSpec.forbidden("The account is disabled / The temporary password has expired"),
		),
	}),

	zValidator("json", AuthModel.SecondFactor.Passkey.Body),

	async (c) => {
		if (AuthHandler.AuthContext.get(c).type !== "unauthenticated") {
			return APIResponse.forbidden(c, "You are already authenticated");
		}

		const { token, response } = c.req.valid("json");
		const pending = TwoFactor.findSignIn(token);
		if (!pending) {
			return APIResponse.badRequest(c, SIGN_IN_EXPIRED_MESSAGE);
		}

		// No code limit: a passkey can't be guessed, so it still works when typed codes are blocked.
		const verified = await Passkeys.verifyAuthentication(
			response as AuthenticationResponseJSON,
			{ purpose: "second-factor", signInToken: TwoFactor.hashSignInToken(token) },
			pending.userID,
		);
		// The sign-in may have ended while the passkey was checked.
		const current = TwoFactor.findSignIn(token);
		if (!current) {
			return APIResponse.badRequest(c, SIGN_IN_EXPIRED_MESSAGE);
		}

		return finishPendingSignIn(
			c,
			token,
			current,
			"passkey",
			(tx) => verified !== null && Passkeys.recordUse(verified, tx),
		);
	},
);

router.get(
	"/methods",

	APIRouteSpec.unauthenticated({
		summary: "Sign-in and registration methods",
		description:
			"What the login and sign-up pages offer: local sign-in, the registration mode in effect, whether email works, passkeys and external providers (sign in with POST /auth/oidc/{provider}/start).",
		tags: [DOCS_TAGS.AUTHENTICATION],

		responses: APIResponseSpec.describeBasic(
			APIResponseSpec.success("Methods retrieved successfully", AuthModel.Methods.Response),
		),
	}),

	async (c) => {
		return APIResponse.success(c, "Methods retrieved successfully", {
			local_login: AuthUtils.isLocalLoginEnabled(),
			registration: Registration.mode(),
			email: EmailService.isEnabled(),
			altcha: Registration.mode() !== "closed" && Altcha.isEnabled(),
			passkeys: true,
			providers: OIDC.providers().map(({ id, name }) => ({ id, name })),
		} satisfies AuthModel.Methods.Response);
	},
);

router.get(
	"/session",

	APIRouteSpec.authenticated({
		summary: "Get Current Session",
		description: "Retrieve the current user's session information",
		tags: [DOCS_TAGS.AUTHENTICATION],

		responses: APIResponseSpec.describeBasic(
			APIResponseSpec.success("Session info retrieved successfully", AuthModel.Session.Response),
			APIResponseSpec.unauthorized(
				"Unauthorized: Invalid or missing session token / Your Auth Context is not a session",
			),
		),
	}),

	async (c) => {
		const authContext = AuthHandler.AuthContext.get(c);
		if (authContext.type !== "session") {
			return APIResponse.unauthorized(c, "Your Auth Context is not a session");
		}

		return APIResponse.success(c, "Session info retrieved successfully", {
			user_id: authContext.user_id,
			user_role: authContext.user_role,
			created_at: authContext.created_at,
			expires_at: authContext.expires_at,
		} satisfies AuthModel.Session.Response);
	},
);

router.post(
	"/logout",

	APIRouteSpec.authenticated({
		summary: "User Logout",
		description: "Invalidate the current user's session",
		tags: [DOCS_TAGS.AUTHENTICATION],

		responses: APIResponseSpec.describeBasic(
			APIResponseSpec.successNoData("Logout successful"),
			APIResponseSpec.unauthorized(
				"Unauthorized: Invalid or missing session token / Your Auth Context is not a session",
			),
		),
	}),

	async (c) => {
		const authContext = AuthHandler.AuthContext.get(c);

		if (authContext.type !== "session") {
			return APIResponse.unauthorized(c, "Your Auth Context is not a session");
		}

		DB.transaction((tx) => {
			SessionHandler.inValidateSession(authContext.id, tx);
			AuditLog.record(c, { action: "auth.logout" }, tx);
		});

		return APIResponse.successNoData(c, "Logout successful");
	},
);

router.route("/", (await import("./reset-password")).router);
router.route("/", (await import("./invitations")).router);
router.route("/", (await import("./signup")).router);
router.route("/", (await import("./email")).router);
router.route("/", (await import("./passkey")).router);
router.route("/", (await import("./oidc")).router);
