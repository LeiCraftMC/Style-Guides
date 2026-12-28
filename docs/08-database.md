# 08 — Database (Drizzle + SQLite)

The reference is [`templates/backend-service/src/db/`](../templates/backend-service/src/db/)
(`server/lib/db/` in the full-stack template — same files). `index.ts` and `schema.ts` are
template-only; the column helpers and `DrizzleDB` types are core
([`shared/backend/src/db/utils.ts`](../shared/backend/src/db/utils.ts)).

## Default stack

- **ORM:** Drizzle ORM (`drizzle-orm`), migrations with `drizzle-kit`.
- **Driver:** `drizzle-orm/bun-sqlite` (Bun's built-in `bun:sqlite`).
- **Schema definition:** `drizzle-orm/sqlite-core`.
- **Validation schema factory:** `drizzle-zod` (Zod 4).

The ecosystem has some multi-dialect services (Delivr supports SQLite, PostgreSQL, and MySQL). When
you need that, keep per-dialect schema files (e.g. `src/db/schema/{sqlite,postgresql,mysql}.ts`) and
switch on the config at runtime. New single-dialect services default to SQLite.

### Dual-target runtime (Bun + Cloudflare/D1)

*Optional, non-template pattern.* The templates are Bun-only. A full-stack Nuxt app that must ship
to **both** Bun and Cloudflare Pages (Status-Page) can copy the optional
[`shared/backend/src/utils/runtime.ts`](../shared/backend/src/utils/runtime.ts) (`Runtime.isBun`,
`Runtime.isCloudflare`, `Runtime.Password.hash/verify`) and branch `DB.init` on it. Sketch:

```ts
import { Runtime } from "../utils/runtime";

// inside DB.init(); `db` typed DrizzleDB.BunSQLite | DrizzleDB.D1
if (Runtime.isBun) {
	const { drizzle } = await import("drizzle-orm/bun-sqlite");
	this.db = drizzle(path);
} else {
	const { drizzle } = await import("drizzle-orm/d1");
	this.db = drizzle(d1Binding); // the D1 binding from the Cloudflare request context
}
```

- Separate drizzle-kit configs per target (e.g. `drizzle/configs/{base,bun-sqlite,d1}.config.ts`;
  `base` is schema-only).
- `nuxt.config.ts`: `nitro.rollupConfig.external: ["bun:sqlite", "cloudflare:sockets"]` and two
  build scripts — `build:bun` (`--preset bun`) and `build:cf` (`--preset cloudflare_pages`).
- `Bun.password` is Bun-only. Hash through `Runtime.Password.hash(secret)` /
  `Runtime.Password.verify(hash, secret)` (PBKDF2 via Web Crypto on Cloudflare) — note the
  argument order is the reverse of `Bun.password.verify(secret, hash)`.
- D1 is asynchronous and has no interactive transactions, so `DrizzleDB`, `DB.transaction` and the
  template's helpers are bun:sqlite-only. On D1, group writes that must succeed together in
  `db.batch([...])`.

## `DB` static class

The `DB` class is a static singleton holding the Drizzle instance. It exposes the tables through
**`DB.Tables`** and the row types through **`DB.Models`**. From
[`src/db/index.ts`](../templates/backend-service/src/db/index.ts) (imports trimmed):

```ts
export class DB {
	protected static db: DrizzleDB.BunSQLite;

	static async init(
		path: string,
		autoMigrate: boolean,
		configBaseDir: string,
		migrationsFolder: string,
	) {
		await fs_mkdir(path_dirname(path), { recursive: true });
		await fs_mkdir(configBaseDir, { recursive: true });

		this.db = drizzle(path);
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

	// enableForeignKeys() — see "Foreign keys" below
	// createInitialAdminUserIfNeeded() — see "Initial admin user" below

	static instance() {
		if (!this.db) {
			throw new Error("Database not initialized. Call DB.init() first.");
		}
		return DB.db;
	}

	static async close() {
		if (!this.db) return;

		Logger.info("Database connection closed.");
		await this.db.$client.close();

		// Release the OS file handle now (unfinalized statements hold it until GC), e.g. for
		// tests that delete the DB directory right after closing.
		Bun.gc(true);
		await Bun.sleep(500);
	}
}

export namespace DB.Tables {
	export const users = TableSchema.users;
	export const sessions = TableSchema.sessions;
	export const passwordResets = TableSchema.passwordResets;
	export const apiKeys = TableSchema.apiKeys;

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

	export type UserPreference = typeof DB.Tables.userPreferences.$inferSelect;

	export type ScheduledTask = typeof DB.Tables.scheduled_tasks.$inferSelect;
	export type ScheduledTaskPausedState = typeof DB.Tables.scheduled_tasks_paused_state.$inferSelect;

	export type Metadata = typeof DB.Tables.metadata.$inferSelect;
}
```

- `DB.init(path, autoMigrate, configBaseDir, migrationsFolder)` — all four come from config
  (`DB_PATH`, `DB_AUTO_MIGRATE`, `CONFIG_BASE_DIR`, `DB_MIGRATION_DIR`); it creates both
  directories, sets the [SQLite settings](#sqlite-settings) and applies pending migrations from
  `migrationsFolder` when `autoMigrate` is set.
- The instance is typed `DrizzleDB.BunSQLite`. **`DrizzleDB`** (from `db/utils.ts`) is the type
  for transaction handles and `tx` parameters: a bun:sqlite database or transaction, whose
  statements run synchronously.
- `DB.transaction(fn)` runs `fn` in a transaction; the callback must be synchronous (see
  [Transaction boundaries](#transaction-boundaries)).
- Use `DB.Tables` in queries and `DB.Models.<Row>` for typing rows — not `DB.Schema` (the older
  name) and not the raw schema consts.

## Schema conventions

Tables are exported from `schema.ts` as camelCase constants (`apiKeys`, `userPreferences`) mapped to
snake_case table names (`api_keys`, `user_preferences`); columns are snake_case. Each export is
marked `@deprecated Use DB.Tables.<name>` so callers go through the namespace.

The template's tables:

| Table | `DB.Tables.*` | Purpose |
| --- | --- | --- |
| `users` | `users` | Accounts: `username`, `display_name`, `email` (unique), `password_hash`, `role`; the account's state: `email_verified_at`, `email_set_by_admin` ([10 › Email addresses](10-auth.md#email-addresses)), `disabled_at` / `disabled_reason` / `disabled_by`, `last_login_at`, `temporary_password_expires_at` ([10 › Account states](10-auth.md#account-states-and-user-management)); `webauthn_user_id`, the account's passkey handle; `has_password` ([10 › Accounts without a password](10-auth.md#accounts-without-a-password)); `second_factor_after_oidc` ([10 › Sign-in with a provider](10-auth.md#sign-in-with-a-provider)). |
| `sessions` | `sessions` | Session tokens: `id` (token id), `hashed_token`, `user_id` (indexed), cached `user_role`, `expires_at`; `user_agent`, `ip` (the network only) and `last_used_at` for the user's session list; `password_change_required`; `second_factor_at` (when it last proved a second factor). |
| `api_keys` | `apiKeys` | API keys: like sessions plus `description`; `expires_at` nullable; `user_disabled`, a copy like `user_role`. |
| `password_resets` | `passwordResets` | `token` (SHA3-256 hash, primary key), `user_id` (indexed), `purpose` (`reset`, `setup`), `issued_by` (the admin behind a `setup` link, whose role it needs; no foreign key), `expires_at`. |
| `invitations` | `invitations` | Admin invitations ([10 › Invitations](10-auth.md#invitations)): `token_hash`, `email` (one open invitation per address), `role`, `invited_by`, `valid_for_ms`, `expires_at`, `emailed_at` (null while only the admin has the link), `accepted_at`, `accepted_user_id`. |
| `signup_links` | `signupLinks` | Mailed links to finish a sign-up ([10 › Registration](10-auth.md#registration)): `token_hash` (primary key), `email` (indexed; an address may have several), `expires_at`. |
| `signups` | `signups` | Finished sign-ups that wait for an admin: `username`, `display_name`, `email` (unique), `password_hash`, `created_at`, `expires_at`. |
| `email_verifications` | `emailVerifications` | Links that confirm an address ([10 › Email addresses](10-auth.md#email-addresses)): `token_hash` (primary key), `user_id`, `email`, `purpose` (`change`, `verify`), `expires_at`. |
| `totp_authenticators` | `totpAuthenticators` | A user's authenticator app ([10 › Two-factor authentication](10-auth.md#two-factor-authentication)): `user_id` (primary key), `secret` (encrypted), `confirmed_at` (null while being set up), `last_used_step`. |
| `passkeys` | `passkeys` | A user's passkeys ([10 › Passkeys](10-auth.md#passkeys)): `id` (the credential ID), `user_id`, `name`, `public_key`, `counter`, `transports`, `backed_up`, `last_used_at`. |
| `recovery_codes` | `recoveryCodes` | One-time codes: `user_id`, `code_hash` (SHA3-256), `used_at`. |
| `oidc_links` | `oidcLinks` | Accounts linked to a provider's identity ([10 › Sign-in with a provider](10-auth.md#sign-in-with-a-provider)): `user_id`, `issuer` and `subject` (from the ID token; unique together, one per account and issuer), `configured_issuer` (the provider's `issuer` setting at the last sign-in), `email`, `last_used_at`. |
| `audit_log` | `auditLog` | The security trail ([10 › Audit log](10-auth.md#audit-log)): actor, action, outcome, target, IP address, user agent, details; no foreign keys. |
| `user_preferences` | `userPreferences` | Per-user JSON values, unique on `(user_id, key)` — used by `UserPreferencesHandler`. |
| `scheduled_tasks` (+ `scheduled_tasks_paused_state`) | `scheduled_tasks`, `scheduled_tasks_paused_state` | `TaskScheduler` persistence. |
| `metadata` | `metadata` | Global schemaless JSON key/value — used by `RuntimeMetadata`. |

From [`src/db/schema.ts`](../templates/backend-service/src/db/schema.ts) (trimmed):

```ts
import { integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { UserAccountSettings } from "../api/utils/shared-models/accountData";
import { SQLUtils } from "./utils";

/**
 * @deprecated Use DB.Tables.users to access this table.
 */
export const users = sqliteTable("users", {
	id: SQLUtils.primaryKeyIntAutoIncrement("id"),

	username: text().notNull().unique(),
	display_name: text().notNull(),
	email: text().notNull().unique(),
	password_hash: text().notNull(),

	role: text({
		enum: UserAccountSettings.Roles,
	})
		.default("user")
		.notNull(),

	created_at: SQLUtils.getCreatedAtColumn(),
});

/**
 * @deprecated Use DB.Tables.apiKeys to access this table.
 */
export const apiKeys = sqliteTable("api_keys", {
	id: text().primaryKey(),
	hashed_token: text().notNull(),
	user_id: integer()
		.notNull()
		.references(() => users.id, { onDelete: "cascade" }),
	// cached for permission checks without joining users; updated when the user's role changes
	user_role: text({
		enum: UserAccountSettings.Roles,
	}).notNull(),
	description: text().notNull(),
	created_at: SQLUtils.getCreatedAtColumn(),
	expires_at: integer(),
});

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

		key: text().notNull(),
		data: text({ mode: "json" }).$type<Record<string, any> | Array<any>>().notNull(),
	},
	(table) => [uniqueIndex("user_preferences_user_id_key_unique").on(table.user_id, table.key)],
);

/**
 * @deprecated Use DB.Tables.metadata to access this table.
 */
export const metadata = sqliteTable("metadata", {
	key: text().primaryKey(),
	data: text({ mode: "json" }).$type<Record<string, any> | Array<any>>().notNull(),
});
```

- Timestamps are Unix-epoch **milliseconds** in `integer` columns (`created_at` defaulted by
  `SQLUtils.getCreatedAtColumn()`, `expires_at` set in code with `Date.now() + …`).
- User-owned rows reference `users.id` with `onDelete: "cascade"`, enforced because `DB.init`
  enables foreign keys (see below); the delete-account and delete-user routes still clean up
  explicitly.
- `sessions`, `api_keys` and `password_resets` have an index on `user_id`
  (`index("sessions_user_id_idx").on(table.user_id)` in the table's third argument): ending a
  user's sessions or keys and deleting their links don't scan the table.
- **Existing projects** from before `users.email_set_by_admin`, `password_resets.issued_by` and those
  indexes generate the migration for them (`bun run db:generate`). It gives every existing account
  `email_set_by_admin = false`; [10 › Sign-in with a provider](10-auth.md#sign-in-with-a-provider)
  says what that means for linking by email.
- The task tables follow the `TaskHandler` field names (`function`, `autoDelete`, `storeLogs`, a
  plain `created_at` integer) — leave them as they are.

Roles are a string enum co-located with the user policies in the shared-models file, not a
boolean `is_admin` column
([`src/api/utils/shared-models/accountData.ts`](../templates/backend-service/src/api/utils/shared-models/accountData.ts);
`server/lib/api/utils/shared-models/accountData.ts` in the full-stack template):

```ts
export namespace UserAccountSettings {
	export const Roles = ["admin", "user"] as const;
	export const Role = z.enum(Roles);
	export type Role = z.infer<typeof Role>;
}
```

Use the same enum in the schema, the route models (`UserAccountSettings.Role.optional()`), and the
auth code (`newRole: UserAccountSettings.Role`) so they can't drift.

Shared column helpers from [`shared/backend/src/db/utils.ts`](../shared/backend/src/db/utils.ts):

- `SQLUtils.getCreatedAtColumn(name = "created_at")` —
  `integer(name, { mode: "number" }).notNull().default(sql\`(unixepoch() * 1000)\`)`
- `SQLUtils.primaryKeyIntAutoIncrement(name = "id")` — `integer(name).primaryKey({ autoIncrement: true })`

> **`created_at` has second precision.** `unixepoch()` returns whole seconds, so the default looks
> like milliseconds but only changes once per second. Where ordering within a second matters
> (messages newer than a read marker, event streams), set `created_at: Date.now()` explicitly on
> insert. Adding `.$defaultFn(() => Date.now())` does not help: Drizzle uses the SQL default first.
> A new table that needs it everywhere can use
> `.default(sql\`(CAST(unixepoch('subsec') * 1000 AS INTEGER))\`)` (SQLite ≥ 3.42). Don't change the
> default of existing tables: SQLite cannot alter a column default, so drizzle-kit rebuilds the
> table.

## Foreign keys

SQLite ignores `FOREIGN KEY` clauses — and every `onDelete: "cascade"` / `"set null"` — unless
`PRAGMA foreign_keys = ON` is set **on each connection**; `bun:sqlite` leaves it off. `DB.init`
turns it on in `enableForeignKeys()` and runs `PRAGMA foreign_key_check`, logging a warning for
rows that already point at a missing parent (writes touching them fail until they are cleaned up).

The pragma must come **after** `migrate()`. Drizzle's migrator runs all pending migrations in one
transaction, and inside a transaction `PRAGMA foreign_keys` is a no-op. drizzle-kit rebuilds a table
(for most column changes) with `PRAGMA foreign_keys=OFF` → copy → `DROP TABLE` → rename; with
enforcement already on, that `DROP TABLE` cascade-deletes every child row — rebuilding `users`
would wipe all sessions, API keys and preferences.

**A foreign key added to an existing table loses its `onDelete` and `onUpdate`.** drizzle-kit
(0.31.11) writes `ALTER TABLE child ADD parent_id integer REFERENCES parent(id)` without the
`ON DELETE cascade` the schema asks for: deleting a parent then fails while it has children, instead
of deleting them. Its snapshot records the action anyway, so a later `db:generate` doesn't notice.
Add it to the generated SQL before committing (`… REFERENCES parent(id) ON DELETE cascade`); SQLite
takes it there, for a column that allows `NULL`. A new table carries both.

**A reference to `sessions.id` needs `onUpdate: "cascade"` next to its `onDelete`.** A password change
and the account's first second factor give the session a new id
([10 › Session rotation](10-auth.md#session-rotation)). Without it, a row that points at the session
makes both fail with a 500.

## SQLite settings

`DB.init` sets two more pragmas on the connection, before migrating:

- **`journal_mode = WAL`.** Reads go on while a write is in progress. SQLite keeps `db.sqlite-wal`
  and `db.sqlite-shm` next to the database; they are part of it. Keep them on the same volume and
  never delete them while the app runs.
- **`busy_timeout = 5000`.** A statement waits up to 5 s for a lock (held by a backup or a CLI)
  instead of failing with `SQLITE_BUSY`.

Back up with `VACUUM INTO` or the `sqlite3` `.backup` command; both give a consistent copy while
the app runs. Copying `db.sqlite` alone can miss committed data that is still in the `-wal` file.
See [Backups](#backups).

## Backups

The database is one file, but while the app runs only SQLite knows a consistent state of it: part of
it may still be in the `-wal` file. `VACUUM INTO` writes a consistent, compacted copy as one plain
file, while the app keeps running
([17 #55](17-decisions.md#55-backups-are-a-recipe-for-now)). The templates ship no backup job; this
is the recipe, until a module follows.

**A nightly copy**, as a cron job ([`src/utils/cron.ts`](../templates/backend-service/src/utils/cron.ts)):

```ts
// src/utils/backup.ts
import { chmod, mkdir, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { DB } from "../db";
import { Logger } from "./logger";

// A volume of its own in production, not the database's.
const BACKUP_DIR = "./data/backups";
// Nightly copies to keep.
const KEEP = 14;

export async function backupDatabase() {
	await mkdir(BACKUP_DIR, { recursive: true });
	// A new name each time: VACUUM INTO refuses to overwrite a file.
	const name = `db-${new Date().toISOString().replace(/[:.]/g, "-")}.sqlite`;
	const file = path.join(BACKUP_DIR, name);
	DB.instance().$client.run("VACUUM INTO ?", [file]);
	// It holds password hashes and the audit log: only the app's user may read it.
	await chmod(file, 0o600);

	// ISO timestamps sort by time.
	const copies = (await readdir(BACKUP_DIR)).filter((entry) => /^db-.+\.sqlite$/.test(entry)).sort();
	for (const old of copies.slice(0, -KEEP)) await rm(path.join(BACKUP_DIR, old));
	Logger.info(`Database backed up to ${file}`);
}

// In CronJobHandler.init: every night at 03:00, before the housekeeping.
new CronJob("0 3 * * *", backupDatabase);
```

- **It blocks the database while it runs**: `bun:sqlite` is synchronous, so requests wait. That's
  seconds for most apps, at night. For a large database, run it in a `Worker` with a connection of
  its own, or with `sqlite3 db.sqlite ".backup …"` from outside the app.
- **Get copies off the server, encrypted.** A copy on the same disk survives a bad migration, not a
  lost server. Copy the directory elsewhere with an encrypting backup tool, e.g. the Vault tool's
  approach ([11](11-cli-and-infra.md#infrastructure--backup-tools)).
- **Keep the secrets with them, apart.** The database alone can't decrypt the authenticator-app
  secrets: they need `AUTH_SECRET_KEY` ([10](10-auth.md#two-factor-authentication)). Store the env
  settings in the password manager, not next to the copies.

**Restoring:**

1. Stop the app.
2. Move `db.sqlite` aside, with its `db.sqlite-wal` and `db.sqlite-shm`.
3. Put the copy at `DB_PATH` and check it: `sqlite3 db.sqlite "PRAGMA integrity_check"` says `ok`.
4. Start the app; its migrations bring an older copy up to the current schema.
5. Sessions and API keys are back as they were then, including ones revoked since. When in doubt,
   sign everyone out (`DELETE FROM sessions`) and look through the API keys.

Restore a copy now and then on another machine: a backup nobody has restored is a hope.

## Relations

The templates define no `relations()` — they query with explicit `where` clauses and don't pass a
schema to `drizzle(path)`. If a project wants Drizzle's relational query API
(`DB.instance().query.*`), define the relations in `schema.ts` next to the tables and pass the
schema module to `drizzle(path, { schema: TableSchema })`:

```ts
import { relations } from "drizzle-orm";

export const usersRelations = relations(users, ({ many }) => ({
	sessions: many(sessions),
	apiKeys: many(apiKeys),
}));
```

## Migrations

Migrations live in **`drizzle/migrations/`** and are committed. (In this style-guide repo the
templates' `drizzle/migrations/` are gitignored; real projects commit them.) The drizzle-kit config
is [`drizzle/configs/drizzle.config.ts`](../templates/backend-service/drizzle/configs/drizzle.config.ts):

```ts
import { defineConfig } from "drizzle-kit";

export default defineConfig({
	out: "./drizzle/migrations",
	schema: "./src/db/schema.ts", // "./server/lib/db/schema.ts" in the full-stack template
	dialect: "sqlite",
	dbCredentials: {
		//@ts-ignore
		url: process.env.APPPREFIX_DB_PATH || "./data/db.sqlite",
	},
	verbose: true,
	strict: true,
});
```

Scripts (backend-service and fullstack-nuxt-app) — there is **no `db:push`**:

```json
{
	"db:generate": "bun scripts/db-utils && bunx --bun drizzle-kit generate --config=drizzle/configs/drizzle.config.ts",
	"db:migrate": "bun scripts/db-utils && bunx --bun drizzle-kit migrate --config=drizzle/configs/drizzle.config.ts"
}
```

`scripts/db-utils.ts` only makes sure `./data/` exists before drizzle-kit touches the DB.

Workflow: change `schema.ts` → `bun run db:generate` → commit the new files in
`drizzle/migrations/`. At startup, `DB.init` applies pending migrations from
`APPPREFIX_DB_MIGRATION_DIR` (default `./drizzle/migrations`) when `APPPREFIX_DB_AUTO_MIGRATE` is
true (the default); otherwise run `bun run db:migrate`. The folder is resolved as:

- **embedded assets** in a compiled binary — `bun build --compile --asset ./drizzle/migrations`
  embeds the files as `migrations/…` next to the entry (`/$bunfs/root/migrations` on Linux), and
  `DB.init` switches to that folder when `Bun.isStandaloneExecutable` is true, so the single
  binary migrates on its own (see [11 — CLI & infra](11-cli-and-infra.md));
- `APPPREFIX_DB_MIGRATION_DIR` otherwise (dev, tests, the full-stack Docker image): a relative
  path resolves against the working directory. The Docker images additionally `COPY` the
  migrations next to the app and set the variable to that absolute path — a fallback for
  non-embedded runs (see [14 — Deployment](14-deployment.md)).

### Hand-written and data migrations

Schema changes always go through `db:generate`. Two escape hatches exist for cases drizzle-kit
can't express:

- **Custom data migrations** — plain SQL generated with
  `drizzle-kit generate --custom --name=backfill_foo` into the same `drizzle/migrations/`.
  They must be **idempotent** (guard with `WHERE NOT EXISTS` etc.) because they can re-run against
  an already-migrated DB.
- **Hand-written schema repairs** — when a generated migration would destroy data (e.g. changing
  a column type), write the migration SQL by hand, keep the `meta/` journal in sync, and lead the
  file with a comment block explaining what it does and why it isn't generated.

### Multi-dialect extension

The default is SQLite only. A project that needs PostgreSQL or MySQL keeps the same
`drizzle/migrations/` tree but namespaces it per dialect — a factory
(`drizzle/utils.ts` → `createDrizzleConfig(dialect)`) pointed at
`drizzle/configs/drizzle.<dialect>.config.ts`, per-dialect schema files
(`src/db/schema/<dialect>.ts`, mirrored across dialects) and
`drizzle/migrations/<dialect>/`, plus `db:<dialect>:generate` / `db:<dialect>:migrate` script
aliases (e.g. `db:sqlite:generate`). `DB_MIGRATION_DIR` then points at the dialect subfolder. The
runtime driver stays `bun-sqlite` until the project actually switches dialects.

## Initial admin user

On first boot (empty `users` table), `DB.init` seeds an `admin` user with a random, unusable
password and a one-time password-reset link. From `src/db/index.ts`:

```ts
private static async createInitialAdminUserIfNeeded(configBaseDir: string) {
	const anyUser = this.db.select({ id: DB.Tables.users.id }).from(DB.Tables.users).limit(1).get();
	if (anyUser) return;

	const username = "admin";
	const passwordResetToken = LCrypt.randomBytes(64).toString("hex");
	// Hashed before the transaction, which must not await (see `DB.transaction`).
	const unusablePasswordHash = await Bun.password.hash(LCrypt.randomBytes(32).toString("hex"));

	try {
		DB.transaction((tx) => {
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
			tx.insert(DB.Tables.passwordResets)
				.values({
					token: LCrypt.sha256(passwordResetToken).toHex(),
					user_id: admin_user_id,
					purpose: "setup",
					expires_at: Date.now() + 7 * 24 * 60 * 60 * 1000, // 7 Days
				})
				.run();
		});
	} catch (error) {
		Logger.critical("Failed to create initial admin user:", error);
		throw error;
	}

	const APP_URL = ConfigHandler.getConfig()?.APP_URL || "https://<app-url>";

	await Bun.write(
		`${configBaseDir}/initial_admin_password_reset_token.txt`,
		`${APP_URL}/auth/reset-password#token=${passwordResetToken}`,
		{
			mode: 0o600,
			createPath: true,
		},
	);

	// … Logger.info(...) with the username, the reset URL, and the file path
}
```

Notes:

- The admin has no password of its own (`has_password: false`) until the link is used
  ([10 › Accounts without a password](10-auth.md#accounts-without-a-password)); its address is a
  placeholder that counts as neither verified nor entered by an admin, so no provider links to it
  by email.
- The reset token is stored as its **SHA3-256** hash (`LCrypt.sha256(...).toHex()` — the same
  function as `hashResetToken` in the reset-password route), so the normal
  `/auth/reset-password#token=…` page consumes it
  ([10 › Links with a token](10-auth.md#links-with-a-token)). It is valid for 7 days (reset links
  from the request endpoint: 1 hour).
- Its `purpose` is `setup`. A reset request only replaces the user's `reset` links, so nobody can
  invalidate this one by requesting a reset for the guessable `admin@…` address
  ([10 › Password reset](10-auth.md#password-reset)).
- The plaintext token appears only in the written file (mode `0600`) and the log — never in the DB.
  The file contains the full reset **URL**: `<CONFIG_BASE_DIR>/initial_admin_password_reset_token.txt`.
- Passwords are hashed with `Bun.password.hash` (Bun's default, argon2id). See
  [10 — Authentication](10-auth.md) for which secrets use which hash.

## Query style

Use Drizzle's query builder against `DB.Tables`. Avoid raw SQL except for performance-critical
paths or SQLite-specific features.

```ts
const user = DB.instance()
	.select()
	.from(DB.Tables.users)
	.where(eq(DB.Tables.users.id, authContext.user_id))
	.get();

const apiKeys = DB.instance()
	.select()
	.from(DB.Tables.apiKeys)
	.where(eq(DB.Tables.apiKeys.user_id, authContext.user_id))
	.all();
```

Inserts and updates build the object with the schema shape; `.returning().get()` gives back the row:

```ts
const passwordHash = await Bun.password.hash(password);

const createdUser = DB.instance()
	.insert(DB.Tables.users)
	.values({
		...userData,
		password_hash: passwordHash,
	})
	.returning()
	.get();

DB.instance().update(DB.Tables.users).set(updates).where(eq(DB.Tables.users.id, user.id)).run();
```

- bun:sqlite is synchronous: `.get()`, `.all()` and `.run()` return the result directly. Use them,
  and inside `DB.transaction` you must: `await` on a bare query builder (`await tx.update(…)`
  without `.run()`) runs the statement in a later microtask, after the transaction has committed.
- Optional filters: build a predicate and use `.$dynamic()` (see `GET /v1/admin/users`).
- Search in text: `` sql`instr(lower(${column}), ${needle}) > 0` `` with a lower-cased needle (see
  `GET /v1/admin/users`). With `LIKE`, a `%` or `_` in the user's input acts as a wildcard.
- Upserts: `.onConflictDoUpdate({ target: [...], set: {...} })` (see `UserPreferencesHandler.set`).

## Emails

Emails are stored lower-cased and compared case-insensitively:

- Handlers lower-case an email before writing it, and look one up with
  `` eq(sql`lower(${DB.Tables.users.email})`, email.toLowerCase()) ``.
- `users` has a unique index on `lower(email)` (`users_email_lower_unique`), which also keeps out
  case-only duplicates that other code writes.

**Existing projects:** the generated migration only adds the index, and it fails while two accounts
differ only in case. Find them first:

```sql
SELECT lower(email), group_concat(id) FROM users GROUP BY lower(email) HAVING count(*) > 1;
```

Resolve those accounts. Then add a custom migration that lower-cases the stored emails before the
index is created (`bunx --bun drizzle-kit generate --custom --name=lowercase_emails
--config=drizzle/configs/drizzle.config.ts`, containing `UPDATE users SET email = lower(email);`),
and only then run `bun run db:generate` for the index. See
[Hand-written and data migrations](#hand-written-and-data-migrations).

## Zod schemas from tables

Use `createSelectSchema` / `createInsertSchema` / `createUpdateSchema` from `drizzle-zod`, deriving
from `DB.Tables`. An admin's view of a whole row `.omit`s its secrets; any other response `.pick`s its
fields. Request bodies that write a table list the fields a caller may set with `.pick`, never
`.omit`: with `.omit`, a column added later becomes writable by whoever sends the request. From
`routes/account/model.ts` (trimmed):

```ts
export namespace AccountModel.GetInfo {
	// An allow-list: admin-only columns (`disabled_*`, `temporary_password_expires_at`) stay out.
	export const Response = createSelectSchema(DB.Tables.users)
		.pick({
			id: true,
			username: true,
			display_name: true,
			// …
		})
		.extend({
			// Optional, so parsing a plain user row with this schema keeps working.
			onboarding_completed: z.boolean().optional().describe("…"),
		});
	export type Response = z.infer<typeof Response>;
}

export namespace AccountModel.UpdateInfo {
	// An allow-list: a column added to `users` later must not become editable by its user.
	export const Body = createUpdateSchema(DB.Tables.users, {
		username: UserDataPolicies.Username,
		display_name: z.string().trim().min(1).max(64),
		email: z.email("Invalid email").max(254),
	})
		.pick({
			username: true,
			display_name: true,
			email: true,
		})
		.partial();
	// the template additionally .refine()s "at least one field" and adds an optional current_password
	export type Body = z.infer<typeof Body>;
}
```

See [05 — API contract](05-api-contract.md#route-models) for the model conventions.

## Transaction boundaries

Run writes that must succeed together in **`DB.transaction(fn)`**. The callback must be
**synchronous**: bun:sqlite commits as soon as it returns, so with an `async` callback every
statement after the first `await` runs outside the transaction, and an error no longer rolls it
back. `DB.transaction` makes an `async` callback a type error; at runtime it rolls back and throws.

- Do slow work before the transaction (hashing a password, calling a service), and re-check inside
  it what that work relied on: a reset token may have been used while the hash ran.
- That includes the request's own session or API key, checked when the request started. A slow
  step (a password hash, a WebAuthn check, a body that arrives slowly) gives a sign-out, an admin
  or another request time to end it. Writes after such a step call
  `AuthHandler.isStillActive(authContext, tx)` first in their transaction and answer 401
  `"Invalid or expired token"` (`sessionEnded(c)`) when it is gone: API-key creation,
  `PUT /v1/account` and `PUT /v1/account/password` (which also compare the username and address, or
  the password hash, again: 409 when they changed meanwhile), account deletion, and the
  second-factor, passkey and provider routes. Every admin write starts with
  `ActingAdmin.refuseRevoked(c, tx)`, which also checks that the session or key still carries the
  admin role (403). The tests make the slow step happen on purpose (`requestWithSlowBody`,
  `whileHashing`; [12](12-testing.md#backend-route-tests)).
- Inside, execute statements with `.run()`, `.get()` and `.all()`, never `await tx.…`.
- Put a check and the write that depends on it (a conflict check, the last-admin guard) in the same
  callback. Nothing else runs in the process while a synchronous transaction does.
- Pass `tx` to helpers. The template's helpers (`AuthHandler`, `SessionHandler`, `APIKeyHandler`,
  `UserPreferencesHandler.deleteAllForUser`, …) take an optional trailing
  `tx: DrizzleDB = DB.instance()` and run their statements synchronously; awaiting them still works.
- Return what the response needs from the callback and build the response outside it.
- Side effects that must not happen for an undone change, such as sending an email or the audit
  log's log line, go in `DB.afterCommit(fn)`. It runs once the outermost transaction has
  committed, never after a rollback, and right away outside a transaction; an error in `fn` is
  logged and the change stays committed.

From the reset-password route (trimmed):

```ts
// Hashed before the transaction, which must not await.
const newPasswordHash = await Bun.password.hash(resetData.new_password);

const passwordReset = DB.transaction((tx) => {
	const resetToken = findUsableResetToken(hashedResetToken, tx);
	if (!resetToken) return false; // used or expired while the hash ran

	tx.update(DB.Tables.users)
		.set({ password_hash: newPasswordHash, has_password: true })
		.where(eq(DB.Tables.users.id, resetToken.user_id))
		.run();

	AuthHandler.invalidateAllAuthContextsForUser(resetToken.user_id, tx);

	tx.delete(DB.Tables.passwordResets)
		.where(eq(DB.Tables.passwordResets.user_id, resetToken.user_id))
		.run();

	return true;
});
```

Write your own helpers the same way:

```ts
static deleteAllForUser(userID: number, tx: DrizzleDB = DB.instance()) {
	tx.delete(DB.Tables.userPreferences).where(eq(DB.Tables.userPreferences.user_id, userID)).run();
}
```

`DB.instance().transaction(async (tx) => …)`, which the templates used before, is **not** atomic.
Move such code to `DB.transaction` with a synchronous callback
([17 #33](17-decisions.md#33-transactions-are-synchronous)).

## Testing

The test preload creates a temp directory (`tmp-data-*` in the project root), points the config at
it, and runs `DB.init(<tmp>/db.sqlite, true, <tmp>, "./drizzle/migrations")` — the real migrations
and the initial-admin seed run against a fresh file for every test run; `afterAll` closes the DB
and deletes the directory. Seed rows with `seedUser(...)` / `seedSession(...)`.
See [12 — Testing](12-testing.md).

## Checklist

- [ ] `DB` is a static class with `init(path, autoMigrate, configBaseDir, migrationsFolder)` /
  `instance()` / `close()`; `tx` parameters typed `DrizzleDB`.
- [ ] Writes that must succeed together run in `DB.transaction(fn)` with a **synchronous** callback:
  slow work before it, `.run()`/`.get()`/`.all()` inside, and what the slow work relied on (the
  request's session or key: `AuthHandler.isStillActive`) checked again first.
- [ ] Tables exported under `DB.Tables`; row types under `DB.Models`; raw consts `@deprecated`.
- [ ] Standard tables: `users`, `sessions`, `api_keys`, `password_resets`, `audit_log`, `user_preferences`,
  `metadata` (+ `scheduled_tasks*` when using `TaskScheduler`).
- [ ] Roles via `UserAccountSettings.Roles` (`["admin", "user"]`) / `Role`, not a boolean `is_admin`.
- [ ] Column helpers `SQLUtils.getCreatedAtColumn()` / `primaryKeyIntAutoIncrement()`; timestamps in
  epoch milliseconds.
- [ ] `createInitialAdminUserIfNeeded` seeds the first admin (in a transaction, link purpose
  `setup`) and writes the reset URL file.
- [ ] `drizzle-zod` derives API schemas from `DB.Tables`: responses omit `password_hash` /
  `hashed_token`, request bodies `.pick` the fields a caller may set.
- [ ] Emails stored lower-cased, with a unique index on `lower(email)`.
- [ ] Migrations committed in `drizzle/migrations/`; `db:generate` / `db:migrate` use
  `--config=drizzle/configs/drizzle.config.ts`; compiled binaries embed them with `--asset`, the
  Docker images copy them as a fallback.
- [ ] `APPPREFIX_DB_AUTO_MIGRATE` + `APPPREFIX_DB_MIGRATION_DIR` control migration at startup;
  Docker images set the migration dir to the absolute in-image path.
- [ ] `PRAGMA foreign_keys = ON` is set in `DB.init` **after** `migrate()`, followed by
  `PRAGMA foreign_key_check`.
- [ ] `journal_mode = WAL` and `busy_timeout = 5000` set in `DB.init`; backups with `VACUUM INTO`
  or `.backup`, never a copy of the file.
- [ ] Backups run on a schedule, leave the server encrypted, and a restore has been tried; the env
  secrets (`AUTH_SECRET_KEY`) are kept apart from them.
- [ ] Multi-dialect projects keep dialect files isolated; the Bun + D1 `Runtime` is opt-in.
