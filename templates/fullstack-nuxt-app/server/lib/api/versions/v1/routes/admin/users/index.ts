import { and, eq, ne, or, type SQL, sql } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import { Hono } from "hono";
import { validator as zValidator } from "hono-openapi";
import { DB } from "../../../../../../db";
import type { DrizzleDB } from "../../../../../../db/utils";
import { APIResponse } from "../../../../../utils/api-res";
import { AuditLog } from "../../../../../utils/auditLog";
import { AuthHandler, AuthUtils, SessionHandler } from "../../../../../utils/authHandler";
import { UserPreferencesHandler } from "../../../../../utils/preferences";
import { UserDataPolicies } from "../../../../../utils/shared-models/accountData";
import { APIResponseSpec, APIRouteSpec } from "../../../../../utils/specHelpers";
import { DOCS_TAGS } from "../../../docs";
import { AdminUsersModel } from "./model";

const sanitizeUser = (user: DB.Models.User) => AdminUsersModel.SafeUser.parse(user);

/** A user other than `userID` (if given) that already has this username or email (any case). */
function findConflictingUser(
	fields: { username?: string; email?: string },
	userID: number | null,
	tx: DrizzleDB,
): "username" | "email" | null {
	const others = userID === null ? undefined : ne(DB.Tables.users.id, userID);

	if (fields.username) {
		const conflict = tx
			.select({ id: DB.Tables.users.id })
			.from(DB.Tables.users)
			.where(and(eq(DB.Tables.users.username, fields.username), others))
			.get();
		if (conflict) return "username";
	}

	if (fields.email) {
		const conflict = tx
			.select({ id: DB.Tables.users.id })
			.from(DB.Tables.users)
			.where(and(eq(sql`lower(${DB.Tables.users.email})`, fields.email.toLowerCase()), others))
			.get();
		if (conflict) return "email";
	}

	return null;
}

/**
 * The audit details of an admin's change: which fields changed, with the old and new value for the
 * ones that identify the account or grant rights (username, email, role).
 */
function describeChanges(user: DB.Models.User, updates: Partial<AdminUsersModel.Update.Body>) {
	const details: Record<string, unknown> = {};
	for (const field of ["username", "display_name", "email", "role"] as const) {
		const value = updates[field];
		if (value === undefined || value === user[field]) continue;
		details[field] = field === "display_name" ? "changed" : { from: user[field], to: value };
	}
	return details;
}

export const router = new Hono<{ Variables: { targetUser: DB.Models.User } }>().basePath("/users");

router.get(
	"/",

	APIRouteSpec.authenticated({
		summary: "List users",
		description: "Retrieve user accounts with optional role and search filters.",
		tags: [DOCS_TAGS.ADMIN_API.USERS],

		responses: APIResponseSpec.describeBasic(
			APIResponseSpec.success("Users retrieved successfully", AdminUsersModel.GetAll.Response),
		),
	}),

	zValidator("query", AdminUsersModel.GetAll.Query),

	async (c) => {
		const filters = c.req.valid("query") as AdminUsersModel.GetAll.Query;

		let predicate: SQL | undefined;

		if (filters.role) {
			predicate = eq(DB.Tables.users.role, filters.role);
		}

		if (filters.search) {
			// A literal, case-insensitive substring match: unlike LIKE, `%` and `_` are plain characters.
			const needle = filters.search.toLowerCase();
			const contains = (column: SQLiteColumn) => sql`instr(lower(${column}), ${needle}) > 0`;
			const searchPredicate = or(
				contains(DB.Tables.users.username),
				contains(DB.Tables.users.display_name),
				contains(DB.Tables.users.email),
			);

			predicate = predicate ? and(predicate, searchPredicate) : searchPredicate;
		}

		let query = DB.instance().select().from(DB.Tables.users).$dynamic();

		if (predicate) {
			query = query.where(predicate);
		}

		if (filters.limit) {
			query = query.limit(filters.limit);
		}

		if (filters.offset) {
			query = query.offset(filters.offset);
		}

		const users = query.orderBy(DB.Tables.users.id).all();

		return APIResponse.success(c, "Users retrieved successfully", users.map(sanitizeUser));
	},
);

