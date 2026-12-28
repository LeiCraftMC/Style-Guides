import { and, desc, eq, gt, ne, sql } from "drizzle-orm";
import { Hono } from "hono";
import { validator } from "hono-openapi";
import { DB } from "../../../../../db";
import { Logger } from "../../../../../utils/logger";
import { AdminGrants } from "../../../../utils/adminGrants";
import { APIResponse } from "../../../../utils/api-res";
import { AuditLog } from "../../../../utils/auditLog";
import { AuthHandler, AuthUtils, SessionHandler } from "../../../../utils/authHandler";
import { EmailService } from "../../../../utils/email";
import { OIDC } from "../../../../utils/oidc";
import { UserPreferencesHandler } from "../../../../utils/preferences";
import { RateLimiter } from "../../../../utils/rateLimiter";
import { Registration } from "../../../../utils/registration";
import { UserDataPolicies } from "../../../../utils/shared-models/accountData";
import { APIResponseSpec, APIRouteSpec } from "../../../../utils/specHelpers";
import { TwoFactor } from "../../../../utils/twoFactor";
import { DOCS_TAGS } from "../../docs";
import { sessionEnded } from "../../middleware/auth";
import { asksCurrentPassword, currentUser, refuseUnconfirmed } from "./currentPassword";
import { AccountModel } from "./model";

// Requests for a new address per account: each mails it (and the old one), and a taken address
// answers 409, so neither mailing nor probing addresses goes without a limit.
const emailChangesByUser = new RateLimiter({ windowMs: 60 * 60 * 1000, max: 5 });

// A password change ends the other sessions but keeps API keys (docs/17 #40): the user decides.
const PASSWORD_CHANGED_MESSAGE =
	"Password changed. Your other sessions were signed out; your API keys keep working, so delete any you don't recognize.";

export const router = new Hono().basePath("/account");

type ProfileFields = Partial<Pick<DB.Models.User, "username" | "display_name" | "email">>;

/** The fields of `updates` that differ from the account's; the email's case doesn't matter. */
function changedFields(user: DB.Models.User, updates: ProfileFields) {
	const changes: ProfileFields = {};
	for (const field of ["username", "display_name", "email"] as const) {
		const value = updates[field];
		const current = field === "email" ? user.email.toLowerCase() : user[field];
		if (value !== undefined && value !== current) changes[field] = value;
	}
	return changes;
}

/**
 * The audit details of a profile change: which fields changed, with the old and new value for the
 * ones that identify the account (username, email).
 */
function describeChanges(user: DB.Models.User, changes: ProfileFields) {
	const details: Record<string, unknown> = {};
	for (const field of ["username", "display_name", "email"] as const) {
		const value = changes[field];
		if (value === undefined) continue;
		details[field] = field === "display_name" ? "changed" : { from: user[field], to: value };
	}
	return details;
}

// all routes below require authentication via session
router.use("*", async (c, next) => {
	const authContext = AuthHandler.AuthContext.get(c);

	if (authContext.type !== "session") {
		return APIResponse.unauthorized(c, "Your Auth Context is not a session");
	}

	await next();
});

router.get(
	"/",

	APIRouteSpec.authenticated({
		summary: "Get account information",
		description: "Retrieve information about the authenticated user's account.",
		tags: [DOCS_TAGS.ACCOUNT],

		responses: APIResponseSpec.describeBasic(
			APIResponseSpec.success(
				"Account information retrieved successfully",
				AccountModel.GetInfo.Response,
			),
			APIResponseSpec.unauthorized("Your Auth Context is not a session"),
		),
	}),

	async (c) => {
		const authContext = AuthHandler.AuthContext.getAsSession(c);

		const user = currentUser(c);

		// Included so the frontend's route guard needs only this one request. A stored preference
		// that no longer parses leaves the flag out (the guard then skips the onboarding gate)
		// instead of failing the whole request and with it every sign-in.
		const onboarding = await UserPreferencesHandler.getOnboarding(user.id).catch((error) => {
			Logger.error("Failed to read the onboarding preference", error.stack || error.message || error);
			return null;
		});

		// A new address that waits for its confirmation link.
		const pendingEmail =
			DB.instance()
				.select({ email: DB.Tables.emailVerifications.email })
				.from(DB.Tables.emailVerifications)
				.where(
					and(
						eq(DB.Tables.emailVerifications.user_id, user.id),
						eq(DB.Tables.emailVerifications.purpose, "change"),
						gt(DB.Tables.emailVerifications.expires_at, Date.now()),
					),
				)
				.orderBy(desc(DB.Tables.emailVerifications.created_at))
				.get()?.email ?? null;

		const locked = OIDC.lockedProfileFields(user.id);
		const userWithoutSensitive = AccountModel.GetInfo.Response.parse({
			...user,
			onboarding_completed: onboarding?.completed,
			asks_current_password: asksCurrentPassword(user),
			password_change_required: authContext.password_change_required,
			second_factor_setup_required: AuthUtils.mustSetUpSecondFactor(authContext),
			pending_email: pendingEmail,
			profile_managed_by: locked.provider?.name ?? null,
			profile_managed_fields: locked.fields,
		});

		return APIResponse.success(c, "Account information retrieved successfully", userWithoutSensitive);
	},
);

