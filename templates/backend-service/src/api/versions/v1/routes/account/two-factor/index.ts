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
import { currentUser, refuseUnconfirmed } from "../currentPassword";
import { TwoFactorModel } from "./model";

// Wrong codes when confirming, per account: whoever tries already has its session.
const codeFailuresByUser = new RateLimiter({ windowMs: 15 * 60 * 1000, max: 5 });

const TOTP_UNAVAILABLE_MESSAGE = "This server doesn't offer authenticator apps";
const INVALID_CODE_MESSAGE = "Invalid code";

function tooManyCodes(c: Context, userKey: string) {
	const retrySeconds = codeFailuresByUser.retryAfterSeconds(userKey);
	c.header("Retry-After", retrySeconds.toString());
	return APIResponse.tooManyRequests(c, `Too many wrong codes. Try again in ${retrySeconds}s`);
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
			"Start setting up TOTP: a new secret, as text and as an otpauth:// URI for a QR code. It takes effect once POST /account/2fa/totp/confirm gets a right code. With another second factor, that one has to be confirmed first.",
		tags: [DOCS_TAGS.ACCOUNT_TWO_FACTOR],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("Authenticator app setup started", TwoFactorModel.TotpSetup.Response),
			APIResponseSpec.forbidden("Confirm it's you with your second factor first"),
			APIResponseSpec.conflict(
				"Conflict: An authenticator app is already set up / The server doesn't offer authenticator apps",
			),
		),
	}),

	zValidator("json", TwoFactorModel.CurrentPassword),

	async (c) => {
		const session = AuthHandler.AuthContext.getAsSession(c);
		const { current_password } = c.req.valid("json");

		if (!TwoFactor.isTotpAvailable()) {
			return APIResponse.conflict(c, TOTP_UNAVAILABLE_MESSAGE);
		}

		const user = currentUser(session.user_id);
		const refused = await refuseUnconfirmed(
			c,
			session,
			user,
			current_password,
			"two_factor.totp_enable",
		);
		if (refused) return refused;
		if (!TwoFactor.isConfirmed(session)) {
			return APIResponse.forbidden(c, TwoFactor.CONFIRMATION_REQUIRED_MESSAGE);
		}

		const secret = TwoFactor.createTotpSecret();
		const started = DB.transaction((tx) => {
			const existing = tx
				.select({ confirmed_at: DB.Tables.totpAuthenticators.confirmed_at })
				.from(DB.Tables.totpAuthenticators)
				.where(eq(DB.Tables.totpAuthenticators.user_id, user.id))
				.get();
			if (existing?.confirmed_at != null) return false;

			// A setup that wasn't finished is replaced.
			tx
				.delete(DB.Tables.totpAuthenticators)
				.where(eq(DB.Tables.totpAuthenticators.user_id, user.id))
				.run();
			tx
				.insert(DB.Tables.totpAuthenticators)
				.values({ user_id: user.id, secret: TwoFactor.encryptSecret(user.id, secret) })
				.run();
			return true;
		});
		if (!started) {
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
			"Turn TOTP on with a code from the app being set up. As the account's first second factor, it also creates recovery codes (shown only in this answer) and signs out the other sessions.",
		tags: [DOCS_TAGS.ACCOUNT_TWO_FACTOR],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("Authenticator app set up", TwoFactorModel.TotpConfirm.Response),
			APIResponseSpec.conflict(
				"Conflict: No setup started / The server doesn't offer authenticator apps",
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
		const userKey = String(session.user_id);
		if (codeFailuresByUser.isLimited(userKey)) {
			return tooManyCodes(c, userKey);
		}

		const outcome = DB.transaction((tx) => {
			const pending = tx
				.select({ confirmed_at: DB.Tables.totpAuthenticators.confirmed_at })
				.from(DB.Tables.totpAuthenticators)
				.where(eq(DB.Tables.totpAuthenticators.user_id, session.user_id))
				.get();
			if (!pending || pending.confirmed_at !== null) return { refused: "not-started" } as const;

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
			return { recoveryCodes } as const;
		});

		if (outcome.refused === "not-started") {
			return APIResponse.conflict(c, "Start setting up the authenticator app first");
		}
		if (outcome.refused === "invalid") {
			codeFailuresByUser.hit(userKey);
			return APIResponse.badRequest(
				c,
				"Invalid code. Check that your device's clock is right and try again.",
			);
		}

		return APIResponse.success(c, "Authenticator app set up", {
			recovery_codes: outcome.recoveryCodes ?? null,
		} satisfies TwoFactorModel.TotpConfirm.Response);
	},
);

router.post(
	"/totp/disable",

	APIRouteSpec.authenticated({
		summary: "Remove the authenticator app",
		description:
			"Turn TOTP off (or cancel a setup). Needs the current password and the second factor confirmed in the last 10 minutes. An account that must use a second factor keeps its last one. Without a second factor left, the recovery codes go too.",
		tags: [DOCS_TAGS.ACCOUNT_TWO_FACTOR],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.successNoData("Authenticator app removed"),
			APIResponseSpec.forbidden("Confirm it's you with your second factor first"),
			APIResponseSpec.conflict(
				"Conflict: No authenticator app is set up / The account must keep a second factor",
			),
		),
	}),

	zValidator("json", TwoFactorModel.CurrentPassword),

	async (c) => {
		const session = AuthHandler.AuthContext.getAsSession(c);
		const { current_password } = c.req.valid("json");

		const user = currentUser(session.user_id);
		const refused = await refuseUnconfirmed(
			c,
			session,
			user,
			current_password,
			"two_factor.totp_disable",
		);
		if (refused) return refused;
		if (!TwoFactor.isConfirmed(session)) {
			return APIResponse.forbidden(c, TwoFactor.CONFIRMATION_REQUIRED_MESSAGE);
		}

		const outcome = DB.transaction((tx) => {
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
			"Replace the account's recovery codes; the old ones stop working. Needs the current password and the second factor confirmed in the last 10 minutes. The codes are shown only in this answer.",
		tags: [DOCS_TAGS.ACCOUNT_TWO_FACTOR],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("New recovery codes created", TwoFactorModel.RecoveryCodes.Response),
			APIResponseSpec.forbidden("Confirm it's you with your second factor first"),
			APIResponseSpec.conflict("Conflict: The account has no second factor"),
		),
	}),

	zValidator("json", TwoFactorModel.CurrentPassword),

	async (c) => {
		const session = AuthHandler.AuthContext.getAsSession(c);
		const { current_password } = c.req.valid("json");

		const user = currentUser(session.user_id);
		const refused = await refuseUnconfirmed(
			c,
			session,
			user,
			current_password,
			"two_factor.recovery_codes",
		);
		if (refused) return refused;
		if (!TwoFactor.isConfirmed(session)) {
			return APIResponse.forbidden(c, TwoFactor.CONFIRMATION_REQUIRED_MESSAGE);
		}

		const codes = DB.transaction((tx) => {
			if (!TwoFactor.isEnabled(user.id, tx)) return null;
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
			return codes;
		});
		if (!codes) {
			return APIResponse.conflict(c, "Set up a second factor first");
		}

		return APIResponse.success(c, "New recovery codes created", {
			recovery_codes: codes,
		} satisfies TwoFactorModel.RecoveryCodes.Response);
	},
);

