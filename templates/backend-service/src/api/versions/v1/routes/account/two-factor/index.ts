import type { AuthenticationResponseJSON } from "@simplewebauthn/server";
import { eq } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { validator as zValidator } from "hono-openapi";
import { DB } from "../../../../../../db";
import { APIResponse } from "../../../../../utils/api-res";
import { AuditLog } from "../../../../../utils/auditLog";
import { AuthHandler, AuthUtils, SessionHandler } from "../../../../../utils/authHandler";
import { EmailService } from "../../../../../utils/email";
import { Passkeys } from "../../../../../utils/passkeys";
import { RateLimiter } from "../../../../../utils/rateLimiter";
import { WebAuthnModels } from "../../../../../utils/shared-models/webauthn";
import { APIResponseSpec, APIRouteSpec } from "../../../../../utils/specHelpers";
import { TwoFactor } from "../../../../../utils/twoFactor";
import { DOCS_TAGS } from "../../../docs";
import { sessionEnded } from "../../../middleware/auth";
import { currentUser, refuseUnconfirmed } from "../currentPassword";
import { TwoFactorModel } from "./model";

// Wrong codes while setting up an authenticator app, per account. They are typos of whoever holds
// the new secret, so they don't count against the account's limit (TwoFactor.tryCodeAttempt).
const totpSetupFailuresByUser = new RateLimiter({ windowMs: 15 * 60 * 1000, max: 10 });
// Passkey options for a confirmation, per session; each session also keeps at most a few open
// challenges (Passkeys.MAX_CHALLENGES_PER_OWNER).
const confirmOptionsBySession = new RateLimiter({ windowMs: 60 * 1000, max: 30 });

const TOTP_UNAVAILABLE_MESSAGE = "This server doesn't offer authenticator apps";
const INVALID_CODE_MESSAGE = "Invalid code";
// The account's first second factor ends the other sessions but keeps API keys: the user decides.
const REVIEW_API_KEYS =
	"Your other sessions were signed out; your API keys keep working, so delete any you don't recognize.";

function refuseTooManyRequests(c: Context, retrySeconds: number, message: string) {
	c.header("Retry-After", retrySeconds.toString());
	return APIResponse.tooManyRequests(c, `${message} Try again in ${retrySeconds}s`);
}

// Session-only, like the rest of /account (see the account router's guard).
export const router = new Hono().basePath("/2fa");

router.get(
	"/",

	APIRouteSpec.authenticated({
		summary: "Two-factor status",
		description:
			"The account's second factors, whether AUTH_REQUIRE_2FA applies to it, and until when this session may do sensitive actions without confirming its second factor again.",
		tags: [DOCS_TAGS.ACCOUNT_TWO_FACTOR],

		responses: APIResponseSpec.describeBasic(
			APIResponseSpec.success(
				"Two-factor status retrieved successfully",
				TwoFactorModel.Status.Response,
			),
		),
	}),

	async (c) => {
		const session = AuthHandler.AuthContext.getAsSession(c);

		return APIResponse.success(c, "Two-factor status retrieved successfully", {
			enabled: TwoFactor.isEnabled(session.user_id),
			required: AuthUtils.isSecondFactorRequired(session.user_role),
			totp: { available: TwoFactor.isTotpAvailable(), enabled: TwoFactor.hasTotp(session.user_id) },
			passkeys: Passkeys.count(session.user_id),
			recovery_codes_left: TwoFactor.recoveryCodesLeft(session.user_id),
			confirmed_until: TwoFactor.confirmedUntil(session),
		} satisfies TwoFactorModel.Status.Response);
	},
);