router.put(
	"/",

	APIRouteSpec.authenticated({
		summary: "Update account information",
		description:
			"Update information about the authenticated user's account. Changing the username or email needs the current password (while `asks_current_password`, else a sign-in in the last 10 minutes); other fields don't. With email on, a new email address waits until it is confirmed with the link sent to it (the old address gets a notice); without email, it applies right away, unverified. A new address can be asked for 5 times per hour. While a linked provider keeps the profile (`profile_managed_by`), these fields can't be changed here.",
		tags: [DOCS_TAGS.ACCOUNT],

		responses: APIResponseSpec.describeBasic(
			APIResponseSpec.successNoData("Account information updated successfully"),
			APIResponseSpec.unauthorized("Your Auth Context is not a session / The session ended"),
			APIResponseSpec.badRequest(
				"Current password is missing or incorrect / Syntax or validation error in request",
			),
			APIResponseSpec.forbidden(
				"The profile comes from a linked provider / Sign in again to confirm it's you",
			),
			APIResponseSpec.conflict("Username or email already in use / The account was changed meanwhile"),
			APIResponseSpec.tooManyRequests(
				"Too many changes of email address / Too many wrong passwords. Try again later.",
			),
		),
	}),

	validator("json", AccountModel.UpdateInfo.Body),

	async (c) => {
		const authContext = AuthHandler.AuthContext.getAsSession(c);

		const body = c.req.valid("json") as AccountModel.UpdateInfo.Body;
		const { current_password, ...updates } = body;
		if (updates.email) updates.email = updates.email.toLowerCase();

		const user = currentUser(c);
		const changes = changedFields(user, updates);

		// A provider with `syncProfile` sets these at every sign-in (docs/10 › Sign-in with a provider).
		const locked = OIDC.lockedProfileFields(user.id);
		if (locked.provider && locked.fields.some((field) => changes[field] !== undefined)) {
			return APIResponse.forbidden(
				c,
				`Your profile comes from ${locked.provider.name}: change it there, and it updates at your next sign-in.`,
			);
		}

		const newEmail = changes.email ?? null;
		// Counted before the password check awaits, so requests sent at once can't pass it together.
		// A refused password gives it back: wrong passwords have a limit of their own.
		const emailChange = newEmail === null ? null : emailChangesByUser.tryHit(String(user.id));
		if (newEmail !== null && !emailChange) {
			const retrySeconds = emailChangesByUser.retryAfterSeconds(String(user.id));
			c.header("Retry-After", retrySeconds.toString());
			return APIResponse.tooManyRequests(
				c,
				`Too many changes of email address. Try again in ${retrySeconds}s`,
			);
		}

		// Only what can hand over the account needs the password: the username signs in, the email
		// receives reset links (docs/17 #49). A password sent anyway must be right.
		const sensitive = changes.username !== undefined || newEmail !== null;
		if (sensitive || (current_password !== undefined && asksCurrentPassword(user))) {
			const refused = await refuseUnconfirmed(
				c,
				authContext,
				user,
				current_password,
				"account.update",
			);
			if (refused) {
				if (emailChange) emailChangesByUser.release(emailChange);
				return refused;
			}
		}

		// With email, a new address waits for its confirmation link (docs/10 › Email addresses).
		const confirmByEmail = newEmail !== null && EmailService.isEnabled();
		const token = confirmByEmail ? Registration.createToken() : null;

		// Conflict checks and the write in one transaction, so a concurrent change can't slip between.
		const outcome = DB.transaction((tx) => {
			// The password check awaited: a sign-out or a password change elsewhere may have ended
			// this session since.
			if (!AuthHandler.isStillActive(authContext, tx)) return "session-ended";
			// And a confirmation link or an admin may have changed the username or the address. The
			// user confirmed a change to the account as it was: writing it now could bring an old
			// address back, marked verified.
			const current = currentUser(c, tx);
			if (current.username !== user.username || current.email !== user.email) return "changed";

			if (changes.username !== undefined) {
				const usernameConflict = tx
					.select({ id: DB.Tables.users.id })
					.from(DB.Tables.users)
					.where(eq(DB.Tables.users.username, changes.username))
					.get();
				if (usernameConflict) return "username-in-use";
			}

			if (newEmail !== null) {
				const emailConflict = tx
					.select({ id: DB.Tables.users.id })
					.from(DB.Tables.users)
					.where(
						and(eq(sql`lower(${DB.Tables.users.email})`, newEmail), ne(DB.Tables.users.id, user.id)),
					)
					.get();
				if (emailConflict) return "email-in-use";
			}

			// What applies now: an address that waits for its confirmation link doesn't.
			const { email, ...profile } = changes;
			const applied: Partial<DB.Models.User> = { ...profile };
			if (email !== undefined && !confirmByEmail) {
				// Not verified, and the user typed it, not an admin (docs/10 › Sign-in with a provider).
				applied.email = email;
				applied.email_verified_at = null;
				applied.email_set_by_admin = false;
				// Reset links went to the old address.
				tx.delete(DB.Tables.passwordResets).where(eq(DB.Tables.passwordResets.user_id, user.id)).run();
			}
			if (Object.keys(applied).length > 0) {
				tx.update(DB.Tables.users).set(applied).where(eq(DB.Tables.users.id, user.id)).run();
				AuditLog.record(
					c,
					{
						action: "account.update",
						target: { type: "user", id: user.id, label: user.username },
						details: describeChanges(user, applied),
					},
					tx,
				);
			}

			if (confirmByEmail && newEmail && token) {
				// One pending address at a time: a new request replaces the last.
				tx
					.delete(DB.Tables.emailVerifications)
					.where(
						and(
							eq(DB.Tables.emailVerifications.user_id, user.id),
							eq(DB.Tables.emailVerifications.purpose, "change"),
						),
					)
					.run();
				tx
					.insert(DB.Tables.emailVerifications)
					.values({
						token_hash: Registration.hashToken(token),
						user_id: user.id,
						email: newEmail,
						purpose: "change",
						expires_at: Date.now() + Registration.EMAIL_LINK_TTL_MS,
					})
					.run();
				AuditLog.record(
					c,
					{
						action: "account.email_change_request",
						target: { type: "user", id: user.id, label: user.username },
						details: { email: { from: user.email, to: newEmail } },
					},
					tx,
				);
			}
			return "updated";
		});

		if (outcome === "session-ended") {
			return sessionEnded(c);
		}
		if (outcome === "changed") {
			return APIResponse.conflict(c, "Your account was changed meanwhile. Try again.");
		}
		if (outcome === "username-in-use") {
			return APIResponse.conflict(c, "Username already in use");
		}
		if (outcome === "email-in-use") {
			return APIResponse.conflict(c, "Email already in use");
		}

		if (confirmByEmail && newEmail && token) {
			void EmailService.sendEmailChangeConfirmationEmail(
				newEmail,
				token,
				Registration.EMAIL_LINK_TTL_MS,
			);
			void EmailService.sendEmailChangeNoticeEmail(user.email, newEmail);
			return APIResponse.successNoData(
				c,
				"Saved. Confirm your new email address with the link we sent to it.",
			);
		}

		return APIResponse.successNoData(c, "Account information updated successfully");
	},
);

