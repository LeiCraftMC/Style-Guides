import { randomBytes as crypto_randomBytes } from "crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import { Hono } from "hono";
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
import { RateLimiter } from "../../../../../utils/rateLimiter";
import { Registration } from "../../../../../utils/registration";
import { UserDataPolicies } from "../../../../../utils/shared-models/accountData";
import { APIResponseSpec, APIRouteSpec } from "../../../../../utils/specHelpers";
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

// Tokens are stored hashed, never in plaintext. Uses LCrypt.sha256 (sha3-256)
// so init-time tokens (db/index) and endpoint tokens share one algorithm.
export function hashResetToken(resetToken: string) {
	return LCrypt.sha256(resetToken).toHex();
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
		description: "Reset your password using a valid reset token",
		tags: [DOCS_TAGS.AUTHENTICATION],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.badRequest("Invalid reset token"),
			APIResponseSpec.unauthorized("You are already authenticated"),
			APIResponseSpec.forbidden("Password sign-in is turned off"),
			APIResponseSpec.tooManyRequests(
				"Too many invalid reset tokens from this client. Try again later.",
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

		// Without a client address, skip this limit rather than share one counter between everyone.
		const clientIP = getClientIP(c);
		const clientKey = clientIP === null ? null : getClientRateLimitKey(clientIP);
		if (clientKey !== null && resetFailuresByClient.isLimited(clientKey)) {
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

		try {
			const hashedResetToken = hashResetToken(resetData.reset_token);

			const findUsableResetToken = (tx: DrizzleDB = DB.instance()) => {
				const resetToken = tx
					.select()
					.from(DB.Tables.passwordResets)
					.where(eq(DB.Tables.passwordResets.token, hashedResetToken))
					.get();
				return resetToken && resetToken.expires_at >= Date.now() ? resetToken : null;
			};

			if (!findUsableResetToken()) {
				if (clientKey !== null) resetFailuresByClient.hit(clientKey);
				AuditLog.recordFailure(c, {
					action: "password.reset",
					details: { reason: "invalid_token" },
				});
				return APIResponse.badRequest(c, "Invalid reset token");
			}

			if (UserDataPolicies.isCommonPassword(resetData.new_password)) {
				return APIResponse.badRequest(c, UserDataPolicies.COMMON_PASSWORD_MESSAGE);
			}

			// Hashed before the transaction, which must not await. The token is checked again inside
			// it, in case it was used or expired while the hash ran.
			const newPasswordHash = await Bun.password.hash(resetData.new_password);

			const passwordReset = DB.transaction((tx) => {
				const resetToken = findUsableResetToken(tx);
				if (!resetToken) return false;

				// A disabled account keeps its password until an admin enables it again.
				const user = tx
					.select({
						disabled_at: DB.Tables.users.disabled_at,
						has_password: DB.Tables.users.has_password,
					})
					.from(DB.Tables.users)
					.where(eq(DB.Tables.users.id, resetToken.user_id))
					.get();
				if (!user || user.disabled_at !== null) return false;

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
						details: { link: resetToken.purpose },
					},
					tx,
				);
				// An account's first password, from an admin's setup link, is set rather than reset.
				EmailService.notifySecurityChange(
					resetToken.user_id,
					{ kind: user.has_password ? "password_reset" : "password_set" },
					tx,
				);

				return true;
			});

			if (!passwordReset) {
				return APIResponse.badRequest(c, "Invalid reset token");
			}

			return APIResponse.successNoData(c, "Password has been reset successfully");
		} catch (error: any) {
			Logger.error("Failed to reset password", error.stack || error.message || error);
			return APIResponse.serverError(c, "Failed to reset password");
		}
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
