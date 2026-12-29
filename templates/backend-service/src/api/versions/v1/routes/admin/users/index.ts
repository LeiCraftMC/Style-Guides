import {
	and,
	asc,
	count,
	desc,
	eq,
	gt,
	isNotNull,
	isNull,
	ne,
	or,
	type SQL,
	sql,
} from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import { type Context, Hono } from "hono";
import { validator as zValidator } from "hono-openapi";
import { DB } from "../../../../../../db";
import type { DrizzleDB } from "../../../../../../db/utils";
import { LCrypt } from "../../../../../../utils/crypto/lcrypt";
import { AdminGrants } from "../../../../../utils/adminGrants";
import { APIResponse } from "../../../../../utils/api-res";
import { AuditLog } from "../../../../../utils/auditLog";
import {
	APIKeyHandler,
	AuthHandler,
	AuthUtils,
	SessionHandler,
} from "../../../../../utils/authHandler";
import { EmailService } from "../../../../../utils/email";
import { OIDC } from "../../../../../utils/oidc";
import { Passkeys } from "../../../../../utils/passkeys";
import { UserPreferencesHandler } from "../../../../../utils/preferences";
import { Registration } from "../../../../../utils/registration";
import { UserDataPolicies } from "../../../../../utils/shared-models/accountData";
import { APIResponseSpec, APIRouteSpec } from "../../../../../utils/specHelpers";
import { TwoFactor } from "../../../../../utils/twoFactor";
import { DOCS_TAGS } from "../../../docs";
import { hashResetToken } from "../../auth/reset-password";
import { ActingAdmin } from "../actingAdmin";
import { AdminUsersModel } from "./model";

const HOUR_MS = 60 * 60 * 1000;
/** How long a temporary password works; it has to be changed at the next sign-in anyway. */
const TEMPORARY_PASSWORD_TTL_MS = 72 * HOUR_MS;
/** How long the link to choose a password works: for a new account, and for an existing one. */
const NEW_ACCOUNT_LINK_TTL_MS = 7 * 24 * HOUR_MS;
const PASSWORD_LINK_TTL_MS = 72 * HOUR_MS;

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

const CONFLICT_MESSAGES = {
	username: "Username already in use",
	email: "Email already in use",
} as const;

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

/** A literal, case-insensitive substring match: unlike LIKE, `%` and `_` are plain characters. */
function searchUsers(search: string) {
	const needle = search.toLowerCase();
	const contains = (column: SQLiteColumn) => sql`instr(lower(${column}), ${needle}) > 0`;
	return or(
		contains(DB.Tables.users.username),
		contains(DB.Tables.users.display_name),
		contains(DB.Tables.users.email),
	);
}

/**
 * The account a write is about, as its transaction finds it, or the response that refuses the
 * write: the admin can no longer act (`ActingAdmin.refuseRevoked`), or the user is gone. Call it
 * first in the transaction and return a response from there. The middleware below looked the user
 * up before the body arrived or a password was hashed (docs/08 › Transaction boundaries).
 */
function targetUser(c: Context, tx: DrizzleDB): DB.Models.User | Response {
	const revoked = ActingAdmin.refuseRevoked(c, tx);
	if (revoked) return revoked;
	const { id } = c.get("targetUser") as DB.Models.User;
	const user = tx.select().from(DB.Tables.users).where(eq(DB.Tables.users.id, id)).get();
	return user ?? APIResponse.notFound(c, "User not found");
}

/**
 * Whether the user's passkeys are their last way to sign in, which a two-factor reset must not
 * take. Without a passkey, it takes none. Other ways: a password (while password sign-in is on), a
 * configured provider they linked, or one that links them by email at their next sign-in, as it
 * does once the second factor is gone (docs/10 › Sign-in with a provider).
 */
function dependsOnPasskeys(user: DB.Models.User, tx: DrizzleDB) {
	if (Passkeys.count(user.id, tx) === 0) return false;
	if (user.has_password && AuthUtils.isLocalLoginEnabled()) return false;
	if (OIDC.links(user.id, tx).some((link) => OIDC.providerOf(link) !== null)) return false;
	return !OIDC.canLinkByEmail(user);
}

/**
 * Whether `link` is the user's last way to sign in. Other ways: a password (while password sign-in
 * is on), a passkey, another configured provider they linked, or one that links them by email at
 * their next sign-in, which none does for an account with a second factor.
 */
function dependsOnLink(user: DB.Models.User, link: DB.Models.OidcLink, tx: DrizzleDB) {
	// A provider that is no longer configured signs nobody in.
	if (OIDC.providerOf(link) === null) return false;
	if (OIDC.canSignInWithout(user, { linkID: link.id }, tx)) return false;
	return TwoFactor.isEnabled(user.id, tx) || !OIDC.canLinkByEmail(user);
}

/**
 * Create a link to choose a password ("setup", which the user's own reset requests don't replace)
 * in `tx`, replacing the user's open links. Send it once the transaction has committed. It works
 * while the acting admin stays one (`AdminGrants`).
 */
