import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { validator as zValidator } from "hono-openapi";
import { DB } from "../../../../../db";
import { Logger } from "../../../../../utils/logger";
import { Altcha } from "../../../../utils/altcha";
import { APIResponse } from "../../../../utils/api-res";
import { AuditLog } from "../../../../utils/auditLog";
import { AuthHandler, AuthUtils, SessionHandler } from "../../../../utils/authHandler";
import { getClientIP, getClientRateLimitKey } from "../../../../utils/clientIP";
import { EmailService } from "../../../../utils/email";
import { RateLimiter } from "../../../../utils/rateLimiter";
import { Registration } from "../../../../utils/registration";
import { APIResponseSpec, APIRouteSpec } from "../../../../utils/specHelpers";
import { DOCS_TAGS } from "../../docs";
import { AuthModel } from "./model";

// Dummy bcrypt hash for timing-normalized login failures — prevents username enumeration
// Generated once at module load so it's a valid, cost-equivalent hash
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

router.post(
	"/login",

	APIRouteSpec.unauthenticated({
		summary: "User Login",
		description: "Authenticate a user with their username and password",
		tags: [DOCS_TAGS.AUTHENTICATION],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("Login successful", AuthModel.Login.Response),
			APIResponseSpec.unauthorized("Unauthorized: Invalid username or password"),
			APIResponseSpec.forbidden(
				"The account is disabled / The temporary password has expired (only after the right password)",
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
			if (!user) {
				// Timing-normalized: always run a bcrypt call to prevent username enumeration
				await Bun.password.verify("dummy-timing-constant", DUMMY_PASSWORD_HASH);
				// No target: the typed name is not an account, and may be a password typed into the wrong field.
				AuditLog.recordFailure(c, {
					action: "auth.login",
					details: { reason: "invalid_credentials" },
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
				}
			}

			releaseLoginAttempt();
			const { session } = outcome;

			return APIResponse.success(c, "Login successful", session satisfies AuthModel.Login.Response);
		} catch (error: any) {
			Logger.error("Failed to create session", error.stack || error.message || error);
			return APIResponse.serverError(c, "Failed to create session");
		}
	},
);

router.get(
	"/methods",

	APIRouteSpec.unauthenticated({
		summary: "Sign-in and registration methods",
		description:
			"What the login and sign-up pages offer: local sign-in, the registration mode in effect, whether email works, passkeys and external providers.",
		tags: [DOCS_TAGS.AUTHENTICATION],

		responses: APIResponseSpec.describeBasic(
			APIResponseSpec.success("Methods retrieved successfully", AuthModel.Methods.Response),
		),
	}),

	async (c) => {
		return APIResponse.success(c, "Methods retrieved successfully", {
			local_login: true,
			registration: Registration.mode(),
			email: EmailService.isEnabled(),
			altcha: Registration.mode() !== "closed" && Altcha.isEnabled(),
			passkeys: false,
			providers: [],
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
