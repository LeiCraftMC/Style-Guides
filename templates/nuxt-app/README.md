# <ProjectName> Nuxt App

Frontend template for LeiCraftMC projects.

## Stack

- Nuxt 4 (`app/` srcDir)
- NuxtUI v4 + Tailwind v4 (CSS-first)
- Bun runtime
- Biome formatter/linter
- AGPL-3.0

## Setup

```bash
bun install
cp example.env .env
# Default port 12510 (package.json + example.env). Give each app its own port — see docs/02 — Ports.
bun run dev
```

## API client

Generate the typed client from the backend's OpenAPI spec. The backend (backend-service template)
must be running on port 12500 with its docs enabled:

```bash
bun run api-client:generate   # openapi-ts + patch (scripts/api-client-generate.ts)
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

- `bun run dev` — dev server on port 12510
- `bun run build` — production build (`.output/`, Bun preset; see `docker/` for the image + compose)
- `bun run start` — run the built server
- `bun run check` / `bun run format` — Biome check / format
- `bun run generate` — static generation
- `bun run typecheck` — TypeScript check
- `bun test` — run tests

## Structure

See the LeiCraftMC style guide:

- [docs/06-frontend-nuxt.md](https://github.com/LeiCraftMC/Style-Guides/blob/main/docs/06-frontend-nuxt.md)
- [docs/07-state-and-data.md](https://github.com/LeiCraftMC/Style-Guides/blob/main/docs/07-state-and-data.md)

## License

AGPL-3.0
