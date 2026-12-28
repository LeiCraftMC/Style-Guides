# 09 — Configuration and logging

## Environment variables

Every service reads its config from environment variables at startup. Bun auto-loads `.env` in
development, so services do not need a `dotenv` call. In production, set env vars in the container
or systemd unit.

Variable names are `<PREFIX>_<KEY>`. The prefix is `AppConstants.APP_ENV_PREFIX` in
[`src/utils/constants.ts`](../shared/backend/src/utils/constants.ts) — the templates ship the
placeholder `APPPREFIX`; replace it with a short project prefix. There is no org-wide prefix:

- `DLA_` — Delivr API
- `NOWIP_` — NowIP
- `MINDCODE_` — MindCode
- `LCMC_VAULT_BACKUP_` — Vault backup tool
- `LCCFWSP_` — firewall service panel

The backend-service template's keys (the schema in `src/utils/config.ts` is the source of truth):

| Key (`APPPREFIX_…`) | Type | Default | Notes |
| --- | --- | --- | --- |
| `LOG_LEVEL` | enum | `info` | `debug` / `info` / `warn` / `error` / `critical` |
| `API_HOST` | string | `::` | backend-service only |
| `API_PORT` | number | `12500` | backend-service only |
| `API_DISABLE_DOCS` | boolean | `false` | disables `/docs/v1` + `/docs/v1/openapi` |
| `API_TRUST_PROXY` | boolean | `false` | client IP from the last `X-Forwarded-For` entry; only behind a proxy that appends it ([10](10-auth.md#client-address)) |
| `DB_PATH` | string | `./data/db.sqlite` | |
| `DB_AUTO_MIGRATE` | boolean | `true` | run migrations in `DB.init` |
| `DB_MIGRATION_DIR` | string | `./drizzle/migrations` | where `DB.init` reads them; the Docker images set the absolute in-image path |
| `LOG_DIR` | string | `./data/logs` | task log files go to `<LOG_DIR>/tasks/` |
| `CONFIG_BASE_DIR` | string | `./config` | writable dir for runtime artifacts (initial-admin reset URL) |
| `APP_URL` | string | — (**required**) | frontend URL: CORS origin, the links in mails, the callback URLs of sign-in providers |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USERNAME`, `SMTP_PASSWORD`, `SMTP_FROM`, `SMTP_SECURE` | string / number / boolean | optional | email is disabled while `SMTP_HOST` is unset |
| `AUTH_LOCAL_LOGIN` | boolean | `true` | password sign-in, and with it sign-ups, invitations and password links; `false` leaves passkeys and providers, and setting it back is the way in when a provider fails ([10](10-auth.md#turning-password-sign-in-off)) |
| `AUTH_REGISTRATION` | `closed` / `approval` / `open` | `closed` | who creates accounts; both sign-up modes need email, without it the mode is `closed` ([10](10-auth.md#registration)) |
| `AUTH_REGISTRATION_EMAIL_DOMAINS` | string[] (comma-separated) | optional | only these domains may sign up |
| `AUTH_REGISTRATION_ALTCHA` | boolean | `false` | a proof-of-work bot check (ALTCHA) on sign-ups ([10](10-auth.md#registration)) |
| `AUTH_SECRET_KEY` | string (≥ 32 characters) | optional | encrypts TOTP secrets; TOTP is off without it, and changing or losing it turns off everyone's TOTP ([10](10-auth.md#two-factor-authentication)) |
| `AUTH_REQUIRE_2FA` | `none` / `admins` / `all` | `none` | who must use a second factor |
| `AUTH_PASSKEY_RP_ID` | string | optional | the domain passkeys belong to; unset: `APP_URL`'s host. Changing it makes every passkey stop working ([10](10-auth.md#passkeys)) |
| `AUTH_OIDC_ISSUER`, `AUTH_OIDC_CLIENT_ID`, `AUTH_OIDC_CLIENT_SECRET` | string | optional | one OpenID Connect provider; `CLIENT_ID` is needed with `ISSUER` ([10](10-auth.md#sign-in-with-a-provider)) |
| `AUTH_OIDC_ID`, `AUTH_OIDC_NAME` | string | `oidc`, `Single Sign-On` | its id, in the callback URL `<APP_URL>/oidc/callback/<id>`, and the name on its button |
| `AUTH_OIDC_SCOPES` | string (space- or comma-separated) | `openid profile email` | `openid` is always asked for |
| `AUTH_OIDC_CREATE_USERS`, `AUTH_OIDC_LINK_BY_EMAIL`, `AUTH_OIDC_SYNC_PROFILE` | boolean | `false` | create accounts; link an account by an email address both sides verified (or an admin entered on the account's side); keep the display name and email in step |
| `AUTH_OIDC_SYNC_USERNAME` | boolean | `false` | with `AUTH_OIDC_SYNC_PROFILE`, keep the username in step too; set without it, the server doesn't start |
| `AUTH_OIDC_EMAIL_DOMAINS` | string[] (comma-separated) | optional | create accounts only for verified addresses at these domains |
| `AUTH_OIDC_ROLE_ATTRIBUTE_PATH` | string (JMESPath) | optional | the role from the claims, like Grafana's `role_attribute_path` |
| `AUTH_OIDC_ROLE_ATTRIBUTE_STRICT`, `AUTH_OIDC_SKIP_ROLE_SYNC` | boolean | `false` | refuse a sign-in that gets no role; give only new accounts their role |
| `AUTH_OIDC_PROVIDERS_FILE` | string (path) | optional | more providers: a JSON array with the same settings |
| `AUTH_OIDC_REQUIRE_LOCAL_2FA` | boolean | `false` | ask every account with a second factor for it after a provider's sign-in |
| `AUDIT_LOG_RETENTION_DAYS` | number | `365` | days to keep audit log entries; `0` keeps them forever ([10](10-auth.md#audit-log)) |
| `AUDIT_LOG_IP_RETENTION_DAYS` | number | `30` | days to keep their IP addresses and user agents; `0` keeps them forever |

The full-stack template has the same keys **without `API_HOST` / `API_PORT`** (Nitro listens on
`NITRO_PORT`). Its browser-facing `runtimeConfig.public.appUrl` is driven by the same
`APPPREFIX_APP_URL`: the Nitro banner in `nuxt.config.ts` copies it to `NUXT_PUBLIC_APP_URL` at
server start. The standalone `nuxt-app` has no `ConfigHandler`; it reads
`APPPREFIX_API_URL` / `APPPREFIX_APP_URL` the same way (the banner maps them to the
`NUXT_PUBLIC_*` names that override Nuxt's `runtimeConfig`). `APPPREFIX_API_URL` is the full API
base URL including the version prefix (default `http://localhost:12500/v1`) — the API client uses
it verbatim.

The first part of the backend template's
[`example.env`](../templates/backend-service/example.env); the audit log and sign-in settings follow:

```
APPPREFIX_LOG_LEVEL=info

APPPREFIX_API_HOST=::
APPPREFIX_API_PORT=12500
# Booleans: exactly "true" or "false" (case-sensitive); anything else — including an empty value — fails at startup.
# An unset variable falls back to the schema default; so does an empty one, except for booleans and enums.
APPPREFIX_API_DISABLE_DOCS=false
APPPREFIX_API_TRUST_PROXY=false

APPPREFIX_DB_PATH=./data/db.sqlite
APPPREFIX_DB_AUTO_MIGRATE=true
APPPREFIX_DB_MIGRATION_DIR=./drizzle/migrations

APPPREFIX_LOG_DIR=./data/logs
APPPREFIX_CONFIG_BASE_DIR=./config

APPPREFIX_APP_URL=http://localhost:12510

APPPREFIX_SMTP_HOST=mail.example.com
APPPREFIX_SMTP_PORT=465
APPPREFIX_SMTP_USERNAME=user
APPPREFIX_SMTP_PASSWORD=
APPPREFIX_SMTP_FROM='"App" <system@app.example.com>'
APPPREFIX_SMTP_SECURE=true
```

Always provide an `example.env` with every variable documented. The real `.env` is gitignored.

## `ConfigSchema` and the `CS` builder

[`shared/backend/src/utils/config.ts`](../shared/backend/src/utils/config.ts) declares, coerces,
and validates the env vars with Zod. Each key is built with `CS` and then marked `.default(value)`,
`.optional()`, or neither (= required). From the template (trimmed):

```ts
export class ConfigHandler {
	// Public so ENVConfigLike / ParsedConfig can derive from it without @ts-ignore.
	// Treat it as read-only.
	static schema = new ConfigSchema({
		LOG_LEVEL: CS.enum(["debug", "info", "warn", "error", "critical"]).default("info"),

		API_HOST: CS.string().default("::"),
		API_PORT: CS.number().default(12500),
		API_DISABLE_DOCS: CS.boolean().default(false),

		DB_PATH: CS.string().default("./data/db.sqlite"),
		DB_AUTO_MIGRATE: CS.boolean().default(true),

		LOG_DIR: CS.string().default("./data/logs"),
		CONFIG_BASE_DIR: CS.string().default("./config"),

		APP_URL: CS.string(),

		SMTP_HOST: CS.string().optional(),
		SMTP_PORT: CS.number().optional(),
		SMTP_USERNAME: CS.string().optional(),
		SMTP_PASSWORD: CS.string().optional(),
		SMTP_FROM: CS.string().optional(),
		SMTP_SECURE: CS.boolean().optional(),
	});

	private static config: ParsedConfig | null = null;

	/** You have to call {@link ConfigHandler.loadConfig} before trying to access the config. */
	static getConfig() {
		return this.config;
	}

	static async loadConfig() {
		if (this.config) return this.config;
		this.config = this.schema.parse();
		return this.config;
	}
}
```

Builders:

| Builder | Zod | Parses |
| --- | --- | --- |
| `CS.string()` | `z.string()` | the raw value |
| `CS.secret(minLength?)` | `z.string().min(…)` | a key or password of at least `minLength` (32) characters |
| `CS.number()` | `z.coerce.number()` | `"12500"` → `12500` |
| `CS.boolean()` | `z.union([z.boolean(), …])` | see the boolean rule below |
| `CS.enum([...])` | `z.enum([...])` | one of the listed values, **case-sensitive** (`INFO` fails) |
| `CS.array()` | string → `string[]` | comma-separated, trimmed, empty entries dropped |

Rules:

- The env name is `APPPREFIX_` + the key (`LOG_LEVEL` → `APPPREFIX_LOG_LEVEL`).
- A missing required or invalid value logs `Failed to read the environment variable <KEY>: <reason>`
  and exits with code 1.
- **Defaults live in the schema.** Don't re-default in `Main` or the Nitro plugin; pass `config.*`
  through.
- **Booleans are exactly `true` or `false` — nothing else.** `CS.boolean()` accepts a real boolean
  or the case-sensitive strings `"true"`/`"false"`; anything else — **including an empty value
  (`KEY=`)** — fails validation with `Expected a boolean value ('true' or 'false')` and exits
  with code 1: a misconfigured boolean fails fast instead of silently meaning something else. An
  unset variable takes the schema default (see
  [17 — Decisions](17-decisions.md#20-config-booleans-exactly-true-or-false)):

  ```
  APPPREFIX_API_DISABLE_DOCS=false   # false → docs enabled
  APPPREFIX_API_DISABLE_DOCS=true    # true  → docs disabled
  APPPREFIX_API_DISABLE_DOCS=        # FAILS at startup — set true/false or remove the line
  # (variable absent)                 # default false → docs enabled

  APPPREFIX_DB_AUTO_MIGRATE=false    # false → no migrations at startup
  # (variable absent)                 # default true → migrations run
  ```

- An **empty** value (`KEY=`) counts as unset for strings, numbers and lists: the default applies,
  an optional setting stays `undefined`, a required one fails. Otherwise `z.coerce.number()` would
  turn it into `0` and a string setting into `""`, silently skipping the default. For a boolean or
  an enum an empty value fails validation instead, as above: there it is a misconfiguration, not an
  absent setting. `CS.ConfigItem.parse` applies the rule (`emptyIsUnset`). Leave variables you
  don't need out entirely.
- `ConfigHandler.loadConfig()` returns the parsed config — use that value at startup.
  `ConfigHandler.getConfig()` returns `ParsedConfig | null` (null before `loadConfig()`), so later
  callers use `ConfigHandler.getConfig()?.APP_URL` or assert it where startup guarantees it.
- Types: `ParsedConfig` is keyed by the short names (`config.APP_URL`); `ENVConfigLike` is keyed by
  the env names (`APPPREFIX_APP_URL`) — the test preload uses it to type its env block
  (`satisfies ENVConfigLike`).

## Logging

Backend and web services use [`shared/backend/src/utils/logger.ts`](../shared/backend/src/utils/logger.ts).
CLI tools use [`shared/cli/src/utils/logger.ts`](../shared/cli/src/utils/logger.ts), which adds a
`logHistory` buffer (`Logger.getLogHistory()`) for crash dumps.

Set the log level once at startup, right after loading config:

```ts
const config = await ConfigHandler.loadConfig();

Logger.setLogLevel(config.LOG_LEVEL ?? "info");
```

Methods: `Logger.debug`, `Logger.log` / `Logger.info` (both `INFO`), `Logger.warn`, `Logger.error`,
`Logger.critical`; `setLogLevel(level)` / `getLogLevel()`. Output goes to the console with an ISO
timestamp and the level:

```
[2026-08-20T12:34:56.789Z] [INFO] <ProjectName> API listening on http://[::]:12500
```

Levels: `debug < info < warn < error < critical`. Background tasks additionally write a per-task
file, `<LOG_DIR>/tasks/task-<id>.log`, through the `TaskScheduler`'s persistent logger.

### When to use each level

- `debug` — request details, query traces, verbose internals.
- `info` — startup, shutdown, major lifecycle events.
- `warn` — recoverable issues (rate-limit hit, SMTP not configured, deprecated API used).
- `error` — handled failures that need attention.
- `critical` — unrecoverable, page-now kind of failures (uncaught exceptions, failed shutdown).

Never use raw `console.log` in production code. Tests may use `console.log` for quick debugging, but
remove it before committing.

## CLI env loading

CLI tools that accept an explicit env-file option load it with `dotenv` in non-overwriting mode, so
the file does not stomp already-set environment variables (the CLI template ships neither an
env-file option nor `dotenv` — add both when you need them):

```ts
import { config as dotenvConfig } from "dotenv";

// envFile: the path from your command's parsed options
dotenvConfig({ path: envFile, override: false });
```

Web services do not do this; rely on Bun's built-in `.env` loading.

## Secrets

- Database paths, tokens, passwords, SMTP credentials, API keys: env vars only.
- Never commit secrets, even in examples.
- Rotate tokens by env var redeploy, not by code change.

## Checklist

- [ ] Env names are `<PREFIX>_<KEY>` with the project prefix in `AppConstants.APP_ENV_PREFIX`.
- [ ] `example.env` documents every variable; `.env` is gitignored.
- [ ] Every key is declared with `CS.*` in the `ConfigHandler.schema`; defaults live there.
- [ ] Booleans set to exactly `true` or `false` (case-sensitive); empty or unknown values fail at
  startup; enums matched case-sensitively.
- [ ] `CS.ConfigItem.parse` treats an empty string, number or list value as unset (core file from
  `shared/`).
- [ ] `ConfigHandler.loadConfig()` runs before any other service init; `getConfig()` treated as
  nullable.
- [ ] Log level set from `APPPREFIX_LOG_LEVEL` at startup.
- [ ] Backend uses `shared/backend/src/utils/logger.ts`; CLI uses `shared/cli/src/utils/logger.ts`.
- [ ] No raw `console.log` in production code.
- [ ] CLI env-file load uses non-overwriting `dotenv`.