router.put(
	"/password",

	APIRouteSpec.authenticated({
		summary: "Change account password",
		description:
			"Change the password of the authenticated user's account. Signs out every other session of the user; this one stays signed in with a new token (`session_token`): the old one stops working, so a copy someone took is useless. API keys keep working. Also replaces a temporary password, and cancels a pending change of email address. Where the account asks for no password (`asks_current_password`: it has none, or password sign-in is turned off), a sign-in in the last 10 minutes confirms instead of `current_password`.",
		tags: [DOCS_TAGS.ACCOUNT],

		responses: APIResponseSpec.describeBasic(
			APIResponseSpec.success(PASSWORD_CHANGED_MESSAGE, AccountModel.UpdatePassword.Response),
			APIResponseSpec.unauthorized("Your Auth Context is not a session / The session ended"),
			APIResponseSpec.badRequest(
				"Current password is incorrect / Syntax or validation error in request",
			),
			APIResponseSpec.forbidden("Sign in again to confirm it's you"),
			APIResponseSpec.conflict("The password was changed meanwhile"),
			APIResponseSpec.tooManyRequests("Too many wrong passwords. Try again later."),
		),
	}),

	validator("json", AccountModel.UpdatePassword.Body),

	async (c) => {
		const authContext = AuthHandler.AuthContext.getAsSession(c);

		const body = c.req.valid("json");

		if (UserDataPolicies.isCommonPassword(body.new_password)) {
			return APIResponse.badRequest(c, UserDataPolicies.COMMON_PASSWORD_MESSAGE);
		}

		if (body.current_password !== undefined && body.new_password === body.current_password) {
			return APIResponse.badRequest(c, "Choose a password that differs from the current one");
		}

		const user = currentUser(c);
		try {
			const refused = await refuseUnconfirmed(
				c,
				authContext,
				user,
				body.current_password,
				"password.change",
			);
			if (refused) return refused;

			const newPasswordHash = await Bun.password.hash(body.new_password);

			const outcome = DB.transaction((tx) => {
				// Both hashes awaited: the session may have ended since, and the password must still be
				// the one just checked.
				if (!AuthHandler.isStillActive(authContext, tx)) return { refused: "session-ended" } as const;
				const stored = tx
					.select({ password_hash: DB.Tables.users.password_hash })
					.from(DB.Tables.users)
					.where(eq(DB.Tables.users.id, authContext.user_id))
					.get();
				if (stored?.password_hash !== user.password_hash) {
					return { refused: "password-changed" } as const;
				}

				tx
					.update(DB.Tables.users)
					.set({
						password_hash: newPasswordHash,
						has_password: true,
						temporary_password_expires_at: null,
					})
					.where(eq(DB.Tables.users.id, authContext.user_id))
					.run();

				// This session stays: it just proved the current password. The others end.
				SessionHandler.inValidateOtherSessionsForUser(authContext.user_id, authContext.id, tx);
				tx
					.update(DB.Tables.sessions)
					.set({ password_change_required: false })
					.where(eq(DB.Tables.sessions.id, authContext.id))
					.run();
				// With a new token: a copy of the old one, taken before the change, stops working
				// (docs/10 › Session rotation).
				const sessionToken = SessionHandler.rotateSession(authContext.id, tx);

				// A reset link mailed earlier must not undo this change.
				tx
					.delete(DB.Tables.passwordResets)
					.where(eq(DB.Tables.passwordResets.user_id, authContext.user_id))
					.run();
				// Nor a change of address someone else may have asked for with the old password.
				Registration.cancelEmailChange(authContext.user_id, tx);

				AuditLog.record(
					c,
					{
						action: "password.change",
						target: { type: "user", id: user.id, label: user.username },
						details: user.has_password ? undefined : { first_password: true },
					},
					tx,
				);
				EmailService.notifySecurityChange(
					user.id,
					{ kind: user.has_password ? "password_changed" : "password_set" },
					tx,
				);
				return { sessionToken } as const;
			});

			if (outcome.refused === "session-ended") {
				return sessionEnded(c);
			}
			if (outcome.refused === "password-changed") {
				return APIResponse.conflict(c, "Your password was changed meanwhile. Try again.");
			}

			return APIResponse.success(c, PASSWORD_CHANGED_MESSAGE, {
				session_token: outcome.sessionToken,
			} satisfies AccountModel.UpdatePassword.Response);
		} catch (error: any) {
			Logger.error("change password transaction failed:", error.stack || error.message || error);
			return APIResponse.serverError(c, "Failed to change password");
		}
	},
);

