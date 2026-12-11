import { createInsertSchema, createSelectSchema, createUpdateSchema } from "drizzle-zod";
import z from "zod";
import { DB } from "../../../../../../db";
import {
	UserAccountSettings,
	UserDataPolicies,
} from "../../../../../utils/shared-models/accountData";

export namespace AdminUsersModel {
	const BaseUser = createSelectSchema(DB.Tables.users);

	export const SafeUser = BaseUser.omit({ password_hash: true });
	export type SafeUser = z.infer<typeof SafeUser>;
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

export namespace AdminUsersModel.Create {
	// Allow-lists here and in Update: a column added to `users` later is not settable by default.
	const InsertSchema = createInsertSchema(DB.Tables.users, {
		username: UserDataPolicies.Username,
		display_name: z.string().min(1).max(64),
		email: z.email(),
	}).pick({
		username: true,
		display_name: true,
		email: true,
		role: true,
	});

	export const Body = InsertSchema.extend({
		password: UserDataPolicies.Password,
	});
	export type Body = z.infer<typeof Body>;

	export const Response = AdminUsersModel.SafeUser;
	export type Response = z.infer<typeof Response>;
}

export namespace AdminUsersModel.Update {
	export const Body = createUpdateSchema(DB.Tables.users, {
		username: UserDataPolicies.Username,
		display_name: z.string().min(1).max(64),
		email: z.email(),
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
		password: UserDataPolicies.Password,
	});

	export type Body = z.infer<typeof Body>;
}

export namespace AdminUsersModel.UserId {
	export const Params = z.object({
		userId: z.coerce.number().int().positive(),
	});

	export type Params = z.infer<typeof Params>;
}