router.post(
	"/totp",

	APIRouteSpec.authenticated({
		summary: "Set up an authenticator app",
		description:
			"Start setting up TOTP: a new secret, as text and as an otpauth:// URI for a QR code. It takes effect once POST /account/2fa/totp/confirm gets a right code within 15 minutes. With another second factor, that one has to be confirmed first.",
		tags: [DOCS_TAGS.ACCOUNT_TWO_FACTOR],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("Authenticator app setup started", TwoFactorModel.TotpSetup.Response),
			APIResponseSpec.unauthorized("Unauthorized: The session ended"),
			APIResponseSpec.forbidden("Confirm it's you with your second factor first"),
			APIResponseSpec.conflict(
				"Conflict: An authenticator app is already set up / The server doesn't offer authenticator apps",
			),
			APIResponseSpec.tooManyRequests("Too many wrong passwords. Try again later."),
		),
	}),

	zValidator("json", TwoFactorModel.CurrentPassword),

	async (c) => {
		const session = AuthHandler.AuthContext.getAsSession(c);
		const { current_password } = c.req.valid("json");

		if (!TwoFactor.isTotpAvailable()) {
			return APIResponse.conflict(c, TOTP_UNAVAILABLE_MESSAGE);
		}

		// The second factor first: a session that hasn't confirmed it can't use this to test passwords.
		if (!TwoFactor.isConfirmed(session)) {
			return APIResponse.forbidden(c, TwoFactor.CONFIRMATION_REQUIRED_MESSAGE);
		}
		const user = currentUser(c);
		const refused = await refuseUnconfirmed(
			c,
			session,
			user,
			current_password,
			"two_factor.totp_enable",
		);
		if (refused) return refused;

		const secret = TwoFactor.createTotpSecret();
		const started = DB.transaction((tx) => {
			// The session may have ended while the password was checked.
			if (!AuthHandler.isStillActive(session, tx)) return "session-ended";

			const existing = tx
				.select({ confirmed_at: DB.Tables.totpAuthenticators.confirmed_at })
				.from(DB.Tables.totpAuthenticators)
				.where(eq(DB.Tables.totpAuthenticators.user_id, user.id))
				.get();
			if (existing?.confirmed_at != null) return "exists";

			// A setup that wasn't finished is replaced; `created_at` starts its TOTP_SETUP_TTL_MS.
			tx
				.delete(DB.Tables.totpAuthenticators)
				.where(eq(DB.Tables.totpAuthenticators.user_id, user.id))
				.run();
			tx
				.insert(DB.Tables.totpAuthenticators)
				.values({ user_id: user.id, secret: TwoFactor.encryptSecret(user.id, secret) })
				.run();
			return "started";
		});
		if (started === "session-ended") {
			return sessionEnded(c);
		}
		if (started === "exists") {
			return APIResponse.conflict(
				c,
				"An authenticator app is already set up. Remove it first to set up another one.",
			);
		}

		return APIResponse.success(c, "Authenticator app setup started", {
			secret,
			uri: TwoFactor.totpURI(secret, user.username),
		} satisfies TwoFactorModel.TotpSetup.Response);
	},
);

