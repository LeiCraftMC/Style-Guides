import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { randomBytes as crypto_randomBytes } from "crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { validator as zValidator } from "hono-openapi";
import { DB } from "../../../../../../db";
import type { DrizzleDB } from "../../../../../../db/utils";
import { LCrypt } from "../../../../../../utils/crypto/lcrypt";
import { Logger } from "../../../../../../utils/logger";
import { APIResponse } from "../../../../../utils/api-res";
import { AuditLog } from "../../../../../utils/auditLog";
import { AuthHandler, AuthUtils } from "../../../../../utils/authHandler";
import { getClientIP, getClientRateLimitKey } from "../../../../../utils/clientIP";
import { EmailService } from "../../../../../utils/email";
import { Passkeys } from "../../../../../utils/passkeys";
import { RateLimiter } from "../../../../../utils/rateLimiter";
import { Registration } from "../../../../../utils/registration";
import { UserDataPolicies } from "../../../../../utils/shared-models/accountData";
import { WebAuthnModels } from "../../../../../utils/shared-models/webauthn";
import { APIResponseSpec, APIRouteSpec } from "../../../../../utils/specHelpers";
import { TwoFactor } from "../../../../../utils/twoFactor";
import { DOCS_TAGS } from "../../../docs";
import { ResetPasswordModel } from "./model";

const RESET_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
// One reset request per email address and window.
const resetRequestsByEmail = new RateLimiter({ windowMs: RESET_WINDOW_MS, max: 1 });
// Invalid reset tokens per client (IPv6 by /64). Tokens are 64 random bytes, so guessing one is
// hopeless anyway; this only keeps a single client from hammering the endpoint.
const RESET_MAX_FAILURES_PER_CLIENT = 10;
const resetFailuresByClient = new RateLimiter({
	windowMs: RESET_WINDOW_MS,
	max: RESET_MAX_FAILURES_PER_CLIENT,
});
// Wrong second factors per account: whoever tries has a valid link, so the account's mail.
const secondFactorFailuresByUser = new RateLimiter({ windowMs: RESET_WINDOW_MS, max: 5 });

// Tokens are stored hashed, never in plaintext. Uses LCrypt.sha256 (sha3-256)
// so init-time tokens (db/index) and endpoint tokens share one algorithm.
export function hashResetToken(resetToken: string) {
	return LCrypt.sha256(resetToken).toHex();
}

/** The link stored under `hashedResetToken`, unless it has expired. */
function findUsableResetToken(hashedResetToken: string, tx: DrizzleDB = DB.instance()) {
	const resetToken = tx
		.select()
		.from(DB.Tables.passwordResets)
		.where(eq(DB.Tables.passwordResets.token, hashedResetToken))
		.get();
	return resetToken && resetToken.expires_at >= Date.now() ? resetToken : null;
}

/**
 * The client's key for the invalid-token limit. Without a client address it is `null` and the
 * limit is skipped, rather than one counter shared between everyone.
 */
function clientKeyOf(c: Context) {
	const clientIP = getClientIP(c);
	return clientIP === null ? null : getClientRateLimitKey(clientIP);
}

/** A 429 when the client has sent too many invalid reset tokens, else `null`. */
function refuseLimitedClient(c: Context, clientKey: string | null) {
	if (clientKey === null || !resetFailuresByClient.isLimited(clientKey)) return null;
	AuditLog.recordFailure(c, {
		action: "password.reset",
		outcome: "denied",
		details: { reason: "rate_limited" },
	});
	const retrySeconds = resetFailuresByClient.retryAfterSeconds(clientKey);
	c.header("Retry-After", retrySeconds.toString());
	return APIResponse.tooManyRequests(
		c,
		`Too many invalid reset tokens. Try again in ${retrySeconds}s`,
	);
}

/** An unknown or expired token, which counts against the client. */
function refuseInvalidToken(c: Context, clientKey: string | null) {
	if (clientKey !== null) resetFailuresByClient.hit(clientKey);
	AuditLog.recordFailure(c, {
		action: "password.reset",
		details: { reason: "invalid_token" },
	});
	return APIResponse.badRequest(c, "Invalid reset token");
}