function issuePasswordLink(c: Context, userID: number, validForMs: number, tx: DrizzleDB) {
	const token = LCrypt.randomBytes(64).toString("hex");
	const expiresAt = Date.now() + validForMs;

	tx.delete(DB.Tables.passwordResets).where(eq(DB.Tables.passwordResets.user_id, userID)).run();
	tx
		.insert(DB.Tables.passwordResets)
		.values({
			token: hashResetToken(token),
			user_id: userID,
			purpose: "setup",
			issued_by: ActingAdmin.userID(c),
			expires_at: expiresAt,
		})
		.run();

	return { token, expiresAt };
}

/** Email the link, or hand it back to the admin when it can't be emailed. */
async function deliverPasswordLink(
	email: string,
	link: { token: string; expiresAt: number },
	options: { newAccount: boolean; validForMs: number },
): Promise<AdminUsersModel.PasswordLink> {
	const emailSent =
		EmailService.isEnabled() &&
		(await EmailService.sentInTime(EmailService.sendPasswordSetupEmail(email, link.token, options)));
	return {
		email_sent: emailSent,
		link: emailSent ? null : EmailService.passwordLinkURL(link.token),
		expires_at: link.expiresAt,
	};
}

export const router = new Hono<{ Variables: { targetUser: DB.Models.User } }>().basePath("/users");