router.post(
	"/totp/confirm",

	APIRouteSpec.authenticated({
		summary: "Confirm the authenticator app",
		description:
			"Turn TOTP on with a code from the app being set up, within 15 minutes of starting the setup (then start again). As the account's first second factor, it also creates recovery codes (shown only in this answer), signs out the other sessions and gives this session a new token (`session_token`): the old one stops working. API keys keep working. Wrong codes here don't count against the account's limit of wrong codes; the setup takes 10 within 15 minutes.",
		tags: [DOCS_TAGS.ACCOUNT_TWO_FACTOR],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success(
				"Authenticator app set up (as the first second factor: other sessions signed out, review the API keys)",
				TwoFactorModel.TotpConfirm.Response,
			),
			APIResponseSpec.unauthorized("Unauthorized: The session ended"),
			APIResponseSpec.conflict(
				"Conflict: No setup started / The setup has expired / The server doesn't offer authenticator apps",
			),
			APIResponseSpec.tooManyRequests("Too many wrong codes. Try again later."),
		),
	}),

	zValidator("json", TwoFactorModel.TotpConfirm.Body),

	async (c) => {
		const session = AuthHandler.AuthContext.getAsSession(c);
		const { code } = c.req.valid("json");

		if (!TwoFactor.isTotpAvailable()) {
			return APIResponse.conflict(c, TOTP_UNAVAILABLE_MESSAGE);
		}
		// Counted before the check; taken back unless the code was wrong.
		const userKey = String(session.user_id);
		const setupAttempt = totpSetupFailuresByUser.tryHit(userKey);
		if (!setupAttempt) {
			const retrySeconds = totpSetupFailuresByUser.retryAfterSeconds(userKey);
			return refuseTooManyRequests(c, retrySeconds, "Too many wrong codes.");
		}

		const outcome = DB.transaction((tx) => {
			// The session may have ended while the request arrived.
			if (!AuthHandler.isStillActive(session, tx)) return { refused: "session-ended" } as const;

			const setup = tx
				.select({
					confirmed_at: DB.Tables.totpAuthenticators.confirmed_at,
					created_at: DB.Tables.totpAuthenticators.created_at,
				})
				.from(DB.Tables.totpAuthenticators)
				.where(eq(DB.Tables.totpAuthenticators.user_id, session.user_id))
				.get();
			if (!setup || setup.confirmed_at !== null) return { refused: "not-started" } as const;
			if (TwoFactor.isTotpSetupExpired(setup)) {
				// Its secret was shown too long ago: setup starts over with a new one.
				tx
					.delete(DB.Tables.totpAuthenticators)
					.where(eq(DB.Tables.totpAuthenticators.user_id, session.user_id))
					.run();
				return { refused: "expired" } as const;
			}

			const firstFactor = !TwoFactor.isEnabled(session.user_id, tx);
			if (!TwoFactor.confirmTotp(session.user_id, code, tx)) return { refused: "invalid" } as const;

			let recoveryCodes: string[] | null = null;
			let sessionsEnded = 0;
			if (firstFactor) {
				recoveryCodes = TwoFactor.createRecoveryCodes(session.user_id, tx);
				// They signed in without it.
				sessionsEnded = SessionHandler.inValidateOtherSessionsForUser(session.user_id, session.id, tx);
			}
			// This session just proved it.
			TwoFactor.markConfirmed(session.id, tx);

			AuditLog.record(
				c,
				{
					action: "two_factor.totp_enable",
					target: { type: "user", id: session.user_id },
					details: { sessions_ended: sessionsEnded },
				},
				tx,
			);
			EmailService.notifySecurityChange(session.user_id, { kind: "totp_enabled" }, tx);

			// The account's first second factor: this session gets a new token, so a copy of the old
			// one taken before stops working (docs/10 › Session rotation). Last: the session's id
			// changes with it.
			const sessionToken = firstFactor ? SessionHandler.rotateSession(session.id, tx) : null;
			return { recoveryCodes, sessionToken } as const;
		});

		// Only a wrong code counts.
		if (outcome.refused !== "invalid") totpSetupFailuresByUser.release(setupAttempt);

		switch (outcome.refused) {
			case "session-ended":
				return sessionEnded(c);
			case "not-started":
				return APIResponse.conflict(c, "Start setting up the authenticator app first");
			case "expired":
				return APIResponse.conflict(c, "This setup has expired. Start again with a new QR code.");
			case "invalid":
				return APIResponse.badRequest(
					c,
					"Invalid code. Check that your device's clock is right and try again.",
				);
		}

		return APIResponse.success(
			c,
			outcome.sessionToken
				? `Authenticator app set up. ${REVIEW_API_KEYS}`
				: "Authenticator app set up",
			{
				recovery_codes: outcome.recoveryCodes,
				session_token: outcome.sessionToken,
			} satisfies TwoFactorModel.TotpConfirm.Response,
		);
	},
);