router.post(
	"/",

	APIRouteSpec.authenticated({
		summary: "Create user",
		description: "Provision a new user account with the desired role.",
		tags: [DOCS_TAGS.ADMIN_API.USERS],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.created("User created successfully", AdminUsersModel.Create.Response),
			APIResponseSpec.conflict("Conflict: Username or email already exists"),
		),
	}),

	zValidator("json", AdminUsersModel.Create.Body),

	async (c) => {
		const body = c.req.valid("json") as AdminUsersModel.Create.Body;
		const { password, ...userData } = body;
		userData.email = userData.email.toLowerCase();

		if (UserDataPolicies.isCommonPassword(password)) {
			return APIResponse.badRequest(c, UserDataPolicies.COMMON_PASSWORD_MESSAGE);
		}

		// Hashed before the transaction, which must not await.
		const passwordHash = await Bun.password.hash(password);

		const createdUser = DB.transaction((tx) => {
			if (findConflictingUser(userData, null, tx)) return null;

			const user = tx
				.insert(DB.Tables.users)
				.values({
					...userData,
					password_hash: passwordHash,
				})
				.returning()
				.get();

			AuditLog.record(
				c,
				{
					action: "user.create",
					target: { type: "user", id: user.id, label: user.username },
					details: { role: user.role },
				},
				tx,
			);

			return user;
		});

		if (!createdUser) {
			return APIResponse.conflict(c, "A user with the same username or email already exists");
		}

		return APIResponse.created(c, "User created successfully", sanitizeUser(createdUser));
	},
);

router.use(
	"/:userId/*",

	zValidator("param", AdminUsersModel.UserId.Params),

	async (c, next) => {
		// @ts-ignore - hono-openapi does not type "param" yet
		const { userId } = c.req.valid("param") as AdminUsersModel.UserId.Params;

		const user = DB.instance()
			.select()
			.from(DB.Tables.users)
			.where(eq(DB.Tables.users.id, userId))
			.get();

		if (!user) {
			return APIResponse.notFound(c, "User not found");
		}

		c.set("targetUser", user);

		await next();
	},
);

router.get(
	"/:userId",

	APIRouteSpec.authenticated({
		summary: "Get user",
		description: "Retrieve details for a specific user account.",
		tags: [DOCS_TAGS.ADMIN_API.USERS],

		responses: APIResponseSpec.describeBasic(
			APIResponseSpec.success("User retrieved successfully", AdminUsersModel.Create.Response),
			APIResponseSpec.notFound("User not found"),
		),
	}),

	async (c) => {
		return APIResponse.success(c, "User retrieved successfully", sanitizeUser(c.get("targetUser")));
	},
);

router.put(
	"/:userId",

	APIRouteSpec.authenticated({
		summary: "Update user",
		description: "Modify profile fields or role for a user account.",
		tags: [DOCS_TAGS.ADMIN_API.USERS],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("User updated successfully", AdminUsersModel.Create.Response),
			APIResponseSpec.notFound("User not found"),
			APIResponseSpec.conflict(
				"Conflict: Username or email already exists / Would remove the last administrator",
			),
		),
	}),

	zValidator("json", AdminUsersModel.Update.Body),

	async (c) => {
		const user = c.get("targetUser");
		const updateBody = c.req.valid("json") as AdminUsersModel.Update.Body;

		const updates = Object.fromEntries(
			Object.entries(updateBody).filter(([, value]) => value !== undefined),
		) as Partial<AdminUsersModel.Update.Body>;

		if (Object.keys(updates).length === 0) {
			return APIResponse.badRequest(c, "Provide at least one field to update");
		}

		if (updates.email) updates.email = updates.email.toLowerCase();

		// Checks, the write and the role copy in sessions/API keys in one transaction.
		const outcome = DB.transaction((tx) => {
			const conflict = findConflictingUser(updates, user.id, tx);
			if (conflict) return { conflict } as const;

			if (updates.role && updates.role !== "admin" && AuthUtils.isLastAdmin(user.id)) {
				return { conflict: "last-admin" } as const;
			}

			tx.update(DB.Tables.users).set(updates).where(eq(DB.Tables.users.id, user.id)).run();

			if (updates.role && updates.role !== user.role) {
				AuthHandler.changeUserRoleInAuthContexts(user.id, updates.role, tx);
			}

			AuditLog.record(
				c,
				{
					action: "user.update",
					target: { type: "user", id: user.id, label: user.username },
					details: describeChanges(user, updates),
				},
				tx,
			);

			return {
				user: tx.select().from(DB.Tables.users).where(eq(DB.Tables.users.id, user.id)).get(),
			} as const;
		});

		if ("conflict" in outcome) {
			switch (outcome.conflict) {
				case "username":
					return APIResponse.conflict(c, "Username already in use");
				case "email":
					return APIResponse.conflict(c, "Email already in use");
				case "last-admin":
					return APIResponse.conflict(c, "Cannot remove the admin role from the last administrator");
			}
		}

		if (!outcome.user) {
			throw new Error("User not found after update");
		}

		return APIResponse.success(c, "User updated successfully", sanitizeUser(outcome.user));
	},
);

