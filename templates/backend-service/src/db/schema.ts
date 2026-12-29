import type { TaskHandler } from "@cleverjs/utils";
import { desc, eq, sql } from "drizzle-orm";
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { UserAccountSettings } from "../api/utils/shared-models/accountData";
import { SQLUtils } from "./utils";

/**
 * @deprecated Use DB.Tables.users to access this table.
 */
export const users = sqliteTable(
	"users",
	{
		id: SQLUtils.primaryKeyIntAutoIncrement("id"),

		username: text().notNull().unique(),
		display_name: text().notNull(),
		// Stored lower-cased; compare with `lower(email)` (docs/08 › Emails).
		email: text().notNull().unique(),
		password_hash: text().notNull(),
		// False while the account has no password of its own (docs/10 › Accounts without a password):
		// `password_hash` is then of a random one nobody knows.
		has_password: integer({ mode: "boolean" }).notNull().default(true),

		role: text({
			enum: UserAccountSettings.Roles,
		})
			.default("user")
			.notNull(),

		// When the user proved they control `email` (an invitation or a confirmation link); null if
		// they never did, e.g. an account an admin created.
		email_verified_at: integer(),
		// The address was entered by an admin (creating the account or changing it) or confirmed by one
		// (POST /v1/admin/users/:userId/email/confirm), not by the user.
		// With `email_verified_at`, it decides whether a provider may link to the account by email
		// (docs/10 › Sign-in with a provider); a change by the user clears it.
		email_set_by_admin: integer({ mode: "boolean" }).notNull().default(false),

		// A disabled account can't sign in, its sessions are gone and its API keys are refused
		// (docs/10 › Account states). `disabled_by` is the admin's user id, no foreign key.
		disabled_at: integer(),
		disabled_reason: text(),
		disabled_by: integer(),

		last_login_at: integer(),

		// Set while the password is a temporary one an admin chose: it must be changed at the next
		// sign-in and stops working at this time.
		temporary_password_expires_at: integer(),

		// The user's handle for passkeys (WebAuthn `user.id`, random, base64url), set with the first
		// passkey: an authenticator keeps one passkey per handle.
		webauthn_user_id: text(),
		// Asks for the second factor after a sign-in with a provider too (docs/10 › Sign-in with a
		// provider); AUTH_OIDC_REQUIRE_LOCAL_2FA does so for everyone.
		second_factor_after_oidc: integer({ mode: "boolean" }).notNull().default(false),

		created_at: SQLUtils.getCreatedAtColumn(),
	},
	(table) => [
		// Also keeps out emails that differ only in case, whatever code wrote them.
		uniqueIndex("users_email_lower_unique").on(sql`lower(${table.email})`),
		uniqueIndex("users_webauthn_user_id_unique").on(table.webauthn_user_id),
	],
);

/**
 * @deprecated Use DB.Tables.passwordResets to access this table.
 */
export const passwordResets = sqliteTable(
	"password_resets",
	{
		token: text().primaryKey(),
		user_id: integer()
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		// "reset": requested by the user, replaced by their next request. "setup": issued by the server
		// or an admin (e.g. the initial admin's first-boot link), which a reset request never touches.
		purpose: text({ enum: ["reset", "setup"] })
			.notNull()
			.default("reset"),
		// The admin who issued a "setup" link, which ends with their admin role (`AdminGrants`); no
		// foreign key, like the audit log.
		issued_by: integer(),
		created_at: SQLUtils.getCreatedAtColumn(),
		expires_at: integer().notNull(),
	},
	(table) => [index("password_resets_user_id_idx").on(table.user_id)],
);

/**
 * @deprecated Use DB.Tables.sessions to access this table.
 */