router.post(
	"/totp/disable",

	APIRouteSpec.authenticated({
		summary: "Remove the authenticator app",
		description:
			"Turn TOTP off (or cancel a setup). Needs the second factor confirmed in the last 10 minutes and the current password (while `asks_current_password`). An account that must use a second factor keeps its last one. Without a second factor left, the recovery codes go too.",
		tags: [DOCS_TAGS.ACCOUNT_TWO_FACTOR],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.successNoData("Authenticator app removed"),
			APIResponseSpec.unauthorized("Unauthorized: The session ended"),
			APIResponseSpec.forbidden("Confirm it's you with your second factor first"),
			APIResponseSpec.conflict(
				"Conflict: No authenticator app is set up / The account must keep a second factor",
			),
			APIResponseSpec.tooManyRequests("Too many wrong passwords. Try again later."),
		),
	}),

	zValidator("json", TwoFactorModel.CurrentPassword),

	async (c) => {
		const session = AuthHandler.AuthContext.getAsSession(c);
		const { current_password } = c.req.valid("json");

		// The second factor first: a session that hasn't confirmed it can't use this to test passwords.
		if (!TwoFactor.isConfirmed(session)) {
			return APIResponse.forbidden(c, TwoFactor.CONFIRMATION_REQUIRED_MESSAGE);
		}
		const user = currentUser(c);
		const refused = await refuseUnconfirmed(
			c,
			session,
			user,
			current_password,
			"two_factor.totp_disable",
		);
		if (refused) return refused;

		const outcome = DB.transaction((tx) => {
			// The session may have ended while the password was checked.
			if (!AuthHandler.isStillActive(session, tx)) return "session-ended";

			const row = tx
				.select({ confirmed_at: DB.Tables.totpAuthenticators.confirmed_at })
				.from(DB.Tables.totpAuthenticators)
				.where(eq(DB.Tables.totpAuthenticators.user_id, user.id))
				.get();
			if (!row) return "not-set-up";

			const confirmed = row.confirmed_at !== null;
			if (
				confirmed &&
				AuthUtils.isSecondFactorRequired(user.role) &&
				TwoFactor.factorCount(user.id, tx) === 1
			) {
				return "required";
			}

			tx
				.delete(DB.Tables.totpAuthenticators)
				.where(eq(DB.Tables.totpAuthenticators.user_id, user.id))
				.run();
			TwoFactor.removeRecoveryCodesIfUnused(user.id, tx);
			if (confirmed) {
				AuditLog.record(
					c,
					{
						action: "two_factor.totp_disable",
						target: { type: "user", id: user.id, label: user.username },
					},
					tx,
				);
				EmailService.notifySecurityChange(user.id, { kind: "totp_disabled" }, tx);
			}
			return "removed";
		});

		switch (outcome) {
			case "session-ended":
				return sessionEnded(c);
			case "not-set-up":
				return APIResponse.conflict(c, "No authenticator app is set up");
			case "required":
				return APIResponse.conflict(
					c,
					"Your account must keep a second factor. Add another one before removing this one.",
				);
			default:
				return APIResponse.successNoData(c, "Authenticator app removed");
		}
	},
);