/** The 202 that asks for one of the account's second factors; a 403 when none can be checked. */
function askForSecondFactor(c: Context, userID: number, methods: TwoFactor.Method[]) {
	if (methods.length === 0) {
		// TOTP without AUTH_SECRET_KEY (or a changed one), and no passkey or recovery code left.
		AuditLog.recordFailure(c, {
			action: "password.reset",
			outcome: "denied",
			target: { type: "user", id: userID },
			details: { reason: "second_factor_unavailable" },
		});
		return APIResponse.forbidden(
			c,
			"Your second factor can't be checked right now. Ask an administrator to reset it.",
		);
	}
	return APIResponse.accepted(c, "Second factor required", {
		second_factor: { methods },
	} satisfies ResetPasswordModel.Reset.SecondFactorRequired);
}

export const router = new Hono().basePath("/reset-password");

// Without password sign-in (AUTH_LOCAL_LOGIN=false) there are no passwords to reset
// (docs/10 › Turning password sign-in off).
router.use("*", async (c, next) => {
	if (!AuthUtils.isLocalLoginEnabled()) {
		return APIResponse.forbidden(c, AuthUtils.LOCAL_LOGIN_OFF_MESSAGE);
	}
	await next();
});

router.post(
	"/",

	APIRouteSpec.unauthenticated({
		summary: "Reset your password using a reset token",
		description:
			"Reset your password using a valid reset token. On an account with a second factor the token alone isn't enough: without `second_factor` the reset answers 202 with the account's methods and changes nothing; repeat it with one of them (a passkey's options come from POST /auth/reset-password/second-factor/passkey/options). An account takes 5 wrong second factors within 15 minutes.",
		tags: [DOCS_TAGS.AUTHENTICATION],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.badRequest("Invalid reset token"),
			APIResponseSpec.unauthorized(
				"You are already authenticated / Invalid code / The passkey couldn't be verified",
			),
			APIResponseSpec.forbidden(
				"Password sign-in is turned off / The second factor can't be checked right now",
			),
			APIResponseSpec.tooManyRequests(
				"Too many invalid reset tokens from this client, or wrong second factors for this account. Try again later.",
			),
			APIResponseSpec.accepted(
				"Second factor required",
				ResetPasswordModel.Reset.SecondFactorRequired,
			),
			APIResponseSpec.successNoData("Password has been reset successfully"),
		),
	}),

	zValidator("json", ResetPasswordModel.Reset.Body),

	async (c) => {
		const authContext = AuthHandler.AuthContext.get(c) as AuthHandler.UnauthenticatedAuthContext;
		if (authContext.type !== "unauthenticated") {
			return APIResponse.unauthorized(c, "You are already authenticated");
		}

		const resetData = c.req.valid("json");

		const clientKey = clientKeyOf(c);
		const limited = refuseLimitedClient(c, clientKey);
		if (limited) return limited;

		try {
			const hashedResetToken = hashResetToken(resetData.reset_token);
			const link = findUsableResetToken(hashedResetToken);
			if (!link) return refuseInvalidToken(c, clientKey);

			if (UserDataPolicies.isCommonPassword(resetData.new_password)) {
				return APIResponse.badRequest(c, UserDataPolicies.COMMON_PASSWORD_MESSAGE);
			}

			const userID = link.user_id;
			const userKey = String(userID);
			const account = DB.instance()
				.select({ disabled_at: DB.Tables.users.disabled_at })
				.from(DB.Tables.users)
				.where(eq(DB.Tables.users.id, userID))
				.get();
			// A disabled account keeps its password until an admin enables it again.
			if (!account || account.disabled_at !== null) {
				return APIResponse.badRequest(c, "Invalid reset token");
			}

			// With a second factor the link alone sets no password (docs/10 › Password reset): the first
			// try learns the account's methods, the next one sends one of them.
			const proof = resetData.second_factor;
			let passkey: Passkeys.Verified | null = null;
			if (TwoFactor.isEnabled(userID)) {
				const methods = TwoFactor.methods(userID);
				if (!proof || methods.length === 0) return askForSecondFactor(c, userID, methods);
				if (secondFactorFailuresByUser.isLimited(userKey)) {
					const retrySeconds = secondFactorFailuresByUser.retryAfterSeconds(userKey);
					c.header("Retry-After", retrySeconds.toString());
					return APIResponse.tooManyRequests(c, `Too many wrong codes. Try again in ${retrySeconds}s`);
				}
				// Checked before the transaction, which must not await; the use is recorded in it.
				if (proof.method === "passkey") {
					passkey = await Passkeys.verifyAuthentication(
						proof.response as AuthenticationResponseJSON,
						{ purpose: "password-reset", resetToken: hashedResetToken },
						userID,
					);
				}
			}

			// Hashed before the transaction, which must not await. The token is checked again inside
			// it, in case it was used or expired while the hash ran.
			const newPasswordHash = await Bun.password.hash(resetData.new_password);

			const outcome = DB.transaction((tx) => {
				const resetToken = findUsableResetToken(hashedResetToken, tx);
				if (!resetToken) return { refused: "invalid_token" } as const;

				const user = tx
					.select({
						disabled_at: DB.Tables.users.disabled_at,
						has_password: DB.Tables.users.has_password,
					})
					.from(DB.Tables.users)
					.where(eq(DB.Tables.users.id, resetToken.user_id))
					.get();
				if (!user || user.disabled_at !== null) return { refused: "invalid_token" } as const;

				// Checked here, so a code is used up only together with the change.
				let secondFactor: TwoFactor.Method | null = null;
				if (TwoFactor.isEnabled(resetToken.user_id, tx)) {
					// One was set up while the password was hashed.
					if (!proof) return { refused: "second_factor_required" } as const;
					const proven =
						proof.method === "passkey"
							? passkey !== null && Passkeys.recordUse(passkey, tx)
							: TwoFactor.check(resetToken.user_id, proof.method, proof.code, tx);
					if (!proven) return { refused: "invalid_second_factor", method: proof.method } as const;
					secondFactor = proof.method;
				}

				tx
					.update(DB.Tables.users)
					.set({
						password_hash: newPasswordHash,
						has_password: true,
						temporary_password_expires_at: null,
					})
					.where(eq(DB.Tables.users.id, resetToken.user_id))
					.run();

				AuthHandler.invalidateAllAuthContextsForUser(resetToken.user_id, tx);

				// Every open link of this user, whatever its purpose: the password is set now.
				tx
					.delete(DB.Tables.passwordResets)
					.where(eq(DB.Tables.passwordResets.user_id, resetToken.user_id))
					.run();
				// And a change of address someone else may have asked for with the old password.
				Registration.cancelEmailChange(resetToken.user_id, tx);

				AuditLog.record(
					c,
					{
						action: "password.reset",
						target: { type: "user", id: resetToken.user_id },
						details: {
							link: resetToken.purpose,
							...(secondFactor ? { second_factor: secondFactor } : {}),
						},
					},
					tx,
				);
				// An account's first password, from an admin's setup link, is set rather than reset.
				EmailService.notifySecurityChange(
					resetToken.user_id,
					{ kind: user.has_password ? "password_reset" : "password_set" },
					tx,
				);

				return { reset: true } as const;
			});

			if (outcome.refused === "invalid_token") {
				return APIResponse.badRequest(c, "Invalid reset token");
			}
			if (outcome.refused === "second_factor_required") {
				return askForSecondFactor(c, userID, TwoFactor.methods(userID));
			}
			if (outcome.refused === "invalid_second_factor") {
				secondFactorFailuresByUser.hit(userKey);
				AuditLog.recordFailure(c, {
					action: "password.reset",
					target: { type: "user", id: userID },
					details: { reason: "invalid_second_factor", second_factor: outcome.method },
				});
				return APIResponse.unauthorized(
					c,
					outcome.method === "passkey" ? "The passkey couldn't be verified" : "Invalid code",
				);
			}

			return APIResponse.successNoData(c, "Password has been reset successfully");
		} catch (error: any) {
			Logger.error("Failed to reset password", error.stack || error.message || error);
			return APIResponse.serverError(c, "Failed to reset password");
		}
	},
);

