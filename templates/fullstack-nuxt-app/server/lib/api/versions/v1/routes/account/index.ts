import { and, desc, eq, gt, ne, sql } from "drizzle-orm";
import { Hono } from "hono";
import { validator } from "hono-openapi";
import { DB } from "../../../../../db";
import { Logger } from "../../../../../utils/logger";
import { APIResponse } from "../../../../utils/api-res";
import { AuditLog } from "../../../../utils/auditLog";
import { AuthHandler, AuthUtils, SessionHandler } from "../../../../utils/authHandler";
import { EmailService } from "../../../../utils/email";
import { OIDC } from "../../../../utils/oidc";
import { UserPreferencesHandler } from "../../../../utils/preferences";
import { Registration } from "../../../../utils/registration";
import { UserDataPolicies } from "../../../../utils/shared-models/accountData";
import { APIResponseSpec, APIRouteSpec } from "../../../../utils/specHelpers";
import { TwoFactor } from "../../../../utils/twoFactor";
import { DOCS_TAGS } from "../../docs";
import { refuseUnconfirmed } from "./currentPassword";
import { AccountModel } from "./model";

export const router = new Hono().basePath("/account");

/**
 * The audit details of a profile change: which fields changed, with the old and new value for the
 * ones that identify the account (username, email).
 */