router.post(
	"/recovery-codes",

	APIRouteSpec.authenticated({
		summary: "New recovery codes",
		description:
			"Replace the account's recovery codes; the old ones stop working. Needs the second factor confirmed in the last 10 minutes and the current password (while `asks_current_password`). The codes are shown only in this answer.",
		tags: [DOCS_TAGS.ACCOUNT_TWO_FACTOR],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("New recovery codes created", TwoFactorModel.RecoveryCodes.Response),
			APIResponseSpec.unauthorized("Unauthorized: The session ended"),
			APIResponseSpec.forbidden("Confirm it's you with your second factor first"),
			APIResponseSpec.conflict("Conflict: The account has no second factor"),
			APIResponseSpec.tooManyRequests("Too many wrong passwords. Try again later."),
		),
	}),

	zValidator("json", TwoFactorModel.CurrentPassword),

	async (c) => {
		const session = AuthHandler.AuthContext.getAsSession(c);
		const { current_password } = c.req.valid("json");

		// The second factor first: a session that hasn't confirmed it can't use this to test passwords.
		if (!TwoFactor.isConfirmed(session)) {
			return APIResponse.forbidden(c, TwoFactor.CONFIRMATION_REQUIRED_MESSAGE);
		}
		const user = currentUser(c);
		const refused = await refuseUnconfirmed(
			c,
			session,
			user,
			current_password,
			"two_factor.recovery_codes",
		);
		if (refused) return refused;

		const outcome = DB.transaction((tx) => {
			// The session may have ended while the password was checked.
			if (!AuthHandler.isStillActive(session, tx)) return { refused: "session-ended" } as const;
			if (!TwoFactor.isEnabled(user.id, tx)) return { refused: "no-second-factor" } as const;

			const codes = TwoFactor.createRecoveryCodes(user.id, tx);
			AuditLog.record(
				c,
				{
					action: "two_factor.recovery_codes",
					target: { type: "user", id: user.id, label: user.username },
				},
				tx,
			);
			EmailService.notifySecurityChange(user.id, { kind: "recovery_codes" }, tx);
			return { codes } as const;
		});
		if (outcome.refused === "session-ended") {
			return sessionEnded(c);
		}
		if (outcome.refused === "no-second-factor") {
			return APIResponse.conflict(c, "Set up a second factor first");
		}

		return APIResponse.success(c, "New recovery codes created", {
			recovery_codes: outcome.codes,
		} satisfies TwoFactorModel.RecoveryCodes.Response);
	},
);

router.post(
	"/confirm",

	APIRouteSpec.authenticated({
		summary: "Confirm the second factor",
		description:
			"Prove the second factor again for sensitive actions (changing second factors, creating API keys, deleting the account), which need it within the last 10 minutes. An account takes 5 wrong codes within 15 minutes, counted together with sign-ins and password resets; then only a passkey works (POST /account/2fa/confirm/passkey) until the window ends.",
		tags: [DOCS_TAGS.ACCOUNT_TWO_FACTOR],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("Second factor confirmed", TwoFactorModel.Confirm.Response),
			APIResponseSpec.unauthorized("Unauthorized: The session ended"),
			APIResponseSpec.conflict("Conflict: The account has no second factor"),
			APIResponseSpec.tooManyRequests("Too many wrong codes. Try again later."),
		),
	}),

	zValidator("json", TwoFactorModel.Confirm.Body),

	async (c) => {
		const session = AuthHandler.AuthContext.getAsSession(c);
		const { method, code } = c.req.valid("json");

		// Counted before the check, together with the sign-in's and the reset's wrong codes.
		const codeAttempt = TwoFactor.tryCodeAttempt(session.user_id);
		if (!codeAttempt) {
			const retrySeconds = TwoFactor.codeRetryAfterSeconds(session.user_id);
			return refuseTooManyRequests(c, retrySeconds, "Too many wrong codes.");
		}

		try {
			const outcome = DB.transaction((tx) => {
				// The session may have ended while the request arrived: don't use up a code for it.
				if (!AuthHandler.isStillActive(session, tx)) return { refused: "session-ended" } as const;
				if (!TwoFactor.isEnabled(session.user_id, tx)) return { refused: "not-enabled" } as const;
				if (!TwoFactor.check(session.user_id, method, code, tx)) {
					return { refused: "invalid" } as const;
				}
				const now = TwoFactor.markConfirmed(session.id, tx);
				return { confirmedUntil: TwoFactor.confirmedUntil({ second_factor_at: now }) } as const;
			});

			switch (outcome.refused) {
				case "session-ended":
					return sessionEnded(c);
				case "not-enabled":
					return APIResponse.conflict(c, "Your account has no second factor");
				case "invalid":
					// It counts; reaching the account's limit emails its owner.
					codeAttempt.fail();
					AuditLog.recordFailure(c, {
						action: "two_factor.confirm",
						target: { type: "user", id: session.user_id },
						details: { reason: "invalid_code", second_factor: method },
					});
					// Not 401: the frontend signs out on every 401.
					return APIResponse.badRequest(c, INVALID_CODE_MESSAGE);
			}

			return APIResponse.success(c, "Second factor confirmed", {
				confirmed_until: outcome.confirmedUntil,
			} satisfies TwoFactorModel.Confirm.Response);
		} finally {
			// Unless the code was wrong, it doesn't count.
			codeAttempt.release();
		}
	},
);