router.put(
	"/:userId/password",

	APIRouteSpec.authenticated({
		summary: "Reset user password",
		description: "Set a new password for a user account and revoke active sessions.",
		tags: [DOCS_TAGS.ADMIN_API.USERS],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.successNoData("Password reset successfully"),
			APIResponseSpec.notFound("User not found"),
		),
	}),

	zValidator("json", AdminUsersModel.UpdatePassword.Body),

	async (c) => {
		const user = c.get("targetUser");
		const { password } = c.req.valid("json") as AdminUsersModel.UpdatePassword.Body;

		if (UserDataPolicies.isCommonPassword(password)) {
			return APIResponse.badRequest(c, UserDataPolicies.COMMON_PASSWORD_MESSAGE);
		}

		const passwordHash = await Bun.password.hash(password);

		DB.transaction((tx) => {
			tx
				.update(DB.Tables.users)
				.set({
					password_hash: passwordHash,
				})
				.where(eq(DB.Tables.users.id, user.id))
				.run();

			SessionHandler.inValidateAllSessionsForUser(user.id, tx);

			// A reset link mailed earlier must not undo this change.
			tx.delete(DB.Tables.passwordResets).where(eq(DB.Tables.passwordResets.user_id, user.id)).run();

			AuditLog.record(
				c,
				{ action: "user.password_set", target: { type: "user", id: user.id, label: user.username } },
				tx,
			);
		});

		return APIResponse.successNoData(c, "Password reset successfully");
	},
);

router.delete(
	"/:userId",

	APIRouteSpec.authenticated({
		summary: "Delete user",
		description: "Permanently remove a user account and all of its associated data.",
		tags: [DOCS_TAGS.ADMIN_API.USERS],

		responses: APIResponseSpec.describeBasic(
			APIResponseSpec.successNoData("User deleted successfully"),
			APIResponseSpec.notFound("User not found"),
			APIResponseSpec.conflict("Cannot delete the last administrator"),
		),
	}),

	async (c) => {
		const user = c.get("targetUser");

		const deleted = DB.transaction((tx) => {
			if (AuthUtils.isLastAdmin(user.id)) return false;

			AuthHandler.invalidateAllAuthContextsForUser(user.id, tx);

			tx.delete(DB.Tables.passwordResets).where(eq(DB.Tables.passwordResets.user_id, user.id)).run();

			UserPreferencesHandler.deleteAllForUser(user.id, tx);

			tx.delete(DB.Tables.users).where(eq(DB.Tables.users.id, user.id)).run();

			AuditLog.record(
				c,
				{ action: "user.delete", target: { type: "user", id: user.id, label: user.username } },
				tx,
			);
			return true;
		});

		if (!deleted) {
			return APIResponse.conflict(c, "Cannot delete the last administrator");
		}

		return APIResponse.successNoData(c, "User deleted successfully");
	},
);