router.get(
	"/",

	APIRouteSpec.authenticated({
		summary: "List users (deprecated)",
		description:
			"Retrieve user accounts with optional role and search filters, as a plain array. Deprecated: use GET /admin/users/list, which also returns the total for paging.",
		tags: [DOCS_TAGS.ADMIN_API.USERS],
		deprecated: true,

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
			const searchPredicate = searchUsers(filters.search);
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

// Registered before the `/:userId` routes: Hono runs handlers in registration order, and
// `/:userId/*` would otherwise take "list" for a user id.
router.get(
	"/list",

	APIRouteSpec.authenticated({
		summary: "List users",
		description:
			"One page of user accounts, filtered and sorted, with the total number of matches for paging.",
		tags: [DOCS_TAGS.ADMIN_API.USERS],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("Users retrieved successfully", AdminUsersModel.List.Response),
		),
	}),

	zValidator("query", AdminUsersModel.List.Query),

	async (c) => {
		const query = c.req.valid("query") as AdminUsersModel.List.Query;
		const users = DB.Tables.users;

		const conditions: (SQL | undefined)[] = [];
		if (query.search) conditions.push(searchUsers(query.search));
		if (query.role) conditions.push(eq(users.role, query.role));
		if (query.status === "active") conditions.push(isNull(users.disabled_at));
		if (query.status === "disabled") conditions.push(isNotNull(users.disabled_at));
		if (query.verified !== undefined) {
			conditions.push(
				query.verified ? isNotNull(users.email_verified_at) : isNull(users.email_verified_at),
			);
		}
		const where = and(...conditions);

		const sortColumn = {
			created_at: users.created_at,
			username: users.username,
			last_login_at: users.last_login_at,
		}[query.sort];
		const direction = query.order === "asc" ? asc : desc;

		const total = DB.instance().select({ count: count() }).from(users).where(where).get()?.count ?? 0;
		const items = DB.instance()
			.select()
			.from(users)
			.where(where)
			// The id breaks ties, so a page boundary never splits users with equal values.
			.orderBy(direction(sortColumn), direction(users.id))
			.limit(query.limit)
			.offset(query.offset)
			.all();

		return APIResponse.success(c, "Users retrieved successfully", {
			items: items.map(sanitizeUser),
			total,
		} satisfies AdminUsersModel.List.Response);
	},
);

router.post(
	"/",

	APIRouteSpec.authenticated({
		summary: "Create user",
		description:
			"Create a user account. Without a password the user gets a link to choose one (emailed, or returned when email is off); with one, it is a temporary password that has to be changed at the first sign-in. With password sign-in turned off, the account gets neither: the user signs in with a provider that links them by email. Creating an admin needs a signed-in session (not an API key) and, when the acting admin has a second factor, one confirmed in the last 10 minutes.",
		tags: [DOCS_TAGS.ADMIN_API.USERS],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.created("User created successfully", AdminUsersModel.Create.Response),
			APIResponseSpec.forbidden(
				"For an admin: Use a signed-in session for this / Confirm it's you with your second factor first",
			),
			APIResponseSpec.conflict("Conflict: Username already in use / Email already in use"),
		),
	}),

	zValidator("json", AdminUsersModel.Create.Body),

	async (c) => {
		const body = c.req.valid("json") as AdminUsersModel.Create.Body;
		const { password, ...userData } = body;
		userData.email = userData.email.toLowerCase();

		if (userData.role === "admin") {
			const unconfirmed = ActingAdmin.refuseUnconfirmed(c);
			if (unconfirmed) return unconfirmed;
		}

		// Without password sign-in the user signs in with a provider that links them by email.
		const localLogin = AuthUtils.isLocalLoginEnabled();
		if (!localLogin && password !== undefined) {
			return APIResponse.badRequest(
				c,
				"Password sign-in is turned off: create the user without a password",
			);
		}

		if (password !== undefined && UserDataPolicies.isCommonPassword(password)) {
			return APIResponse.badRequest(c, UserDataPolicies.COMMON_PASSWORD_MESSAGE);
		}

		// Hashed before the transaction, which must not await. Without a password the account gets
		// one nobody knows; the user chooses theirs with the link.
		const passwordHash = await Bun.password.hash(password ?? LCrypt.randomBytes(32).toString("hex"));

		const outcome = DB.transaction((tx) => {
			const revoked = ActingAdmin.refuseRevoked(c, tx);
			if (revoked) return revoked;

			const conflict = findConflictingUser(userData, null, tx);
			if (conflict) return { conflict } as const;

			const user = tx
				.insert(DB.Tables.users)
				.values({
					...userData,
					password_hash: passwordHash,
					has_password: password !== undefined,
					temporary_password_expires_at: password ? Date.now() + TEMPORARY_PASSWORD_TTL_MS : null,
					// The admin typed the address, so a provider may link by it (docs/10 › Sign-in with a
					// provider).
					email_set_by_admin: true,
				})
				.returning()
				.get();
			Registration.dropSignup(user.email, tx);

			const link =
				password || !localLogin ? null : issuePasswordLink(c, user.id, NEW_ACCOUNT_LINK_TTL_MS, tx);

			AuditLog.record(
				c,
				{
					action: "user.create",
					target: { type: "user", id: user.id, label: user.username },
					details: { role: user.role, password: password ? "temporary" : link ? "link" : "none" },
				},
				tx,
			);

			return { user, link } as const;
		});

		if (outcome instanceof Response) return outcome;
		if (outcome.conflict) {
			return APIResponse.conflict(c, CONFLICT_MESSAGES[outcome.conflict]);
		}

		const passwordLink = outcome.link
			? await deliverPasswordLink(outcome.user.email, outcome.link, {
					newAccount: true,
					validForMs: NEW_ACCOUNT_LINK_TTL_MS,
				})
			: null;

		return APIResponse.created(c, "User created successfully", {
			...sanitizeUser(outcome.user),
			password_link: passwordLink,
		} satisfies AdminUsersModel.Create.Response);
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
		description: "Retrieve a user account, with how many sessions and API keys it has.",
		tags: [DOCS_TAGS.ADMIN_API.USERS],

		responses: APIResponseSpec.describeBasic(
			APIResponseSpec.success("User retrieved successfully", AdminUsersModel.Detail.Response),
			APIResponseSpec.notFound("User not found"),
		),
	}),

	async (c) => {
		const user = c.get("targetUser");
		const now = Date.now();

		const activeSessions =
			DB.instance()
				.select({ count: count() })
				.from(DB.Tables.sessions)
				.where(
					and(
						eq(DB.Tables.sessions.user_id, user.id),
						gt(DB.Tables.sessions.expires_at, now),
						gt(DB.Tables.sessions.created_at, now - SessionHandler.SESSION_ABSOLUTE_TIMEOUT_MS),
					),
				)
				.get()?.count ?? 0;

		const apiKeys =
			DB.instance()
				.select({ count: count() })
				.from(DB.Tables.apiKeys)
				.where(eq(DB.Tables.apiKeys.user_id, user.id))
				.get()?.count ?? 0;

		return APIResponse.success(c, "User retrieved successfully", {
			...sanitizeUser(user),
			active_sessions: activeSessions,
			api_keys: apiKeys,
			two_factor: {
				enabled: TwoFactor.isEnabled(user.id),
				totp: TwoFactor.hasTotp(user.id),
				passkeys: Passkeys.count(user.id),
				recovery_codes_left: TwoFactor.recoveryCodesLeft(user.id),
			},
			providers: OIDC.links(user.id).map((link) => ({
				id: link.id,
				name: OIDC.providerOf(link)?.name ?? link.issuer,
				email: link.email,
				last_used_at: link.last_used_at,
			})),
		} satisfies AdminUsersModel.Detail.Response);
	},
);