router.post(
	"/confirm/passkey/options",

	APIRouteSpec.authenticated({
		summary: "Confirm with a passkey: options",
		description:
			"Options for navigator.credentials.get() that only the account's passkeys can answer; answer with POST /account/2fa/confirm/passkey.",
		tags: [DOCS_TAGS.ACCOUNT_TWO_FACTOR],

		responses: APIResponseSpec.describeBasic(
			APIResponseSpec.success("Passkey options created", WebAuthnModels.RequestOptions),
			APIResponseSpec.conflict("Conflict: The account has no passkey"),
			APIResponseSpec.tooManyRequests("Too many requests. Try again later."),
		),
	}),

	async (c) => {
		const session = AuthHandler.AuthContext.getAsSession(c);
		if (Passkeys.count(session.user_id) === 0) {
			return APIResponse.conflict(c, "Your account has no passkey");
		}
		if (!confirmOptionsBySession.tryHit(session.id)) {
			const retrySeconds = confirmOptionsBySession.retryAfterSeconds(session.id);
			return refuseTooManyRequests(c, retrySeconds, "Too many requests.");
		}

		const options = await Passkeys.authenticationOptions(
			{ purpose: "confirm", sessionID: session.id },
			{ userID: session.user_id },
		);
		return APIResponse.success(c, "Passkey options created", options);
	},
);

router.post(
	"/confirm/passkey",

	APIRouteSpec.authenticated({
		summary: "Confirm with a passkey",
		description:
			"Prove the second factor again with a passkey, with what startAuthentication() returned for the options of POST /account/2fa/confirm/passkey/options. A passkey can't be guessed: it isn't counted, and it works when the account's wrong codes are used up.",
		tags: [DOCS_TAGS.ACCOUNT_TWO_FACTOR],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("Second factor confirmed", TwoFactorModel.Confirm.Response),
			APIResponseSpec.unauthorized("Unauthorized: The session ended"),
		),
	}),

	zValidator("json", TwoFactorModel.ConfirmPasskey.Body),

	async (c) => {
		const session = AuthHandler.AuthContext.getAsSession(c);
		const { response } = c.req.valid("json");

		const verified = await Passkeys.verifyAuthentication(
			response as AuthenticationResponseJSON,
			{ purpose: "confirm", sessionID: session.id },
			session.user_id,
		);
		const outcome = DB.transaction((tx) => {
			// The session may have ended while the passkey was checked.
			if (!AuthHandler.isStillActive(session, tx)) return { refused: "session-ended" } as const;
			// The passkey may have been removed meanwhile.
			if (!verified || !Passkeys.recordUse(verified, tx)) return { refused: "invalid" } as const;
			const now = TwoFactor.markConfirmed(session.id, tx);
			return { confirmedUntil: TwoFactor.confirmedUntil({ second_factor_at: now }) } as const;
		});

		if (outcome.refused === "session-ended") {
			return sessionEnded(c);
		}
		if (outcome.refused === "invalid") {
			AuditLog.recordFailure(c, {
				action: "two_factor.confirm",
				target: { type: "user", id: session.user_id },
				details: { reason: "invalid_passkey" },
			});
			return APIResponse.badRequest(c, "The passkey couldn't be verified");
		}

		return APIResponse.success(c, "Second factor confirmed", {
			confirmed_until: outcome.confirmedUntil,
		} satisfies TwoFactorModel.Confirm.Response);
	},
);
