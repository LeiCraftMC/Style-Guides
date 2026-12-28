import { createSelectSchema, createUpdateSchema } from "drizzle-zod";
import { z } from "zod";
import { DB } from "../../../../../db";
import { UserDataPolicies } from "../../../../utils/shared-models/accountData";

// Bounded, as a password hash checks it; generous, so passwords from older rules work.
const CurrentPassword = z.string().max(1024);

export namespace AccountModel.GetInfo {
	// An allow-list: admin-only columns (`disabled_*`, `temporary_password_expires_at`) stay out.
	export const Response = createSelectSchema(DB.Tables.users)
		.pick({
			id: true,
			username: true,
			display_name: true,
			email: true,
			role: true,
			has_password: true,
			email_verified_at: true,
			last_login_at: true,
			created_at: true,
		})
		.extend({
			asks_current_password: z
				.boolean()
				.default(true)
				.describe(
					"Whether changes that need a confirmation ask for the current password. If not (the account has none, or password sign-in is turned off), a sign-in or second factor from the last 10 minutes confirms them.",
				),
			pending_email: z
				.string()
				.nullable()
				.default(null)
				.describe("A new address that waits for its confirmation link"),
			profile_managed_by: z
				.string()
				.nullable()
				.default(null)
				.describe(
					"The linked provider that keeps profile fields in step at every sign-in (`profile_managed_fields`); they can't be changed here",
				),
			profile_managed_fields: z
				.array(z.enum(["username", "display_name", "email"]))
				.default([])
				.describe("The fields `profile_managed_by` keeps; empty when no provider does"),
			password_change_required: z
				.boolean()
				.default(false)
				.describe(
					"This session signed in with a temporary password, which has to be changed before anything else",
				),
			second_factor_setup_required: z
				.boolean()
				.default(false)
				.describe(
					"The account must use a second factor (AUTH_REQUIRE_2FA) and this session hasn't proved one: it has to set one up before anything else",
				),
			// Optional, so parsing a plain user row with this schema keeps working.
			onboarding_completed: z
				.boolean()
				.optional()
				.describe(
					"Whether the user finished or skipped the one-time welcome onboarding (same as GET /account/preferences/onboarding). Left out when the stored preference can't be read.",
				),
		});
	export type Response = z.infer<typeof Response>;
}

export namespace AccountModel.UpdateInfo {
	// An allow-list: a column added to `users` later must not become editable by its user.
	export const Body = createUpdateSchema(DB.Tables.users, {
		username: UserDataPolicies.Username,
		display_name: z.string().trim().min(1).max(64),
		// 254 characters: the longest address mail servers take (RFC 5321).
		email: z.email("Invalid email").max(254),
	})
		.pick({
			username: true,
			display_name: true,
			email: true,
		})
		.partial()
		.refine((data) => Object.values(data).some((value) => value !== undefined), {
			message: "At least one field must be provided",
		})
		.and(
			z.object({
				current_password: CurrentPassword.min(1)
					.optional()
					.describe(
						"Current password: needed to change the username or email while the account asks for it (`asks_current_password`)",
					),
			}),
		);

	export type Body = z.infer<typeof Body>;
}

export namespace AccountModel.UpdatePassword {
	export const Body = z.object({
		current_password: CurrentPassword.optional().describe(
			"Current password, while the account asks for it (`asks_current_password`); otherwise a recent sign-in confirms",
		),
		new_password: UserDataPolicies.Password,
	});

	export type Body = z.infer<typeof Body>;

	export const Response = z.object({
		session_token: z
			.string()
			.describe(
				"This session's new token: the old one stopped working with the change. Use it from now on.",
			),
	});

	export type Response = z.infer<typeof Response>;
}

export namespace AccountModel.Delete {
	export const Body = z.object({
		current_password: CurrentPassword.min(1)
			.optional()
			.describe(
				"Current password, while the account asks for it (`asks_current_password`); otherwise a recent sign-in confirms",
			),
	});

	export type Body = z.infer<typeof Body>;
}