export const sessions = sqliteTable(
	"sessions",
	{
		// A session's id changes with its token (`SessionHandler.rotateSession`): a reference to it
		// needs `onUpdate: "cascade"`.
		id: text().primaryKey(),
		hashed_token: text().notNull(),
		user_id: integer()
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		// A copy of the user's role, so checking permissions needs no join; every role change updates
		// it (`AuthHandler.changeUserRoleInAuthContexts`).
		user_role: text({
			enum: UserAccountSettings.Roles,
		}).notNull(),
		created_at: SQLUtils.getCreatedAtColumn(),
		expires_at: integer().notNull(),

		// Shown in the user's session list: the browser, a coarse address (IPv4 /24, IPv6 /48) and
		// when the session was last used (to the hour: it is written together with `expires_at`).
		user_agent: text(),
		ip: text(),
		last_used_at: integer(),

		// Signed in with a temporary password: until it is changed, only a few routes answer.
		password_change_required: integer({ mode: "boolean" }).notNull().default(false),
		// When this session last proved a second factor: at sign-in, or confirmed since for a
		// sensitive action (docs/10 › Two-factor authentication). Null: never.
		second_factor_at: integer(),
	},
	(table) => [index("sessions_user_id_idx").on(table.user_id)],
);

/**
 * @deprecated Use DB.Tables.apiKeys to access this table.
 */
export const apiKeys = sqliteTable(
	"api_keys",
	{
		id: text().primaryKey(),
		hashed_token: text().notNull(),
		user_id: integer()
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		// A copy of the user's role, so checking permissions needs no join; every role change updates
		// it (`AuthHandler.changeUserRoleInAuthContexts`).
		user_role: text({
			enum: UserAccountSettings.Roles,
		}).notNull(),
		description: text().notNull(),
		created_at: SQLUtils.getCreatedAtColumn(),
		expires_at: integer(),
		// A copy of whether the user is disabled, like `user_role`: the key is kept but refused.
		user_disabled: integer({ mode: "boolean" }).notNull().default(false),
	},
	(table) => [index("api_keys_user_id_idx").on(table.user_id)],
);

/**
 * Links mailed to finish a sign-up (docs/10 › Registration). Whoever opens one receives the
 * address's mail, and only then chooses a username and a password. An address can have several:
 * each works until it expires, so someone else asking for the address can't end the link its owner
 * got. Using one deletes them all.
 *
 * @deprecated Use DB.Tables.signupLinks to access this table.
 */
export const signupLinks = sqliteTable(
	"signup_links",
	{
		// SHA3-256 of the token in the link.
		token_hash: text().primaryKey(),
		// Lower-cased; the address the link was sent to.
		email: text().notNull(),
		created_at: SQLUtils.getCreatedAtColumn(),
		expires_at: integer().notNull(),
	},
	(table) => [index("signup_links_email_idx").on(table.email)],
);

/**
 * Sign-ups that wait for an admin (registration mode "approval"; docs/10 › Registration): their
 * address is confirmed, and the account is created when an admin approves them.
 *
 * @deprecated Use DB.Tables.signups to access this table.
 */
export const signups = sqliteTable(
	"signups",
	{
		id: SQLUtils.primaryKeyIntAutoIncrement("id"),
		username: text().notNull(),
		display_name: text().notNull(),
		// Lower-cased.
		email: text().notNull(),
		password_hash: text().notNull(),
		// When the address was confirmed.
		created_at: SQLUtils.getCreatedAtColumn(),
		expires_at: integer().notNull(),
	},
	// One sign-up per address.
	(table) => [uniqueIndex("signups_email_unique").on(sql`lower(${table.email})`)],
);

/**
 * Links that confirm an address of an existing account (docs/10 › Email addresses): a new one the
 * user asked for ("change"), or the current one ("verify").
 *
 * @deprecated Use DB.Tables.emailVerifications to access this table.
 */
export const emailVerifications = sqliteTable("email_verifications", {
	// SHA3-256 of the token in the link.
	token_hash: text().primaryKey(),
	user_id: integer()
		.notNull()
		.references(() => users.id, { onDelete: "cascade" }),
	// Lower-cased; the address the link was sent to.
	email: text().notNull(),
	purpose: text({ enum: ["change", "verify"] }).notNull(),
	created_at: SQLUtils.getCreatedAtColumn(),
	expires_at: integer().notNull(),
});

/**
 * A user's authenticator app (TOTP; docs/10 › Two-factor authentication).
 *
 * @deprecated Use DB.Tables.totpAuthenticators to access this table.
 */