router.put(
	"/:userId",

	APIRouteSpec.authenticated({
		summary: "Update user",
		description:
			"Modify profile fields or role for a user account. Making the user an admin or changing the email address needs a signed-in session (not an API key) and, when the acting admin has a second factor, one confirmed in the last 10 minutes. Not for the acting admin's own account: admins change theirs in their account settings. Demoting an admin revokes the open invitations and password links they sent.",
		tags: [DOCS_TAGS.ADMIN_API.USERS],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("User updated successfully", AdminUsersModel.SafeUser),
			APIResponseSpec.forbidden(
				"For the admin role or a new email address: Use a signed-in session for this / Confirm it's you with your second factor first",
			),
			APIResponseSpec.notFound("User not found"),
			APIResponseSpec.conflict(
				"Conflict: Username or email already in use / Would remove the last active administrator / Your own account",
			),
		),
	}),

	zValidator("json", AdminUsersModel.Update.Body),

	async (c) => {
		const { id: userID } = c.get("targetUser");
		const updateBody = c.req.valid("json") as AdminUsersModel.Update.Body;

		const updates = Object.fromEntries(
			Object.entries(updateBody).filter(([, value]) => value !== undefined),
		) as Partial<AdminUsersModel.Update.Body>;

		if (Object.keys(updates).length === 0) {
			return APIResponse.badRequest(c, "Provide at least one field to update");
		}

		if (updates.email) updates.email = updates.email.toLowerCase();

		// The account settings ask for the password and confirm a new address; this route doesn't
		// (docs/17 #39).
		if (userID === ActingAdmin.userID(c)) {
			return APIResponse.conflict(c, "Change your own account in your account settings");
		}

		// Checks, the write and the role copy in sessions/API keys in one transaction.
		const outcome = DB.transaction((tx) => {
			// What the change does, its checks and its audit entry follow the account as it is now.
			const user = targetUser(c, tx);
			if (user instanceof Response) return user;

			const promoted = updates.role === "admin" && user.role !== "admin";
			const emailChanged = updates.email !== undefined && updates.email !== user.email.toLowerCase();
			if (promoted || emailChanged) {
				const unconfirmed = ActingAdmin.refuseUnconfirmed(c);
				if (unconfirmed) return unconfirmed;
			}

			const conflict = findConflictingUser(updates, user.id, tx);
			if (conflict) return { conflict } as const;

			const demoted = user.role === "admin" && updates.role !== undefined && updates.role !== "admin";
			if (demoted && AuthUtils.isLastAdmin(user.id, tx)) {
				return { conflict: "last-admin" } as const;
			}

			tx
				.update(DB.Tables.users)
				// A new address the user hasn't confirmed isn't verified; the admin typed it.
				.set(emailChanged ? { ...updates, email_verified_at: null, email_set_by_admin: true } : updates)
				.where(eq(DB.Tables.users.id, user.id))
				.run();
			if (emailChanged) {
				// Reset and confirmation links went to the old address.
				tx.delete(DB.Tables.passwordResets).where(eq(DB.Tables.passwordResets.user_id, user.id)).run();
				tx
					.delete(DB.Tables.emailVerifications)
					.where(eq(DB.Tables.emailVerifications.user_id, user.id))
					.run();
			}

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
			if (demoted) AdminGrants.revoke(c, user.id, "demoted", tx);
			// The old address hears of it: the account's mail, reset links among it, goes to the new one
			// now (docs/10 › Security notices).
			if (emailChanged && updates.email !== undefined) {
				const oldEmail = user.email;
				const change = { kind: "email_changed", email: updates.email } as const;
				DB.afterCommit(() => void EmailService.sendSecurityNoticeEmail(oldEmail, change));
			}

			return {
				user: tx.select().from(DB.Tables.users).where(eq(DB.Tables.users.id, user.id)).get(),
			} as const;
		});

		if (outcome instanceof Response) return outcome;
		switch (outcome.conflict) {
			case "last-admin":
				return APIResponse.conflict(
					c,
					"Cannot remove the admin role from the last active administrator",
				);
			case "username":
			case "email":
				return APIResponse.conflict(c, CONFLICT_MESSAGES[outcome.conflict]);
		}

		if (!outcome.user) {
			throw new Error("User not found after update");
		}

		return APIResponse.success(c, "User updated successfully", sanitizeUser(outcome.user));
	},
);

router.post(
	"/:userId/disable",

	APIRouteSpec.authenticated({
		summary: "Disable user",
		description:
			"Disable an account: it can't sign in, its sessions end, its API keys are refused (but kept), and its open password links are deleted. The open invitations and password links an admin sent are revoked.",
		tags: [DOCS_TAGS.ADMIN_API.USERS],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.successNoData("User disabled"),
			APIResponseSpec.notFound("User not found"),
			APIResponseSpec.conflict(
				"Conflict: Already disabled / The last active administrator / Your own account",
			),
		),
	}),

	zValidator("json", AdminUsersModel.Disable.Body),

	async (c) => {
		const { reason } = c.req.valid("json") as AdminUsersModel.Disable.Body;
		const adminID = ActingAdmin.userID(c);

		if (c.get("targetUser").id === adminID) {
			return APIResponse.conflict(c, "You can't disable your own account");
		}

		const outcome = DB.transaction((tx) => {
			const user = targetUser(c, tx);
			if (user instanceof Response) return user;
			if (user.disabled_at !== null) return "already-disabled";
			if (AuthUtils.isLastAdmin(user.id, tx)) return "last-admin";

			tx
				.update(DB.Tables.users)
				.set({ disabled_at: Date.now(), disabled_reason: reason || null, disabled_by: adminID })
				.where(eq(DB.Tables.users.id, user.id))
				.run();

			const sessions = SessionHandler.inValidateAllSessionsForUser(user.id, tx);
			APIKeyHandler.changeUserDisabledInApiKeys(user.id, true, tx);
			tx.delete(DB.Tables.passwordResets).where(eq(DB.Tables.passwordResets.user_id, user.id)).run();
			Registration.cancelEmailChange(user.id, tx);

			AuditLog.record(
				c,
				{
					action: "user.disable",
					target: { type: "user", id: user.id, label: user.username },
					details: { reason: reason || null, sessions_ended: sessions },
				},
				tx,
			);
			AdminGrants.revoke(c, user.id, "disabled", tx);
			return "disabled";
		});

		if (outcome instanceof Response) return outcome;
		switch (outcome) {
			case "already-disabled":
				return APIResponse.conflict(c, "The account is already disabled");
			case "last-admin":
				return APIResponse.conflict(c, "Cannot disable the last active administrator");
			default:
				return APIResponse.successNoData(c, "User disabled");
		}
	},
);

