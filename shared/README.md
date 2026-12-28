# shared/ — the core files every LeiCraftMC project copies

This directory holds **verbatim copies of the core files from [`templates/`](../templates/)** — the
utilities and config that almost every project needs, so you can pull them into an existing repo
without scaffolding a whole template. The templates are the source of truth; `shared/` mirrors them.
`bun run test` at the repo root fails when a copy here no longer matches its template
([`tests/mirrors.test.ts`](../tests/mirrors.test.ts); `config/` isn't compared: it holds a flat
variant per template).

> **These are snippets, not a published package.** See [Packages](#packages) below.

## Layout: mirrored paths

Each area mirrors the folder layout of the template it comes from, so **the path inside `shared/`
is the path in your project**: copy `shared/backend/src/utils/config.ts` to `src/utils/config.ts`,
`shared/frontend/app/composables/useAPI.ts` to `app/composables/useAPI.ts`, and so on. Relative
imports between the copied files keep working.

```
shared/
├── backend/    # from templates/backend-service   (src/…, tests/helpers/…) — full-stack: see below
├── cli/        # from templates/cli-tool          (src/…, scripts/…)
├── frontend/   # from templates/nuxt-app          (app/…, scripts/…) + fullstack variants
├── config/     # CI, Claude Code, Biome, Renovate, gitignore, bunfig — flat, copy to the named location
└── tsconfig/   # tsconfig.base.json + typecheck configs
```

**Full-stack Nuxt projects** keep the backend in `server/lib/` instead of `src/`: copy
`shared/backend/src/**` to `server/lib/**` (same relative layout, so imports between the copied
files keep working). In `utils/config.ts`, drop `API_HOST`/`API_PORT` — Nitro owns the port. In
`utils/constants.ts`, set `APP_API_DEFAULT_PORT` to the Nitro port and `APP_API_DEFAULT_PROD_URL` to
the app's URL — the OpenAPI servers append `/api/v1`. Take
`tests/helpers/` from [`templates/fullstack-nuxt-app/tests/helpers/`](../templates/fullstack-nuxt-app/tests/helpers/)
instead: its imports point at `../../server/lib/`, its preload sets no `API_HOST`/`API_PORT`, uses
`APP_URL` port 12520 and doesn't call `API.start()` (see [docs/12](../docs/12-testing.md)).

**`.fullstack` variants:** where the two Nuxt shapes need different content at the same path, the
full-stack copy carries a `.fullstack` suffix (`updateAPIClient.fullstack.ts`,
`api-client-generate.fullstack.ts`). Drop the suffix when copying.

**Feature modules stay template-only**: email, background tasks, cron jobs, crypto, user preferences,
runtime metadata, the DB schema, routes, pages/layouts, Docker files, `.htaccess`. Copy those from
the template directly (see the links in [`docs/`](../docs/)).

## How to use

1. Copy the file(s) you need to the same relative path in your project.
2. Replace the placeholders: `<ProjectName>`, the `APPPREFIX` env prefix and `appprefix` token prefix
   (`src/utils/constants.ts`), the `<PREFIX>` session-cookie name (`useAppCookies.ts`), the default
   port, and `AppConstants.BINARY_NAME`.
3. Adjust the project-specific bits (the config schema in `config.ts`, `DOCS_TAGS`, the guard
   constants in `auth.global.ts`, the `app.config.ts` primary color).
4. `bun install`, then `bun run check:ci`, `bun run typecheck` and `bun test`.

### What's type-checked here

The guide repo type-checks `shared/backend/**` and `shared/cli/**` with `bun run typecheck`, except
the files that import template modules `shared/` deliberately doesn't carry (DB schema, crypto, the
API class): `backend/src/api/utils/auditLog.ts`, `backend/src/api/utils/authHandler.ts`,
`backend/src/api/versions/v1/middleware/auth.ts` and `backend/tests/**` — they are type-checked in
the templates. `shared/frontend/**` relies on Nuxt auto-imports and is checked inside the Nuxt
templates, except `chart/` and `pwa/`: no template carries them, so nothing type-checks or tests
them here.

## backend/ (from `templates/backend-service`)

