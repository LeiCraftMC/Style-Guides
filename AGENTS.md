# AGENTS.md — operating manual for AI coding agents

You are an AI coding agent working in a **LeiCraftMC** repository
(`git.leicraftmc.de/LeiCraftMC` / `github.com/LeiCraftMC` namespace — LeiOS, Delivr, NowIP,
NetIgnite, Vault, MindCode, the LeiCraftMC sites, …). This file tells you how to work here. The
authoritative detail lives in [`docs/`](docs/); this is the short version.

## Before you write any code

1. Read [`docs/00-overview.md`](docs/00-overview.md), then the page(s) relevant to your task:
   backend → [`04`](docs/04-backend-hono.md) + [`05`](docs/05-api-contract.md) + [`08`](docs/08-database.md);
   frontend → [`06`](docs/06-frontend-nuxt.md) + [`07`](docs/07-state-and-data.md);
   CLI/infra → [`11`](docs/11-cli-and-infra.md); tests → [`12`](docs/12-testing.md);
   git/CI/deploy → [`13`](docs/13-git-and-ci.md) + [`14`](docs/14-deployment.md).
2. Match the **existing** code in the repo you're in. This guide codifies that style; when the repo
   and the guide disagree on a minor point, follow the repo and flag it. Do not import generic
   internet patterns (Pinia, ESLint, `@hono/zod-validator`, REST "best practices", etc.) that the
   ecosystem does not use.

## Non-negotiable rules

- **Never hand-edit `*.gen.ts`** or anything under `app/api-client/`. These are generated from the
  backend's OpenAPI spec by `bun run api-client:generate`. If the contract is
  wrong, fix the backend route + Zod schema and regenerate.
- **Every API response uses the `{ success, code, message, data }` envelope** via the `APIResponse`
  helper — never raw `c.json(...)`. See [`docs/05-api-contract.md`](docs/05-api-contract.md).
- **Validate with Zod** through `hono-openapi`'s validator —
  `import { validator as zValidator } from "hono-openapi"` (not `@hono/zod-validator`) — so the
  schema is reflected in the OpenAPI spec. See [`docs/04-backend-hono.md`](docs/04-backend-hono.md).
- **The core files already exist in [`shared/`](shared/)** (verbatim template copies at the same
  paths) — `Logger`, `ConfigHandler`/`CS`, `APIResponse`, spec helpers, `AuthHandler`, `useAPI`, the
  stores + route guard, `AbstractStore`, the dashboard components, the compile scripts, CI/Biome/
  tsconfig configs. Feature modules (email, tasks, cron, crypto, …) live in [`templates/`](templates/).
  Copy them in; do not re-invent.
- **Format with Biome** before finishing. The repo has a `biome.json`; run `bun run check:ci`.
- **Conventional Commits** only: `feat:`, `fix:`, `chore:`, `docs:`, `refactor:`, `test:`, with an
  optional scope (`feat(api): …`). No casual messages.

## Backend (Hono + Zod + OpenAPI + Drizzle)

- Static `API` class with `init(frontendUrls, disableDocs)`/`start`/`stop`/`getApp`; `prettyJSON` →
  `cors` → `onError` (never leak Zod details) → versioned routers (auth middleware per version) →
  `/docs/v1` + `/health`. Standalone services call `API.start()` (`Bun.serve`); the full-stack
  template mounts `API.getApp()` under `/api` in Nitro instead.
- Routes live in `routes/<resource>/{index.ts, model.ts}`. `model.ts` groups Zod schemas in a
  `namespace <ResourceModel>.<Operation>` with paired `export type X = z.infer<typeof X>`.
- Derive request/response schemas from Drizzle with `drizzle-zod` (`createSelectSchema` / `createInsertSchema`
  + `.omit()/.extend()/.partial()/.refine()`). A request body that writes a table lists its fields
  with `.pick()`, never `.omit()`.