// A POST with the password in the body, like the other destructive actions that ask for it
// (`/passkeys/:passkeyId/remove`): a DELETE body is ignored by some clients and proxies.
router.post(
	"/delete",

	APIRouteSpec.authenticated({
		summary: "Delete account",
		description:
			"Permanently delete the authenticated user's account, with its sessions, API keys, second factors and settings. Needs the current password (where the account asks for none, `asks_current_password`: a sign-in in the last 10 minutes) and, with a second factor, the second factor confirmed in the last 10 minutes. The account's address gets a notice. Open invitations and password links the user sent as an admin are revoked.",
		tags: [DOCS_TAGS.ACCOUNT],

		responses: APIResponseSpec.describeBasic(
			APIResponseSpec.successNoData("Account deleted successfully"),
			APIResponseSpec.unauthorized("Your Auth Context is not a session / The session ended"),
			APIResponseSpec.badRequest(
				"Current password is missing or incorrect / Syntax or validation error in request",
			),
			APIResponseSpec.forbidden(
				"Confirm it's you with your second factor first / Sign in again to confirm it's you",
			),
			APIResponseSpec.conflict("You are the last administrator"),
			APIResponseSpec.tooManyRequests("Too many wrong passwords. Try again later."),
		),
	}),

	validator("json", AccountModel.Delete.Body),

	async (c) => {
		const authContext = AuthHandler.AuthContext.getAsSession(c);
		const { current_password } = c.req.valid("json");

		// The second factor first: without it, a guessed password gets no answer and doesn't count.
		if (!TwoFactor.isConfirmed(authContext)) {
			return APIResponse.forbidden(c, TwoFactor.CONFIRMATION_REQUIRED_MESSAGE);
		}
		const user = currentUser(c);
		const refused = await refuseUnconfirmed(c, authContext, user, current_password, "account.delete");
		if (refused) return refused;

		try {
			const outcome = DB.transaction((tx) => {
				// The password check awaited: the session may have ended since, or the other admins
				// may be gone.
				if (!AuthHandler.isStillActive(authContext, tx)) return "session-ended";
				if (AuthUtils.isLastAdmin(user.id, tx)) return "last-admin";

				// Reads the address now, sends once the delete has committed.
				EmailService.notifySecurityChange(user.id, { kind: "account_deleted" }, tx);
				AuthHandler.invalidateAllAuthContextsForUser(user.id, tx);
				tx.delete(DB.Tables.passwordResets).where(eq(DB.Tables.passwordResets.user_id, user.id)).run();
				UserPreferencesHandler.deleteAllForUser(user.id, tx);
				AdminGrants.revoke(c, user.id, "deleted", tx);

				// Recorded before the delete, while the username can still be looked up.
				AuditLog.record(c, { action: "account.delete", target: { type: "user", id: user.id } }, tx);

				// The rest of the account's rows (second factors, links, pending addresses) go with it.
				tx.delete(DB.Tables.users).where(eq(DB.Tables.users.id, user.id)).run();
				return "deleted";
			});

			switch (outcome) {
				case "session-ended":
					return sessionEnded(c);
				case "last-admin":
					return APIResponse.conflict(
						c,
						"You are the last administrator. Make another user an admin before deleting your account.",
					);
				default:
					return APIResponse.successNoData(c, "Account deleted successfully");
			}
		} catch (error: any) {
			Logger.error("Failed to delete account", error.stack || error.message || error);
			return APIResponse.serverError(c, "Failed to delete account");
		}
	},
);

router.route("/", (await import("./apikeys")).router);
router.route("/", (await import("./sessions")).router);
router.route("/", (await import("./email")).router);
router.route("/", (await import("./preferences")).router);
router.route("/", (await import("./two-factor")).router);
router.route("/", (await import("./passkeys")).router);
router.route("/", (await import("./oidc")).router);
