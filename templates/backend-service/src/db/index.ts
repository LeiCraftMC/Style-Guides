import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { mkdir as fs_mkdir } from "fs/promises";
import { dirname as path_dirname, join as path_join } from "path";
import { ConfigHandler } from "../utils/config";
import { AppConstants } from "../utils/constants";
import { LCrypt } from "../utils/crypto/lcrypt";
import { Logger } from "../utils/logger";
import * as TableSchema from "./schema";
import type { DrizzleDB } from "./utils";

type NotPromise<T> = T extends PromiseLike<unknown> ? never : T;

export class DB {
	protected static db: DrizzleDB.BunSQLite;

	/** How many `DB.transaction` calls are open (more than one when they nest). */
	private static transactionDepth = 0;
	/** `afterCommit` callbacks of the open transactions, run once the outermost one commits. */
	private static afterCommitCallbacks: Array<() => void> = [];

	static async init(
		path: string,
		autoMigrate: boolean,
		configBaseDir: string,
		migrationsFolder: string,
	) {
		await fs_mkdir(path_dirname(path), { recursive: true });
		await fs_mkdir(configBaseDir, { recursive: true });

		this.db = drizzle(path);
		this.configureConnection();

		if (autoMigrate) {
			Logger.info("Running database migrations...");

			//@ts-ignore
			if (Bun?.isStandaloneExecutable) {
				// `bun build --compile --asset ./drizzle/migrations` embeds the files as `migrations/...`
				// next to the entry (`/$bunfs/root/migrations` on Linux) — without the `drizzle/` segment.
				migrationsFolder = path_join(import.meta.dir, "migrations");
			}

			await migrate(this.db, { migrationsFolder });

			Logger.info("Database migrations completed.");
		}

		this.enableForeignKeys();

		await this.createInitialAdminUserIfNeeded(configBaseDir);

		Logger.info(`Database initialized at ${path}`);
	}

	/**
	 * WAL lets reads run while a write is in progress, and `busy_timeout` makes a statement wait up
	 * to 5 s for a lock (e.g. held by a backup) instead of failing with SQLITE_BUSY. WAL keeps
	 * `-wal`/`-shm` files next to the database: back it up with `VACUUM INTO` or SQLite's `.backup`,
	 * never by copying the database file alone (docs/08 › SQLite settings).
	 */
	private static configureConnection() {
		this.db.$client.run("PRAGMA journal_mode = WAL;");
		this.db.$client.run("PRAGMA busy_timeout = 5000;");
	}

	/**
	 * SQLite ignores FOREIGN KEY clauses (and every `onDelete`) unless this pragma is set on the
	 * connection. It must run after `migrate()`: the migrator wraps all migrations in one
	 * transaction, where the `PRAGMA foreign_keys=OFF` of drizzle-kit's table rebuilds is a no-op —
	 * with enforcement already on, rebuilding a parent table would cascade-delete its children.
	 */
	private static enableForeignKeys() {
		this.db.$client.run("PRAGMA foreign_keys = ON;");

		const violations = this.db.$client.query("PRAGMA foreign_key_check;").all() as {
			table: string;
			parent: string;
		}[];
		if (violations.length > 0) {
			const tables = [...new Set(violations.map((v) => `${v.table} → ${v.parent}`))].join(", ");
			Logger.warn(
				`Found ${violations.length} rows whose foreign key points at a missing parent (${tables}). Writes that touch them will fail until they are cleaned up.`,
			);
		}
	}

	private static async createInitialAdminUserIfNeeded(configBaseDir: string) {
		const anyUser = this.db.select({ id: DB.Tables.users.id }).from(DB.Tables.users).limit(1).get();
		if (anyUser) return;

		const username = "admin";
		const passwordResetToken = LCrypt.randomBytes(64).toString("hex");
		// Hashed before the transaction, which must not await (see `DB.transaction`).
		const unusablePasswordHash = await Bun.password.hash(LCrypt.randomBytes(32).toString("hex"));

		let admin_user_id: number;

		try {
			admin_user_id = DB.transaction((tx) => {
				const admin_user_id = tx
					.insert(DB.Tables.users)
					.values({
						username,
						email: `${username}@${AppConstants.DEFAULT_EMAIL_FROM_HOST}`.toLowerCase(),
						password_hash: unusablePasswordHash,
						has_password: false,
						display_name: "Default Administrator",
						role: "admin",
					})
					.returning()
					.get().id;

				// "setup", so a password-reset request for the (guessable) admin email can't replace it.
				tx
					.insert(DB.Tables.passwordResets)
					.values({
						token: LCrypt.sha256(passwordResetToken).toHex(),
						user_id: admin_user_id,
						purpose: "setup",
						expires_at: Date.now() + 7 * 24 * 60 * 60 * 1000, // 7 Days
					})
					.run();

				return admin_user_id;
			});
		} catch (error) {
			Logger.critical("Failed to create initial admin user:", error);
			throw error;
		}

		// APP_URL is a required config value; the fallback only covers the
		// impossible-after-loadConfig undefined case so the token file is still usable.
		const APP_URL = ConfigHandler.getConfig()?.APP_URL || "https://<app-url>";

		await Bun.write(
			`${configBaseDir}/initial_admin_password_reset_token.txt`,
			`${APP_URL}/auth/reset-password#token=${passwordResetToken}`,
			{
				mode: 0o600,
				createPath: true,
			},
		);

		Logger.info(
			`Initial admin user created with username: ${username}.\n` +
				`You can set the password under ${APP_URL}/auth/reset-password#token=${passwordResetToken}\n` +
				`The url is also saved at ${configBaseDir}/initial_admin_password_reset_token.txt\n`,
		);

		return admin_user_id;
	}

