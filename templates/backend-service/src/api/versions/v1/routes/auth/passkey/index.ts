import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { eq } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { validator as zValidator } from "hono-openapi";
import { DB } from "../../../../../../db";
import { APIResponse } from "../../../../../utils/api-res";
import { AuditLog } from "../../../../../utils/auditLog";
import { AuthHandler, AuthUtils, SessionHandler } from "../../../../../utils/authHandler";
import { getClientIP, getClientRateLimitKey } from "../../../../../utils/clientIP";
import { Passkeys } from "../../../../../utils/passkeys";
import { RateLimiter } from "../../../../../utils/rateLimiter";
import { WebAuthnModels } from "../../../../../utils/shared-models/webauthn";
import { APIResponseSpec, APIRouteSpec } from "../../../../../utils/specHelpers";
import { DOCS_TAGS } from "../../../docs";
import { AuthModel } from "../model";

const MINUTE_MS = 60 * 1000;

// Each challenge is remembered for 5 minutes; per client, so no one fills the memory.
const optionsByClient = new RateLimiter({ windowMs: MINUTE_MS, max: 30 });
// Answers that don't verify, per client.
const failuresByClient = new RateLimiter({ windowMs: 15 * MINUTE_MS, max: 10 });

function clientKeyOf(c: Context) {
	const ip = getClientIP(c);
	return ip === null ? null : getClientRateLimitKey(ip);
}

function tooMany(c: Context, limiter: RateLimiter, clientKey: string) {
	const retrySeconds = limiter.retryAfterSeconds(clientKey);
	c.header("Retry-After", retrySeconds.toString());
	return APIResponse.tooManyRequests(c, `Too many requests. Try again in ${retrySeconds}s`);
}

// Signing in with a passkey alone (docs/10 › Passkeys): it is two factors by itself.
export const router = new Hono().basePath("/passkey");

router.post(
	"/options",

	APIRouteSpec.unauthenticated({
		summary: "Sign in with a passkey: options",
		description:
			"Options for navigator.credentials.get() that any passkey of this app can answer, without a username; also for the browser's passkey autofill. Answer with POST /auth/passkey within 5 minutes.",
		tags: [DOCS_TAGS.AUTHENTICATION],

		responses: APIResponseSpec.describeBasic(
			APIResponseSpec.success("Passkey options created", WebAuthnModels.RequestOptions),
			APIResponseSpec.forbidden("You are already authenticated"),
			APIResponseSpec.tooManyRequests("Too many requests. Try again later."),
		),
	}),

	async (c) => {
		if (AuthHandler.AuthContext.get(c).type !== "unauthenticated") {
			return APIResponse.forbidden(c, "You are already authenticated");
		}
		const clientKey = clientKeyOf(c);
		if (clientKey !== null && !optionsByClient.tryHit(clientKey)) {
			return tooMany(c, optionsByClient, clientKey);
		}

		const options = await Passkeys.authenticationOptions({ purpose: "sign-in" });
		return APIResponse.success(c, "Passkey options created", options);
	},
);

router.post(
	"/",

	APIRouteSpec.unauthenticated({
		summary: "Sign in with a passkey",
		description:
			"Sign in with what startAuthentication() returned for the options of POST /auth/passkey/options. The passkey checked the device's PIN or biometrics, so it counts as the second factor too.",
		tags: [DOCS_TAGS.AUTHENTICATION],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("Login successful", AuthModel.Login.Response),
			APIResponseSpec.unauthorized("This passkey can't sign you in"),
			APIResponseSpec.forbidden("You are already authenticated / The account is disabled"),
			APIResponseSpec.tooManyRequests("Too many requests. Try again later."),
		),
	}),

	zValidator("json", AuthModel.Passkey.Body),

	async (c) => {
		if (AuthHandler.AuthContext.get(c).type !== "unauthenticated") {
			return APIResponse.forbidden(c, "You are already authenticated");
		}
		const clientKey = clientKeyOf(c);
		if (clientKey !== null && failuresByClient.isLimited(clientKey)) {
			return tooMany(c, failuresByClient, clientKey);
		}

		const { response } = c.req.valid("json");
		const verified = await Passkeys.verifyAuthentication(response as AuthenticationResponseJSON, {
			purpose: "sign-in",
		});

		const outcome = DB.transaction((tx) => {
			if (!verified) return { refused: "invalid" } as const;
			const user = tx
				.select()
				.from(DB.Tables.users)
				.where(eq(DB.Tables.users.id, verified.passkey.user_id))
				.get();
			// The passkey was removed while it was checked.
			if (!user || !Passkeys.recordUse(verified, tx)) return { refused: "invalid" } as const;
			if (user.disabled_at !== null) return { refused: "disabled", user } as const;

			const now = Date.now();
			const session = SessionHandler.createSession(user.id, tx, {
				userAgent: c.req.header("User-Agent"),
				ip: getClientIP(c),
				secondFactorAt: now,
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
					details: { method: "passkey", passkey: verified.passkey.name },
				},
				tx,
			);
			return { session } as const;
		});

		if (outcome.refused === "invalid") {
			if (clientKey !== null) failuresByClient.hit(clientKey);
			AuditLog.recordFailure(c, { action: "auth.login", details: { reason: "invalid_passkey" } });
			return APIResponse.unauthorized(c, "This passkey can't sign you in");
		}
		if (outcome.refused === "disabled") {
			AuditLog.recordFailure(c, {
				action: "auth.login",
				outcome: "denied",
				target: { type: "user", id: outcome.user.id, label: outcome.user.username },
				details: { reason: "disabled", method: "passkey" },
			});
			return APIResponse.forbidden(c, "This account is disabled. Contact an administrator.");
		}

		return APIResponse.success(
			c,
			"Login successful",
			outcome.session satisfies AuthModel.Login.Response,
		);
	},
);
