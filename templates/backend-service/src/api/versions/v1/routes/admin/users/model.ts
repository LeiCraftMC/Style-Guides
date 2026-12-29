import { createInsertSchema, createSelectSchema, createUpdateSchema } from "drizzle-zod";
import z from "zod";
import { DB } from "../../../../../../db";
import {
	UserAccountSettings,
	UserDataPolicies,
} from "../../../../../utils/shared-models/accountData";
import { ApiHelperModels } from "../../../../../utils/shared-models/api-helper-models";

export namespace AdminUsersModel {
	const BaseUser = createSelectSchema(DB.Tables.users);

	export const SafeUser = BaseUser.omit({ password_hash: true });
	export type SafeUser = z.infer<typeof SafeUser>;

	/** A link to choose a password that an admin issued: emailed, or handed back if it couldn't be. */
	export const PasswordLink = z.object({
		email_sent: z.boolean().describe("Whether the link went out by email"),
		link: z
			.string()
			.nullable()
			.describe(
				"The link itself, only when it could not be emailed: pass it on to the user. It is shown this once.",
			),
		expires_at: z.number().int(),
	});
	export type PasswordLink = z.infer<typeof PasswordLink>;
}

export namespace AdminUsersModel.GetAll {
	export const Query = z.object({
		role: UserAccountSettings.Role.optional(),
		search: z.string().min(1).max(64).optional(),
		limit: z.coerce.number().int().min(1).max(100).optional(),
		offset: z.coerce.number().int().min(0).optional(),
	});
	export type Query = z.infer<typeof Query>;

	export const Response = z.array(AdminUsersModel.SafeUser);
	export type Response = z.infer<typeof Response>;
}

export namespace AdminUsersModel.List {
	export const Query = z.object({
		limit: z.coerce.number().int().min(1).max(100).default(25),
		offset: z.coerce.number().int().min(0).default(0),
		search: z
			.string()
			.min(1)
			.max(64)
			.optional()
			.describe("Part of the username, display name or email, in any case"),
		role: UserAccountSettings.Role.optional(),
		status: z.enum(["active", "disabled"]).optional(),
		verified: ApiHelperModels.QueryBoolean.optional().describe(
			"Whether the user has verified their email address",
		),
		sort: z.enum(["created_at", "username", "last_login_at"]).default("created_at"),
		order: z.enum(["asc", "desc"]).default("desc"),
	});
	export type Query = z.infer<typeof Query>;

	export const Response = z.object({
		items: z.array(AdminUsersModel.SafeUser),
		total: z.number().int().describe("How many users match the filters, on all pages together"),
	});
	export type Response = z.infer<typeof Response>;
}

export namespace AdminUsersModel.Create {
	// Allow-lists here and in Update: a column added to `users` later is not settable by default.
	const InsertSchema = createInsertSchema(DB.Tables.users, {
		username: UserDataPolicies.Username,
		display_name: z.string().min(1).max(64),
		// 254 characters: the longest address mail servers take (RFC 5321).
		email: z.email().max(254),
	}).pick({
		username: true,
		display_name: true,
		email: true,
		role: true,
	});

	export const Body = InsertSchema.extend({
		password: UserDataPolicies.Password.optional().describe(
			"A temporary password: it has to be changed at the first sign-in and stops working after 72 hours. Leave it out to send the user a link to choose their own (recommended).",
		),
	});
	export type Body = z.infer<typeof Body>;

	export const Response = AdminUsersModel.SafeUser.extend({
		password_link: AdminUsersModel.PasswordLink.nullable().describe(
			"The link to choose a password, when no temporary password was given",
		),
	});
	export type Response = z.infer<typeof Response>;
}

export namespace AdminUsersModel.Detail {
	export const Response = AdminUsersModel.SafeUser.extend({
		active_sessions: z.number().int(),
		api_keys: z.number().int(),
		two_factor: z.object({
			enabled: z.boolean(),
			totp: z.boolean(),
			passkeys: z.number().int(),
			recovery_codes_left: z.number().int(),
		}),
		providers: z
			.array(
				z.object({
					id: z.number().int().describe("The link's id"),
					name: z.string().describe("The provider's name; its issuer once it is no longer configured"),
					email: z.string().nullable(),
					last_used_at: z.number().int().nullable(),
				}),
			)
			.describe("The sign-in providers linked to the account"),
	});
	export type Response = z.infer<typeof Response>;
}

export namespace AdminUsersModel.Update {
	export const Body = createUpdateSchema(DB.Tables.users, {
		username: UserDataPolicies.Username,
		display_name: z.string().min(1).max(64),
		email: z.email().max(254),
	})
		.pick({
			username: true,
			display_name: true,
			email: true,
			role: true,
		})
		.partial()
		.refine((data) => Object.values(data).some((value) => value !== undefined), {
			message: "At least one field must be provided",
		});

	export type Body = z.infer<typeof Body>;
}

export namespace AdminUsersModel.UpdatePassword {
	export const Body = z.object({
		password: UserDataPolicies.Password.describe(
			"A temporary password: it has to be changed at the next sign-in and stops working after 72 hours",
		),
	});

	export type Body = z.infer<typeof Body>;
}

export namespace AdminUsersModel.ConfirmEmail {
	export const Body = z.object({
		email: z
			.email()
			.max(254)
			.describe(
				"The address that was checked, in any case. The request is refused when the account has another one by now.",
			),
	});
	export type Body = z.infer<typeof Body>;
}

export namespace AdminUsersModel.Disable {
	export const Body = z.object({
		reason: z
			.string()
			.trim()
			.max(500)
			.optional()
			.describe("Why, for other admins; not shown to the user"),
	});
	export type Body = z.infer<typeof Body>;
}

export namespace AdminUsersModel.SignOut {
	export const Body = z.object({
		include_api_keys: z.boolean().default(false).describe("Also delete the user's API keys"),
	});
	export type Body = z.infer<typeof Body>;

	export const Response = z.object({
		sessions: z.number().int().describe("How many sessions were signed out"),
		api_keys: z.number().int().describe("How many API keys were deleted"),
	});
	export type Response = z.infer<typeof Response>;
}

export namespace AdminUsersModel.UserId {
	export const Params = z.object({
		userId: z.coerce.number().int().positive(),
	});

	export type Params = z.infer<typeof Params>;
}

export namespace AdminUsersModel.ProviderLink {
	export const Params = AdminUsersModel.UserId.Params.extend({
		linkId: z.coerce.number().int().positive(),
	});

	export type Params = z.infer<typeof Params>;
}