function describeChanges(
	user: DB.Models.User,
	updates: Partial<Pick<DB.Models.User, "username" | "display_name" | "email">>,
) {
	const details: Record<string, unknown> = {};
	for (const field of ["username", "display_name", "email"] as const) {
		const value = updates[field];
		if (value === undefined || value === user[field]) continue;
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

		const user = DB.instance()
			.select()
			.from(DB.Tables.users)
			.where(eq(DB.Tables.users.id, authContext.user_id))
			.get();

		if (!user) {
			throw new Error("User not found but session exists");
		}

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
			"Update information about the authenticated user's account. Changing the username or email needs the current password; other fields don't. With email on, a new email address waits until it is confirmed with the link sent to it (the old address gets a notice); without email, it applies right away, unverified. While a linked provider keeps the profile (`profile_managed_by`), these fields can't be changed here.",
		tags: [DOCS_TAGS.ACCOUNT],

		responses: APIResponseSpec.describeBasic(
			APIResponseSpec.successNoData("Account information updated successfully"),
			APIResponseSpec.unauthorized("Your Auth Context is not a session"),
			APIResponseSpec.badRequest(
				"Current password is missing or incorrect / Syntax or validation error in request",
			),
			APIResponseSpec.forbidden("The profile comes from a linked provider"),
			APIResponseSpec.conflict("Username or email already in use"),
		),
	}),

	validator("json", AccountModel.UpdateInfo.Body),

	async (c) => {
		const authContext = AuthHandler.AuthContext.getAsSession(c);

		const body = c.req.valid("json") as AccountModel.UpdateInfo.Body;
		const { current_password, ...updates } = body;
		if (updates.email) updates.email = updates.email.toLowerCase();

		const user = DB.instance()
			.select()
			.from(DB.Tables.users)
			.where(eq(DB.Tables.users.id, authContext.user_id))
			.get();

		if (!user) {
			throw new Error("User not found but session exists");
		}

		// A provider with `syncProfile` sets these at every sign-in (docs/10 › Sign-in with a provider).
		const locked = OIDC.lockedProfileFields(user.id);
		const changesLocked =
			(locked.fields.includes("username") &&
				updates.username !== undefined &&
				updates.username !== user.username) ||
			(locked.fields.includes("display_name") &&
				updates.display_name !== undefined &&
				updates.display_name !== user.display_name) ||
			(locked.fields.includes("email") &&
				updates.email !== undefined &&
				updates.email !== user.email.toLowerCase());
		if (locked.provider && changesLocked) {
			return APIResponse.forbidden(
				c,
				`Your profile comes from ${locked.provider.name}: change it there, and it updates at your next sign-in.`,
			);
		}

		// Only what can hand over the account needs the password: the username signs in, the email
		// receives reset links (docs/17 #49). A password sent anyway must be right.
		const sensitive =
			(updates.username !== undefined && updates.username !== user.username) ||
			(updates.email !== undefined && updates.email !== user.email.toLowerCase());
		if (sensitive || (current_password !== undefined && user.has_password)) {
			const refused = await refuseUnconfirmed(
				c,
				authContext,
				user,
				current_password,
				"account.update",
			);
			if (refused) return refused;
		}

		const newEmail =
			updates.email && updates.email !== user.email.toLowerCase() ? updates.email : null;
		// With email, a new address waits for its confirmation link (docs/10 › Email addresses).
		const confirmByEmail = newEmail !== null && EmailService.isEnabled();
		const token = confirmByEmail ? Registration.createToken() : null;

		// Conflict checks and the write in one transaction, so a concurrent change can't slip between.
		const outcome = DB.transaction((tx) => {
			if (updates.username && updates.username !== user.username) {
				const usernameConflict = tx
					.select({ id: DB.Tables.users.id })
					.from(DB.Tables.users)
					.where(eq(DB.Tables.users.username, updates.username))
					.get();
				if (usernameConflict) return "username-in-use";
			}

			if (updates.email) {
				const emailConflict = tx
					.select({ id: DB.Tables.users.id })
					.from(DB.Tables.users)
					.where(
						and(eq(sql`lower(${DB.Tables.users.email})`, updates.email), ne(DB.Tables.users.id, user.id)),
					)
					.get();
				if (emailConflict) return "email-in-use";
			}

			const { email: _email, ...profile } = updates;
			const direct: Partial<DB.Models.User> = confirmByEmail ? profile : updates;
			if (newEmail && !confirmByEmail) {
				// Applied right away, so not verified; reset links went to the old address.
				direct.email_verified_at = null;
				tx.delete(DB.Tables.passwordResets).where(eq(DB.Tables.passwordResets.user_id, user.id)).run();
			}
			if (Object.keys(direct).length > 0) {
				tx.update(DB.Tables.users).set(direct).where(eq(DB.Tables.users.id, user.id)).run();
				AuditLog.record(
					c,
					{
						action: "account.update",
						target: { type: "user", id: user.id, label: user.username },
						details: describeChanges(user, confirmByEmail ? profile : updates),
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
			"Change the password of the authenticated user's account. Signs out every other session of the user; this one stays signed in. Also replaces a temporary password, and cancels a pending change of email address. An account without a password (it signs in with a passkey or a provider) sets its first one with a recent sign-in instead of `current_password`.",
		tags: [DOCS_TAGS.ACCOUNT],

		responses: APIResponseSpec.describeBasic(
			APIResponseSpec.successNoData("Password changed successfully"),
			APIResponseSpec.unauthorized("Your Auth Context is not a session"),
			APIResponseSpec.badRequest(
				"Current password is incorrect / Syntax or validation error in request",
			),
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

		try {
			const user = DB.instance()
				.select()
				.from(DB.Tables.users)
				.where(eq(DB.Tables.users.id, authContext.user_id))
				.get();

			if (!user) {
				throw new Error("User not found but session exists");
			}

			const refused = await refuseUnconfirmed(
				c,
				authContext,
				user,
				body.current_password,
				"password.change",
			);
			if (refused) return refused;

			const newPasswordHash = await Bun.password.hash(body.new_password);

			DB.transaction((tx) => {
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
			});

			return APIResponse.successNoData(c, "Password changed successfully");
		} catch (error: any) {
			Logger.error("change password transaction failed:", error.stack || error.message || error);
			return APIResponse.serverError(c, "Failed to change password");
		}
	},
);

router.delete(
	"/",

	APIRouteSpec.authenticated({
		summary: "Delete account",
		description: "Permanently delete the authenticated user's account.",
		tags: [DOCS_TAGS.ACCOUNT],

		responses: APIResponseSpec.describeBasic(
			APIResponseSpec.successNoData("Account deleted successfully"),
			APIResponseSpec.unauthorized("Your Auth Context is not a session"),
			APIResponseSpec.conflict("You are the last administrator"),
		),
	}),

	async (c) => {
		const authContext = AuthHandler.AuthContext.getAsSession(c);

		if (!TwoFactor.isConfirmed(authContext)) {
			return APIResponse.forbidden(c, TwoFactor.CONFIRMATION_REQUIRED_MESSAGE);
		}

		if (AuthUtils.isLastAdmin(authContext.user_id)) {
			return APIResponse.conflict(
				c,
				"You are the last administrator. Make another user an admin before deleting your account.",
			);
		}

		try {
			DB.transaction((tx) => {
				// invalidate all sessions for the user
				AuthHandler.invalidateAllAuthContextsForUser(authContext.user_id, tx);

				// delete password resets
				tx
					.delete(DB.Tables.passwordResets)
					.where(eq(DB.Tables.passwordResets.user_id, authContext.user_id))
					.run();

				// delete stored preferences
				UserPreferencesHandler.deleteAllForUser(authContext.user_id, tx);

				// Recorded before the delete, while the username can still be looked up.
				AuditLog.record(
					c,
					{ action: "account.delete", target: { type: "user", id: authContext.user_id } },
					tx,
				);

				// finally, delete the user account
				tx.delete(DB.Tables.users).where(eq(DB.Tables.users.id, authContext.user_id)).run();
			});

			return APIResponse.successNoData(c, "Account deleted successfully");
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
