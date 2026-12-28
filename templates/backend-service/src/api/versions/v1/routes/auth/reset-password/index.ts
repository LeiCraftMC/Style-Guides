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
import { getClientKey } from "../../../../../utils/clientIP";
import { EmailService } from "../../../../../utils/email";
import { OIDC } from "../../../../../utils/oidc";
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
// Passkey options per reset link; each link also keeps at most a few open challenges
// (Passkeys.MAX_CHALLENGES_PER_OWNER).
const passkeyOptionsByLink = new RateLimiter({ windowMs: 60 * 1000, max: 30 });
// Resets answered with a passkey, per reset link. Wrong codes count per account in TwoFactor; a
// passkey can't be guessed, so this only bounds the work one link can cause.
const passkeyAttemptsByLink = new RateLimiter({ windowMs: RESET_WINDOW_MS, max: 10 });
// Password hashes per link where no second factor is asked for: one uses the link up, so more only
// come from requests at once.
const hashesByLink = new RateLimiter({ windowMs: RESET_WINDOW_MS, max: 5 });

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

function refuseTooManyRequests(c: Context, retrySeconds: number, message: string) {
	c.header("Retry-After", retrySeconds.toString());
	return APIResponse.tooManyRequests(c, `${message} Try again in ${retrySeconds}s`);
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

/** The 401 for a second factor that didn't prove anything: a wrong code or passkey. */
function refuseInvalidSecondFactor(c: Context, userID: number, method: TwoFactor.Method) {
	AuditLog.recordFailure(c, {
		action: "password.reset",
		target: { type: "user", id: userID },
		details: { reason: "invalid_second_factor", second_factor: method },
	});
	return APIResponse.unauthorized(
		c,
		method === "passkey" ? "The passkey couldn't be verified" : "Invalid code",
	);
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
			"Reset your password using a valid reset token. On an account with a second factor the token alone isn't enough: without `second_factor` the reset answers 202 with the account's methods and changes nothing; repeat it with one of them (a passkey's options come from POST /auth/reset-password/second-factor/passkey/options). An account takes 5 wrong codes within 15 minutes, counted together with sign-ins and confirmations; a passkey isn't counted there and works past that limit. A reset link takes 10 passkey attempts within 15 minutes. A reset the user asked for confirms the account's email address; if nobody had confirmed it before and no admin entered it, the reset also unlinks the account's providers.",
		tags: [DOCS_TAGS.AUTHENTICATION],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.badRequest("Invalid reset token"),
			APIResponseSpec.unauthorized("Invalid code / The passkey couldn't be verified"),
			APIResponseSpec.forbidden(
				"You are already authenticated / Password sign-in is turned off / The second factor can't be checked right now",
			),
			APIResponseSpec.tooManyRequests(
				"Too many invalid reset tokens from this client, wrong codes for this account, or requests for this link. Try again later.",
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
			return APIResponse.forbidden(c, "You are already authenticated");
		}

		const resetData = c.req.valid("json");

		const clientKey = getClientKey(c);
		const limited = refuseLimitedClient(c, clientKey);
		if (limited) return limited;

		// A typed second factor, counted against the account before the first await below.
		let codeAttempt: TwoFactor.CodeAttempt | null = null;
		try {
			const hashedResetToken = hashResetToken(resetData.reset_token);
			const link = findUsableResetToken(hashedResetToken);
			if (!link) return refuseInvalidToken(c, clientKey);

			if (UserDataPolicies.isCommonPassword(resetData.new_password)) {
				return APIResponse.badRequest(c, UserDataPolicies.COMMON_PASSWORD_MESSAGE);
			}

			const userID = link.user_id;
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
			const asksSecondFactor = TwoFactor.isEnabled(userID);
			let passkey: Passkeys.Verified | null = null;
			if (asksSecondFactor) {
				const methods = TwoFactor.methods(userID);
				if (!proof || methods.length === 0) return askForSecondFactor(c, userID, methods);
				if (proof.method === "passkey") {
					// Not counted as a code: a passkey can't be guessed, so it works past that limit.
					if (!passkeyAttemptsByLink.tryHit(hashedResetToken)) {
						const retrySeconds = passkeyAttemptsByLink.retryAfterSeconds(hashedResetToken);
						return refuseTooManyRequests(c, retrySeconds, "Too many passkey attempts.");
					}
					// Checked before the transaction, which must not await; the use is recorded in it.
					passkey = await Passkeys.verifyAuthentication(
						proof.response as AuthenticationResponseJSON,
						{ purpose: "password-reset", resetToken: hashedResetToken },
						userID,
					);
					// Refused before the password hash, which is slow on purpose.
					if (!passkey) return refuseInvalidSecondFactor(c, userID, "passkey");
				} else {
					// Counted now, before the password hash, so parallel requests can't all get past
					// the account's limit (shared with the sign-in and the confirmation).
					codeAttempt = TwoFactor.tryCodeAttempt(userID);
					if (!codeAttempt) {
						const retrySeconds = TwoFactor.codeRetryAfterSeconds(userID);
						return refuseTooManyRequests(c, retrySeconds, "Too many wrong codes.");
					}
				}
			} else if (!hashesByLink.tryHit(hashedResetToken)) {
				const retrySeconds = hashesByLink.retryAfterSeconds(hashedResetToken);
				return refuseTooManyRequests(c, retrySeconds, "Too many requests.");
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
						email_verified_at: DB.Tables.users.email_verified_at,
						email_set_by_admin: DB.Tables.users.email_set_by_admin,
					})
					.from(DB.Tables.users)
					.where(eq(DB.Tables.users.id, resetToken.user_id))
					.get();
				if (!user || user.disabled_at !== null) return { refused: "invalid_token" } as const;

				// Checked here, so a code is used up only together with the change.
				let secondFactor: TwoFactor.Method | null = null;
				if (TwoFactor.isEnabled(resetToken.user_id, tx)) {
					// One was set up while the password was hashed: the proof was neither checked nor
					// counted, so ask again.
					if (!proof || !asksSecondFactor) return { refused: "second_factor_required" } as const;
					const proven =
						proof.method === "passkey"
							? passkey !== null && Passkeys.recordUse(passkey, tx)
							: TwoFactor.check(resetToken.user_id, proof.method, proof.code, tx);
					if (!proven) return { refused: "invalid_second_factor", method: proof.method } as const;
					secondFactor = proof.method;
				}

				// A "reset" link only ever goes out by mail, so it proves the address; an admin may have
				// passed a "setup" link on some other way.
				const provesAddress = resetToken.purpose === "reset" && user.email_verified_at === null;
				tx
					.update(DB.Tables.users)
					.set({
						password_hash: newPasswordHash,
						has_password: true,
						temporary_password_expires_at: null,
						...(provesAddress ? { email_verified_at: Date.now() } : {}),
					})
					.where(eq(DB.Tables.users.id, resetToken.user_id))
					.run();
				// Until now nobody had shown that the address is theirs. Whoever made the account with it,
				// at a provider that doesn't check addresses, must not keep a way in.
				const unlinked =
					provesAddress && !user.email_set_by_admin
						? OIDC.unlinkAll(c, resetToken.user_id, "unconfirmed_address", tx)
						: [];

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
					{ kind: user.has_password ? "password_reset" : "password_set", unlinked },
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
				// A wrong code counts; reaching the account's limit emails its owner.
				codeAttempt?.fail();
				return refuseInvalidSecondFactor(c, userID, outcome.method);
			}

			return APIResponse.successNoData(c, "Password has been reset successfully");
		} catch (error: any) {
			Logger.error("Failed to reset password", error.stack || error.message || error);
			return APIResponse.serverError(c, "Failed to reset password");
		} finally {
			// Unless the code was wrong, it doesn't count.
			codeAttempt?.release();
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
			APIResponseSpec.forbidden("You are already authenticated / Password sign-in is turned off"),
			APIResponseSpec.conflict("Conflict: The account has no passkey"),
			APIResponseSpec.tooManyRequests(
				"Too many invalid reset tokens from this client, or requests for this link. Try again later.",
			),
		),
	}),

	zValidator("json", ResetPasswordModel.Reset.Passkey.OptionsBody),

	async (c) => {
		if (AuthHandler.AuthContext.get(c).type !== "unauthenticated") {
			return APIResponse.forbidden(c, "You are already authenticated");
		}

		const clientKey = getClientKey(c);
		const limited = refuseLimitedClient(c, clientKey);
		if (limited) return limited;

		const hashedResetToken = hashResetToken(c.req.valid("json").reset_token);
		const link = findUsableResetToken(hashedResetToken);
		if (!link) return refuseInvalidToken(c, clientKey);
		if (Passkeys.count(link.user_id) === 0) {
			return APIResponse.conflict(c, "The account has no passkey");
		}
		if (!passkeyOptionsByLink.tryHit(hashedResetToken)) {
			const retrySeconds = passkeyOptionsByLink.retryAfterSeconds(hashedResetToken);
			return refuseTooManyRequests(c, retrySeconds, "Too many requests.");
		}

		const options = await Passkeys.authenticationOptions(
			{ purpose: "password-reset", resetToken: hashedResetToken },
			{ userID: link.user_id },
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
			APIResponseSpec.forbidden("You are already authenticated / Password sign-in is turned off"),
		),
	}),

	zValidator("json", ResetPasswordModel.RequestReset.Body),

	async (c) => {
		const authContext = AuthHandler.AuthContext.get(c) as AuthHandler.UnauthenticatedAuthContext;
		if (authContext.type !== "unauthenticated") {
			return APIResponse.forbidden(c, "You are already authenticated");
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