| File | What it is |
| --- | --- |
| `src/api/utils/api-res.ts` | The `{ success, code, message, data }` envelope: `APIResponse.*` helpers + `APIResponse.Schema/Utils/Types` Zod factories. |
| `src/api/utils/specHelpers.ts` | `APIRouteSpec` (`authenticated`/`unauthenticated`/…) + `APIResponseSpec` — hono-openapi `describeRoute` wrappers. |
| `src/api/utils/apiVersionRouter.ts` | `APIVersionRouter` base for mounting `/v{n}` routers with their OpenAPI config. |
| `src/api/utils/auditLog.ts` | `AuditLog` — the security trail: `record(c, event, tx)` inside the change's transaction, `recordFailure(c, event)` for refused attempts (20 per client per 15 minutes, then only the first of each actor, action and target, at most 50 more; what is left out goes to the log only, and one `audit.failures_suppressed` entry says so); each entry also goes to the log as one JSON line of ids, codes and types after commit. Needs the `audit_log` table. |
| `src/api/utils/authHandler.ts` | Opaque bearer-token auth: `AuthUtils`, `SessionHandler`, `APIKeyHandler`, `AuthHandler` (+ `AuthContext` helpers). Sessions end after 7 idle days or 30 days in total; `SessionHandler.rotateSession` gives one a new token and returns it (a table that references `sessions.id` needs `onUpdate: "cascade"`), `AuthHandler.isStillActive` checks a session or key again inside a transaction. The write helpers run synchronously, so they stay inside `DB.transaction`. Needs the template's DB schema, `LCrypt` and `shared-models/accountData.ts`. |
| `src/api/utils/clientIP.ts` | `getClientIP(c)`: the client IP from a trusted proxy's `X-Forwarded-For` (`API_TRUST_PROXY`), a `clientIP` env binding (full-stack bridge) or the Bun socket — `null` when unknown or loopback. `getClientKey(c)`: the same as a key for `RateLimiter`, IPv4 as is, IPv6 by /64 (`getClientRateLimitKey(ip)` for a bare address); skip a per-client limit when it is `null`. `getClientNetwork(clientKey)`: the network, for limits that count its clients together; `getCoarseAddress(ip)`: the network for display. |
| `src/api/utils/rateLimiter.ts` | `RateLimiter` — in-memory fixed-window counter per key: check and count in one synchronous step, take an attempt back, bounded memory. Behind every limit of the auth routes (login, codes, current passwords, reset links, sign-ups, …). |
| `src/api/utils/securityHeaders.ts` | `SecurityHeaders` — the security headers and the API's Content-Security-Policy for every API response (`SecurityHeaders.middleware()`, first in `API.init`); a header the route set itself wins. |
| `src/api/versions/v1/middleware/auth.ts` | `authMiddlewareV1` — resolves the `AuthContext`; public auth paths (whole path segments) stay reachable with a stale token. |
| `src/utils/config.ts` | `ConfigHandler` + the Zod `CS` builder (`CS.string()/secret()/number()/boolean()/enum()/array()`). Booleans: exactly `"true"`/`"false"` (case-sensitive) — anything else, including an empty value, fails at startup (enums too). An empty string, number or list counts as unset. |
| `src/utils/constants.ts` | `AppConstants` — app name, `APPPREFIX`/`appprefix`, default port, `BINARY_NAME`. |
| `src/utils/logger.ts` | `Logger` — leveled logging with ISO timestamps. |
| `src/utils/index.ts` | `Utils` — small helpers (`getRandomU32`, `splitNTimes`, `sleep`, `ensureDirectoryExists`, `mergeObjects`, …). |
| `src/db/utils.ts` | `SQLUtils` column helpers + `DrizzleDB`, the synchronous bun:sqlite database/transaction type. |
| `src/utils/runtime.ts` | **Optional, unused by the templates** — `Runtime` for Bun + Cloudflare dual-target apps. |
| `tests/helpers/{api,preload,seed}.ts` | Test harness: `makeAPIRequest`, the bunfig preload (temp DB + API), `seedUser`/`seedSession`. |

## frontend/ (from `templates/nuxt-app`)

