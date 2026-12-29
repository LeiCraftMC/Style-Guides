# 17 — Decisions and divergences

This guide was built by auditing 14 repos and resolving their drift. Most rules are already
de-facto somewhere; this page records the explicit opinionated choices made when the repos disagreed
— and, from #15 on, the calls made while fixing up the templates.

## 1. Biome as the org formatter / linter

**Divergence:** Some repos used ESLint + Prettier, others used nothing. As of the latest audit, the
existing application repos ship only `typecheck` + `bun test` — no Biome config yet. The templates
themselves had drifted into several Biome variants.

**Decision:** Adopt Biome everywhere as the target standard. One tool, Bun-native, fast. The
canonical config is [`shared/config/biome.json`](../shared/config/biome.json), shipped identically by
every template (the majority variant won):

- tabs with `indentWidth: 1`, line width 100; double quotes, semicolons, trailing commas,
  `bracketSpacing: true`, `expand: "auto"`;
- excludes generated code — `!**/api-client`, `!**/*.gen.ts`, `!**/drizzle/migrations` — and build
  output;
- rules relaxed to match real code: `suspicious/noExplicitAny: "off"`,
  `correctness/noUndeclaredVariables: "off"`, `complexity/noStaticOnlyClass: "off"`,
  `complexity/noBannedTypes: "off"`.

The one exception is `static-site-with-docs`, which also turns `correctness/noUnusedImports` and
`correctness/noUnusedVariables` off. The guide repo's root `biome.json` is a superset for this repo
only (`"root": true`, excludes `templates/`) — never copy it into a project.

**Rationale:** Reduces config surface, CI time, and "which linter" debates. The relaxations are
pragmatic: `as any` appears in typed builders (`CS` config builder, `DB` inserts) and Nuxt/Bun
globals are invisible to Biome; the house pattern is static-class services.

