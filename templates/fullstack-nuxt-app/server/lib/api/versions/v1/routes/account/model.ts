import { createSelectSchema, createUpdateSchema } from "drizzle-zod";
import { z } from "zod";
import { DB } from "../../../../../db";
import { UserDataPolicies } from "../../../../utils/shared-models/accountData";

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
		email: z.email("Invalid email"),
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
				current_password: z
					.string()
					.min(1)
					.optional()
					.describe("Current password: needed to change the username or email"),
			}),
		);

	export type Body = z.infer<typeof Body>;
}

export namespace AccountModel.UpdatePassword {
	export const Body = z.object({
		current_password: z
			.string()
			.optional()
			.describe("Current password; an account without one sets its first with a recent sign-in"),
		new_password: UserDataPolicies.Password,
	});

	export type Body = z.infer<typeof Body>;
}