router.post(
	"/:userId/enable",

	APIRouteSpec.authenticated({
		summary: "Enable user",
		description: "Enable a disabled account again; its API keys work again.",
		tags: [DOCS_TAGS.ADMIN_API.USERS],

		responses: APIResponseSpec.describeBasic(
			APIResponseSpec.successNoData("User enabled"),
			APIResponseSpec.notFound("User not found"),
			APIResponseSpec.conflict("Conflict: The account is not disabled"),
		),
	}),

	async (c) => {
		const enabled = DB.transaction((tx) => {
			const user = targetUser(c, tx);
			if (user instanceof Response) return user;
			if (user.disabled_at === null) return false;

			tx
				.update(DB.Tables.users)
				.set({ disabled_at: null, disabled_reason: null, disabled_by: null })
				.where(eq(DB.Tables.users.id, user.id))
				.run();
			APIKeyHandler.changeUserDisabledInApiKeys(user.id, false, tx);

			AuditLog.record(
				c,
				{ action: "user.enable", target: { type: "user", id: user.id, label: user.username } },
				tx,
			);
			return true;
		});

		if (enabled instanceof Response) return enabled;
		if (!enabled) {
			return APIResponse.conflict(c, "The account is not disabled");
		}

		return APIResponse.successNoData(c, "User enabled");
	},
);

router.post(
	"/:userId/sign-out",

	APIRouteSpec.authenticated({
		summary: "Sign user out everywhere",
		description:
			"End all sessions of a user, and with `include_api_keys` delete their API keys. A pending change of the user's email address is cancelled too. Not for the acting admin's own account.",
		tags: [DOCS_TAGS.ADMIN_API.USERS],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("User signed out", AdminUsersModel.SignOut.Response),
			APIResponseSpec.notFound("User not found"),
			APIResponseSpec.conflict("Conflict: Your own account"),
		),
	}),

	zValidator("json", AdminUsersModel.SignOut.Body),

	async (c) => {
		const { include_api_keys } = c.req.valid("json") as AdminUsersModel.SignOut.Body;

		if (c.get("targetUser").id === ActingAdmin.userID(c)) {
			return APIResponse.conflict(c, "Sign out your own sessions in your account settings");
		}

		const removed = DB.transaction((tx) => {
			const user = targetUser(c, tx);
			if (user instanceof Response) return user;

			const sessions = SessionHandler.inValidateAllSessionsForUser(user.id, tx);
			const apiKeys = include_api_keys ? APIKeyHandler.deleteAllApiKeysForUser(user.id, tx) : 0;
			Registration.cancelEmailChange(user.id, tx);

			AuditLog.record(
				c,
				{
					action: "user.sign_out",
					target: { type: "user", id: user.id, label: user.username },
					details: { sessions, api_keys: apiKeys },
				},
				tx,
			);
			return { sessions, api_keys: apiKeys };
		});

		if (removed instanceof Response) return removed;
		return APIResponse.success(
			c,
			"User signed out",
			removed satisfies AdminUsersModel.SignOut.Response,
		);
	},
);