router.post(
	"/confirm",

	APIRouteSpec.authenticated({
		summary: "Confirm the second factor",
		description:
			"Prove the second factor again for sensitive actions (changing second factors, creating API keys, deleting the account), which need it within the last 10 minutes.",
		tags: [DOCS_TAGS.ACCOUNT_TWO_FACTOR],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("Second factor confirmed", TwoFactorModel.Confirm.Response),
			APIResponseSpec.conflict("Conflict: The account has no second factor"),
			APIResponseSpec.tooManyRequests("Too many wrong codes. Try again later."),
		),
	}),

	zValidator("json", TwoFactorModel.Confirm.Body),

	async (c) => {
		const session = AuthHandler.AuthContext.getAsSession(c);
		const { method, code } = c.req.valid("json");

		const userKey = String(session.user_id);
		if (codeFailuresByUser.isLimited(userKey)) {
			return tooManyCodes(c, userKey);
		}

		const outcome = DB.transaction((tx) => {
			if (!TwoFactor.isEnabled(session.user_id, tx)) return { refused: "not-enabled" } as const;
			if (!TwoFactor.check(session.user_id, method, code, tx)) return { refused: "invalid" } as const;
			const now = TwoFactor.markConfirmed(session.id, tx);
			return { confirmedUntil: TwoFactor.confirmedUntil({ second_factor_at: now }) } as const;
		});

		if (outcome.refused === "not-enabled") {
			return APIResponse.conflict(c, "Your account has no second factor");
		}
		if (outcome.refused === "invalid") {
			codeFailuresByUser.hit(userKey);
			AuditLog.recordFailure(c, {
				action: "two_factor.confirm",
				target: { type: "user", id: session.user_id },
				details: { reason: "invalid_code", second_factor: method },
			});
			return APIResponse.badRequest(c, INVALID_CODE_MESSAGE);
		}

		return APIResponse.success(c, "Second factor confirmed", {
			confirmed_until: outcome.confirmedUntil ?? 0,
		} satisfies TwoFactorModel.Confirm.Response);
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
		),
	}),

	async (c) => {
		const session = AuthHandler.AuthContext.getAsSession(c);
		if (Passkeys.count(session.user_id) === 0) {
			return APIResponse.conflict(c, "Your account has no passkey");
		}

		const options = await Passkeys.authenticationOptions(
			{ purpose: "confirm", sessionID: session.id },
			session.user_id,
		);
		return APIResponse.success(c, "Passkey options created", options);
	},
);

