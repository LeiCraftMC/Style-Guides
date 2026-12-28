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
| `/auth/signup` | `auth` | Sign up with an email address, while registration isn't `closed` (`AUTH_REGISTRATION`); says so otherwise |
| `/confirm/signup` | `auth` | Finish a sign-up, behind the mailed link (`#token=…`): username, display name, password |
| `/confirm/email` | `auth` | Confirm an email address (`#token=…`) |
| `/invitation` | `auth` | Accept an admin's invitation (`#token=…`) |
| `/oidc/callback/<provider>` | `auth` | Where a sign-in provider sends the browser back |
| `/welcome` | `onboarding` | One-time onboarding after the first login |
| `/dashboard`, `/dashboard/settings`, `/dashboard/settings/security`, `/dashboard/apikeys` | `dashboard` | Overview, profile and email, password, two-factor, sessions and account deletion, API keys |
| `/dashboard/admin/users`, `/dashboard/admin/invitations`, `/dashboard/admin/signups`, `/dashboard/admin/audit-log` | `dashboard` | Admin-only: users, invitations, sign-ups, audit log |

Who may open what is set by the constants at the top of `app/middleware/auth.global.ts`:
`HOME_ROUTE`, `PROTECTED_PREFIXES`, `ADMIN_PREFIXES`, `PUBLIC_ROUTES`, `ONBOARDING_ROUTE`,
`PASSWORD_CHANGE_ROUTE`, `SECOND_FACTOR_SETUP_ROUTE` and `REQUIRE_ONBOARDING`.

What to change for an app that is entirely behind login, and what to delete for one without
onboarding, sign-ups or an admin area:
[docs/06 › What the templates ship](https://github.com/LeiCraftMC/Style-Guides/blob/main/docs/06-frontend-nuxt.md#what-the-templates-ship).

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