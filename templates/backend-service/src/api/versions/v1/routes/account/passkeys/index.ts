import type { RegistrationResponseJSON } from "@simplewebauthn/server";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { validator as zValidator } from "hono-openapi";
import { DB } from "../../../../../../db";
import { APIResponse } from "../../../../../utils/api-res";
import { AuditLog } from "../../../../../utils/auditLog";
import { AuthHandler, AuthUtils, SessionHandler } from "../../../../../utils/authHandler";
import { EmailService } from "../../../../../utils/email";
import { OIDC } from "../../../../../utils/oidc";
import { Passkeys } from "../../../../../utils/passkeys";
import { WebAuthnModels } from "../../../../../utils/shared-models/webauthn";
import { APIResponseSpec, APIRouteSpec } from "../../../../../utils/specHelpers";
import { TwoFactor } from "../../../../../utils/twoFactor";
import { DOCS_TAGS } from "../../../docs";
import { sessionEnded } from "../../../middleware/auth";
import { currentUser, refuseUnconfirmed } from "../currentPassword";
import { AccountPasskeysModel } from "./model";

function toPasskey(row: DB.Models.Passkey): AccountPasskeysModel.Passkey {
	return {
		id: row.id,
		name: row.name,
		created_at: row.created_at,
		last_used_at: row.last_used_at,
		backed_up: row.backed_up,
	};
}

// Session-only, like the rest of /account (see the account router's guard).
export const router = new Hono().basePath("/passkeys");

router.get(
	"/",

	APIRouteSpec.authenticated({
		summary: "List passkeys",
		description: "The account's passkeys, oldest first.",
		tags: [DOCS_TAGS.ACCOUNT_PASSKEYS],

		responses: APIResponseSpec.describeBasic(
			APIResponseSpec.success("Passkeys retrieved successfully", AccountPasskeysModel.GetAll.Response),
		),
	}),

	async (c) => {
		const session = AuthHandler.AuthContext.getAsSession(c);
		return APIResponse.success(
			c,
			"Passkeys retrieved successfully",
			Passkeys.list(session.user_id).map(toPasskey) satisfies AccountPasskeysModel.GetAll.Response,
		);
	},
);

router.post(
	"/options",

	APIRouteSpec.authenticated({
		summary: "Add a passkey: options",
		description:
			"Options for navigator.credentials.create(); answer with POST /account/passkeys within 5 minutes. Needs an existing second factor confirmed in the last 10 minutes, and the current password (while `asks_current_password`).",
		tags: [DOCS_TAGS.ACCOUNT_PASSKEYS],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("Passkey options created", WebAuthnModels.CreationOptions),
			APIResponseSpec.forbidden("Confirm it's you with your second factor first"),
			APIResponseSpec.tooManyRequests("Too many wrong passwords. Try again later."),
		),
	}),

	zValidator("json", AccountPasskeysModel.Options.Body),

	async (c) => {
		const session = AuthHandler.AuthContext.getAsSession(c);
		const { current_password } = c.req.valid("json");

		// The second factor first: a session that hasn't confirmed it can't use this to test passwords.
		if (!TwoFactor.isConfirmed(session)) {
			return APIResponse.forbidden(c, TwoFactor.CONFIRMATION_REQUIRED_MESSAGE);
		}
		const user = currentUser(c);
		const refused = await refuseUnconfirmed(c, session, user, current_password, "passkey.create");
		if (refused) return refused;

		const options = await Passkeys.registrationOptions(user, session.id);
		return APIResponse.success(c, "Passkey options created", options);
	},
);