| File | What it is |
| --- | --- |
| `app/composables/useAPI.ts` | The single gateway to the generated SDK — applies the session token, redirects to login on a missing cookie or a 401, never throws. A 401 also clears both session cookies, unless they hold a newer token than the request was sent with. Needs `sessionRemember` in `useAppCookies.ts`, and `utils/safeRedirectPath.ts`. |
| `app/composables/updateAPIClient.ts` | Standalone frontend (talks to a separately deployed backend): `baseURL = apiUrl` verbatim — the full base URL including the version prefix (e.g. `http://localhost:12500/v1`). |
| `app/composables/updateAPIClient.fullstack.ts` | Full-stack variant: `baseURL = <origin>/api/v1` (the page's origin in the browser, `appUrl` on the server) — copy it as `updateAPIClient.ts`. |
| `app/composables/{useRuntimeAppConfigs,useAppCookies,useAwaitedComputed,usePageSeo}.ts` | Runtime config, the session cookie and its "Remember me" companion (`sessionRemember`), async `computed`, per-page SEO (+ JSON-LD). |
| `app/composables/{useSubrouterInjectedData,useSubrouterPathDynamics}.ts` | Parent→child data + breadcrumbs/SEO/tabs for nested dashboard routes. |
| `app/composables/stores/{useUserStore,useOnboardingStore}.ts` | `useUserInfoStore` (account) and the `/welcome` onboarding flag. |
| `app/middleware/auth.global.ts` | The route guard — tune `HOME_ROUTE`, `PROTECTED_PREFIXES`, `ADMIN_PREFIXES`, `PUBLIC_ROUTES`, `ONBOARDING_ROUTE`, `REQUIRE_ONBOARDING`, and the routes a restricted session stays on (`PASSWORD_CHANGE_ROUTE`, `SECOND_FACTOR_SETUP_ROUTE`). Needs `utils/routeGuard.ts`, `loadFailed` in `useUserStore.ts`, and `sessionRemember` in `useAppCookies.ts`. |
| `app/middleware/rewrites.global.ts` | Trailing-slash stripper. |
| `app/utils/routeGuard.ts` | `routeAccess` and `routeGuardRedirect`: the route guard's decisions as plain functions, which `auth.global.ts` imports and the templates' `tests/route-guard.test.ts` checks without Nuxt (docs/10 › Route guard (`auth.global.ts`)). Needs `utils/safeRedirectPath.ts` and `utils/routeMatcher.ts`. |
| `app/utils/{abstractStore,routeMatcher}.ts` | SSR-safe stores over `useState`; `SimpleRouteMatcher`. |
| `app/utils/safeRedirectPath.ts` | `safeRedirectPath(requested, fallback)` — keeps a post-login redirect on the app's own origin, also when parsing would turn the path into `//host`. `loginPathFor(fullPath)` — the login page that leads back to `fullPath` (`?url=`), without its fragment, which can hold an emailed link's token (`withoutFragment`). |
| `app/utils/types.ts` | The core API type aliases derived from the generated client (`UserInfo`, `APIKey`, `NewAPIKey`, `LoginSession`) + `UtilityTypes.SomePartial`. Imported by `useUserStore` and `useSubrouterInjectedData`; adapt the aliases to your API. The aliases of the templates' optional features are in the template-only `app/utils/featureTypes.ts`. |
| `app/components/dashboard/*.vue` | `DashboardPageHeader`, `DashboardPageBody`, `DashboardSectionCard`, `DashboardStatCard`, `DashboardModal`, `DashboardDeleteModal`, `DataTable` (see docs/15). |
| `app/components/form/DateRangePicker.vue` | Date-range filter used by `DataTable`. |
| `app/components/chart/{TimeSeries,Columns,Meter}.vue` | **Optional, unused by the templates** — `ChartTimeSeries`, `ChartColumns`, `ChartMeter`: inline-SVG charts for dashboards (docs/15 › Charts). Copy them when a dashboard needs them. |
| `app/app.config.ts`, `app/assets/css/main.css` | NuxtUI theme + Tailwind v4 entry (dark-only). |
| `scripts/api-client-generate.ts` | Split repo: runs `openapi-ts` against the running backend's spec, then patches it. |
| `scripts/api-client-generate.fullstack.ts` | Full-stack variant: generates the client from the in-process API spec, then patches it — copy it as `scripts/api-client-generate.ts`. |
| `scripts/patch-api-client.ts` | Both Nuxt templates: prepends `// @ts-nocheck` to the generated `sdk.gen.ts` / `client/client.gen.ts` after every `openapi-ts` (the `client-nuxt` typecheck quirk; see docs/05). |
| `pwa/pwa-options.ts`, `pwa/app/plugins/pwa-update.client.ts`, `pwa/app/components/PwaInstall.vue` | **Optional, unused by the templates** — the PWA recipe for `@vite-pwa/nuxt` 1.x (docs/06 › Progressive web app): the settings (installable, online-only), the "new version" toast, the install offer. Copy `pwa/` into the app's root. |

> Generated `*.gen.ts` files are never edited by hand — regenerate with
> `bun run api-client:generate`. See [docs/05](../docs/05-api-contract.md).

## cli/ (from `templates/cli-tool`)

| File | What it is |
| --- | --- |
| `src/index.ts` | The `CLIApp` entry: global `--log-level`, command registration, `.handle(…, "shell")`. |
| `src/commands/{version-cmd,hello-cmd}.ts` | `VersionCMD` (prints `APP_VERSION`) and an example command. |
| `src/utils/{logger,constants}.ts` | CLI `Logger` with `logHistory` for crash dumps; `AppConstants` (`BINARY_NAME`). |
| `scripts/compile/{index,compileCMD,compiler}.ts` | `bun build --compile` per target (`auto`, `all`, `linux-x64`, `linux-x64-baseline`, `linux-arm64`). Services add `--asset ./drizzle/migrations` (see docs/11). |
| `scripts/entrypoint.ts` | The binary's entrypoint. |

## config/

| File | Copy to |
| --- | --- |
| `github-actions/ci.yml`, `github-actions/release.yml` | `.github/workflows/` — only for repos hosted on GitHub; the templates ship GitLab CI only (release: CLI binaries on `v*` tags) |
| `github-actions/ci.static.yml` | `.github/workflows/ci.yml` — GitHub-hosted static sites (test + generate + rsync via `.gitlab/ci/deploy.sh`) |
| `gitlab-ci/gitlab-ci.yml` | `.gitlab-ci.yml` |
| `gitlab-ci/testing.yml` | `.gitlab/ci/testing.yml` |
| `gitlab-ci/build.{docker,service,static}.yml` | `.gitlab/ci/build.yml` — Nuxt image / compiled service image / static rsync deploy |
| `gitlab-ci/deploy.sh` | `.gitlab/ci/deploy.sh` (static sites) |
| `claude-settings.{backend,cli,nuxt,fullstack,static}.json` | `.claude/settings.json` (see [docs/16](../docs/16-ai-tooling.md)) |
| `mcp.json` | `.vscode/mcp.json` |
| `biome.json` | `biome.json` — the template Biome config (not the guide repo's root one) |
| `bunfig.toml` | `bunfig.toml` (services: test preload, `tests/**` kept out of coverage) |
| `gitignore` | `.gitignore` |
| `renovate.json` | `.gitlab/renovate.json` (minimal on purpose; the org-level Renovate config applies) |

## tsconfig/

`tsconfig.base.json` (extended by backend/CLI `tsconfig.json`), `tsconfig.typecheck.json`
(backend/CLI typecheck) and `tsconfig.typecheck.nuxt.json` (Nuxt apps: type-checks `tests/`; `app/`
is covered by `nuxt typecheck`).

## Packages

Not for now: projects copy these files and sync them by hand
([docs/17 #32](../docs/17-decisions.md#32-projects-copy-guide-code-and-record-their-last-synced-commit)).
Each project's `AGENTS.md` records the guide commit it was last synced with, so a sync starts from
the changes since then ([docs/16](../docs/16-ai-tooling.md#syncing-a-project-with-the-guide)).
Publishing some of them as packages may come later.
