# <ProjectName> Full-stack Nuxt App

Full-stack template: Nuxt 4 frontend **and** a Hono backend living in `server/`, mounted at `/api`.

## Stack

- Nuxt 4 (`app/` srcDir) + NuxtUI v4 + Tailwind v4 (CSS-first)
- Hono + Zod + `hono-openapi` (Scalar) in `server/`, mounted at `/api` via a catch-all Nitro route
- Drizzle ORM + `bun-sqlite`
- Bun runtime (Nitro `bun` preset)
- Biome formatter/linter
- AGPL-3.0

## Setup

```bash
bun install
cp example.env .env
# Default port 12520 (package.json + example.env). Give each app its own port — see docs/02 — Ports.
bun run dev
```

The dev server boots Nuxt; the `server/plugins/startup.ts` Nitro plugin initializes the DB and the
Hono `API` on boot. Endpoints are at `/api/v1/**`, `/api/health`, `/api/docs/v1`.

## API client

Generate the typed client from the backend's OpenAPI spec. The script boots the API in-process
(`scripts/api-client-generate.ts`), so no dev server is needed:

```bash
bun run api-client:generate
```

## Frontend

The template ships a complete app shell. Delete whatever your project doesn't need.

| Route | Layout | What it is |
| --- | --- | --- |
| `/` | `default` | Marketing landing page (hero, features, how-it-works, CTA) |
| `/auth/login`, `/auth/forgot-password`, `/auth/reset-password` | `auth` | Login and password reset |
| `/auth/signup` | `auth` | Sign-up, while registration isn't `closed` (`AUTH_REGISTRATION`); says so otherwise |
| `/confirm/signup`, `/confirm/email` | `auth` | Confirm a sign-up or an email address (`?token=…`) |
| `/invitation` | `auth` | Accept an admin's invitation (`?token=…`) |
| `/welcome` | `onboarding` | One-time onboarding after the first login |
| `/dashboard`, `/dashboard/settings`, `/dashboard/settings/security`, `/dashboard/apikeys` | `dashboard` | Overview, profile and email, password, two-factor, sessions and account deletion, API keys |
| `/dashboard/admin/users`, `/dashboard/admin/invitations`, `/dashboard/admin/signups`, `/dashboard/admin/audit-log` | `dashboard` | Admin-only: users, invitations, sign-ups, audit log |

Who may open what is set by the constants at the top of `app/middleware/auth.global.ts`:
`HOME_ROUTE`, `PROTECTED_PREFIXES`, `ADMIN_PREFIXES`, `PUBLIC_ROUTES`, `ONBOARDING_ROUTE`,
`PASSWORD_CHANGE_ROUTE`, `SECOND_FACTOR_SETUP_ROUTE` and `REQUIRE_ONBOARDING`.

Trimming it down:

- **Everything behind login (no public landing page):** set `PROTECTED_PREFIXES = ["/"]` and
  `HOME_ROUTE = "/"`, and replace `pages/index.vue` with your app's home (for example the dashboard
  overview).
- **No dashboard:** delete `layouts/dashboard.vue`, `pages/dashboard/` and `components/dashboard/`,
  remove the Dashboard links from `components/layout/Header.vue` and `Footer.vue`, and point
  `PROTECTED_PREFIXES` at your protected pages.
- **No onboarding:** set `REQUIRE_ONBOARDING = false`, or delete `pages/welcome.vue`,
  `layouts/onboarding.vue`, `composables/stores/useOnboardingStore.ts` and the onboarding block in
  the guard.
- **No sign-up:** registration is `closed` by default, which hides the link and the admin page's
  menu entry. To drop the code too, delete `pages/auth/signup.vue`, `pages/confirm/signup.vue`,
  `pages/dashboard/admin/signups.vue` and their entries in `pages/auth/login.vue` and
  `layouts/dashboard.vue`.
- **No admin area:** delete `pages/dashboard/admin/`, `components/dashboard/admin/`,
  `components/dashboard/AuditLogTable.vue`, the Admin group in `layouts/dashboard.vue` and the
  "Manage Users" entry in `components/dashboard/UserMenu.vue`.

Placeholders to replace: `ProjectName` (texts, SEO titles, logo), `<PREFIX>` (session cookie name
in `composables/useAppCookies.ts`), and the links in `components/layout/Footer.vue`.

## Scripts

- `bun run dev` — dev server on port 12520 (frontend + API)
- `bun run build` — production build (single `.output/`, Bun preset)
- `bun run start` — run the built server
- `docker/` — production image: `.output/` + `drizzle/migrations` on `oven/bun`; `docker-compose.yml` pulls the registry image
- `bun run api-client:generate` — regenerate the typed API client
- `bun run db:generate` / `db:migrate` — Drizzle migrations
- `bun run check` / `bun run format` — Biome check / format
- `bun run typecheck` — `nuxt typecheck` + `tsc` (includes `server/`)
- `bun test` — run tests

## Structure

See the LeiCraftMC style guide:

- [docs/01-project-structure.md](https://github.com/LeiCraftMC/Style-Guides/blob/main/docs/01-project-structure.md) — the full-stack Nuxt shape
- [docs/04-backend-hono.md](https://github.com/LeiCraftMC/Style-Guides/blob/main/docs/04-backend-hono.md) — Mounting Hono in Nitro
- [docs/06-frontend-nuxt.md](https://github.com/LeiCraftMC/Style-Guides/blob/main/docs/06-frontend-nuxt.md)

## License

AGPL-3.0