router.post(
	"/",

	APIRouteSpec.authenticated({
		summary: "Add a passkey",
		description:
			"Store the passkey startRegistration() made for the options of POST /account/passkeys/options. As the account's first second factor, it also creates recovery codes (shown only in this answer), signs out the other sessions and gives this session a new token (`session_token`): the old one stops working. API keys keep working.",
		tags: [DOCS_TAGS.ACCOUNT_PASSKEYS],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success(
				"Passkey added (as the first second factor: other sessions signed out, review the API keys)",
				AccountPasskeysModel.Create.Response,
			),
			APIResponseSpec.unauthorized("Unauthorized: The session ended"),
			APIResponseSpec.conflict("Conflict: This passkey is already added"),
		),
	}),

	zValidator("json", AccountPasskeysModel.Create.Body),

	async (c) => {
		const session = AuthHandler.AuthContext.getAsSession(c);
		const { response, name } = c.req.valid("json");

		const verified = await Passkeys.verifyRegistration(response as RegistrationResponseJSON, {
			userID: session.user_id,
			sessionID: session.id,
		});
		if (!verified) {
			return APIResponse.badRequest(c, "The passkey couldn't be verified. Try again.");
		}

		const outcome = DB.transaction((tx) => {
			// The session may have ended while the passkey was checked.
			if (!AuthHandler.isStillActive(session, tx)) return { refused: "session-ended" } as const;

			const existing = tx
				.select({ id: DB.Tables.passkeys.id })
				.from(DB.Tables.passkeys)
				.where(eq(DB.Tables.passkeys.id, verified.id))
				.get();
			if (existing) return { refused: "exists" } as const;

			const firstFactor = !TwoFactor.isEnabled(session.user_id, tx);
			const passkey = tx
				.insert(DB.Tables.passkeys)
				.values({ ...verified, user_id: session.user_id, name: name ?? "Passkey" })
				.returning()
				.get();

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
					action: "passkey.create",
					target: { type: "passkey", id: passkey.id, label: passkey.name },
					details: { sessions_ended: sessionsEnded },
				},
				tx,
			);
			EmailService.notifySecurityChange(
				session.user_id,
				{ kind: "passkey_added", name: passkey.name },
				tx,
			);

			// The account's first second factor: this session gets a new token, so a copy of the old
			// one taken before stops working (docs/10 › Session rotation). Last: the session's id
			// changes with it.
			const sessionToken = firstFactor ? SessionHandler.rotateSession(session.id, tx) : null;
			return { passkey, recoveryCodes, sessionToken } as const;
		});

		if (outcome.refused === "session-ended") {
			return sessionEnded(c);
		}
		if (outcome.refused === "exists") {
			return APIResponse.conflict(c, "This passkey is already added");
		}

		return APIResponse.success(
			c,
			outcome.sessionToken
				? "Passkey added. Your other sessions were signed out; your API keys keep working, so delete any you don't recognize."
				: "Passkey added",
			{
				passkey: toPasskey(outcome.passkey),
				recovery_codes: outcome.recoveryCodes,
				session_token: outcome.sessionToken,
			} satisfies AccountPasskeysModel.Create.Response,
		);
	},
);

router.patch(
	"/:passkeyId",

	APIRouteSpec.authenticated({
		summary: "Rename a passkey",
		description: "Change the name the account's passkey list shows.",
		tags: [DOCS_TAGS.ACCOUNT_PASSKEYS],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("Passkey renamed", AccountPasskeysModel.Passkey),
			APIResponseSpec.unauthorized("Unauthorized: The session ended"),
			APIResponseSpec.notFound("Passkey not found"),
		),
	}),

	zValidator("param", AccountPasskeysModel.PasskeyId.Params),
	zValidator("json", AccountPasskeysModel.Rename.Body),

	async (c) => {
		const session = AuthHandler.AuthContext.getAsSession(c);
		// @ts-ignore - hono-openapi does not type "param" yet
		const { passkeyId } = c.req.valid("param") as AccountPasskeysModel.PasskeyId.Params;
		const { name } = c.req.valid("json");

		const outcome = DB.transaction((tx) => {
			// The session may have ended while the request arrived.
			if (!AuthHandler.isStillActive(session, tx)) return { refused: "session-ended" } as const;
			const passkey = tx
				.update(DB.Tables.passkeys)
				.set({ name })
				.where(
					and(eq(DB.Tables.passkeys.id, passkeyId), eq(DB.Tables.passkeys.user_id, session.user_id)),
				)
				.returning()
				.get();
			return passkey ? ({ passkey } as const) : ({ refused: "not-found" } as const);
		});
		if (outcome.refused === "session-ended") {
			return sessionEnded(c);
		}
		if (outcome.refused === "not-found") {
			return APIResponse.notFound(c, "Passkey not found");
		}

		return APIResponse.success(c, "Passkey renamed", toPasskey(outcome.passkey));
	},
);