router.post(
	"/confirm/passkey",

	APIRouteSpec.authenticated({
		summary: "Confirm with a passkey",
		description:
			"Prove the second factor again with a passkey, with what startAuthentication() returned for the options of POST /account/2fa/confirm/passkey/options.",
		tags: [DOCS_TAGS.ACCOUNT_TWO_FACTOR],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("Second factor confirmed", TwoFactorModel.Confirm.Response),
			APIResponseSpec.tooManyRequests("Too many wrong codes. Try again later."),
		),
	}),

	zValidator("json", TwoFactorModel.ConfirmPasskey.Body),

	async (c) => {
		const session = AuthHandler.AuthContext.getAsSession(c);
		const { response } = c.req.valid("json");

		const userKey = String(session.user_id);
		if (codeFailuresByUser.isLimited(userKey)) {
			return tooManyCodes(c, userKey);
		}

		const verified = await Passkeys.verifyAuthentication(
			response as AuthenticationResponseJSON,
			{ purpose: "confirm", sessionID: session.id },
			session.user_id,
		);
		const confirmedUntil = DB.transaction((tx) => {
			// The passkey may have been removed while it was checked.
			if (!verified || !Passkeys.recordUse(verified, tx)) return null;
			return TwoFactor.confirmedUntil({ second_factor_at: TwoFactor.markConfirmed(session.id, tx) });
		});

		if (confirmedUntil === null) {
			codeFailuresByUser.hit(userKey);
			AuditLog.recordFailure(c, {
				action: "two_factor.confirm",
				target: { type: "user", id: session.user_id },
				details: { reason: "invalid_passkey" },
			});
			return APIResponse.badRequest(c, "The passkey couldn't be verified");
		}

		return APIResponse.success(c, "Second factor confirmed", {
			confirmed_until: confirmedUntil,
		} satisfies TwoFactorModel.Confirm.Response);
	},
);