- Writes that belong together go in `DB.transaction((tx) => …)`. The callback is **synchronous**:
  `.run()` / `.get()` / `.all()`, no `await`; hash passwords before it
  ([`docs/08`](docs/08-database.md#transaction-boundaries)).
- Security-relevant changes write an audit entry with `AuditLog.record(c, event, tx)` inside their
  `DB.transaction` ([`docs/10`](docs/10-auth.md#audit-log)).
- A list that can grow returns `{ items, total }` (or `{ items, next_cursor }`); never change an
  existing response's shape — add a new path and deprecate the old one
  ([`docs/05`](docs/05-api-contract.md#list-responses)).
- Emails are stored lower-cased and looked up by `lower(email)`. Every route that sets a password
  also checks `UserDataPolicies.isCommonPassword`
  ([`docs/10`](docs/10-auth.md#password-policy)).
- Routes that change second factors, give lasting access (API keys, linked providers), delete an
  account, hand one over (an admin's password link, temporary password, two-factor reset, another
  email address) or make an admin (create, promote, invite) check `TwoFactor.isConfirmed(session)`
  first ("sudo mode"; [`docs/10`](docs/10-auth.md#two-factor-authentication)), then the current
  password where they ask for it (`refuseUnconfirmed`: an account that has none to give confirms
  with a recent sign-in).
- Public flows never tell whether an email address has an account. Email links carry their token
  in the URL fragment (`#token=…`); it goes to the API in POST bodies, and opening a link uses
  nothing up: the pages act on a click or a sent form ([`docs/10`](docs/10-auth.md#links-with-a-token)).
- Document with `APIRouteSpec.authenticated/unauthenticated` + `APIResponseSpec.*`; centralize tags
  in `DOCS_TAGS`.

## Frontend (Nuxt 4 + NuxtUI v4 + Tailwind v4)

- Nuxt 4 `app/` srcDir. `app.vue` = `<UApp><NuxtLayout><NuxtPage/></NuxtLayout></UApp>`.
- Tailwind v4 CSS-first in `app/assets/css/main.css` (`@import "tailwindcss"; @import "@nuxt/ui";`,
  any `@plugin` after the imports) — **no `tailwind.config.js`**. Dark-only.
- All API access through the `useAPI` composable (wraps the generated SDK); state through
  `AbstractStore` over `useState` (SSR-safe; stores in `app/composables/stores/`). Do **not** use raw
  `$fetch`/`useFetch` for the API, and do **not** use static `reactive()` stores (they are not SSR-safe).
- Access rules live in the constants of `app/middleware/auth.global.ts`. Reference components by
  their auto-import names (`LayoutHeader`, `DashboardDataTable`, …) and read the Biome/Vue notes in
  [`docs/06`](docs/06-frontend-nuxt.md) before running Biome fixes on `.vue` files.

## Tooling & finishing

- Bun runtime; `bun test`; `bun run format`; `bun run typecheck` (backend/CLI: `tsc` against
  `tsconfig/tsconfig.typecheck.json`; Nuxt: `nuxt typecheck` + `tsc`). `bun check` runs the Biome
  `check` script — it does not type-check.
- Before declaring done: `bun run check:ci` clean, `bun run typecheck` passes, `bun test` passes.
- Use the newest release of every dependency. If something only works on an old version, update the
  package rather than coding around it. Never update blindly: read the changelog of every major
  for breaking changes, then run all checks and a build ([`docs/02`](docs/02-tooling.md#updating-safely)).
- If you created a new project from a template, replace `<ProjectName>`, the `APPPREFIX` /
  `appprefix` prefixes, the `<PREFIX>` cookie name and the default port, and fill in the
  **Style guide sync** section of its `AGENTS.md` (template, guide commit, date).
- To sync a project with the guide, start from the commit in that section: apply what changed
  since then in `templates/<template>/`, `shared/` and `docs/` where it fits, then update the commit
  and date ([`docs/16`](docs/16-ai-tooling.md#syncing-a-project-with-the-guide)).

When unsure about a convention, search [`docs/`](docs/) and [`shared/`](shared/) first.