router.post(
	"/:passkeyId/remove",

	APIRouteSpec.authenticated({
		summary: "Remove a passkey",
		description:
			"Needs the second factor confirmed in the last 10 minutes and the current password (while `asks_current_password`). An account that must use a second factor keeps its last one, and an account without a password keeps a way to sign in. Without a second factor left, the recovery codes go too.",
		tags: [DOCS_TAGS.ACCOUNT_PASSKEYS],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.successNoData("Passkey removed"),
			APIResponseSpec.unauthorized("Unauthorized: The session ended"),
			APIResponseSpec.forbidden("Confirm it's you with your second factor first"),
			APIResponseSpec.notFound("Passkey not found"),
			APIResponseSpec.conflict(
				"Conflict: The account must keep a second factor / It is the account's only way to sign in",
			),
			APIResponseSpec.tooManyRequests("Too many wrong passwords. Try again later."),
		),
	}),

	zValidator("param", AccountPasskeysModel.PasskeyId.Params),
	zValidator("json", AccountPasskeysModel.Remove.Body),

	async (c) => {
		const session = AuthHandler.AuthContext.getAsSession(c);
		// @ts-ignore - hono-openapi does not type "param" yet
		const { passkeyId } = c.req.valid("param") as AccountPasskeysModel.PasskeyId.Params;
		const { current_password } = c.req.valid("json");

		// The second factor first: a session that hasn't confirmed it can't use this to test passwords.
		if (!TwoFactor.isConfirmed(session)) {
			return APIResponse.forbidden(c, TwoFactor.CONFIRMATION_REQUIRED_MESSAGE);
		}
		const user = currentUser(c);
		const refused = await refuseUnconfirmed(c, session, user, current_password, "passkey.delete");
		if (refused) return refused;

		const outcome = DB.transaction((tx) => {
			// The session may have ended while the password was checked.
			if (!AuthHandler.isStillActive(session, tx)) return "session-ended";

			const passkey = tx
				.select()
				.from(DB.Tables.passkeys)
				.where(and(eq(DB.Tables.passkeys.id, passkeyId), eq(DB.Tables.passkeys.user_id, user.id)))
				.get();
			if (!passkey) return "not-found";
			if (AuthUtils.isSecondFactorRequired(user.role) && TwoFactor.factorCount(user.id, tx) === 1) {
				return "required";
			}
			if (!OIDC.canSignInWithout(user, { passkeyID: passkey.id }, tx)) return "last-method";

			tx.delete(DB.Tables.passkeys).where(eq(DB.Tables.passkeys.id, passkey.id)).run();
			TwoFactor.removeRecoveryCodesIfUnused(user.id, tx);
			AuditLog.record(
				c,
				{ action: "passkey.delete", target: { type: "passkey", id: passkey.id, label: passkey.name } },
				tx,
			);
			EmailService.notifySecurityChange(user.id, { kind: "passkey_removed", name: passkey.name }, tx);
			return "removed";
		});

		switch (outcome) {
			case "session-ended":
				return sessionEnded(c);
			case "not-found":
				return APIResponse.notFound(c, "Passkey not found");
			case "required":
				return APIResponse.conflict(
					c,
					"Your account must keep a second factor. Add another one before removing this one.",
				);
			case "last-method":
				return APIResponse.conflict(
					c,
					`This is how you sign in. ${AuthUtils.isLocalLoginEnabled() ? "Set a password, add" : "Add"} another passkey or link a provider first.`,
				);
			default:
				return APIResponse.successNoData(c, "Passkey removed");
		}
	},
);