router.post(
	"/second-factor/passkey/options",

	APIRouteSpec.unauthenticated({
		summary: "Passkey for a password reset",
		description:
			'Options for navigator.credentials.get() that only the account\'s passkeys can answer, for a reset that POST /auth/reset-password answered with 202. Send the answer as `second_factor`: `{ method: "passkey", response }`.',
		tags: [DOCS_TAGS.AUTHENTICATION],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("Passkey options created", WebAuthnModels.RequestOptions),
			APIResponseSpec.badRequest("Invalid reset token"),
			APIResponseSpec.unauthorized("You are already authenticated"),
			APIResponseSpec.forbidden("Password sign-in is turned off"),
			APIResponseSpec.conflict("Conflict: The account has no passkey"),
			APIResponseSpec.tooManyRequests(
				"Too many invalid reset tokens from this client. Try again later.",
			),
		),
	}),

	zValidator("json", ResetPasswordModel.Reset.Passkey.OptionsBody),

	async (c) => {
		if (AuthHandler.AuthContext.get(c).type !== "unauthenticated") {
			return APIResponse.unauthorized(c, "You are already authenticated");
		}

		const clientKey = clientKeyOf(c);
		const limited = refuseLimitedClient(c, clientKey);
		if (limited) return limited;

		const hashedResetToken = hashResetToken(c.req.valid("json").reset_token);
		const link = findUsableResetToken(hashedResetToken);
		if (!link) return refuseInvalidToken(c, clientKey);
		if (Passkeys.count(link.user_id) === 0) {
			return APIResponse.conflict(c, "The account has no passkey");
		}

		const options = await Passkeys.authenticationOptions(
			{ purpose: "password-reset", resetToken: hashedResetToken },
			link.user_id,
		);
		return APIResponse.success(c, "Passkey options created", options);
	},
);