export const totpAuthenticators = sqliteTable("totp_authenticators", {
	user_id: integer()
		.primaryKey()
		.references(() => users.id, { onDelete: "cascade" }),
	// The shared secret, encrypted with a key derived from AUTH_SECRET_KEY (TwoFactor.encryptSecret).
	secret: text().notNull(),
	// Null while being set up: the first right code confirms it.
	confirmed_at: integer(),
	// The time step of the last code accepted, so each code works once.
	last_used_step: integer(),
	created_at: SQLUtils.getCreatedAtColumn(),
});

/**
 * A user's passkeys (docs/10 › Passkeys).
 *
 * @deprecated Use DB.Tables.passkeys to access this table.
 */
export const passkeys = sqliteTable(
	"passkeys",
	{
		// The credential ID, base64url.
		id: text().primaryKey(),
		user_id: integer()
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		// The user's name for it, e.g. the browser and system it was made on.
		name: text().notNull(),
		// The COSE public key, base64url.
		public_key: text().notNull(),
		// The authenticator's signature counter; 0 for most passkeys, which don't count.
		counter: integer().notNull().default(0),
		// JSON array of how the browser reaches it ("internal", "hybrid", …).
		transports: text(),
		// Synced between devices (a password manager or cloud keychain) rather than bound to one.
		backed_up: integer({ mode: "boolean" }).notNull().default(false),
		created_at: SQLUtils.getCreatedAtColumn(),
		last_used_at: integer(),
	},
	(table) => [index("passkeys_user_id_idx").on(table.user_id)],
);

/**
 * Accounts linked to a provider's identity (docs/10 › Sign-in with a provider): the issuer and
 * subject (`sub`) of its ID tokens together name one person at one provider.
 *
 * @deprecated Use DB.Tables.oidcLinks to access this table.
 */
export const oidcLinks = sqliteTable(
	"oidc_links",
	{
		id: SQLUtils.primaryKeyIntAutoIncrement("id"),
		user_id: integer()
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		issuer: text().notNull(),
		subject: text().notNull(),
		// The provider's `issuer` setting when the link was made or last signed in with; it can differ
		// from what the provider reports (`OIDC.providerOf`).
		configured_issuer: text().notNull(),
		// The provider's address for the user at the last sign-in (lower-cased), to tell links apart.
		email: text(),
		created_at: SQLUtils.getCreatedAtColumn(),
		last_used_at: integer(),
	},
	(table) => [
		uniqueIndex("oidc_links_issuer_subject_unique").on(table.issuer, table.subject),
		// One identity per provider and account.
		uniqueIndex("oidc_links_user_issuer_unique").on(table.user_id, table.issuer),
	],
);

/**
 * One-time codes for signing in without the second factor (docs/10 › Two-factor authentication).
 *
 * @deprecated Use DB.Tables.recoveryCodes to access this table.
 */
export const recoveryCodes = sqliteTable(
	"recovery_codes",
	{
		id: SQLUtils.primaryKeyIntAutoIncrement(),
		user_id: integer()
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		// SHA3-256 of the code, lower-cased and without dashes.
		code_hash: text().notNull(),
		used_at: integer(),
		created_at: SQLUtils.getCreatedAtColumn(),
	},
	(table) => [uniqueIndex("recovery_codes_user_code_unique").on(table.user_id, table.code_hash)],
);

/**
 * An admin's invitation to create an account (docs/10 › Invitations). The link carries the token;
 * the row keeps only its SHA3-256 hash.
 *
 * @deprecated Use DB.Tables.invitations to access this table.
 */
export const invitations = sqliteTable(
	"invitations",
	{
		id: SQLUtils.primaryKeyIntAutoIncrement("id"),
		token_hash: text().notNull().unique(),
		// Lower-cased; the account is created with it. Cleared a while after the invitation was
		// accepted (housekeeping), so it doesn't stay forever.
		email: text(),
		role: text({ enum: UserAccountSettings.Roles }).notNull().default("user"),
		// The admin who sent it; no foreign key, like the audit log.
		invited_by: integer(),
		// The validity the admin chose; sending the invitation again starts it over.
		valid_for_ms: integer().notNull(),
		created_at: SQLUtils.getCreatedAtColumn(),
		expires_at: integer().notNull(),
		// When the mail server took the mail with the current link. Until then only the admin has the
		// link, so accepting it doesn't prove the address.
		emailed_at: integer(),
		accepted_at: integer(),
		accepted_user_id: integer(),
	},
	(table) => [
		// One open invitation per address.
		uniqueIndex("invitations_open_email_unique")
			.on(sql`lower(${table.email})`)
			.where(sql`${table.accepted_at} IS NULL`),
	],
);