router.post(
	"/:userId/password-link",

	APIRouteSpec.authenticated({
		summary: "Send a password link",
		description:
			"Send the user a link to choose a new password (valid 72 hours), replacing their open links. When it can't be emailed, the response carries the link to pass on. The current password keeps working until the link is used. Needs a signed-in session (not an API key) and, when the admin has a second factor, one confirmed in the last 10 minutes: the link can come back to the admin.",
		tags: [DOCS_TAGS.ADMIN_API.USERS],

		responses: APIResponseSpec.describeBasic(
			APIResponseSpec.success("Password link created", AdminUsersModel.PasswordLink),
			APIResponseSpec.forbidden(
				"Password sign-in is turned off / Use a signed-in session for this / Confirm it's you with your second factor first",
			),
			APIResponseSpec.notFound("User not found"),
			APIResponseSpec.conflict("Conflict: The account is disabled / Your own account"),
		),
	}),

	async (c) => {
		const unconfirmed = ActingAdmin.refuseUnconfirmed(c);
		if (unconfirmed) return unconfirmed;
		if (c.get("targetUser").id === ActingAdmin.userID(c)) {
			return APIResponse.conflict(c, "Change your own password in your account settings");
		}
		if (!AuthUtils.isLocalLoginEnabled()) {
			return APIResponse.forbidden(c, "Password sign-in is turned off: there's no password to set.");
		}

		const issued = DB.transaction((tx) => {
			const user = targetUser(c, tx);
			if (user instanceof Response) return user;
			if (user.disabled_at !== null) return null;

			const link = issuePasswordLink(c, user.id, PASSWORD_LINK_TTL_MS, tx);
			AuditLog.record(
				c,
				{
					action: "user.password_link",
					target: { type: "user", id: user.id, label: user.username },
					details: { expires_at: link.expiresAt },
				},
				tx,
			);
			return { link, email: user.email };
		});

		if (issued instanceof Response) return issued;
		if (!issued) {
			return APIResponse.conflict(c, "The account is disabled; enable it first");
		}

		const passwordLink = await deliverPasswordLink(issued.email, issued.link, {
			newAccount: false,
			validForMs: PASSWORD_LINK_TTL_MS,
		});

		return APIResponse.success(c, "Password link created", passwordLink);
	},
);

router.put(
	"/:userId/password",

	APIRouteSpec.authenticated({
		summary: "Set a temporary password",
		description:
			"Set a temporary password: the user has to change it at the next sign-in, and it stops working after 72 hours. Ends the user's sessions and deletes their API keys and open password links. Needs a signed-in session (not an API key) and, when the admin has a second factor, one confirmed in the last 10 minutes. Prefer POST /admin/users/{userId}/password-link, which lets the user choose.",
		tags: [DOCS_TAGS.ADMIN_API.USERS],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.successNoData("Temporary password set"),
			APIResponseSpec.forbidden(
				"Password sign-in is turned off / Use a signed-in session for this / Confirm it's you with your second factor first",
			),
			APIResponseSpec.notFound("User not found"),
			APIResponseSpec.conflict("Conflict: Your own account"),
		),
	}),

	zValidator("json", AdminUsersModel.UpdatePassword.Body),

	async (c) => {
		const { password } = c.req.valid("json") as AdminUsersModel.UpdatePassword.Body;

		const unconfirmed = ActingAdmin.refuseUnconfirmed(c);
		if (unconfirmed) return unconfirmed;
		if (c.get("targetUser").id === ActingAdmin.userID(c)) {
			return APIResponse.conflict(c, "Change your own password in your account settings");
		}
		if (!AuthUtils.isLocalLoginEnabled()) {
			return APIResponse.forbidden(c, "Password sign-in is turned off: there's no password to set.");
		}

		if (UserDataPolicies.isCommonPassword(password)) {
			return APIResponse.badRequest(c, UserDataPolicies.COMMON_PASSWORD_MESSAGE);
		}

		const passwordHash = await Bun.password.hash(password);

		const outcome = DB.transaction((tx) => {
			const user = targetUser(c, tx);
			if (user instanceof Response) return user;

			const expiresAt = Date.now() + TEMPORARY_PASSWORD_TTL_MS;
			tx
				.update(DB.Tables.users)
				.set({
					password_hash: passwordHash,
					has_password: true,
					temporary_password_expires_at: expiresAt,
				})
				.where(eq(DB.Tables.users.id, user.id))
				.run();

			const revokedContexts = AuthHandler.invalidateAllAuthContextsForUser(user.id, tx);

			// A reset link mailed earlier must not undo this change, nor a pending change of address.
			tx.delete(DB.Tables.passwordResets).where(eq(DB.Tables.passwordResets.user_id, user.id)).run();
			Registration.cancelEmailChange(user.id, tx);

			AuditLog.record(
				c,
				{
					action: "user.password_set",
					target: { type: "user", id: user.id, label: user.username },
					details: {
						temporary_until: expiresAt,
						sessions_ended: revokedContexts.sessions,
						api_keys_deleted: revokedContexts.apiKeys,
					},
				},
				tx,
			);
			EmailService.notifySecurityChange(user.id, { kind: "temporary_password" }, tx);
			return "set";
		});

		if (outcome instanceof Response) return outcome;
		return APIResponse.successNoData(
			c,
			"Temporary password set. It has to be changed at the next sign-in and expires in 72 hours.",
		);
	},
);