**Rollout:** the style-guide repo and all six templates pass `bun run check:ci`; the application
repos are being migrated. The guide is the forward-looking rule, not a description of today's
state. See [02 — Biome](02-tooling.md#biome-formatter--linter).

## 2. Conventional Commits

**Divergence:** Mixed commit styles across repos.

**Decision:** Use Conventional Commits in all new work. Existing history is not rewritten.

## 3. AGPL-3.0 as the default license

**Divergence:** Some repos had no license; a few had different licenses.

**Decision:** Default to AGPL-3.0 for services, apps, and templates. **Every template ships an
AGPL-3.0 `LICENSE` file**, so a scaffolded project is licensed from its first commit. A project may
choose another license, but it must be an explicit decision and documented here.

## 4. `shared/` as a mirrored copy of the templates' core

**Divergence:** `Logger`, `APIResponse`, `useAPI`, `AbstractStore`, and compile scripts existed in
multiple repos with small differences. Later, `shared/` itself drifted from the templates (flat file
names such as `api-response.ts` or `spec-helpers.ts`, example files that no template used).

**Decision:** The **templates are canonical**. [`shared/`](../shared/) holds **verbatim copies** of
their core files in a **mirrored layout** — the path inside `shared/<area>/` is the path in your
project (`shared/backend/src/utils/config.ts` → `src/utils/config.ts`). Feature modules (email,
tasks, cron, crypto, preferences, metadata, the DB schema, routes, pages, Docker files,
`.htaccess`) stay **template-only**; the docs link to them in the templates. Files that no template
used were deleted from `shared/`. `shared/` is not a published package (yet) because the ecosystem
still experiments; see [`shared/README.md`](../shared/README.md) for the layout and the package
roadmap. The root test `tests/mirrors.test.ts` fails when a copy drifts from its template, and so
does a full-stack copy of backend-service or nuxt-app code.

## 5. Static-class services, no DI

**Divergence:** A few repos used functional modules or small DI-ish helpers.

**Decision:** Standardize on static classes (`API`, `DB`, `Logger`, `ConfigHandler`, `AuthHandler`).
No dependency-injection container. This matches the majority of the audited code and keeps imports
simple.

## 6. OpenAPI as the contract bridge

**Divergence:** Some frontends hand-wrote client types; others used different validators.

**Decision:** Backend serves OpenAPI JSON via `hono-openapi` + Scalar. Frontend generates the SDK
with `@hey-api/openapi-ts` (plugin set and generation flows: #15). The `validator` from
`hono-openapi` (imported as `zValidator`) is the single validator (not `@hono/zod-validator`).

## 7. Tailwind v4 CSS-first, no `tailwind.config.js`

**Divergence:** Tailwind v3 configs existed in older sites.

**Decision:** New Nuxt apps use Tailwind v4 with `@import "tailwindcss"; @import "@nuxt/ui";` in
`app/assets/css/main.css`. No `tailwind.config.js`.

## 8. NuxtUI v4 + Lucide icons

**Divergence:** Some apps used custom components or mixed icon sets.

**Decision:** Standardize on NuxtUI v4 components and Lucide icons (`i-lucide-*`). Custom icons live
in `components/img/` only when Lucide lacks them.

## 9. SQLite by default

**Divergence:** Delivr already supports PostgreSQL and MySQL; other repos use SQLite.

**Decision:** New single-dialect services default to `bun-sqlite` + Drizzle. Multi-dialect support is
allowed when the domain needs it, with per-dialect schema files.

## 10. No `.claude/settings.json` permission grants

**Divergence:** During guide creation, an attempt was made to create `.claude/settings.json` with
permission rules.

**Decision:** Reject this. Permission grants are the user's to manage, so the guide never ships
`permissions.allow`. Until December 2026 it shipped a settings file with `commands`, `mcpServers` and
`fileScan` instead; Claude Code reads none of these keys there. The commands are now skills in
`.claude/skills/`, the MCP servers are in `.mcp.json`, and there is no settings file. See
[16](16-ai-tooling.md#skills).

## 11. `model.ts` namespace: nested or dotted, by depth

**Divergence:** Delivr-API uses a dotted top-level namespace name (`namespace AuthModel.Login`);
API-Server, Status-Page, and MindCode use a top-level `<Resource>Model` namespace with a nested
per-operation namespace (`UsersPublicModel.Search`).

**Decision:** Both are valid; pick by depth. **Nested** for small, tightly-grouped schemas (one
level of nesting). **Dotted** when nesting would go two or more levels deep, or when operations are
read independently — the flat dotted name reads better. Don't mix the two inside one `model.ts`.
The templates use the dotted form throughout. See
[03 — Naming & TypeScript style](03-naming-and-typescript.md#zod-schemas-with-paired-zinfer-types).

## 12. Opaque bearer tokens, not JWT

**Divergence:** Every audited backend declared `bearerFormat: "JWT"` in its OpenAPI securityScheme,
but the actual tokens are opaque random hex strings (`<prefix>_<kind>_<id>:<base>`) with the secret
half hashed via `Bun.password.hash`. The JWT label is a copy-paste artifact.

**Decision:** Tokens are opaque; the server re-resolves against the DB on every request. **Do not
set `bearerFormat: "JWT"`**. The templates comply: their `bearerAuth` scheme is
`{ type: "http", scheme: "bearer" }` with no `bearerFormat`. Document the real scheme (prefix
dispatch, hashed base, 7-day sessions, timing-safe login, rate limiting, RBAC tiers) in
[10 — Authentication](10-auth.md).

**Rationale:** Opaque + hashed + revocable is safer for this ecosystem than stateless JWTs (no
revocation, no rotation without a denylist). The misleading OpenAPI label is removed.

## 13. Split-repo and full-stack Nuxt are both first-class

**Divergence:** Delivr and LeiOS split backend (Hono) and frontend (Nuxt) into separate repos;
Status-Page and MindCode ship one full-stack Nuxt app with Hono embedded via a Nitro catch-all.

**Decision:** Both shapes are supported. The split shape's contract is the backend's OpenAPI spec
(the nuxt-app's `openapi-ts` input is the live backend at
`http://localhost:12500/docs/v1/openapi`); the full-stack shape mounts Hono at `/api` via
`server/routes/api/[...].ts`. A full-stack app may add WebSocket
(`nitro.experimental.websocket`) or a Cloudflare target, but neither is part of the template — see
#16. See [01 — Project structure](01-project-structure.md) and
[04 — Mounting Hono in Nitro](04-backend-hono.md#mounting-hono-in-nitro).

## 14. Compatibility-proxy backends are a noted exception

**Divergence:** LeiAI API-Gateway speaks OpenAI/Anthropic-native protocols — its real endpoints
return vendor shapes (`{ object: "list", data }`, `{ type: "error", error }`), not the
`{ success, code, message, data }` envelope; it has no DB, no `hono-openapi`, and uses API-key model
scoping.

**Decision:** The envelope, `hono-openapi`, and Drizzle conventions apply to **control-plane**
endpoints (`/health`, `/`) and to normal CRUD services. A service whose job is to be
protocol-compatible with an upstream vendor is a documented exception — vendor-native responses,
manual validation, gateway API keys with `allowedModels`/`denyModels`. See the compatibility-proxy
note in [04 — Backend architecture](04-backend-hono.md#compatibility-proxy-backend).

## 15. One API-client plugin set, two generation flows

**Context:** The guide previously allowed several ways to obtain the spec (a live URL, a committed
snapshot, or a throwaway API instance on "port + 1") and did not pin the plugin list.

**Decision:** Every Nuxt app generates `app/api-client/` with exactly
`["@hey-api/client-nuxt", "@hey-api/typescript", "@hey-api/sdk", "zod"]`. The spec source depends
on the shape:

- **nuxt-app** (split repo) reads the running backend's spec at
  `http://localhost:12500/docs/v1/openapi`.
- **fullstack-nuxt-app** generates the spec **in-process** (`scripts/api-client-generate.ts`:
  `API.init([], false)` → `API.getApp().request("/docs/v1/openapi")` → temp JSON → `openapi-ts`) —
  no server, no port.

Both flows end with `scripts/patch-api-client.ts`, which prepends `// @ts-nocheck` to the two
generated files whose `client-nuxt` internals trip `nuxt typecheck` (see
[05 — API contract](05-api-contract.md#patch-api-clientts)).

Generated `*.gen.ts` files are never edited **by hand** — if the generator output is wrong, fix or
pin the generator, not the generated code. The patch script is the one sanctioned exception: it
runs automatically as part of `api-client:generate` and leaves a marker comment on every file it
touches.

See [05 — API contract](05-api-contract.md).

## 16. Bun-only toolchain

**Context:** Status-Page ships to both Bun and Cloudflare Pages/D1, and #13 originally listed a
"dual Bun/Cloudflare deploy" as a full-stack option. The templates had to pick one runtime.

**Decision:** The templates are Bun-only: CLIs run as `bunx --bun …`, types come from `bun-types`,
the database is `bun-sqlite`, server Nuxt apps build with `nuxt build --preset bun` (the full-stack
app also marks `bun:sqlite` as a Rollup external), and tests run on `bun test`. A Cloudflare target
is an **optional** extension for the rare app that needs it — the helper for it,
[`shared/backend/src/utils/runtime.ts`](../shared/backend/src/utils/runtime.ts), is unused by every
template. Don't add dual-runtime branches to a project unless it actually deploys to Cloudflare.

## 17. Fixed default ports per template

**Context:** The guide already required a unique 12xxx port per app with dev = prod; the templates
needed concrete defaults that don't collide with each other.

**Decision:** Each template has a fixed default in the 12xxx range: backend-service 12500, nuxt-app
12510, fullstack-nuxt-app 12520, static-site 12530, static-site-with-docs 12531 (the CLI has none).
Dev and prod use the same port; never `3000`. The split-repo defaults line up (the nuxt-app points
at 12500, the backend's `APP_URL` at 12510). A real project picks its own unused port and updates
every place listed in [02 — Ports](02-tooling.md#ports--one-unique-port-per-app-dev--prod).

## 18. GitLab CI ships in the templates; GitHub Actions is opt-in

**Context:** Repos live on both `git.leicraftmc.de` (GitLab) and `github.com/LeiCraftMC`, but the
self-hosted GitLab instance is the primary home. The templates used to ship both providers, so
every new GitLab project carried GitHub workflows it had to delete.

**Decision:** The templates ship GitLab CI only: `.gitlab-ci.yml` + `.gitlab/ci/testing.yml` in
every template, with a shape-specific `.gitlab/ci/build.yml` (Docker image for the Nuxt apps,
compiled-binary image for the backend, rsync deploy for the static sites; the CLI's build include is
commented out). The GitHub Actions workflows live only in
[`shared/config/github-actions/`](../shared/config/github-actions/) — `ci.yml` (`check:ci`,
`typecheck`, `test`), `ci.static.yml` (static sites: test + deploy) and `release.yml` (CLI binaries
on `v*` tags). A repo hosted on GitHub copies them to `.github/workflows/`. See
[13](13-git-and-ci.md#ci--github).

## 19. Minimal Renovate config

**Context:** The guide previously prescribed a per-repo config extending `config:recommended` with
a weekly schedule.

**Decision:** Templates ship `.gitlab/renovate.json` containing only the `$schema` line
([`shared/config/renovate.json`](../shared/config/renovate.json) is the same). This is deliberate:
the org-level Renovate config applies. Add per-repo rules only for a real need.

## 20. Config booleans: exactly `true` or `false`

**Context:** `z.coerce.boolean()` used plain JavaScript truthiness, so the string `"false"` parsed
to **true** — the `false` values that docker-compose files and test preloads set actually *enabled*
the thing they meant to disable (e.g. `APPPREFIX_API_DISABLE_DOCS: false` silently turned the docs
off). The interim `z.stringbool()` fixed the direction but accepted a dozen loose words (`on`,
`y`, `enabled`, …, case-insensitive) — too permissive for config, where a typo should fail rather
than guess.

**Decision:** `CS.boolean()` is a strict parser — `z.union([z.boolean(), z.string().refine(…)])`
accepting a real boolean or exactly the strings `"true"`/`"false"` (case-sensitive) and nothing
else. The message lives on the union's `error` param (`Expected a boolean value ('true' or
'false')`) — a refine-level message never surfaces, because `ConfigSchema.parse` prints
`issues[0]`, which for a failed union is the union's own error. Anything else — **including an
empty value (`KEY=`)** — fails and the process exits with code 1 at startup: misconfiguration
fails fast instead of silently meaning something else. An **unset** variable takes the schema
default (so `API_DISABLE_DOCS` is off when unset, while `DB_AUTO_MIGRATE`, default `true`, is
disabled with `APPPREFIX_DB_AUTO_MIGRATE=false`). `example.env` ships
`APPPREFIX_API_DISABLE_DOCS=false` with a comment explaining the rule. See
[09](09-config-and-logging.md).

An empty **string, number or list** value counts as unset instead (`emptyIsUnset` in
`CS.ConfigItem`, added later). Those types used to accept it as a broken value: `SMTP_PORT=` became
port `0` and `DB_PATH=` an empty path. For an optional string, such as `example.env`'s
`SMTP_PASSWORD=`, empty means "none". Booleans and enums keep failing on it.

## 21. Compiled binaries: one compile script, bytecode on

**Context:** The compile scripts differed per repo. (An earlier revision disabled `--bytecode` for
services to work around a Bun 1.4.0 startup crash on Linux; that workaround has been reverted —
temporary upstream bugs do not become style-guide rules.)

**Decision:** One compile script (`scripts/compile/`, from
[`shared/cli/scripts/compile/`](../shared/cli/scripts/compile/)). CLI and services alike compile
with `bytecode = true` (`--bytecode --format=esm`); services additionally add
`--asset ./drizzle/migrations` so the binary carries its migrations. The full-stack app is **not**
compiled: its `scripts/compile/` + `scripts/entrypoint.ts` do not produce a working binary, so it
deploys as `.output/` + `drizzle/migrations` on `oven/bun` (see [14](14-deployment.md)).

## 22. Migrations dir via `DB_MIGRATION_DIR`, embedded assets still win

**Context:** Delivr-api (`DLA_DB_MIGRATION_DIR`) and LAVIAC (`LAVIAC_DB_MIGRATION_DIR`) both made
the migrations folder configurable instead of hardcoding the relative `drizzle/migrations` in
`DB.init`; the Docker images set it to the absolute in-image path.

**Decision:** `DB.init(path, autoMigrate, configBaseDir, migrationsFolder)` takes the folder from
the new `DB_MIGRATION_DIR` config key (default `./drizzle/migrations`, relative resolves against
the working directory). The compiled binary keeps its self-contained behavior: `--asset` embeds
the migrations and `DB.init` switches to the embedded `migrations/` folder when
`Bun.isStandaloneExecutable` — a systemd deploy needs nothing but the binary. The Docker images
additionally `COPY` `drizzle/migrations` next to the app and set `APPPREFIX_DB_MIGRATION_DIR` as a
fallback for non-embedded runs (Delivr's execPath-relative resolution was **not** adopted; it
conflicts with the embedded-asset default). `createInitialAdminUserIfNeeded` runs inside a
transaction with `Logger.critical` on failure (as in Delivr-api). See
[08](08-database.md#migrations).

## 23. Container layout `/opt/leicraftmc/<project>/{app,data,config}`

**Context:** The four real projects (Delivr-api, Delivr-Web, LAVIAC, login-ui) standardized their
Dockerfiles: `WORKDIR /opt/<org>/<project>` with the app under `app/`, `curl` + `ca-certificates`
installed with apt-list cleanup, a `HEALTHCHECK` probing the app's health URL, `VOLUME` for the
stateful dirs, deployment-safe defaults baked in as `ENV`, and `NODE_ENV` / `NITRO_HOST` /
`NITRO_PORT` for the Bun-served Nuxt apps. The templates ran at `/app` / `/opt/app`, had no
`HEALTHCHECK`, and used the plain `PORT` env.

**Decision:** Adopt the ref layout in all three templates, with `/opt/leicraftmc/my-project` as
the placeholder (`/opt/leicraftmc/auth/laviac` groups by area; Delivr drops the org level:
`/opt/delivr/api`). Health URLs per shape: `/health` (backend), `/api/health` (full-stack), `/`
(nuxt-app — stateless, no volumes, no dedicated route). Liveness/readiness splits
(`/healthy` + `/ready`, as in login-ui) remain a documented extension for apps with upstream
dependencies. See [14](14-deployment.md#docker-image).

## 24. Compose files pull the registry image

**Context:** The refs' compose files reference published images (`ghcr.io/delivr-project/…`,
`gcr.leicraftmc.de/leicraftmc/laviac:latest`), while the backend template's compose `build:`-ed
from the local context and the Nuxt templates shipped none.

**Decision:** Every template ships `docker/docker-compose.yml` that **pulls**
`gcr.leicraftmc.de/leicraftmc/my-project:latest` — the `$CI_REGISTRY_IMAGE:latest` the CI build
job pushes from the default branch — with per-deployment env overrides and the `data/` + `config/`
volumes mounted (the nuxt-app has no volumes). The refs' compose drift (LAVIAC mounts
`/opt/laviac/*` while its image runs at `/opt/leicraftmc/auth/laviac`, and its healthcheck hits
`/health` instead of `/api/health`) is fixed in the template versions. See
[14](14-deployment.md#backend-services).

## 25. Nitro banner maps `APPPREFIX_*` onto `NUXT_PUBLIC_*`

**Context:** Nuxt's `runtimeConfig.public` is overridden at runtime only from `NUXT_PUBLIC_*`
variables, while the rest of the config lives under the project's `APPPREFIX_*` prefix — so the
same URL had to be set twice in production (`APPPREFIX_APP_URL` for the API side and
`NUXT_PUBLIC_APP_URL` for the browser).

**Decision:** Both Nuxt templates inject a rollup `output.banner` into the Nitro server bundle:
at server start it copies `APPPREFIX_APP_URL` → `NUXT_PUBLIC_APP_URL` (the nuxt-app also maps
`APPPREFIX_API_URL` → `NUXT_PUBLIC_API_URL`) **only when the target isn't already set**, so the
prefixed variables become canonical and `NUXT_PUBLIC_*` remains a pure override. The build-time
`runtimeConfig.public` defaults likewise read the prefixed variables. See
[06](06-frontend-nuxt.md) and [14](14-deployment.md#full-stack-nuxt-hono-in-server).

## 26. Breaking template changes go through deprecation

**Context:** Projects copy files from the templates and `shared/` and re-sync them later. A change
that removes or renames an export, changes a signature or changes what an existing call does breaks
every project on its next sync — without a compile error when only the behaviour changed.

**Decision:** A change to the templates or `shared/` that would break code written against the
previous version keeps the old form working and marks it `@deprecated`, with JSDoc that names the
replacement:

- **Changed signature:** keep the old signature as a `@deprecated` overload whose calls keep the old
  behaviour (`RuntimeMetadata.getMetadata(key, createIfNotFound)` next to `getMetadata(key)`).
- **Removed or renamed export:** keep the old export as `@deprecated Use …` (`TaskQueueUtils` →
  `TaskScheduler.enqueueTask`; the raw table consts → `DB.Tables.*`, see
  [08](08-database.md)).
- **New behaviour behind an unchanged signature:** give it a new name and deprecate the old one,
  instead of changing what existing calls do.
- Mention the deprecated form in the relevant `docs/` page, next to its replacement.

**Exception:** break directly only when keeping the old form would keep the problem alive — a
security fix, or a bug serious enough that every project using the template has to update anyway.
Then mark the commit as breaking (`fix!: …` or a `BREAKING CHANGE:` footer) and describe the
migration in the relevant `docs/` page.

**Broken directly** by the fixes of December 2026, to check when a project syncs:

- **The API:** `DELETE /v1/account` is gone; use `POST /v1/account/delete` (#63). The admin routes
  refuse every change to the acting admin's own account (#39). With an API key an admin can't set a
  password, create or promote an admin, or change a user's address any more (403; #63, #69). A
  password an admin sets is temporary (#40), and new passwords need 15 characters (#34). With email
  on, a user's new address waits for its link (#45). The auth routes answer 400 to overlong input
  ([10 › Login hardening](10-auth.md#login-hardening)). A signed-in caller of the reset routes gets 403
  instead of 401.
- **Email links** carry their token only in the fragment (#66), where older pages don't look: with
  the new backend, every reset or setup link opens a page that finds no token. Update the pages first,
  or both together. The new frontend needs the new backend too: until that follows, its account
  settings don't work (they read `profile_managed_fields` and `asks_current_password`, and call the
  new route to delete an account).
- **Files that belong together:** the new `useAPI.ts` and `middleware/auth.global.ts` need
  `sessionRemember` in the project's own `useAppCookies.ts`, and `utils/safeRedirectPath.ts` and
  `utils/routeGuard.ts`. Without `sessionRemember` the type check fails; unchecked, the first 401
  throws inside `useAPI` and never reaches the login page. The new guard also needs the new
  `useUserStore.ts` (`loadFailed`) and `abstractStore.ts`.

## 27. Static sites bundle their icons

**Context:** For `nuxt generate` builds, `@nuxt/icon` defaults to the `iconify` provider, so every
page view fetched the site's icons from `api.iconify.design` — sending each visitor's IP to a third
party (the reason fonts are self-hosted), showing icons late, and losing them when the API is
blocked. Its default scan also skips `.ts` files, where `app/data/` keeps its icon names. Nuxt
UI's code-block filename icons come from vscode-icons, not Lucide.

**Decision:** Both static templates set `icon: { provider: "none", clientBundle: { scan: {
globInclude: ["app/**/*.{vue,ts}", …] } } }`. `"none"` turns runtime fetching off; an icon that
isn't bundled renders blank, so runtime-built names go into `clientBundle.icons`. Nuxt UI adds its
own icons to the bundle through the `icon:clientBundleIcons` hook, so scanning
`node_modules/@nuxt/ui/dist` is unnecessary. static-site-with-docs maps every key of Nuxt UI's
default `prose.codeIcon` map to Lucide (`app/data/code-icons.ts`) and tests that every code-block
label in `content/` resolves to it. See [06](06-frontend-nuxt.md#static-content-sites) and
[15](15-design-system.md#icons).

## 28. Sitemap stays at `/static/utils/sitemap.xml`

**Context:** All four Nuxt templates ship `public/static/utils/sitemap.xml` (and doc 06 said to
point robots there), but their `robots.txt` pointed at `/utils/sitemap.xml`, which 404s.

**Decision:** Keep the file where it is and fix `robots.txt` (`sitemap:
https://<domain>/static/utils/sitemap.xml`) — four one-line edits, and the docs were already
right. Moving the file to `public/utils/` instead would have meant changing every doc reference.

## 29. Standalone nuxt-app uses `apiUrl` verbatim; full-stack keeps `/api/v1`

**Context:** `updateAPIClient` used to append `/v1` to `apiUrl` in both shapes, assuming a bare
backend-service mounted at `/v1`. In the full-stack shape the assumption is free — the API lives
in the same application, so the template controls both halves of the path. In the split shape it
isn't: the frontend calls an independently deployed API that a proxy may serve under any prefix
(`/api/v1`, `/backend/v1`, …) and whose major version the frontend cannot know ahead of time.

**Decision:** The standalone `updateAPIClient` uses `apiUrl` verbatim as the SDK `baseURL`
(trailing slash stripped); `APPPREFIX_API_URL` carries the full base URL including the version
prefix — template default `http://localhost:12500/v1`, matching the `servers` entry of the spec
the client is generated from. The full-stack variant stays `<appUrl>/api/v1` — same application,
known path (amended in round 2: in the browser it uses the page's own origin,
`window.location.origin`, so the app works under any name it is reached by without CORS; on the
server it keeps `appUrl`). Migration for existing standalone projects: append the version prefix to
`APPPREFIX_API_URL` when adopting the updated composable — a config change, not a code change,
so no deprecation shim (#26). See
[05 — API contract](05-api-contract.md#updateapiclient-and-useapi) and
[06 — Frontend](06-frontend-nuxt.md#public-runtime-config).

## 30. Token secrets are stored as SHA3-256

**Context:** Session and API-key secrets were stored as argon2id hashes (`Bun.password.hash`), so
every authenticated request ran argon2id: tens to hundreds of milliseconds and 64 MB of memory per
request. A slow hash only slows down guessing. These secrets are 32 random bytes (2²⁵⁶ values), so
guessing one is out of reach at any hash speed, even with the database in hand.

**Decision:** `hashed_token` holds the SHA3-256 of the secret as hex (`AuthUtils.digestTokenBase`,
via `LCrypt.sha256` like reset tokens), compared timing-safe. NIST SP 800-63B-4 §3.1.2.2 draws the
same line: an approved hash for random secrets of 112 bits or more, a password hashing scheme only
below that. Passwords stay on argon2id. Rows that still hold an argon2id hash are accepted and
rewritten to SHA3-256 the first time their token is used, so there is no migration file and nobody
is logged out. Per #26 the new hash got a new name: `hashTokenBase` keeps returning an argon2id
hash and is `@deprecated`, and `verifyHashedTokenBase` keeps its signature and accepts both. See
[10 › Token hashes](10-auth.md#token-hashes).

**Rejected:**

- An in-memory cache of successful argon2id checks: a process-wide map with eviction, and still
  argon2id on each token's first request per process, to speed up a hash that adds no security
  here.
- HMAC with a server-side key: a database leak alone would reveal nothing even in theory, but it
  needs a new required secret, and losing or rotating it logs everyone out and breaks every API
  key, for no real gain with 256-bit secrets.

## 31. Server Nuxt apps: load-performance defaults

**Context:** The server templates sent avoidable requests and bytes. The route guard loaded the
user and then the onboarding flag, one after another. On a public page with a session, the layout
and the page each requested the user at the same time. Static files went out uncompressed unless
the proxy compressed them, and `@nuxt/icon` fell back to `api.iconify.design` whenever the local
icon endpoint was slow.

**Decision:**

- `GET /account` includes `onboarding_completed`, so the guard needs one request;
  `useOnboardingStore().update()` patches the user store's copy after saving.
- On a public page with a session cookie, the guard loads the user before the page renders, so the
  layout and the page find it loaded.
- `nitro.compressPublicAssets: true` for static files; the reverse proxy compresses HTML and API
  responses ([14 › Compression](14-deployment.md#compression)).
- `icon.fallbackToApi: false`.
- Serving a separate API on the app's domain as well is an option, not a rule
  ([14](14-deployment.md#the-api-on-the-apps-domain-recommended)). *Now recommended, see #37.*

**Rejected:**

- Sharing requests in flight inside `AbstractStore`: about 30 lines in every store's base class,
  with ordering rules (only the newest refresh writes, `clear()` discards one in flight) that are
  easy to get wrong, to save the one duplicate request the guard now avoids.
- Loading the user and the onboarding flag in one `Promise.all` in the guard and at login: still
  two requests, and the login page had to know whether the onboarding gate is on.
- Making the API on the app's domain mandatory: two public entry points for one API, and proxy
  rules that must keep the path encoded, to save a preflight per new URL.
- `hono/compress` in the API (the proxy already compresses, including HTML the API never sees), and
  a Nitro plugin that overrides the icon endpoint's `Cache-Control` (it patches another module's
  responses to save one small request per page load).

## 32. Projects copy guide code and record their last synced commit

**Context:** Projects get the guide's code by copying a template and, later, files from `shared/`.
A fix reaches a project only when someone copies it again: in December 2026 every derived project
was behind the templates' auth fixes. Publishing the security core from this repo as versioned
packages was considered.

**Decision:** Keep copying, and re-implementing where a project differs; syncing is done by hand,
with AI tools. Each project's `AGENTS.md` names the template it came from and the guide commit it
was last synced with, so a sync starts from the changes since that commit
([16 › Syncing a project with the guide](16-ai-tooling.md#syncing-a-project-with-the-guide)).

**Rejected for now:** packages. A fix would arrive with `bun update`, but every change needs a
release, projects can't adapt package code, and the routes, schema and UI, where many fixes land,
would still be copied. Packaging selected components may come later.

## 33. Transactions are synchronous

**Context:** The templates wrapped writes that belong together in
`DB.instance().transaction(async (tx) => …)`. bun:sqlite commits when the callback returns. An
`async` callback returns at its first `await`, and an awaited query builder only runs in a later
microtask, so every statement in those transactions ran after the commit: none of them was atomic,
and an error rolled nothing back.

**Decision:**

- `DB.transaction(fn)` runs `fn` in a transaction and returns its result. `fn` must be synchronous:
  its type rejects a callback that returns a promise, and at runtime a returned promise rolls the
  transaction back and throws.
- Inside, statements run with `.run()`, `.get()` and `.all()`. The template helpers that write
  (`SessionHandler`, `APIKeyHandler`, `AuthHandler`, `UserPreferencesHandler.deleteAllForUser`) do
  the same and take an optional `tx`.
- Slow work (hashing a password, sending mail) happens before the transaction, and what it relied on
  is checked again inside, like the reset token.
- A check and the write that depends on it share one callback. A synchronous transaction runs to the
  end before anything else in the process does, so the check still holds when the write runs.
- `DrizzleDB` is typed as a synchronous database (it was `"async" | "sync"`), so `.get()` returns the
  row rather than a row or a promise. Cloudflare D1, which is asynchronous and has no interactive
  transactions, is outside this type; the templates don't use it.

The helpers now return their result instead of a promise. `await` on them still works, so per #26
they need no deprecated overloads. `DB.instance().transaction` is Drizzle's own API and keeps
compiling; [08 › Transaction boundaries](08-database.md#transaction-boundaries) tells projects to
move to `DB.transaction`.

**Rejected:**

- An async transaction with `BEGIN` … `COMMIT` around the `await`s: the process has one connection,
  so other requests' statements during an `await` would join the open transaction, and a rollback
  would undo them.
- A lock that queues async transactions: code outside the lock still shares the connection, and an
  argon2id hash inside the lock would make every other write wait for it.

## 34. Password policy: length and a common-password list

**Context:** `UserDataPolicies.Password` required 8–50 characters with an upper-case letter, a
lower-case letter, a digit and a special character. Admin user creation checked only 8–128, and so
did the frontend forms. Such rules let `Password1!` through and push people towards patterns like
it, and the 50-character cap refused long passphrases.

**Decision:** A password being set is **15–128 characters** of any kind and **not one of the 3000
most common passwords** of that length, compared case-insensitively. The list comes from SecLists'
`xato-net-10-million-passwords-1000000.txt` (MIT License) and ships as
`shared-models/commonPasswords.ts`. One schema, `UserDataPolicies.Password`, serves every route that
sets a password, and the forms take it from the generated client. The handlers check the list,
because the validator's 400 carries no message the frontend can show ([05](05-api-contract.md)).
Logins don't check the policy, so existing passwords keep working until they are next changed. See
[10 › Password policy](10-auth.md#password-policy).

This follows OWASP ASVS 5.0 V6.2: no composition rules, at least 64 characters allowed, and a check
against at least the 3000 most common passwords that fit the policy. **15** is the minimum NIST
SP 800-63B-4 requires for a password used as the only factor, which every account is until it has
a second factor, and the length ASVS strongly recommends.

**Rejected:**

- Composition rules (the old policy): ASVS 5.0 and NIST both rule them out.
- A minimum of 12: easier to type, but below NIST's minimum for password-only accounts.
- Asking a breached-password service such as Have I Been Pwned on every new password: a network
  call and a third-party dependency in every password change. A project may add it.

## 35. Sessions slide: 7 days idle, 30 days at most

**Context:** A session ended 7 days after login, however active its user was, while "remember me"
kept the cookie for 30 days. A remembered login still ended after a week, and someone using the app
every day was logged out once a week.

**Decision:** A session ends after **7 days without a request** or **30 days after login**,
whichever comes first. A request moves `expires_at` to 7 days from now, capped at the absolute
limit, and writes only when that moves it by an hour or more, so most requests only read. "Remember
me" keeps the cookie for 30 days; without it, the cookie ends with the browser session. Ended
sessions are deleted when they are presented and by the nightly housekeeping job. The limits are
`SessionHandler` constants. OWASP ASVS 5.0 V7.3 asks for both limits, set by risk and documented;
this is that record. NIST SP 800-63B-4 recommends no more than 30 days at AAL1 (a password alone)
and doesn't require an inactivity timeout there. See
[10 › Session lifetime](10-auth.md#session-lifetime).

**Rejected:**

- Renewing on every request: a database write per authenticated request.
- Refresh tokens: a second token with rotation and reuse detection, for sessions the server can
  already revoke.
- Sliding without an absolute limit: a stolen token used once a week would never expire.

## 36. Security headers from the apps, HSTS from the proxy

**Context:** The templates sent no security headers, so a deployment had them only if its proxy
added them. The backend and the Nuxt apps accepted request bodies up to Bun's default of 128 MB.

**Decision:**

- Both shapes send `X-Content-Type-Options: nosniff`, `X-Frame-Options`, `Referrer-Policy:
  strict-origin-when-cross-origin`, a `Permissions-Policy` that turns off the camera, microphone,
  geolocation, payment and USB, and `Cross-Origin-Opener-Policy: same-origin-allow-popups`. The API
  adds `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'` to every response that
  isn't HTML.
- The API's headers come from a small `SecurityHeaders` middleware (a core file in `shared/`). A
  header the route set itself wins, so a route that serves files can send `CSP: sandbox`. The Nuxt
  apps set the same headers with `routeRules` in `nuxt.config.ts`, but with
  `X-Frame-Options: SAMEORIGIN`, because Nuxt DevTools shows its panel in a same-origin frame.
- HSTS comes from the reverse proxy, which terminates TLS. `includeSubDomains` is a decision about
  the whole domain, not one app.
- A Content-Security-Policy for pages is an opt-in recipe (inline scripts allowed by hash, per
  response); a project adopting it checks every page in the browser.
- backend-service accepts bodies up to `API.MAX_REQUEST_BODY_SIZE` (1 MiB, nginx's default too).
  In the Nuxt shapes only the proxy can limit them.

See [14 › Security headers](14-deployment.md#security-headers) and
[14 › Request size](14-deployment.md#request-size).

**Rejected:**

- `hono/secure-headers`: its defaults include HSTS and `Cross-Origin-Resource-Policy: same-origin`,
  which blocks images and files that an app on another origin loads from the API. With those
  switched off, a few lines of our own give the same headers, defined the same way in both shapes.
- `X-Frame-Options: DENY` for pages: it breaks Nuxt DevTools.
- `Cross-Origin-Opener-Policy: same-origin`: a sign-in popup could no longer reach the window that
  opened it.
- A page CSP by default: each project's pages load different things, and a wrong policy breaks
  features in ways only the browser console shows.
- A custom Nitro server entry to limit bodies in the Nuxt shapes: it copies Nitro internals that
  change between releases, for what the proxy already does.

## 37. The API on the app's domain is recommended

**Context:** #31 left serving the API on the app's domain an option. It saves a CORS preflight per
new URL and a second connection, but needed proxy rules that strip `/api` without decoding the rest
of the path, which nginx's usual `proxy_pass http://…/v1/;` gets wrong.

**Decision:** Recommend it. backend-service serves the API under `/api` as well as at `/`
(`API.getServerFetch`), so the proxy forwards `/api/v1/…` unchanged and nothing can decode the path.
Forward `/api/v1/`, plus `/api/docs/` and `/api/health` for a deployment without an `api.` host,
which stays optional. The full-stack shape already works this way. The sign-in flows planned for
round 2 (OIDC callbacks, passkeys) are also simpler on one origin. See
[14 › The API on the app's domain](14-deployment.md#the-api-on-the-apps-domain-recommended).

**Rejected:**

- Mounting the API twice inside one Hono app: middleware registered for every path would run twice
  for each `/api` request. `getServerFetch` hands each request to exactly one of two apps.
- Serving the API only under `/api`: every client that calls `api.example.com/v1` would break.

## 38. The audit log is a security trail

**Context:** The derived projects kept activity histories rather than security trails. Their
entries were written outside the change's transaction, deleting a user set the actor to null, and
logins were rarely recorded. Entries never expired, including the personal data in their texts.

**Decision:**

- One `audit_log` table in the templates. `AuditLog.record(c, event, tx)` writes in the same
  synchronous transaction as the change, so both commit or neither does.
- Failed and refused attempts go through `recordFailure`: outside transactions, never failing the
  request. Per client and 15 minutes it writes the first 20, then only the first of each kind (the
  same actor, action and target), up to 50 more. One `audit.failures_suppressed` entry per client
  and window says that some are missing; those reach the application log only.
- No foreign keys: an entry keeps its actor's and target's id and a label after deletion.
- Actions are codes such as `auth.login`, and the frontend has the labels: no prose in the table.
- Each committed entry is also logged as a JSON line, a copy outside the database that a log
  shipper can forward (ASVS 5.0 16.4.3). The line holds ids, codes and types only: labels and
  details can hold an email address, and the database clears IP addresses and user agents after
  30 days, which a log wouldn't.
- Entries are kept 365 days and their IP addresses and user agents 30 days; both are configurable.
- `DB.afterCommit` runs code once the transaction has committed; the log line uses it.

See [10 › Audit log](10-auth.md#audit-log).

**Rejected:**

- A hash chain over the entries: the log line copy is simpler and lives outside the database an
  attacker would edit.
- `ON DELETE SET NULL` on the actor: accountability would end with the account.
- A `request_id` column: the template has no request-scoped logging to link it to.
- Writing failed attempts in a transaction, or failing the request when their write fails: an
  audit table that can't be written would block logins.
- Dropping the failures past the limit without a trace: a flood would be invisible in the log.
- A summary entry per request past the limit: the flood would fill the table again.
- Counting the rest in one entry, updated in place: a commit for every failed request, and a flood
  against one account would hide failures against others.

## 39. Disabled accounts keep their API keys

**Context:** The templates could only delete an account. The derived projects that could suspend
one had the same three bugs: the sign-in read the suspension before the password hash and created
the session after it, so a suspension committed in between still let the user in; none kept the
last admin from being disabled; and API keys either survived a "sign out everywhere" or a
temporary ban deleted them for good.

**Decision:** An admin can disable and enable an account. Disabling ends its sessions and open
password links in one transaction and copies `user_disabled` onto its API keys, like
`user_role`: the keys are kept but refused, and work again once the account is enabled. Sign-in
reads the user again in the transaction that creates the session; a disabled account is refused
with a 403 only after the right password. `isLastAdmin` counts only active admins, and the admin
routes refuse to act on the acting admin's own account, profile edits and sign-out included: the
admin route takes no password and applies a new address at once, so it would hand over the
account, while the account settings ask for the password or a recent sign-in.

**Rejected:**

- Deleting a disabled user's API keys: a suspension of a day would break their integrations for
  good.
- Joining `users` on every API key request to read the state: the copied flag costs nothing per
  request, the same trade as `user_role`.

## 40. Admins don't choose permanent passwords

**Context:** An admin set a user's password directly, and created users with one. The admin then
knows a password the user keeps (ASVS 5.0 asks that credentials an admin issues are temporary).

**Decision:** The default is a link to choose a password, emailed, or returned once to the admin
when it can't be: 7 days for a new account, 72 hours for an existing one, and the old password
works until it is used. An admin may still set a **temporary** password: it ends the user's
sessions and API keys and stops working after 72 hours, and its session can only change it
(`password_change_required`). The user's own password change keeps the current session, with a new
token since #64, and ends the others.

**Rejected:**

- Handing a temporary-password login a reset token instead of a session: the login response
  would have two shapes, and the frontend two flows.
- Ending every session on a password change, the current one included: after a forced change the
  user would have to sign in again with what they just typed.

## 41. Paged lists get a new path

**Context:** `GET /v1/admin/users` returned every user as an array. Proposal D8 changed it to
`{ items, total }` in place, which breaks every client that hasn't synced.

**Decision:** Existing response shapes don't change. The paged list is `GET /v1/admin/users/list`
(`{ items, total }`, `limit`, `offset`, filters, sorting); the old route stays with
`deprecated: true` until the next major API version. Append-only logs page by cursor
(`{ items, next_cursor }`). Boolean query parameters are exactly `"true"` or `"false"`. See
[05 › List responses](05-api-contract.md#list-responses).

**Rejected:** a query parameter that switches the old route's shape: one route with two response
types defeats the generated client's types.

## 42. Users see and end their sessions

**Context:** A user could not see where their account was signed in, nor end one session; the
only way was changing the password, which ended all of them.

**Decision:** Sessions store the user agent, the client's network (an IPv4 /24 or IPv6 /48, not
the address) and `last_used_at`, written with the hourly renewal, so it adds no writes.
`GET /v1/account/sessions` lists them; one or all others can be signed out.

**Rejected:**

- Writing `last_used_at` on every request: a write per request for minute precision nobody needs.
- Storing the full address: the network is enough to recognise one's own devices.

## 43. Invitations are on by default

**Context:** With registration closed, which it is by default, an admin had to create an account
and choose its password. Iventworks had invitations; adopting them meant fixing what they got
wrong: accepting ran argon2 before looking up the token and limited failures per token (so every
guess was free), sending again reset the validity to 7 days, the address check was a select before
an insert, the conflict messages didn't say which field was taken, a signed-in visitor was sent
away from the page without a word, and accepted invitations kept the address forever.

**Decision:** Invitations are in the templates, on by default. One open invitation per address (a
partial unique index), none for an address with an account. Accepting checks everything that can
refuse it before hashing the password, limits failures per client and hashes per invitation,
re-checks in the transaction that creates the account, gives distinct conflict messages, and is
refused while signed in (the page says so and offers to sign out). Sending again keeps the chosen
validity. The link is emailed or, without email, returned to the admin once. Accepting verifies the
address. Housekeeping deletes expired invitations and clears accepted addresses after 30 days. An
admin who can no longer invite takes their open invitations along, and the sending admin becomes the
inviter (#65). See [10 › Invitations](10-auth.md#invitations).

**Rejected:**

- GET for inspecting an invitation: the token would end up in request logs.
- Keeping accepted invitations' addresses: the account already has it, and the audit log keeps
  the event.

## 44. Registration is closed by default

**Context:** The templates had a sign-up page with nothing behind it. A project that let people
sign up wrote its own, and the usual shortcut creates the user before the address is confirmed:
the row blocks the username and the address, can be sent reset links and needs a cleanup job,
and "this email is taken" tells anyone which addresses have accounts.

**Decision:** `AUTH_REGISTRATION` is `closed` (the default), `approval` or `open`. Both sign-up
modes need email, so without it the mode in effect is `closed`. The form asks only for the address;
whoever opens the mailed link chooses the username and password (#71). That creates the account or,
with `approval`, a sign-up that waits for an admin in a table of its own and is never replaced. The
answer doesn't say whether the address has an account, and it goes out before the address is looked
up, so its time doesn't either; such an address gets a mail that points to the login. Usernames are
checked openly, when finishing. Opening a link uses nothing up. `AUTH_REGISTRATION_EMAIL_DOMAINS`
limits sign-ups to domains, and `GET /auth/methods` tells the frontend what to offer. An optional bot
check, `AUTH_REGISTRATION_ALTCHA`, asks the browser for a proof of work (ALTCHA) before anything is
looked up or mailed. See [10 › Registration](10-auth.md#registration).

**Rejected:**

- An `invite` mode: invitations work in every mode, so it would be `closed` by another name.
- User rows for unconfirmed addresses: the problems above.
- A hosted CAPTCHA (reCAPTCHA, hCaptcha, Turnstile): every visitor's data goes to a third party,
  which the privacy notice has to name, and puzzles shut people out. ALTCHA runs on the app's own
  server.

## 45. A new email address waits for its link

**Context:** `PUT /account` changed the address at once. A typo cut the user off from password
resets, and whoever had a session or the password could move the account to their own address
and take it over with a reset.

**Decision:** With email on, a new address waits until the link sent to it is opened
(`pending_email`), the old address gets a notice, and the user can cancel the change. A password
change or reset, and an admin's disable, sign-out or temporary password, cancel it too. Confirming
it verifies the address and deletes the password links sent to the old one. Without email the
change applies at once, unverified, and so does an admin's change. Accounts carry
`email_verified_at`, set by a finished sign-up, an accepted invitation or a verification link.
See [10 › Email addresses](10-auth.md#email-addresses).

**Rejected:** binding the link to the session that asked for it: signing out in between, or
opening the mail on another device, would break it.

## 46. Two-factor authentication is optional and can be required

**Context:** Accounts were protected by their password alone. Delivr had begun TOTP and passkeys
in a branch; the guide was to settle the design first.

**Decision:** Each user may set up a second factor: an authenticator app (TOTP) and, with it,
10 one-time recovery codes. `AUTH_REQUIRE_2FA` (`none`, `admins`, `all`; default `none`) makes it
mandatory: such a session can only set one up until it has. A sign-in with a second factor answers
202 after the password and gives the session after the code; the 200 response is unchanged.
Sensitive actions need the second factor proven in the last 10 minutes ("sudo mode"): changing
second factors and linked providers, creating API keys, deleting the account, and an admin's
actions that hand over an account (#63, #69). API keys don't need a second factor to be used. An
admin can reset a user's second factors. Wrong codes are limited per sign-in and client, and by one
count per account that the sign-in, a reset and the confirmation share; the account's limit emails
its owner (#61). See [10 › Two-factor authentication](10-auth.md#two-factor-authentication).

**Rejected:**

- A union in the 200 login response: every client would have to handle a shape it never asked for.
- "Remember this device": sessions already last up to 30 days.
- Codes by email or SMS: they prove less than an app, and need email or a provider.

## 47. TOTP secrets are encrypted with a key outside the database

**Context:** Unlike passwords, a TOTP secret can't be hashed: the server recomputes the codes from
it. Whoever reads the database could generate any user's codes.

**Decision:** Secrets are stored encrypted (AES-256-GCM, key derived with HKDF from
`AUTH_SECRET_KEY`, bound to the user's id). TOTP is off until the key is set. Losing or changing it
turns off every account's TOTP: recovery codes still sign in, and admins reset the accounts. See
[10 › Two-factor authentication](10-auth.md#two-factor-authentication).

**Rejected:**

- Plaintext: a stolen database file or backup would reveal every secret.
- A key file the app generates in its config directory: it would sit next to the data and go into
  the same backups.

## 48. Passkeys sign in on their own and are a second factor

**Context:** Passkeys are phishing-resistant: they work only on the site they were made for. Each
use proves the device (something you have) and its PIN or biometrics (something you are or know).

**Decision:** A passkey signs in on its own, without a username, and is a second factor after a
password. The server requires user verification, so either use counts as both factors. The login
page offers a button and the browser's autofill. Passkeys follow the second-factor rules: adding or
removing one needs the current password and a recent second factor; the first one creates the
recovery codes. Accounts kept their password; accounts without one came with #50, and they confirm
changes with a recent sign-in. The relying party is `APP_URL`'s host unless `AUTH_PASSKEY_RP_ID`
says otherwise. Challenges live in memory, work once and are bound to their purpose (capped since
#68). See [10 › Passkeys](10-auth.md#passkeys).

**Rejected:**

- Accounts without a password, at the time: recovery and admin resets still assumed one. #50 added
  them later.
- Attestation (checking who made the authenticator): it says nothing about the user, and most
  synced passkeys don't provide it.
- Passkey names from the FIDO metadata service: the server would have to download it. The
  frontend suggests the browser and system instead ("Firefox on Windows").

## 49. The password protects what can hand over the account

**Context:** `PUT /account` asked for the current password for every change, the display name
included.

**Decision:** Only changes that can hand over the account ask for the current password: the
username (it signs in), the email (reset links go there), and second factors, passkeys and linked
providers (lasting access). Since #63, deleting the account asks for it too. The display name and
other profile fields don't. Where the account asks for no password (it has none, #50, or password
sign-in is off, #70), a recent sign-in confirms instead. See
[10 › Current password](10-auth.md#current-password).

**Rejected:**

- The password for every change: friction that protects nothing.
- No password at all: a stolen session could move the email and take the account over with a
  reset.

## 50. Accounts without a password confirm with a recent sign-in

**Context:** Accounts a provider creates, and those that sign in only with a passkey, have no
password, yet changing the email, second factors or passkeys asks for it.

**Decision:** `users.has_password` says whether the account has a password of its own (the hash is
of a random one when it doesn't). For such an account, a sign-in or a second factor within the last
10 minutes stands in for the password; it can set a first password the same way. Since #70 the same
goes for every account while password sign-in is off. See
[10 › Accounts without a password](10-auth.md#accounts-without-a-password).

**Rejected:**

- A nullable `password_hash`: it would change the `User` type in every project that copied the
  schema (#26).
- Sending the user through the provider again for each action: a recent sign-in proves as much,
  with fewer detours.

## 51. Sign-in with OpenID Connect providers

**Context:** Organisations want their people to sign in with the accounts they already have
(Keycloak, Authentik, Entra ID, Google); the template had passwords and passkeys only.

**Decision:** OpenID Connect's authorization code flow with PKCE, `state` and `nonce`, through
`openid-client` (panva: certified, maintained, Bun's `fetch` and WebCrypto). Providers come from
settings: one in `AUTH_OIDC_*`, more in a JSON file. The provider sends the browser to a frontend
page, which posts the query to the API with a binding the tab kept since the start; each provider
has its own callback URL. Links store the ID token's issuer and `sub`, which name the person, and
the configured issuer, which names the provider in the settings: the two issuers differ for Entra ID
by domain name or `organizations`, for Azure AD B2C and for a `.well-known` URL. No provider token is
stored, and signing out ends only the app's session. A provider that is down (no complete answer in
10 seconds, a connection that breaks off, a 5xx) answers 502, an answer that fails the checks 400.
Flows in progress live in capped stores (#68). See
[10 › Sign-in with a provider](10-auth.md#sign-in-with-a-provider).

**Rejected:**

- The callback at the API, which then hands the browser a one-time code for the session (the
  first plan): a second secret in a URL and another round trip. The API, on another origin in the
  split shape, could only tie the answer to the browser with a cookie, which the bearer-token
  design avoids.
- A hand-written flow or a smaller library: ID token checks, `iss`, discovery and key rotation are
  easy to get wrong.
- The email or username as the identity: both can change, or pass to someone else; `sub` with the
  issuer can't.
- Finding a link's provider by the issuer in the discovered metadata: right after a restart, or while
  the provider is down, its links would belong to no provider.
- An admin UI for providers: client secrets in the database, and more to build. Deployments already
  manage env vars and files.
- Ending the provider's session too (RP-initiated or back-channel logout): maybe later.

## 52. Accounts from a provider are set per provider

**Context:** Who comes in through a provider, and how its accounts relate to the app's, differs: an
internal app takes everyone from the company's provider; another only lets existing users link.

**Decision:** Per provider, all off by default: `createUsers` (accounts on the first sign-in,
whatever `AUTH_REGISTRATION` says, optionally only for verified addresses at some domains),
`linkByEmail` (only an address the provider verified, and never an account with a second factor;
since #60, only to an address the account's owner verified or an admin entered), `syncProfile`
(display name and email follow the provider and are locked in the app; the username only with
`syncUsername` since #67), and the role from a JMESPath expression over the claims, like Grafana's
`role_attribute_path` (`roleAttributeStrict`, `skipRoleSync`). The last active admin keeps the
role.

**Rejected:**

- Linking by any matching address: one the provider didn't verify would hand over the account.
- Linking an account with a second factor by address: the provider would replace the factor its
  owner set up. They link it themselves, after the password and the second factor.
- Fixed group names for roles: an expression covers groups, role claims and custom claims, and
  Grafana's users know it.
- Roles from the provider by default: an app that manages roles itself would lose its changes.

## 53. A provider's sign-in counts as the second factor

**Context:** Providers usually have their own MFA. Asking for the app's second factor after it
asks twice.

**Decision:** By default a provider's sign-in counts as both factors: it sets `second_factor_at`, so
`AUTH_REQUIRE_2FA` is met. A user can have their own second factor asked for after it, and
`AUTH_OIDC_REQUIRE_LOCAL_2FA` does so for everyone. Then nothing the provider brings (the role, the
profile, the link's use) is written before that factor is given: someone who has only the provider
account changes nothing.

**Rejected:**

- Always asking: two prompts where the provider already checks a second factor.
- Never asking: nothing for users or admins who don't trust the provider's MFA.

## 54. Password sign-in can be turned off

**Context:** Organisations that sign in through their provider want no way in around it: no
passwords to phish, reset or leak, and an account the provider disabled stays out.

**Decision:** `AUTH_LOCAL_LOGIN=false` turns off password sign-in for every account, and with it
what creates or resets passwords: sign-ups, invitations, reset links and an admin's links or
temporary passwords. Nothing asks for the current password either (#70). Passkeys and providers
stay. The setting itself is the way back in: turned on again, accounts with a password sign in. The
initial admin's setup link works only within 7 days of the first start, and a placeholder admin
nobody claimed stays an active admin, which the last-admin rule counts: delete it once a real admin
can sign in. See [10 › Turning password sign-in off](10-auth.md#turning-password-sign-in-off).

**Rejected:**

- Keeping password sign-in for admins, or one emergency account: a standing way around the
  provider. Whoever runs the server already has one, the setting.
- Turning passkeys off too: they belong to the app's own accounts, can't be phished, and work when
  the provider doesn't.
- A switch per user: the point is that nobody signs in around the provider.

## 55. Backups are a recipe for now

**Context:** Every app keeps its data in one SQLite file, but the guide only said how to copy it
safely, not when, where to, or how to restore. Iventworks has a full module (encrypted, local or S3,
create/verify/restore commands).

**Decision:** A recipe in [08 › Backups](08-database.md#backups): a nightly `VACUUM INTO` from a
cron job, a number of copies kept, copies taken off the server encrypted, the env secrets kept
apart, and the steps to restore, including signing everyone out when in doubt. A module comes
later, from Iventworks' code, once more than one project needs it.

**Rejected:**

- Copying the database file: a running app may have committed data still in the `-wal` file.
- Iventworks' module now: about 1,000 lines to keep in step in every template, for what most apps
  do with a cron job and their backup tool.

## 56. A PWA is an opt-in recipe

**Context:** Delivr-Web and Iventworks are installable apps with `@vite-pwa/nuxt`, each with
defects of its own: a second service-worker registration, every tab reloading after a deploy, a
navigation fallback that stops the service worker from installing, the whole bundle precached, a
white `theme_color` on a dark app.

**Decision:** A recipe, not part of the templates: [06 › Progressive web app](06-frontend-nuxt.md#progressive-web-app-opt-in)
and the files in `shared/frontend/pwa/`. Installable and online-only: a new version waits for the
user ("Reload"), no navigation fallback, only the build's scripts, styles and fonts cached, the
module's registration only, an install offer and the iPhone hint. Push notifications come later.
The module stays on 1.x until Bun has `node:module`'s `findPackageJSON`, which 2.x needs. The recipe
was built and served in a copy of nuxt-app, under Bun.

**Rejected:**

- In every template: most apps aren't installed, and a service worker is one more cache to reason
  about.
- Offline pages: a server-rendered app with signed-in data has no app shell to fall back to.
- 2.x now: Nuxt doesn't start under Bun with it; running Nuxt under Node for one module goes
  against the Bun-only tooling (02).
- A hand-written manifest without a service worker: installable from the browser's menu only;
  Chrome makes its own install offer only with a service worker that handles requests.

## 57. Changes to how an account signs in are emailed

**Context:** A stolen session can add a passkey, link a provider or create an API key, and come back
through it after the session is gone. Nothing told the owner. ASVS 4.0.3 2.5.5 asks for a notice
whenever an authentication factor changes.

**Decision:** Every change to how an account signs in (its password, second factors, passkeys,
providers, API keys) emails the account, once the change has committed. An administrator's change
says so. A provider that moves the account's address, at a sign-in or when it is linked, tells the
old one (#67), deleting the account sends a last notice (#63), and the advice names API keys, which
outlive a stolen session. Best-effort: nothing without email. See
[10 › Security notices](10-auth.md#security-notices).

**Rejected:**

- A notice for every sign-in: mostly noise; the account's session list shows them.
- Only a list in the app: whoever has the session sees it first, and the owner may never look.
- Notices for the display name and other profile fields: they let no one in. A new email address
  already notifies the old one, also when an administrator set it.

## 58. A reset link needs the second factor too

**Context:** A reset link set a new password on its own. On an account with a second factor the
next sign-in still asked for it, so the mail alone let no one in, but whoever read the mail could
change the password and with it end every session and API key of the owner.

**Decision:** On an account with a second factor, a reset link sets a new password only together
with it: an authenticator code, a recovery code or a passkey. A code is checked in the transaction
that sets the password, so it is used up only with the change. A request without a second factor
answers 202 with the account's methods, as the sign-in does. A wrong typed code counts toward the
account's one limit, shared with the sign-in and the confirmation. A passkey isn't counted there
(#61), but a link takes 10 of them within 15 minutes, because checking each is work. It is checked
before the new password is hashed: a made-up answer must not cost a hash. Admin `setup` links work
the same way. See [10 › Password reset](10-auth.md#password-reset).

**Rejected:**

- Removing the second factors with a reset: the mail alone would then be enough to take the
  account.
- Signing in right after a reset with a second factor: it would spare the second code, but a reset
  doesn't sign in without one either; one way for both.
- Checking only at the next sign-in, as before: it protects the account, not the password.

## 59. Charts are inline SVG, without a library

**Context:** Dashboards in the ecosystem (uptime bars, host metrics, statistics) each drew their
own charts, or would have pulled in a chart library the guide doesn't name. LAVIAC's admin
dashboards ended up with three small components that cover what was needed.

**Decision:** The guide ships those three as optional shared components (`ChartTimeSeries`,
`ChartColumns`, `ChartMeter`): inline SVG and HTML, one series per chart in `primary-*`, a
readout on hover and keyboard focus, and the data again in a screen-reader table. The templates
don't use them; a project copies them when a dashboard needs them. See
[15 › Charts](15-design-system.md#charts).

**Rejected:**

- A chart library (Chart.js, ECharts, unovis): tens to hundreds of KB for a few lines and columns, its own
  theming to bend to the dark slate palette, and accessibility left to each project.
- The components in every template: most apps have no metrics, and unused copies would drift.
- Multi-series charts with legends: hard to read on a small dashboard card; small multiples say
  the same more clearly.

## 60. Linking by email needs a verified or admin-entered address

**Context:** With `linkByEmail`, a provider's sign-in linked the account with the same address
whenever the provider said it had verified that address. The account's side was never checked. An
address anyone can type into the app (a change made while email is off, an account another provider
created from an address it didn't verify, the initial admin's placeholder `admin@<host>.local`)
handed the account to whoever holds that address at the provider.

**Decision:** A provider links by email only to an account whose address its owner proved
(`email_verified_at`: a confirmation link, an invitation, a sign-up) or an admin entered
(`users.email_set_by_admin`, set when an admin creates the account, changes its address or confirms
it (#74), cleared when the user or a provider changes it). Any other match is refused with 409, and its owner links
the provider by hand. The rules on a second factor and on one identity per provider stay. The
migration adds the column, and existing accounts start as not admin-entered. See
[10 › Sign-in with a provider](10-auth.md#sign-in-with-a-provider).

**Rejected:**

- The provider's `email_verified` alone, as before: it says the provider's user controls the
  address, not that the app's account belongs to them.
- Dropping `linkByEmail`: deployments that turn password sign-in off need it for the accounts an
  admin creates.

## 61. Wrong codes share one count per account; passkeys don't count

**Context:** Wrong second-factor codes were counted apart at the sign-in, at a password reset and at
the confirmation of sensitive actions, and checked after an `await`: 30 to 40 wrong codes sent at
once to the reset were all checked. The sign-in's limit per account also blocked passkeys, so
someone who knew the password could lock the owner out.

**Decision:** One count of wrong typed codes (authenticator app or recovery code) per account, 5
within 15 minutes, shared by the sign-in's second step, a password reset's second factor and the
confirmation of sensitive actions. `TwoFactor.tryCodeAttempt` counts a code before it is checked,
in one synchronous step with the limit, and gives it back when it was right. Reaching the limit
emails the owner once per window. Passkeys aren't counted and still work past the limit: they can't
be guessed (only a reset link limits them, for the work each one is: #58). The sign-in keeps its
limits per client and per sign-in. Confirming a new authenticator app isn't counted: it has its own
limit (10 within 15 minutes), and a setup expires after 15 minutes. Someone who knows the password
can block typed codes for 15 minutes at a time; the passkey still works and the owner hears of it.
See [10 › Two-factor authentication](10-auth.md#two-factor-authentication).

**Rejected:**

- A count per route: three routes would give three times the guesses.
- Counting passkeys: a failed passkey isn't a guess, and blocking passkeys would give whoever has
  the password a way to lock the owner out.
- Counting setup codes: they are typos of whoever holds the new secret, who is signed in already.

## 62. Wrong current passwords are limited per account

**Context:** The routes that ask for the current password (a new username or email, a password
change, second factors, passkeys, providers) checked it without a limit. A stolen session could
guess the password as fast as argon2 allows, and nothing told the owner.

**Decision:** 5 wrong current passwords per account within 15 minutes, across all those routes.
Then 429 with `Retry-After`, for the right password too, and an email to the owner once per window.
An attempt is counted before the hash is checked and given back when the password is right. The
session stays signed in. Routes that also need a recent second factor check it first, so a session
without one can neither guess nor use up the owner's tries. See
[10 › Current password](10-auth.md#current-password).

**Rejected:**

- Signing the session out at the limit: a 401 signs the frontend out, and the owner's own typos
  would do the same.
- A limit per client: whoever guesses holds one of the account's sessions; the address says
  nothing about them.

## 63. Deleting an account and handing one over need a fresh confirmation

**Context:** `DELETE /v1/account` deleted an account with its session alone, unless the account had
a second factor, and told no one. An admin's temporary password, password link and two-factor
reset worked with an API key, or with a session whose second factor was hours old, and each can
hand the admin, or whoever holds the admin's session, a way into the account.

**Decision:** Deleting one's own account is `POST /v1/account/delete` with the current password
(where none is asked for: a sign-in in the last 10 minutes) and, with a second factor, one confirmed
in the last 10 minutes, checked first. The account's address gets a last notice. An admin's temporary
password, password link (which comes back to the admin when email is off) and two-factor reset need
the acting admin's signed-in session (API keys are refused) and, if they have a second factor, one
confirmed in the last 10 minutes; #69 adds making an admin and changing another account's address.
`DELETE /v1/account` is gone: a security fix that breaks directly (#26). See
[10 › Deleting your account](10-auth.md#deleting-your-account) and
[› Account states](10-auth.md#account-states-and-user-management).

**Rejected:**

- `DELETE` with the password in its body: some clients and proxies drop it.
- `DELETE /v1/account` as a deprecated alias: it would keep open what the change closes.
- API keys for the hand-over actions: a key signs in without a second factor.

## 64. A password change and the first second factor rotate the session

**Context:** A password change kept the current session (#40), and the account's first second
factor ended the other sessions but kept this one. Both kept its token, so a copy someone had taken
before kept working after the owner reacted.

**Decision:** Both give the current session a new token in the transaction of the change
(`SessionHandler.rotateSession`): the same row with a new id and hash, keeping when it started, its
proven second factor and its browser. The response carries `session_token`, which the frontend
keeps (`replaceSessionToken`). API keys stay, and the success message and the notice say to review
them. A client that ignores `session_token` is signed out after the change. See
[10 › Session rotation](10-auth.md#session-rotation).

**Rejected:**

- Ending this session too: after a forced change the user would sign in again with what they just
  typed (#40).
- Deleting the API keys: every password change would break the user's integrations; the user knows
  which keys are theirs.
- A new session row: the absolute limit would start again.

## 65. Invitations need an inviter who can still invite

**Context:** An invitation grants a role, which only an admin may grant. When its admin was demoted,
disabled or deleted, it kept working, and an account could still be created with a role nobody
stood behind.

**Decision:** Demoting, disabling or deleting an admin (also deleting their own account, or a
provider's role sync taking the role) revokes the invitations they sent that aren't accepted, each
audited as `invitation.revoke` with a reason. Inspecting and accepting check that the inviter still
exists, is an admin and isn't disabled, which also covers a change made outside the routes. Sending
an invitation again makes the sending admin its inviter: the mail names them.

Links to choose a password that an admin made end the same way (`password_resets.issued_by`): when
they can't be emailed they come back to the admin, who could make one for another admin's account
just before losing the role, and use it afterwards. `AdminGrants.revoke` does both. See
[10 › Invitations](10-auth.md#invitations).

**Rejected:** revoking alone, or checking alone. Revoking misses a role changed outside the routes
(in the database, say); checking alone leaves dead invitations in the admin's list with nothing in
the audit log to say why.

## 66. Email links carry their token in the fragment

**Context:** Reset, setup, invitation and confirmation links carried their token in the query
(`?token=…`). The query reaches the server that renders the page and every proxy in front of it,
whose access logs keep it.

**Decision:** Links carry the token in the URL fragment (`#token=…`), which browsers never send. The
pages read it in the browser once mounted (`useLinkToken`), remove it from the address, and send it
to the API only in a POST. Links sent before keep working: the pages fall back to `?token=…`. Pages
from before the change don't know the fragment, so they are updated first, or together with the
backend (#26). See [10 › Links with a token](10-auth.md#links-with-a-token).

**Rejected:**

- The query, kept out of the logs: every proxy and log shipper would have to be set up for it, and
  one missed would keep the tokens.
- Trading the token for a cookie on the first request: that request would still carry it in its
  address.

## 67. Providers keep the username in step only with `syncUsername`

**Context:** `syncProfile` made the username, display name and email follow the provider at every
sign-in. The username is how the user signs in with a password, and a provider's username can
change; following it renamed accounts under their owners.

**Decision:** `syncProfile` keeps the display name and email in step. The username follows too only
with a per-provider setting, `syncUsername` (default `false`; it needs `syncProfile`).
`GET /v1/account` lists the fields a provider keeps (`profile_managed_fields`), and only those are
locked. Projects that want the username to follow set `syncUsername: true`. When a provider moves
the address, the new one is verified only if the provider says so, and the old address is told.
It moves the address when it is linked and when its own value changed since the last sign-in, not
whenever the two differ: otherwise an admin's correction would be undone at the next sign-in, and two
linked providers would take turns, each time telling the old address that someone changed it.
See [10 › Sign-in with a provider](10-auth.md#sign-in-with-a-provider).

**Rejected:**

- The username in step by default: an account's way to sign in would change under it.
- Never the username: an organisation that manages names at its provider wants them in step.

## 68. In-memory stores are capped, and a flood pushes out its own entries

**Context:** Pending sign-ins, passkey challenges and provider sign-ins lived in plain maps. One
session made 10,100 passkey option requests in 3.5 seconds and pushed out another user's challenge,
breaking their passkey sign-in. Anyone could grow the maps, and a cap on a whole map alone would end
other people's sign-ins in progress.

**Decision:** Each such store is a `BoundedStore`: 10,000 entries that expire, and a new one always
gets in. Where an entry has an owner (a session, a reset link, one client of an account), the owner
keeps a few, and one more ends that owner's oldest. When the store is full, the group with the most
entries (an account, or a client's network) gives up its oldest, so a flood pushes out its own.
Pending sign-ins are limited per account and client, so someone else who knows the password can't
end the owner's. Stores that anyone can fill (passkey sign-ins without a username, provider
sign-ins) are separate from those of signed-in users and pending sign-ins. The option and start
routes are rate-limited; adding a passkey asks for the current password instead. No raw sign-in token
is kept. One process only: several instances need a shared store. Clients without a known address
are one group, and so is everyone behind a proxy while `API_TRUST_PROXY` is off: there, a flood ends
everyone's passkey and provider sign-ins in progress. See
[10 › State in memory](10-auth.md#state-in-memory).

**Rejected:**

- Refusing a new entry when the store is full (503): one host could fill it and lock everyone out for
  15 minutes.
- Ending the oldest entry of all: one flood would end everyone's sign-ins in progress.
- A limit per client for sign-ins without a username: people behind one address would end each
  other's.
- A database table: a write per challenge for state that lives five minutes, and it would need the
  same caps.

## 69. Making an admin and changing an address need a fresh confirmation too

**Context:** #63 covered the admin actions that set or remove how an account signs in. With an
admin's API key, or a stolen admin session whose second factor was hours old, one could still make a
new admin, who has no second factor yet, and use that account for the covered actions. And whoever
changes an account's email address receives its reset links.

**Decision:** Creating, promoting and inviting an admin (also sending such an invitation again) and
changing another account's email address need what the actions of #63 need: the acting admin's
signed-in session and, if they have a second factor, one confirmed in the last 10 minutes. An API key
can still create and invite normal users and change the other fields. See
[10 › Account states](10-auth.md#account-states-and-user-management).

**Rejected:**

- The confirmation for every admin write: scripts could no longer create users, and disabling an
  account, say, gives nobody a way in.
- API keys for these actions: a key signs in without a second factor.

## 70. Nothing asks for the password while password sign-in is off

**Context:** With `AUTH_LOCAL_LOGIN=false` (#54), an account that still had a password confirmed
changes with it. Nobody uses that password in this mode, and nobody can reset it: whoever had
forgotten it was locked out of their own settings.

**Decision:** While password sign-in is off, every account confirms changes like one without a
password (#50): with a sign-in or a second factor from the last 10 minutes. A password sent anyway is
ignored. `asks_current_password` in `GET /v1/account` tells the frontend whether to ask. See
[10 › Turning password sign-in off](10-auth.md#turning-password-sign-in-off).

**Rejected:**

- Asking the accounts that still have a password: the problem above.
- Deleting the passwords once the setting is off: turning it on again is the way back in, and needs
  them.
- Asking for nothing: a stolen session could then add its own way into the account (#49).

## 71. Sign-ups choose the password after the mail

**Context:** The sign-up form asked for a username and a password next to the address, and the
mailed link confirmed them. Anyone can type in someone else's address: an owner who opened that link
got an account whose password a stranger knew, and until then the stranger's sign-up stood in the
way of their own.

**Decision:** The form asks only for the address. Whoever opens the link in that mailbox chooses the
username, display name and password, so a stranger's sign-up can neither take an address nor block
it. Every request mails a link of its own, at most one per address and 15 minutes. All of them work
until they expire, and using one ends the others. See [10 › Registration](10-auth.md#registration).

**Rejected:**

- The username and password in the form, with the mail naming them: the owner has to notice that
  someone else chose them.
- One link per address, where a newer one ends the older: a stranger could keep ending the owner's.

## 72. A reset on an unconfirmed address unlinks the providers

**Context:** With `createUsers`, a provider's first sign-in makes an account from the address the
provider gives, verified or not (Entra ID never says). Someone could make one with another person's
address. Its owner, told at the sign-up that they already have an account, reset the password and
used it, while the first person's provider link still signed in to it.

**Decision:** A reset link that was mailed proves the address, so using it sets `email_verified_at`.
If nobody had confirmed the address before and no admin had entered it, the reset also unlinks every
provider. (An admin can also confirm it since #74.) The notice names them and says how to link them
again. Whoever used such a provider rightfully, as with Entra ID, signs in with the new password once
and links it again. See
[10 › Password reset](10-auth.md#password-reset).

**Rejected:**

- Creating accounts only for verified addresses: Entra ID users would get none. `emailDomains` is
  there for deployments that want that.
- Only telling the owner about the link: the notice comes with the reset they asked for, and few
  would look for a stranger's way in.
- Unlinking at every reset: for a confirmed address, the links are the owner's own.

## 73. Only a 401 ends the frontend's session

**Context:** Any failure to load the account counted as "not signed in". While the API restarted or a
proxy answered in its place, the guard cleared the session cookies and sent everyone to the login
page: each deployment signed out whoever was using the app, "Remember me" or not.

**Decision:** Only a 401 for the token ends the session. After any other failure the cookies and a
loaded account stay (`useUserInfoStore().loadFailed`), and a protected page answers with a 503 error
page that says so; a reload continues. Public pages open as for a visitor. See
[10 › Frontend session handling](10-auth.md#frontend-session-handling).

**Rejected:**

- Opening the protected page without the account: every page and the guard's admin and onboarding
  checks would need to handle a missing user.
- Retrying in the guard: it holds up the navigation, and the page's own requests would fail too.

## 74. Admins confirm an address and unlink a provider

**Context:** Two refusals of a provider sign-in (#60) could only be solved with SQL: an address that
nobody confirmed, and the old link of a person whose account the provider made anew. With password
sign-in off, such a person has no other way in.

**Decision:** The admin's user page confirms the address (`POST …/email/confirm`) and unlinks a
provider (`DELETE …/oidc/:linkId`). Either can put someone else in the account, whoever has the
address at the provider, so both need the admin's fresh confirmation, like a new address does (#69).
Details:

- Confirming sets `email_set_by_admin`, not `email_verified_at`: the owner still hasn't shown that
  they receive its mail. The request names the address the admin checked, so a change by the user in
  between is refused instead of confirmed.
- As with an address an admin entered, a later reset then keeps the account's providers (#72). The
  dialog therefore says that everyone who can sign in today still can.
- Unlinking ends the user's sessions: the reason may be that the linked identity isn't theirs. It is
  refused for the last way to sign in, as a two-factor reset is.
- The user gets an email about the unlinking. Nothing changes for them when their address is
  confirmed; the provider that is linked by it later sends its own notice.

See [10 › Account states and user management](10-auth.md#account-states-and-user-management).

**Rejected:**

- Marking the address verified: that says its owner receives the mail, which nobody has shown.
- One button for both: they solve different refusals, and either alone can be the wrong one.

## Known future work (not yet decided)

These gaps surfaced during the audit but are out of scope for this pass; record a decision here when
taken: accessibility/contrast standards, i18n/localization, observability/metrics, pagination
envelope extension, and a backup module beyond the recipe in #55. (Publishing `shared/` as
packages: not for now, see #32.)

**Nuxt 5 (Nitro 3), then the client IP.** The templates stay on Nuxt 4 with Nitro 2 until Nitro 3
is stable, with no early opt-in: Nuxt 4.7 can build with Nitro 3, but calls that highly
experimental, and the test below still hit bugs. Upgrade the Nuxt templates as soon as Nuxt 5,
built on a stable Nitro 3, is released. Then redo the client IP: Nitro 3's Bun server passes the
client's socket address to `getRequestIP()`, which the full-stack shape lacks today, so both shapes
can check that `X-Forwarded-For` / `X-Real-IP` really come from the reverse proxy instead of
trusting them whenever `API_TRUST_PROXY` is set. Until then the client IP works as described in
[10 › Client address](10-auth.md#client-address).

A test on 2026-12-11 (Nuxt 4.7.1 with `nitro` 3.0.261103-rc in `package.json`) found what the
upgrade needs:

- oxc, Rolldown's TypeScript compiler, breaks a bare reference to a member of another block of the
  same namespace. The templates now use full names
  ([03](03-naming-and-typescript.md#zod-schemas-with-paired-zinfer-types)); projects must check
  theirs before upgrading (Iventworks, LAVIAC and X-Ray had such references).
- `bun run typecheck` fails in the generated API client (`client/utils.gen.ts`) against Nitro 3's
  `$fetch` types. It needs a `@hey-api/openapi-ts` / `@hey-api/nuxt` release that supports them
  (0.99.0 / 0.2.1 don't).
- `nuxt dev` answers every server route with 503 when Nitro builds with Rolldown;
  `NITRO_BUILDER=rollup` in the `dev` script works around it. Nuxt traces this to rolldown#9548,
  closed on 2026-12-07: check again once Nitro ships a newer Rolldown.
- Server code: `toWebRequest(event)` becomes `event.req`, `defineNitroPlugin` from
  `nitropack/runtime` becomes `definePlugin` from `nitro`, and `nitro.esbuild` goes (ignored).
- Otherwise the production build worked: rendering, the API, icons, compressed assets, the startup
  plugin, and the client IP reached the login limiter.

**TypeScript 7 for the Nuxt templates.** The backend template is on TypeScript 7; the Nuxt
templates stay on 6 because vue-tsc doesn't support 7 yet, and on Bun they don't type-check
`.vue` files at all (see [06 › Type checking](06-frontend-nuxt.md#type-checking)). Upgrade them
once vue-tsc supports TypeScript 7, and update the guide with it.

**`bun check` instead of `tsc`.** Bun 1.4.3 added `bun check`, a built-in TypeScript 7 type checker
that never writes files and exits 1 on errors. Tested on 2026-10-18 against the `typecheck` configs
of this repo (TypeScript 5.9), backend-service (7) and the four Nuxt templates (6): it reported the
same errors as each project's own `tsc` for planted mistakes — type mismatches,
`noUncheckedIndexedAccess`, `verbatimModuleSyntax`, an unused `@ts-expect-error`, Bun globals,
template imports — and ran 2.5× (backend-service, already on the native TypeScript 7) to about 10×
faster. Two problems block it today:

- Every project has the Biome `check` script ([02](02-tooling.md#biome-formatter--linter)), and a
  `package.json` script wins over the built-in, so `bun check` runs Biome. The documented escape,
  `bun check --no-script`, only works from Bun 1.4.4 (verified on 1.4.4-canary.1); 1.4.3 passes the
  flag on to Biome.
- The only workaround on 1.4.3, `bun --check --tsconfig-override=<config>`, is unsafe: Bun 1.4.2
  prints its help and exits 0 (a silent pass), and the flag form ignores `--project`.

Once Bun 1.4.4 is released, replace `tsc -p <config>` with `bun check --no-script -p <config>` in
every `typecheck` script (the Nuxt templates keep `nuxt typecheck` in front), keep the `typescript`
devDependency for editors and vue-tsc, and require Bun ≥ 1.4.4 — an older Bun then fails loudly,
because Biome rejects `--no-script`. The gain is largest where `tsc` is the whole check
(backend-service, cli-tool, this repo). In the Nuxt templates the `tsc` step takes 1–5 s, while
`nuxt typecheck` (vue-tsc) took ~40 s in nuxt-app. `bun check -b` checks the same Nuxt projects
(app, server, shared, node) in under a second and, like today's Bun-run vue-tsc, skips `.vue`
files — but replacing vue-tsc would give up the route to `.vue` checking (the item above), so
decide that separately.

If a project needs to diverge from this guide (different license, a new library, a genuine reason for
ESLint, etc.):

1. Discuss it and record the decision in this repo or the project's `CLAUDE.md`.
2. Update the relevant `docs/` page with the exception and why.
3. Do not let local drift silently spread to new repos without revisiting the decision.

The principle is: **codify reality, then decide the divergences.** When reality changes, update
the guide first.
