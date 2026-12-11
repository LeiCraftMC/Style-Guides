import { createSelectSchema, createUpdateSchema } from "drizzle-zod";
import { z } from "zod";
import { DB } from "../../../../../db";
import { UserDataPolicies } from "../../../../utils/shared-models/accountData";

export namespace AccountModel.GetInfo {
	export const Response = createSelectSchema(DB.Tables.users)
		.omit({
			password_hash: true,
		})
		.extend({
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
					.describe("Current password — required to confirm account changes"),
			}),
		);

	export type Body = z.infer<typeof Body>;
}

export namespace AccountModel.UpdatePassword {
	export const Body = z.object({
		current_password: z.string().describe("Current password of the account"),
		new_password: UserDataPolicies.Password,
	});

	export type Body = z.infer<typeof Body>;
}