router.post(
	"/:userId/2fa/reset",

	APIRouteSpec.authenticated({
		summary: "Reset two-factor authentication",
		description:
			"Remove all of a user's second factors (authenticator app, passkeys) and recovery codes, for one who lost them, and end their sessions. Refused when a passkey is the account's last way to sign in: it has no usable password, and no provider is linked or links it by email. Set a temporary password first (a password link asks for the lost second factor). Needs a signed-in session (not an API key) and, when the admin has a second factor, one confirmed in the last 10 minutes. Not for the acting admin's own account.",
		tags: [DOCS_TAGS.ADMIN_API.USERS],

		responses: APIResponseSpec.describeBasic(
			APIResponseSpec.successNoData("Two-factor authentication reset"),
			APIResponseSpec.forbidden(
				"Use a signed-in session for this / Confirm it's you with your second factor first",
			),
			APIResponseSpec.notFound("User not found"),
			APIResponseSpec.conflict(
				"Conflict: The user has no second factor / The account would have no way to sign in / It's your own account",
			),
		),
	}),

	async (c) => {
		const unconfirmed = ActingAdmin.refuseUnconfirmed(c);
		if (unconfirmed) return unconfirmed;
		if (c.get("targetUser").id === ActingAdmin.userID(c)) {
			return APIResponse.conflict(c, "Use your own security settings to change your second factor");
		}

		const outcome = DB.transaction((tx) => {
			const user = targetUser(c, tx);
			if (user instanceof Response) return user;

			if (!TwoFactor.isEnabled(user.id, tx) && TwoFactor.recoveryCodesLeft(user.id, tx) === 0) {
				return "no-second-factor";
			}
			if (dependsOnPasskeys(user, tx)) return "no-way-to-sign-in";

			TwoFactor.removeAll(user.id, tx);
			// Whoever has the lost second factor is signed out.
			const sessions = SessionHandler.inValidateAllSessionsForUser(user.id, tx);
			AuditLog.record(
				c,
				{
					action: "user.two_factor_reset",
					target: { type: "user", id: user.id, label: user.username },
					details: { sessions_ended: sessions },
				},
				tx,
			);
			EmailService.notifySecurityChange(user.id, { kind: "two_factor_reset" }, tx);
			return "reset";
		});

		if (outcome instanceof Response) return outcome;
		switch (outcome) {
			case "no-second-factor":
				return APIResponse.conflict(c, "The user has no second factor");
			case "no-way-to-sign-in":
				return APIResponse.conflict(
					c,
					AuthUtils.isLocalLoginEnabled()
						? "The account signs in only with its passkeys, which the reset removes. Set a temporary password first, then reset. (A password link would ask for the second factor.)"
						: "The account signs in only with its passkeys, which the reset removes. Password sign-in is off, so it first needs a provider that links it by its email address, or password sign-in turned on.",
				);
			default:
				return APIResponse.successNoData(c, "Two-factor authentication reset");
		}
	},
);

router.post(
	"/:userId/email/confirm",

	APIRouteSpec.authenticated({
		summary: "Confirm the email address",
		description:
			"Say that the account's address is its user's, as if an admin had entered it: a provider with `linkByEmail` may then sign its owner in to this account. For an account that a provider refuses because nobody verified its address. The address stays unverified (`email_verified_at`), and nothing is sent. Needs a signed-in session (not an API key) and, when the admin has a second factor, one confirmed in the last 10 minutes. Not for the acting admin's own account.",
		tags: [DOCS_TAGS.ADMIN_API.USERS],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.successNoData("Email address confirmed"),
			APIResponseSpec.forbidden(
				"Use a signed-in session for this / Confirm it's you with your second factor first",
			),
			APIResponseSpec.notFound("User not found"),
			APIResponseSpec.conflict(
				"Conflict: The account has another address now / The address is already confirmed / Your own account",
			),
		),
	}),

	zValidator("json", AdminUsersModel.ConfirmEmail.Body),

	async (c) => {
		const { email } = c.req.valid("json") as AdminUsersModel.ConfirmEmail.Body;

		const unconfirmed = ActingAdmin.refuseUnconfirmed(c);
		if (unconfirmed) return unconfirmed;
		if (c.get("targetUser").id === ActingAdmin.userID(c)) {
			return APIResponse.conflict(c, "Verify your own address in your account settings");
		}

		const outcome = DB.transaction((tx) => {
			const user = targetUser(c, tx);
			if (user instanceof Response) return user;

			// The user may have changed it since the admin looked, to anything while email is off.
			if (email.toLowerCase() !== user.email.toLowerCase()) return "other-address";
			if (OIDC.hasConfirmedAddress(user)) return "already-confirmed";

			tx
				.update(DB.Tables.users)
				.set({ email_set_by_admin: true })
				.where(eq(DB.Tables.users.id, user.id))
				.run();
			AuditLog.record(
				c,
				{
					action: "user.email_confirm",
					target: { type: "user", id: user.id, label: user.username },
					details: { email: user.email },
				},
				tx,
			);
			return "confirmed";
		});

		if (outcome instanceof Response) return outcome;
		switch (outcome) {
			case "other-address":
				return APIResponse.conflict(c, "The account has another email address now. Check that one.");
			case "already-confirmed":
				return APIResponse.conflict(c, "The address is already confirmed");
			default:
				return APIResponse.successNoData(c, "Email address confirmed");
		}
	},
);