/**
 * The security trail (docs/10 › Audit log). Rows are never updated, except that `ip` and
 * `user_agent` are cleared after `AUDIT_LOG_IP_RETENTION_DAYS`, and never deleted before
 * `AUDIT_LOG_RETENTION_DAYS`. Write them with `AuditLog.record`.
 *
 * @deprecated Use DB.Tables.auditLog to access this table.
 */
export const auditLog = sqliteTable(
	"audit_log",
	{
		id: SQLUtils.primaryKeyIntAutoIncrement("id"),
		// Milliseconds, set in code: the column default has whole seconds only.
		created_at: integer().notNull(),

		actor_type: text({ enum: ["user", "api_key", "system", "anonymous"] }).notNull(),
		// No foreign key: an entry keeps its actor's id and label after the user is deleted.
		actor_user_id: integer(),
		actor_label: text(),
		// The session's or API key's id, never its secret.
		auth_context_id: text(),

		// `<resource>.<verb>`, one of `AuditLog.ACTIONS`.
		action: text().notNull(),
		outcome: text({ enum: ["success", "failure", "denied"] }).notNull(),

		target_type: text(),
		target_id: text(),
		target_label: text(),

		ip: text(),
		user_agent: text(),

		// Allow-listed, non-secret values only, e.g. a changed field's old and new value.
		details: text({ mode: "json" }).$type<Record<string, unknown>>(),
	},
	(table) => [
		index("audit_log_created_at_idx").on(table.created_at),
		index("audit_log_actor_user_id_idx").on(table.actor_user_id),
		index("audit_log_target_idx").on(table.target_type, table.target_id),
		index("audit_log_action_idx").on(table.action),
	],
);

/**
 * @deprecated Use DB.Tables.userPreferences to access this table.
 */
export const userPreferences = sqliteTable(
	"user_preferences",
	{
		id: SQLUtils.primaryKeyIntAutoIncrement("id"),
		user_id: integer()
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		created_at: SQLUtils.getCreatedAtColumn(),

		// Preference key, e.g. "remote-content-policy".
		key: text().notNull(),
		data: text({ mode: "json" }).$type<Record<string, any> | Array<any>>().notNull(),
	},
	(table) => [uniqueIndex("user_preferences_user_id_key_unique").on(table.user_id, table.key)],
);

/**
 * @deprecated Use DB.Tables.scheduled_tasks to access this table.
 */
export const scheduled_tasks = sqliteTable("scheduled_tasks", {
	id: integer().primaryKey({ autoIncrement: true }),
	function: text().notNull(),
	created_by_user_id: integer().references(() => users.id, { onDelete: "set null" }),
	args: text({ mode: "json" }).$type<Record<string, any>>().notNull(),
	autoDelete: integer({ mode: "boolean" }).notNull().default(sql`0`),
	storeLogs: integer({ mode: "boolean" }).notNull().default(sql`0`),
	status: text({ enum: ["pending", "running", "paused", "failed", "completed"] })
		.notNull()
		.default("pending"),
	created_at: integer().notNull(),
	finished_at: integer(),
	result: text({ mode: "json" }).$type<Record<string, any>>(),
	message: text(),
});

/**
 * @deprecated Use DB.Tables.scheduled_tasks_paused_state to access this table.
 */
export const scheduled_tasks_paused_state = sqliteTable("scheduled_tasks_paused_state", {
	task_id: integer()
		.primaryKey()
		.references(() => scheduled_tasks.id, { onDelete: "cascade" }),
	next_step_to_execute: integer().notNull(),
	data: text({ mode: "json" }).$type<TaskHandler.TempPausedTaskState["data"]>().notNull(),
});

/**
 * @deprecated Use DB.Tables.metadata to access this table.
 */
export const metadata = sqliteTable("metadata", {
	key: text().primaryKey(),
	data: text({ mode: "json" }).$type<Record<string, any> | Array<any>>().notNull(),
});