router.post(
	"/request",

	APIRouteSpec.unauthenticated({
		summary: "Request Password Reset",
		description: "Send a password reset link to the account that uses this email address",
		tags: [DOCS_TAGS.AUTHENTICATION],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.successNoData(
				"If an account uses this email address, a reset link has been sent to it",
			),
			APIResponseSpec.forbidden("Password sign-in is turned off"),
		),
	}),

	zValidator("json", ResetPasswordModel.RequestReset.Body),

	async (c) => {
		const authContext = AuthHandler.AuthContext.get(c) as AuthHandler.UnauthenticatedAuthContext;
		if (authContext.type !== "unauthenticated") {
			return APIResponse.unauthorized(c, "You are already authenticated");
		}

		const requestData = c.req.valid("json");
		const email = requestData.email.toLowerCase();

		const genericResponse = () =>
			APIResponse.successNoData(
				c,
				"If an account uses this email address, a reset link has been sent to it",
			);

		// Without email the link can't be delivered: don't create one, and don't replace the links that
		// exist (the initial admin's setup link uses a guessable address).
		if (!EmailService.isEnabled()) {
			return genericResponse();
		}

		if (!resetRequestsByEmail.tryHit(email)) {
			return genericResponse();
		}

		// A disabled account gets no link; the answer is the same either way.
		const user = DB.instance()
			.select()
			.from(DB.Tables.users)
			.where(and(eq(sql`lower(${DB.Tables.users.email})`, email), isNull(DB.Tables.users.disabled_at)))
			.get();

		if (user) {
			const resetToken = crypto_randomBytes(64).toString("hex");

			try {
				DB.transaction((tx) => {
					// Replaces the user's earlier requests only; "setup" links stay valid.
					tx
						.delete(DB.Tables.passwordResets)
						.where(
							and(
								eq(DB.Tables.passwordResets.user_id, user.id),
								eq(DB.Tables.passwordResets.purpose, "reset"),
							),
						)
						.run();

					// 1 hour expiry (OWASP recommendation: 15-60 min)
					tx
						.insert(DB.Tables.passwordResets)
						.values({
							user_id: user.id,
							token: hashResetToken(resetToken),
							purpose: "reset",
							expires_at: Date.now() + 60 * 60 * 1000,
						})
						.run();

					AuditLog.record(
						c,
						{
							action: "password.reset_request",
							target: { type: "user", id: user.id, label: user.username },
						},
						tx,
					);
				});
			} catch (error: any) {
				Logger.error("Failed to request password reset", error.stack || error.message || error);
				return APIResponse.serverError(c, "Failed to request password reset");
			}

			// send email with reset token (fire-and-forget — errors are logged server-side)
			EmailService.sendPasswordResetEmail(user.email, resetToken);
		}

		return genericResponse();
	},
);