	static instance() {
		if (!this.db) {
			throw new Error("Database not initialized. Call DB.init() first.");
		}
		return DB.db;
	}

	/**
	 * Run `fn` in a transaction and return its result. The callback must be synchronous: bun:sqlite
	 * commits as soon as it returns, so after an `await` every statement would run outside the
	 * transaction and an error would no longer roll it back. Hash passwords and call services before
	 * the transaction, then re-check inside it what that work relied on
	 * (docs/08 › Transaction boundaries).
	 *
	 * An `async` callback is a type error; at runtime it rolls back and throws. Inside, use `.run()`,
	 * `.get()` and `.all()`, and helpers that do the same (e.g. `SessionHandler.createSession`).
	 */
	static transaction<T>(fn: (tx: DrizzleDB) => NotPromise<T>): T {
		const callbacksBefore = this.afterCommitCallbacks.length;
		this.transactionDepth++;
		let committed = false;

		try {
			const result = this.instance().transaction((tx) => {
				const result: unknown = fn(tx as DrizzleDB);
				if (typeof (result as PromiseLike<unknown> | undefined)?.then === "function") {
					// The callback keeps running after its first `await`; only the part before it is undone.
					(result as Promise<unknown>).catch(() => {});
					throw new Error("DB.transaction() callbacks must be synchronous (no async/await)");
				}
				return result as T;
			});
			committed = true;
			return result;
		} finally {
			this.transactionDepth--;
			// A transaction that rolled back drops its own callbacks, also when it was nested.
			if (!committed) this.afterCommitCallbacks.length = callbacksBefore;
			if (this.transactionDepth === 0) this.runAfterCommitCallbacks();
		}
	}

	/**
	 * Run `fn` once the open `DB.transaction` has committed, or right away outside of one. If the
	 * transaction rolls back, `fn` never runs. For side effects that must not happen for a change
	 * that was undone, such as sending an email or writing the audit log's log line. Errors in `fn`
	 * are logged; the change stays committed.
	 */
	static afterCommit(fn: () => void) {
		if (this.transactionDepth === 0) {
			this.runCallback(fn);
			return;
		}
		this.afterCommitCallbacks.push(fn);
	}

	private static runAfterCommitCallbacks() {
		const callbacks = this.afterCommitCallbacks;
		this.afterCommitCallbacks = [];
		for (const callback of callbacks) this.runCallback(callback);
	}

	private static runCallback(fn: () => void) {
		try {
			fn();
		} catch (error: any) {
			Logger.error("An after-commit callback failed:", error?.stack || error?.message || error);
		}
	}

	static async close() {
		if (!this.db) return;

		Logger.info("Database connection closed.");
		await this.db.$client.close();

		// `close()` calls sqlite3_close_v2, which defers releasing the OS file
		// handle until any unfinalized prepared statements are garbage collected.
		// Force that now so the underlying file is actually free (e.g. for tests
		// that remove the DB file/directory right after closing).
		Bun.gc(true);
		await Bun.sleep(500);
	}
}

export namespace DB.Tables {
	export const users = TableSchema.users;
	export const sessions = TableSchema.sessions;
	export const passwordResets = TableSchema.passwordResets;
	export const apiKeys = TableSchema.apiKeys;

	export const signupLinks = TableSchema.signupLinks;
	export const signups = TableSchema.signups;
	export const emailVerifications = TableSchema.emailVerifications;
	export const invitations = TableSchema.invitations;
	export const totpAuthenticators = TableSchema.totpAuthenticators;
	export const passkeys = TableSchema.passkeys;
	export const recoveryCodes = TableSchema.recoveryCodes;
	export const oidcLinks = TableSchema.oidcLinks;
	export const auditLog = TableSchema.auditLog;

	export const userPreferences = TableSchema.userPreferences;

	export const scheduled_tasks = TableSchema.scheduled_tasks;
	export const scheduled_tasks_paused_state = TableSchema.scheduled_tasks_paused_state;

	export const metadata = TableSchema.metadata;
}

export namespace DB.Models {
	export type User = typeof DB.Tables.users.$inferSelect;
	export type Session = typeof DB.Tables.sessions.$inferSelect;
	export type PasswordReset = typeof DB.Tables.passwordResets.$inferSelect;
	export type ApiKey = typeof DB.Tables.apiKeys.$inferSelect;

	export type SignupLink = typeof DB.Tables.signupLinks.$inferSelect;
	export type Signup = typeof DB.Tables.signups.$inferSelect;
	export type EmailVerification = typeof DB.Tables.emailVerifications.$inferSelect;
	export type Invitation = typeof DB.Tables.invitations.$inferSelect;
	export type TotpAuthenticator = typeof DB.Tables.totpAuthenticators.$inferSelect;
	export type Passkey = typeof DB.Tables.passkeys.$inferSelect;
	export type RecoveryCode = typeof DB.Tables.recoveryCodes.$inferSelect;
	export type OidcLink = typeof DB.Tables.oidcLinks.$inferSelect;
	export type AuditLogEntry = typeof DB.Tables.auditLog.$inferSelect;

	export type UserPreference = typeof DB.Tables.userPreferences.$inferSelect;

	export type ScheduledTask = typeof DB.Tables.scheduled_tasks.$inferSelect;
	export type ScheduledTaskPausedState = typeof DB.Tables.scheduled_tasks_paused_state.$inferSelect;

	export type Metadata = typeof DB.Tables.metadata.$inferSelect;
}