router.delete(
	"/:userId/oidc/:linkId",

	APIRouteSpec.authenticated({
		summary: "Unlink a provider",
		description:
			"Remove a user's link to a sign-in provider, end their sessions and cancel a pending change of their email address; the API keys stay. For a provider account that was made anew, whose old link stands in the way of the new one, or one that isn't the user's. Refused when it is the account's last way to sign in. Needs a signed-in session (not an API key) and, when the admin has a second factor, one confirmed in the last 10 minutes. Not for the acting admin's own account.",
		tags: [DOCS_TAGS.ADMIN_API.USERS],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.successNoData("Provider unlinked"),
			APIResponseSpec.forbidden(
				"Use a signed-in session for this / Confirm it's you with your second factor first",
			),
			APIResponseSpec.notFound("User not found / Link not found"),
			APIResponseSpec.conflict("Conflict: It is the account's only way to sign in / Your own account"),
		),
	}),

	zValidator("param", AdminUsersModel.ProviderLink.Params),

	async (c) => {
		// @ts-ignore - hono-openapi does not type "param" yet
		const { linkId } = c.req.valid("param") as AdminUsersModel.ProviderLink.Params;

		const unconfirmed = ActingAdmin.refuseUnconfirmed(c);
		if (unconfirmed) return unconfirmed;
		if (c.get("targetUser").id === ActingAdmin.userID(c)) {
			return APIResponse.conflict(c, "Unlink your own providers in your security settings");
		}

		const outcome = DB.transaction((tx) => {
			const user = targetUser(c, tx);
			if (user instanceof Response) return user;

			const link = OIDC.links(user.id, tx).find((entry) => entry.id === linkId);
			if (!link) return "not-found";
			if (dependsOnLink(user, link, tx)) return "no-way-to-sign-in";

			const provider = OIDC.providerOf(link);
			const name = provider?.name ?? link.issuer;
			tx.delete(DB.Tables.oidcLinks).where(eq(DB.Tables.oidcLinks.id, link.id)).run();
			// Whoever signed in with it is out, also through an address they asked to change to.
			const sessions = SessionHandler.inValidateAllSessionsForUser(user.id, tx);
			Registration.cancelEmailChange(user.id, tx);

			AuditLog.record(
				c,
				{
					action: "user.oidc_unlink",
					target: { type: "user", id: user.id, label: user.username },
					details: { provider: provider?.id ?? null, name, sessions_ended: sessions },
				},
				tx,
			);
			EmailService.notifySecurityChange(user.id, { kind: "provider_removed", provider: name }, tx);
			return "removed";
		});

		if (outcome instanceof Response) return outcome;
		switch (outcome) {
			case "not-found":
				return APIResponse.notFound(c, "Link not found");
			case "no-way-to-sign-in":
				return APIResponse.conflict(
					c,
					AuthUtils.isLocalLoginEnabled()
						? "This is the account's only way to sign in. Set a temporary password first, or send a password link and wait until it is used."
						: "This is the account's only way to sign in. Password sign-in is off, so it first needs a passkey, another provider, or one that links it by its confirmed email address.",
				);
			default:
				return APIResponse.successNoData(c, "Provider unlinked");
		}
	},
);

router.delete(
	"/:userId",

	APIRouteSpec.authenticated({
		summary: "Delete user",
		description:
			"Permanently remove a user account and all of its associated data. The open invitations and password links an admin sent are revoked.",
		tags: [DOCS_TAGS.ADMIN_API.USERS],

		responses: APIResponseSpec.describeBasic(
			APIResponseSpec.successNoData("User deleted successfully"),
			APIResponseSpec.notFound("User not found"),
			APIResponseSpec.conflict("Conflict: The last active administrator / Your own account"),
		),
	}),

	async (c) => {
		if (c.get("targetUser").id === ActingAdmin.userID(c)) {
			return APIResponse.conflict(c, "Delete your own account in your account settings");
		}

		const deleted = DB.transaction((tx) => {
			const user = targetUser(c, tx);
			if (user instanceof Response) return user;
			if (AuthUtils.isLastAdmin(user.id, tx)) return false;

			AuthHandler.invalidateAllAuthContextsForUser(user.id, tx);

			tx.delete(DB.Tables.passwordResets).where(eq(DB.Tables.passwordResets.user_id, user.id)).run();

			UserPreferencesHandler.deleteAllForUser(user.id, tx);

			AdminGrants.revoke(c, user.id, "deleted", tx);

			tx.delete(DB.Tables.users).where(eq(DB.Tables.users.id, user.id)).run();

			AuditLog.record(
				c,
				{ action: "user.delete", target: { type: "user", id: user.id, label: user.username } },
				tx,
			);
			return true;
		});

		if (deleted instanceof Response) return deleted;
		if (!deleted) {
			return APIResponse.conflict(c, "Cannot delete the last active administrator");
		}

		return APIResponse.successNoData(c, "User deleted successfully");
	},
);
