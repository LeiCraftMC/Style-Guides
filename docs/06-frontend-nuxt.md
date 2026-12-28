# 06 — Frontend architecture (Nuxt)

There are three Nuxt shapes, each with a template:

- **Standalone app** — [`templates/nuxt-app/`](../templates/nuxt-app/) (port 12510), talks to a
  separate backend-service over HTTP.
- **Full-stack app** — [`templates/fullstack-nuxt-app/`](../templates/fullstack-nuxt-app/) (port
  12520), Hono API mounted inside Nitro. Its `app/` directory is identical to the standalone one
  except `composables/updateAPIClient.ts` and the generated `api-client/`, which each template
  generates from its own API.
- **Static site** — [`templates/static-site/`](../templates/static-site/) (12530) and
  [`templates/static-site-with-docs/`](../templates/static-site-with-docs/) (12531). No API, no
  auth. See [Static content sites](#static-content-sites).

Everything before "Static content sites" applies to the two app shapes.

## Nuxt 4 `app/` directory

All Nuxt apps are on the newest **Nuxt 4** (`nuxt: ^4.7.1`) + **NuxtUI v4** (`@nuxt/ui: ^4.13.1`)
— see [02 › Dependency versions](02-tooling.md#dependency-versions). With Nuxt 4,
`app/` is the default srcDir — root-level `pages/`, `components/`, `composables/` are gone. You do
**not** need `future: { compatibilityVersion: 4 }` or `srcDir: "app/"`.

The standalone template's
[`nuxt.config.ts`](../templates/nuxt-app/nuxt.config.ts):

```ts
// Security headers on every response; HSTS comes from the reverse proxy (14 › Security headers).
const SECURITY_HEADERS = {
	"X-Content-Type-Options": "nosniff",
	"X-Frame-Options": "SAMEORIGIN", // not DENY: Nuxt DevTools frames its panel
	"Referrer-Policy": "strict-origin-when-cross-origin",
	"Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
	"Cross-Origin-Opener-Policy": "same-origin-allow-popups",
};

export default defineNuxtConfig({
	compatibilityDate: "2026-08-20",
	devtools: { enabled: true },
	modules: ["@nuxt/ui"],
	colorMode: {
		preference: "dark",
		fallback: "dark",
		classSuffix: "",
	},
	ssr: true,
	css: ["~/assets/css/main.css"],

	vue: {
		compilerOptions: {
			// The ALTCHA bot check is a web component (components/form/Altcha.vue).
			isCustomElement: (tag) => tag === "altcha-widget",
		},
	},

	icon: {
		// Load icons only from this app's own endpoint (/api/_nuxt_icon), never from api.iconify.design.
		fallbackToApi: false,
	},

	nitro: {
		// Write .gz/.br next to each compressible public file (≥ 1 KB) at build time; Nitro serves
		// those instead of the original.
		compressPublicAssets: true,

		rollupConfig: {
			output: {
				banner: (function () {
					const mappings = {
						APPPREFIX_API_URL: "API_URL",
						APPPREFIX_APP_URL: "APP_URL",
					};

					const bannerCode = `
						(function () {
							const mappings = ${JSON.stringify(mappings)};
							const env = globalThis.process?.env ?? {};
							for (const [envName, runtimeName] of Object.entries(mappings)) {
								if (!env['NUXT_PUBLIC_' + runtimeName] && env[envName]) {
									env['NUXT_PUBLIC_' + runtimeName] = env[envName];
								}
							}
						})();
					`;

					return bannerCode.replace(/^\s+|\s+$/g, "").replace(/\n\s*/g, " ");
				})(),
			},
		},

		esbuild: {
			options: {
				target: "esnext",
			},
		},
	},

	runtimeConfig: {
		public: {
			apiUrl: process.env.APPPREFIX_API_URL || "http://localhost:12500/v1",
			appUrl: process.env.APPPREFIX_APP_URL || "http://localhost:12510",
		},
	},

	routeRules: {
		"/**": { headers: SECURITY_HEADERS },
	},

	telemetry: false,
});
```

The full-stack [`nuxt.config.ts`](../templates/fullstack-nuxt-app/nuxt.config.ts) differs in:

```ts
	compatibilityDate: "2026-09-01",

	nitro: {
		compressPublicAssets: true,

		rollupConfig: {
			external: ["bun:sqlite"],

			output: {
				banner: (function () {
					const mappings = {
						APPPREFIX_APP_URL: "APP_URL",
					};

					const bannerCode = `
						(function () {
							const mappings = ${JSON.stringify(mappings)};
							const env = globalThis.process?.env ?? {};
							for (const [envName, runtimeName] of Object.entries(mappings)) {
								if (!env['NUXT_PUBLIC_' + runtimeName] && env[envName]) {
									env['NUXT_PUBLIC_' + runtimeName] = env[envName];
								}
							}
						})();
					`;

					return bannerCode.replace(/^\s+|\s+$/g, "").replace(/\n\s*/g, " ");
				})(),
			},
		},

		esbuild: {
			options: {
				target: "esnext",
			},
		},
	},

	runtimeConfig: {
		public: {
			// no apiUrl — the API is on the same origin
			//@ts-ignore
			appUrl: process.env.APPPREFIX_APP_URL || "http://localhost:12520",
		},
	},

	routeRules: {
		"/dashboard/**": { ssr: false }, // app pages render client-side
		"/auth/**": { ssr: false },
		"/**": { ssr: true, headers: SECURITY_HEADERS }, // public pages stay SSR
	},
```

- **Security headers** come from `routeRules` (`SECURITY_HEADERS`), for pages, static files and
  the full-stack API alike; a page Content-Security-Policy is opt-in. See
  [14 › Security headers](14-deployment.md#security-headers).
- **No `nitro.preset` in app configs.** The server preset comes from the build script
  (`"build": "nuxt build --preset bun"`, output `.output/`). Static sites set
  `nitro.preset: "static"` in the config (and build with `--preset static`).
- **`compatibilityDate`** is pinned to the scaffold date (`2026-08-20` in nuxt-app, `2026-09-01`
  in the other templates). Bump it deliberately, not in passing.
- **Modules:** `@nuxt/ui` is the only registered module (static-site-with-docs adds
  `@nuxt/content`). Lucide icons come from `@iconify-json/lucide` (devDependency). The generated
  API client (`@hey-api/client-nuxt` plugin, see [05](05-api-contract.md)) is self-contained — it
  imports only `nuxt/app` and `vue`. `@hey-api/nuxt` is listed in the templates' `package.json` but
  is not registered in `modules` and nothing imports it.

### `app.vue`, `error.vue`, loading indicator

[`app/app.vue`](../templates/nuxt-app/app/app.vue) — `<NuxtRouteAnnouncer />` for a11y, then
`<UApp>` wrapping the layout and page:

```vue
<template>
  <NuxtRouteAnnouncer />
  <UApp>
    <NuxtLayout>
      <NuxtPage />
    </NuxtLayout>
  </UApp>
</template>
```

The loading bar is not in `app.vue`; the `auth` and `dashboard` layouts render
`<NuxtLoadingIndicator color="var(--ui-primary)" position="top" />` themselves.

[`app/error.vue`](../templates/nuxt-app/app/error.vue) keeps the public header and footer around
NuxtUI's error component:

```vue
<script setup lang="ts">
import type { NuxtError } from "#app";

defineProps<{
	error: NuxtError;
}>();
</script>

<template>
	<div class="main-bg-color flex min-h-screen flex-col text-slate-100">
		<LayoutHeader />

		<UMain class="flex-1">
			<UError :error="error" />
		</UMain>

		<LayoutFooter />
	</div>
</template>
```

## NuxtUI v4 + Tailwind v4 (CSS-first)

There is no `tailwind.config.js`. Styling lives in `app/assets/css/main.css` (canonical copy:
[`shared/frontend/app/assets/css/main.css`](../shared/frontend/app/assets/css/main.css)), referenced
by `css: ["~/assets/css/main.css"]` in `nuxt.config.ts`:

```css
@import "tailwindcss";
@import "@nuxt/ui";

@theme {
	--font-sans: "Rubik", sans-serif;
}

:root {
	color-scheme: dark;
}

html {
	scroll-behavior: smooth;
}

/* slate-950 — the default app background; per-project. */
.main-bg-color {
	background-color: rgb(2 6 23);
}
```

Colors and theme live in `app.config.ts` (canonical copy:
[`shared/frontend/app/app.config.ts`](../shared/frontend/app/app.config.ts)):

```ts
export default defineAppConfig({
	ui: {
		colors: {
			primary: "sky",
			neutral: "slate",
		},
	},
	theme: {
		radius: 0.5,
		blackAsPrimary: false,
	},
});
```

Pick a project-appropriate `primary`: `sky` for LeiOS/Delivr/sites, `emerald` for NowIP, `orange` for
MindCode. `neutral: slate` is org-wide. See [15 — Design system](15-design-system.md).

## Icon system

Use Lucide icons through NuxtUI's icon naming: `i-lucide-house`, `i-lucide-settings`,
`i-lucide-trash-2`. `UButton`, `UInput`, `UNavigationMenu` items, `UBadge` and `UIcon` accept them
via `icon` / `trailing-icon` / `name`.

The server apps (`nuxt-app`, `fullstack-nuxt-app`) keep `@nuxt/icon`'s defaults, so icons load
from the app's own `/api/_nuxt_icon` endpoint, and set `icon: { fallbackToApi: false }`: with the
default, a slow or failing endpoint makes browsers fetch from `api.iconify.design`, which sends
visitors' IP addresses to a third party. The endpoint then serves only installed collections, so
install an `@iconify-json/<set>` package for every icon set the app uses. An app that renders
entirely in the browser (`ssr: false`) gets no icons with the HTML, so it also sets
`icon.clientBundle.scan` with `globInclude: ["app/**/*.{vue,ts}"]` (the default scan skips `.ts`
files). Static sites have no server to load from, so they bundle every icon instead (see
[Static content sites](#static-content-sites)).

## Public runtime config

Put URLs the client needs in `runtimeConfig.public` (see the configs above) and read them through
[`useRuntimeAppConfigs`](../shared/frontend/app/composables/useRuntimeAppConfigs.ts):

```ts
const { apiUrl, appUrl } = useRuntimeAppConfigs(); // "" when unset
```

`updateAPIClient` builds the SDK's `baseURL` from them — copy the variant for your shape into
`app/composables/updateAPIClient.ts`:

| Shape | Source | `baseURL` |
| --- | --- | --- |
| Standalone | [`updateAPIClient.ts`](../shared/frontend/app/composables/updateAPIClient.ts) | `apiUrl` verbatim — the full base URL including the version prefix (the API is deployed separately) |
| Full-stack | [`updateAPIClient.fullstack.ts`](../shared/frontend/app/composables/updateAPIClient.fullstack.ts) | `<origin>/api/v1` (Hono mounted at `/api`): the page's origin in the browser, `appUrl` on the server |

`process.env` in `nuxt.config.ts` is read when Nuxt builds (or starts `dev`). At runtime the
server bootstraps the public config from the **prefixed** variables: the Nitro rollup banner
(above) copies `APPPREFIX_API_URL` → `NUXT_PUBLIC_API_URL` and `APPPREFIX_APP_URL` →
`NUXT_PUBLIC_APP_URL` at server start, and Nuxt's own `NUXT_PUBLIC_*` override mechanism applies
afterwards. So `APPPREFIX_*` is enough — set `NUXT_PUBLIC_*` only to override the prefixed value.

Use the project's own 12xxx ports — never `3000` (see
[02 — Ports](02-tooling.md#ports--one-unique-port-per-app-dev--prod)).

## Directory conventions

The real `app/` tree of both app templates:

```
app/
  app.vue  app.config.ts  error.vue
  assets/css/main.css
  api-client/                     # GENERATED (bun run api-client:generate) — never hand-edit
    client.gen.ts  sdk.gen.ts  types.gen.ts  zod.gen.ts  index.ts  client/  core/
  components/
    Gravatar.vue                  # <Gravatar>
    auth/SecondFactorStep.vue     # <AuthSecondFactorStep>: the second sign-in step
    auth/NewAccountForm.vue       # <AuthNewAccountForm>: for a sign-up link or an invitation
    dashboard/                    # <DashboardPageHeader> <DashboardPageBody> <DashboardSectionCard>
                                  # <DashboardStatCard> <DashboardModal> <DashboardDeleteModal>
                                  # <DashboardDataTable> <DashboardUserMenu> <DashboardAuditLogTable>
    dashboard/admin/              # <DashboardAdminUserActions> <DashboardAdminLinkModal>
    dashboard/settings/           # <DashboardSettingsTwoFactorCard> <DashboardSettingsProvidersCard>
    dashboard/SecondFactorModal.vue  # <DashboardSecondFactorModal>, see useSecondFactorConfirmation
    dashboard/PasswordModal.vue   # <DashboardPasswordModal>, see useCurrentPassword
    form/DateRangePicker.vue      # <FormDateRangePicker>
    form/Altcha.vue               # <FormAltcha>: the sign-up bot check (a web component)
    img/{AppLogo,AppIcon}.vue     # <ImgAppLogo> <ImgAppIcon>
    layout/{Header,Footer}.vue    # <LayoutHeader> <LayoutFooter>
  composables/
    stores/{useUserStore,useOnboardingStore}.ts    # NOT auto-imported — import explicitly
    useAPI.ts  updateAPIClient.ts  useAppCookies.ts  useRuntimeAppConfigs.ts
    useAwaitedComputed.ts  usePageSeo.ts  useSubrouterInjectedData.ts
    useSubrouterPathDynamics.ts  useDefaultOnFormError.ts  useGravatarURL.ts  useAuthMethods.ts
    useSignIn.ts                     # finish a sign-in, keep a new token, sign out, sign in again
    useSecondFactorConfirmation.ts   # "sudo mode": asks for the second factor before sensitive actions
    useCurrentPassword.ts            # the second factor, then the current password, before a change
    usePasskeys.ts                   # passkeys in the browser (@simplewebauthn/browser)
    useOIDC.ts                       # sign in with, or link, a provider
    useLinkToken.ts                  # the token of an emailed link, read after mount
    usePageInRange.ts                # a paged list goes to its last page when it got shorter
  layouts/{default,auth,onboarding,dashboard}.vue
  middleware/{auth.global,rewrites.global}.ts
  pages/
    index.vue  welcome.vue  invitation.vue
    auth/{login,signup,forgot-password,reset-password}.vue
    confirm/{signup,email}.vue    # behind emailed links: finish a sign-up, confirm an address
    oidc/callback/[provider].vue  # where a provider sends the browser back
    dashboard/
      index.vue
      settings.vue                # parent route: toolbar + <NuxtPage />
      settings/{index,security}.vue
      apikeys/index.vue
      apikeys/[api_key_id].vue    # parent route: loads the key, provides it to children
      apikeys/[api_key_id]/index.vue
      admin/users/index.vue       # paged list, create
      admin/users/[id].vue        # one user: details, actions, activity
      admin/invitations.vue
      admin/signups.vue
      admin/audit-log.vue
  utils/
    abstractStore.ts  accountRules.ts  auditLog.ts  format.ts  roles.ts  url.ts  userAgent.ts
    routeMatcher.ts
    routeGuard.ts                 # the route guard's decisions, as plain functions
    safeRedirectPath.ts           # keep a return target on this site; build the login link
    secondFactorConfirmation.ts   # recognise the API's 403s that ask to confirm; retry once
    oneAtATime.ts                 # ignore a second call while the first is running
    changedFields.ts              # send only the fields of a form that were edited
    linkToken.ts                  # read an emailed link's token from the fragment (or the query)
    types.ts                      # API type aliases every project needs
    featureTypes.ts               # API type aliases of the optional features
public/{favicon.ico, robots.txt, static/logo/icon.{svg,png}, static/utils/sitemap.xml}
```

The canonical copies of the core files live under
[`shared/frontend/app/`](../shared/frontend/app/) in the same layout (copy
`shared/frontend/app/composables/useAPI.ts` to `app/composables/useAPI.ts`, etc.): the stores, the
route guard (`auth.global.ts` with `utils/routeGuard.ts`), `useAPI`, `useAppCookies` and the other
generic composables, `utils/{abstractStore,routeMatcher,safeRedirectPath,types}.ts`, the dashboard
building blocks and the theme ([`shared/README.md`](../shared/README.md) lists them). The features
are template-only: pages, layouts, the sign-in, account and admin components (`auth/`,
`dashboard/admin/`, `dashboard/settings/`, `UserMenu`, `AuditLogTable`, `PasswordModal`,
`SecondFactorModal`), `Gravatar.vue`, `img/`, `layout/`, `form/Altcha.vue`, the composables for
signing in and second factors (`useSignIn`, `useOIDC`, `usePasskeys`, `useCurrentPassword`,
`useSecondFactorConfirmation`, `useLinkToken`, `useAuthMethods`), `usePageInRange`,
`useDefaultOnFormError`, `useGravatarURL` and the other `utils/` (`featureTypes`, `secondFactorConfirmation`, `oneAtATime`,
`changedFields`, `linkToken`, `auditLog`, `accountRules`, `format`, `roles`, `url`, `userAgent`) — copy them from
[`templates/nuxt-app/app/`](../templates/nuxt-app/app/).

- **Components** are PascalCase, grouped by domain folder, and used by Nuxt's auto-import name:
  folder prefix + file name (`layout/Header.vue` → `<LayoutHeader>`, `dashboard/DataTable.vue` →
  `<DashboardDataTable>`; a file that already starts with its folder name keeps it once:
  `dashboard/DashboardModal.vue` → `<DashboardModal>`). Don't `import` components in
  `<script setup>` (see the Biome notes below).
- **Composables** are camelCase `useXxx.ts`. Nuxt auto-imports only top-level `composables/*.ts`
  and `utils/*.ts` exports (`useAPI`, `formatDate`, `SimpleRouteMatcher`, …).
- **Stores** live in `composables/stores/` and export a `useXxxStore()` factory. Being in a
  subfolder they are **not** auto-imported:

  ```ts
  import { useUserInfoStore } from "~/composables/stores/useUserStore";
  ```

- **Nested routes** use a parent page file next to a folder of the same name
  (`settings.vue` + `settings/`, `[api_key_id].vue` + `[api_key_id]/`). The parent renders the
  shared chrome and `<NuxtPage />`; see [07](07-state-and-data.md#nested-routes-parent--child-data).

### Biome and `.vue` files

Biome lints only the `<script>` block — it cannot see `<template>`:

- Imports and variables used only in the template are reported as unused **warnings**. They are
  expected (the app templates show dozens); `bun run check:ci` passes with them. **Never** run
  `biome check --write --unsafe` (or `lint --unsafe`) on `.vue` files — the unsafe fix deletes those
  bindings and breaks the template. Using auto-imported component names avoids the component case.
- A value that is used as a **type** in `<script>` and as a **value** only in the template (e.g. a
  generated Zod schema) must also be referenced as a value in `<script>`, or `useImportType`
  rewrites it to `import type` and the template breaks:

  ```ts
  import { zPostAdminUsersBody } from "~/api-client/zod.gen";

  // Referenced here (not only in the template) so Biome keeps it a value import.
  const createSchema = zPostAdminUsersBody;
  type CreateSchema = z.output<typeof createSchema>;
  ```

static-site-with-docs sets `noUnusedImports`/`noUnusedVariables` to `"off"` for this reason.

## What the templates ship

Both app templates ship a complete app shell. Delete whatever your project doesn't need.

| Route | Layout | What it is |
| --- | --- | --- |
| `/` | `default` | Marketing landing page (hero, features, how-it-works, CTA) |
| `/auth/login`, `/auth/forgot-password`, `/auth/reset-password` | `auth` | Login and password reset |
| `/auth/signup` | `auth` | Sign up with an email address, while registration isn't `closed` ([10 › Registration](10-auth.md#registration)); says so otherwise |
| `/confirm/signup` | `auth` | Finish a sign-up, behind the mailed link (`#token=…`, [10 › Links with a token](10-auth.md#links-with-a-token)): username, display name, password |
| `/confirm/email` | `auth` | Confirm an email address with a click (`#token=…`) |
| `/invitation` | `auth` | Accept an admin's invitation (`#token=…`) |
| `/oidc/callback/<provider>` | `auth` | Where a provider sends the browser back, to finish a sign-in or a link ([10 › Sign-in with a provider](10-auth.md#sign-in-with-a-provider)) |
| `/welcome` | `onboarding` | One-time onboarding after the first login |
| `/dashboard` | `dashboard` | Overview (stat cards, quick actions) |
| `/dashboard/settings`, `/dashboard/settings/security` | `dashboard` | Profile, email verification and a pending address; password, two-factor, sessions + account deletion |
| `/dashboard/apikeys`, `/dashboard/apikeys/new`, `/dashboard/apikeys/<id>` | `dashboard` | API key list, create, detail/delete |
| `/dashboard/admin/users`, `/dashboard/admin/users/<id>` | `dashboard` | Admin-only user management: a paged, filtered list; a user's page with actions and activity |
| `/dashboard/admin/invitations` | `dashboard` | Admin-only invitations: send, send again, revoke |
| `/dashboard/admin/signups` | `dashboard` | Admin-only sign-ups: approve, reject; in the menu while registration isn't `closed` |
| `/dashboard/admin/audit-log` | `dashboard` | Admin-only audit log: security events, filters, paging |

Trimming it down:

- **Everything behind login (no public landing page):** set `PROTECTED_PREFIXES = ["/"]` and
  `HOME_ROUTE = "/"` in the guard, and replace `pages/index.vue` with your app's home (for example
  the dashboard overview). The login pages and those that emailed links and providers open stay
  reachable.
- **Internal-only (no public site at all):** do the above, or keep `HOME_ROUTE = "/dashboard"` and
  make `pages/index.vue` a `layout: false` page that redirects there. Then delete
  `layouts/default.vue` and `components/layout/` and drop `LayoutHeader` / `LayoutFooter` from
  `layouts/auth.vue` and `error.vue`. Both take the `onboarding` layout's shape: no header or
  footer and `<ImgAppLogo class="mb-8 h-8" />` centered above the content. In `auth.vue`, the
  `min-h-[calc(100vh-80px)]` wrapper becomes `flex min-h-screen flex-col items-center
  justify-center px-4 py-10`. `UError`'s root reserves
  `min-h-[calc(100vh-var(--ui-header-height))]`, so override it and let `UMain` do the centering:

  ```vue
  <template>
  	<div class="main-bg-color flex min-h-screen flex-col text-slate-100">
  		<UMain class="flex flex-1 flex-col items-center justify-center px-4 py-10">
  			<ImgAppLogo class="mb-8 h-8" />
  			<UError :error="error" :ui="{ root: 'min-h-0' }" />
  		</UMain>
  	</div>
  </template>
  ```

  Set `public/robots.txt` to `Disallow: /`, drop its `sitemap:` line and delete
  `public/static/utils/sitemap.xml`.
- **No dashboard overview:** delete `pages/dashboard/index.vue` and, without API keys,
  `pages/dashboard/apikeys/`. Then point what refers to them at your app's home (search for
  `/dashboard"` and `/dashboard/apikeys`): `HOME_ROUTE` in the guard, the menu in
  `layouts/dashboard.vue`, the links in `components/layout/`, `pages/index.vue` and
  `pages/welcome.vue`, and the redirects after a sign-in. Keep the settings pages, the layout and
  `components/dashboard/`: people change their password and set up or confirm a second factor
  there, and the guard sends sessions there that must. Only an app without accounts deletes all of
  it, together with the sign-in, the guard, `useCurrentPassword.ts` and
  `useSecondFactorConfirmation.ts`.
- **No onboarding:** set `REQUIRE_ONBOARDING = false` in the guard. To drop the code too, delete
  `pages/welcome.vue`, `layouts/onboarding.vue` and `composables/stores/useOnboardingStore.ts`, and
  take its import and the two `clear()` calls out of `composables/useSignIn.ts`.
- **No sign-up:** registration is `closed` by default, which refuses sign-ups and hides the link and
  the admin page's menu entry. To drop the code too:
  - In the frontend, delete `pages/auth/signup.vue`, `pages/confirm/signup.vue`,
    `pages/dashboard/admin/signups.vue` and the bot check (`components/form/Altcha.vue`, the `altcha`
    dependency and the `isCustomElement` line in `nuxt.config.ts`). Take out the link in
    `pages/auth/login.vue`, the entry in `layouts/dashboard.vue`, `Signup`, `SignupListQuery` and
    `SignupInfo` in `utils/featureTypes.ts`, and the `AuthNewAccountForm` test in
    `tests/account-rules.test.ts`. `components/auth/NewAccountForm.vue` stays: invitations use it.
  - In the backend, delete `routes/auth/signup/`, `routes/admin/signups/` and
    `tests/registration.test.ts`. Take out their lines in `routes/auth/index.ts` and
    `routes/admin/index.ts`, `/v1/auth/signup` in `middleware/auth.ts`, the tables `signup_links`
    and `signups` (`db/schema.ts`, `db/index.ts`) with their clean-up in `utils/housekeeping.ts`,
    `findSignupLink`, `awaitingApproval` and `dropSignup` (with its calls) in
    `utils/registration.ts`, and the sign-up mails in `utils/email.ts`. The rest of `utils/registration.ts` stays: `GET /auth/methods` and changes of
    an email address use it.
- **No admin area:** delete `pages/dashboard/admin/`, `components/dashboard/admin/` and
  `components/dashboard/AuditLogTable.vue`, and take out the Admin group in `layouts/dashboard.vue`
  and the "Manage Users" entries in `components/dashboard/UserMenu.vue` and
  `pages/dashboard/index.vue`.

Placeholders to replace: `ProjectName` (texts, SEO titles, `img/AppLogo.vue`), `<PREFIX>` (session
cookie name in `composables/useAppCookies.ts`), the links in `components/layout/Footer.vue`, and the
domain in `public/robots.txt` / `public/static/utils/sitemap.xml`.

## Route middleware

Use `.global.ts` for middleware that runs on every navigation.

[`rewrites.global.ts`](../shared/frontend/app/middleware/rewrites.global.ts) strips trailing
slashes:

```ts
export default defineNuxtRouteMiddleware((to) => {
	if (to.path.endsWith("/") && to.path !== "/") {
		return navigateTo(to.path.slice(0, -1), { replace: true });
	}
});
```

[`auth.global.ts`](../shared/frontend/app/middleware/auth.global.ts) is a session-aware guard
driven by the user store. Where a navigation goes is decided by the plain functions in
[`utils/routeGuard.ts`](../shared/frontend/app/utils/routeGuard.ts), `routeAccess(path, settings)`
and `routeGuardRedirect(to, user, settings)`, which `tests/route-guard.test.ts` checks without Nuxt;
the middleware loads the user and follows the redirect. Copy both files, with
`utils/safeRedirectPath.ts` and `utils/routeMatcher.ts`, which they import, and tune the constants
per project:

```ts
import { useUserInfoStore } from "~/composables/stores/useUserStore";
import {
	type RouteGuardSettings,
	type RouteGuardUser,
	routeAccess,
	routeGuardRedirect,
} from "~/utils/routeGuard";

const HOME_ROUTE = "/dashboard";
const PROTECTED_PREFIXES = ["/dashboard"];
const ADMIN_PREFIXES = ["/dashboard/admin"];
const PUBLIC_ROUTES: string[] = [];
const ONBOARDING_ROUTE = "/welcome";
const PASSWORD_CHANGE_ROUTE = "/dashboard/settings/security";
const SECOND_FACTOR_SETUP_ROUTE = "/dashboard/settings/security";
const REQUIRE_ONBOARDING = true;

const SETTINGS: RouteGuardSettings = {
	homeRoute: HOME_ROUTE,
	protectedPrefixes: PROTECTED_PREFIXES,
	// … the other constants
};

export default defineNuxtRouteMiddleware(async (to) => {
	const cookies = useAppCookies();
	const store = useUserInfoStore();

	// With a session cookie, load the user here, once, so the layout and the page don't both
	// request it at the same time (on public pages too, for the header).
	let user: RouteGuardUser | null = null;
	const access = routeAccess(to.path, SETTINGS);
	const token = cookies.sessionToken.get().value;
	if (!token) {
		// The session ended (in another tab, say): the header must not go on showing its user.
		await store.clear();
	} else {
		const loaded = await store.use();
		if (store.isValid(loaded)) {
			user = loaded.value;
		} else if (store.loadFailed.value) {
			// The API is down, say: nobody knows whether the session is over, so it stays.
			if (access === "protected") return abortNavigation(createError({ statusCode: 503 /* … */ }));
		} else if (access !== "public" && cookies.sessionToken.get().value === token) {
			// The API doesn't take the token (expired, or ended elsewhere): drop it, unless the session
			// got a new one meanwhile.
			await cookies.sessionToken.set(null);
			await cookies.sessionRemember.set(null);
		}
	}

	const redirect = routeGuardRedirect(to, user, SETTINGS);
	if (redirect !== null) return navigateTo(redirect);
});
```

- **`/auth/*`** is for signed-out users: a valid session is sent on to `HOME_ROUTE`; a stale token
  is cleared and the user stays on the auth page. It is checked first, so
  `PROTECTED_PREFIXES = ["/"]` leaves it reachable.
- **`PROTECTED_PREFIXES`** (and `ONBOARDING_ROUTE`) need a valid session, else
  `/auth/login?url=<fullPath>` (without the fragment). Everything else (landing, marketing pages) is
  public; with a session cookie the guard still loads the user there, so the header and the page
  share it.
- **When the account can't be loaded** for another reason than a 401, the cookies stay and a protected
  page answers with a 503 error page
  ([10 › Frontend session handling](10-auth.md#frontend-session-handling)).
- **`PUBLIC_ROUTES`** are public pages of your own inside a protected prefix, matched with
  [`SimpleRouteMatcher`](../shared/frontend/app/utils/routeMatcher.ts) (`[param]` segments work:
  `"/dashboard/share/[id]"`). The pages that emailed links and providers open (`/invitation`,
  `/confirm/*`, `/oidc/callback/*`) are public whatever you set.
- **Restricted sessions:** a session signed in with a temporary password stays on
  `PASSWORD_CHANGE_ROUTE`, one that must set up a second factor on `SECOND_FACTOR_SETUP_ROUTE`,
  until that is done. No other rule applies there, so the onboarding gate can't send it away and
  back.
- **Onboarding gate:** with `REQUIRE_ONBOARDING`, signed-in users whose `GET /account` says
  `onboarding_completed: false` are sent to `/welcome` first (`/welcome` itself is excluded, so it
  never loops), with the page they asked for in `?url=`: finishing or skipping the welcome page
  continues there (`safeRedirectPath`). A missing flag skips the gate.
- **Admin gate:** `ADMIN_PREFIXES` additionally need `role === "admin"`, else `HOME_ROUTE`. This is
  UX only — the backend enforces roles (see [10](10-auth.md)).
- **Everything behind login:** `PROTECTED_PREFIXES = ["/"]` (a `"/"` prefix matches every path)
  and `HOME_ROUTE = "/"`, nothing else.

The order of the checks is in [10 › Route guard](10-auth.md#route-guard-authglobalts).

The login page follows `?url=` only for internal paths (`/…`, not `//…`) and defaults to
`/dashboard`. Sign-up lives at `/auth/signup`; the login page links to it only while registration
isn't `closed` (`useAuthMethods()`, which reads `GET /v1/auth/methods`).

## API access

Frontend code never calls `$fetch` or the generated SDK directly. Always go through `useAPI` from
[`shared/frontend/app/composables/useAPI.ts`](../shared/frontend/app/composables/useAPI.ts). It
handles server/client differences, the session cookie, 401 redirects, and turns exceptions into the
envelope — it never throws. Branch on `result.success` and report errors with NuxtUI's toast:

```ts
const toast = useToast();

const res = await useAPI((api) => api.deleteAdminUsersByUserId({ path: { userId: target.id } }));
if (!res.success) {
	toast.add({ title: "Delete failed", description: res.message, color: "error" });
	return;
}
toast.add({ title: "User deleted", color: "success" });
```

SDK functions take one options object — pass `{}` when there is nothing to send
(`api.getAccount({})`). See [05 — API contract](05-api-contract.md) and
[07 — State & data](07-state-and-data.md).

## State

Global state must be SSR-safe. Use `AbstractStore` over `useState` (see
[`shared/frontend/app/utils/abstractStore.ts`](../shared/frontend/app/utils/abstractStore.ts) and
[07](07-state-and-data.md)). Never use a static `reactive()` object or static class fields for
per-request state — they leak across requests on the server.

## SEO / metadata

- **App pages** set their own meta with `useSeoMeta` — every template page does:

  ```ts
  useSeoMeta({
  	title: "API Keys | ProjectName",
  	description: "Manage your API keys",
  });
  ```

- **Landing page and static sites** use
  [`usePageSeo`](../shared/frontend/app/composables/usePageSeo.ts), which wraps `useSeoMeta`
  (title, description, OpenGraph, `robots`) + a canonical `<link>` + optional JSON-LD
  (`SoftwareApplication`, `Person`, `BreadcrumbList`, …). The canonical URL and `og:url` are
  absolute: a path (default: the current route) resolves against `runtimeConfig.public.appUrl`,
  an absolute `canonical` passes through. Don't hard-code full URLs per page.

  ```ts
  usePageSeo({
  	title: "ProjectName — One-line pitch for your project",
  	description: "A short description of what ProjectName does and who it is for.",
  });
  ```

- **Nested routes** compute title and breadcrumbs in the parent page with
  `useSubrouterPathDynamics` and call `useSeoMeta(values.seoSettings)` (titles become
  `"<page> | <baseTitle>"`); see [07](07-state-and-data.md#usesubrouterpathdynamics).
- `public/robots.txt` in the app templates disallows `/dashboard`.

## Progressive web app (opt-in)

An app people install, with an icon on the home screen or desktop and a window of its own, through
`@vite-pwa/nuxt` ([17 #56](17-decisions.md#56-a-pwa-is-an-opt-in-recipe)). It stays online-only:
pages and the API always come from the server. No template ships it; the files are in
[`shared/frontend/pwa/`](../shared/frontend/pwa/).

1. `bun add @vite-pwa/nuxt@^1.1.1` (1.x, see below).
2. Copy `pwa-options.ts` to the project root, `app/plugins/pwa-update.client.ts` and
   `app/components/PwaInstall.vue` to the same paths. In `pwa-options.ts`, set the name, the
   description and the colours (`.main-bg-color`, [15](15-design-system.md#favicons-and-logos)).
3. In `nuxt.config.ts`:

   ```ts
   import { pwaOptions } from "./pwa-options";

   export default defineNuxtConfig({
   	modules: ["@nuxt/ui", "@vite-pwa/nuxt"],
   	pwa: pwaOptions,
   	app: {
   		head: {
   			link: [{ rel: "apple-touch-icon", href: "/static/pwa/apple-touch-icon.png" }],
   			meta: [{ name: "theme-color", content: "#020617" }],
   		},
   	},
   	// …
   });
   ```

4. In `app.vue`, `<NuxtPwaManifest />` next to `<NuxtRouteAnnouncer />`: it links the manifest.
5. Icons in `public/static/pwa/`, made from the logo: `icon-192.png`, `icon-512.png`,
   `icon-512-maskable.png` (the mark inside the middle 80%, the system crops the rest) and
   `apple-touch-icon.png` (180×180, no transparency). Any image tool works, or
   `@vite-pwa/assets-generator`.
6. Put `<PwaInstall />` where people look, e.g. on the dashboard.

What the settings do:

- **A new version waits for the user** (`registerType: "prompt"`). After a deploy the new service
  worker waits, and `pwa-update.client.ts` shows a toast with "Reload". Reloading every open tab
  by itself (`autoUpdate`) loses what someone was typing. The app looks for a new version every
  hour (`periodicSyncForUpdates`), for tabs that stay open.
- **Online-only** (`navigateFallback: null`). The module's default answers every page with `/` while
  offline: no app shell in a server-rendered app, and the service worker doesn't even install where
  `/` isn't precached. Offline, the browser shows its own page.
- **Only the build's files are cached**: scripts, styles and fonts (`globPatterns`), about 2 MB for
  the template, downloaded once in the background. Never pages or the API, so nothing with a user's
  data lands in the cache and signing out leaves nothing behind. A chunk only a rare page needs
  (a PDF viewer) goes into `workbox.globIgnores`.
- **Installing:** `client.installPrompt` keeps Chrome's and Edge's install offer for
  `<PwaInstall />`: "Install" opens the browser's dialog, "Not now" is remembered in
  `localStorage`. Safari on iPhone and iPad has no such offer, so the component explains "Share →
  Add to Home Screen". When the browser makes its offer before the app has loaded, it shows its own
  instead.
- **One registration**, the module's plugin. Don't add a second one (a plugin or a register script)
  next to it.
- **Not in development** (`devOptions` off): try it with `bun run build` and `bun run start`, on
  `localhost` or HTTPS. The opt-in page CSP ([14](14-deployment.md#a-content-security-policy-for-pages-opt-in))
  allows the service worker and the manifest as they are (`'self'`).
- **Push notifications** are a later recipe.

**Why 1.x:** 2.x (November 2026) imports `findPackageJSON` from `node:module`, which Bun doesn't
have yet ([oven-sh/bun#23898](https://github.com/oven-sh/bun/issues/23898)): Nuxt then doesn't
start under `bun --bun`. Move to 2.x once Bun has it: `workbox` becomes `generateSW`, and 2.x also
keeps an install offer that comes before the app has loaded. Don't name the options file
`pwa.config.ts`: 2.x loads that file instead of the options in `nuxt.config.ts`, without the
module's Nuxt defaults.

## Type checking

`bun run typecheck` = `nuxt typecheck` (vue-tsc, covers `app/`) + `tsc -p
./tsconfig/tsconfig.typecheck.json` (tests, plus `server/` in full-stack).

> **Known gap: `.vue` files are not type-checked yet.** vue-tsc adds Vue support by patching
> TypeScript 6's `tsc.js` while loading it, and Bun's module loader bypasses that patch, so
> `nuxt typecheck` checks only the `.ts` files and still passes. This is accepted for now instead of
> a workaround. Once vue-tsc supports TypeScript 7, move the Nuxt templates to TypeScript 7, confirm
> that a type error in a `.vue` file fails `bun run typecheck`, and update this section,
> [02](02-tooling.md#typescript) and [16](16-ai-tooling.md#verifying-vue-work).

## Static content sites

Marketing, legal, portfolio and docs sites are a different breed: **no API, no auth, no stores, no
`useAPI`, no `api-client/`, no middleware**. Two templates:
[`static-site`](../templates/static-site/) and
[`static-site-with-docs`](../templates/static-site-with-docs/) (below). What they share with the
apps: Nuxt 4 + NuxtUI v4 + Tailwind v4, the same `app/` srcDir, `app.config.ts`
(`primary`/`neutral`/`radius`/`blackAsPrimary`) and dark-only `main.css`.

- **Config** ([`nuxt.config.ts`](../templates/static-site/nuxt.config.ts)): `nitro.preset: "static"`
  plus prerender settings, and an `app.head` baseline:

  ```ts
  	app: {
  		head: {
  			htmlAttrs: { lang: "en-US" },
  			charset: "utf-8",
  			viewport: "width=device-width, initial-scale=1",
  			meta: [
  				{ name: "author", content: "LeiCraft_MC" },
  				{ name: "robots", content: "index, follow, max-image-preview:large" },
  				{ name: "theme-color", content: "#020617" },
  			],
  			link: [{ rel: "icon", type: "image/x-icon", href: "/favicon.ico" }],
  		},
  	},

  	runtimeConfig: {
  		public: {
  			appUrl: "https://www.example.com", // fixed at generate time
  		},
  	},

  	icon: {
  		provider: "none",
  		clientBundle: {
  			scan: {
  				globInclude: ["app/**/*.{vue,ts}"], // static-site-with-docs adds "content/**/*.md"
  			},
  		},
  	},

  	nitro: {
  		preset: "static",
  		prerender: {
  			routes: ["/projects/example"], // dynamic routes the crawler might miss
  		},
  	},
  ```

  List every dynamic route (e.g. one `/projects/<id>` per `app/data` entry) in `prerender.routes`
  if the crawler can't reach it through links. Match `theme-color` to your background.

  Replace `appUrl` with the site's public origin — `usePageSeo` builds the canonical URL and
  `og:url` from it. The `icon` block bundles every icon at build time: for `nuxt generate`,
  `@nuxt/icon` otherwise loads icons from `api.iconify.design` on every page view, which sends each
  visitor's IP to a third party (fonts are self-hosted for the same reason), shows icons late and
  breaks them when the API is unreachable. `provider: "none"` turns runtime fetching off; the
  `globInclude` adds `.ts` files (`app/data/`) the default scan skips. Nuxt UI adds its own icons
  (menu, close, chevrons) to the bundle itself. An icon that isn't bundled renders blank, so a name
  built at runtime (`` `i-lucide-${name}` ``) goes into `icon.clientBundle.icons` by hand.
- **Prose:** `@tailwindcss/typography` is a dependency, enabled in `main.css`. Biome requires
  `@import`s first, so the plugin goes **after** both imports:

  ```css
  @import "tailwindcss";
  @import "@nuxt/ui";
  @plugin "@tailwindcss/typography";
  ```

  Render legal/blog/docs text with `prose prose-invert max-w-none`. Docs sites render Markdown
  through Nuxt UI's prose components, which style themselves, so static-site-with-docs' `main.css`
  adds three overrides under "Docs prose": no underline on heading anchor links, no typography
  backticks around inline code, and `overflow-wrap: anywhere` for long inline code.
- **SEO:** `usePageSeo` on **every** page, never inline `useSeoMeta`:

  ```ts
  usePageSeo({
  	title: `${project.value.title} — Projects - <ProjectName>`,
  	description: project.value.shortDescription,
  });
  ```

- **Static data:** typed content that isn't worth a backend lives in `app/data/<thing>.ts` as
  exported interfaces + an array + lookup helpers — see
  [`app/data/projects.ts`](../templates/static-site/app/data/projects.ts) (`Project`, `projects`,
  `getProjectById`, `getAllProjectIds`). Pages consume it via `computed` and 404 on a miss:

  ```ts
  import { getProjectById } from "~/data/projects";

  const route = useRoute();
  const project = computed(() => getProjectById(route.params.id as string));

  if (!project.value) {
  	throw createError({ statusCode: 404, statusMessage: "Project not found" });
  }
  ```

- **Layout:** `layouts/default.vue` = `Header` + `UMain` (+ `UContainer` in static-site) + `Footer`.
  `UHeader` has the logo in `#title` — `UHeader` already links it to `/`, so never put a
  `NuxtLink` there. `UNavigationMenu :items` goes in the default slot, a
  vertical menu (links + socials) in `#body`, and social `UButton`s in `#right`. The footer is a
  simple `UFooter` with the copyright line and Impressum / Datenschutz links (legal.leicraftmc.de).
  See [15](15-design-system.md#static-site-styling). The static templates still `import` `Header`,
  `Footer`, `LCMCIcon` and `ProjectCard` explicitly, which static-site reports as unused-import
  warnings; the auto-import names (`<LayoutHeader>`, `<ImgLCMCIcon>`, `<ProjectCard>`) avoid that.
- **SEO infra is hand-written:** `public/robots.txt` and `public/static/utils/sitemap.xml` (served
  at `/static/utils/sitemap.xml` — point robots' `sitemap:` line there). Update the sitemap when you
  add pages. `@nuxtjs/sitemap` / `@nuxtjs/robots` are optional for larger sites; the templates don't
  use them.
- **Deploy:** `bun run generate` → `.output/public/`, rsynced by GitLab CI (GitHub-hosted sites use
  the opt-in `ci.static.yml` with the same `.gitlab/ci/deploy.sh`, see
  [13](13-git-and-ci.md#ci--github)); `public/.htaccess`
  configures Apache (clean URLs, trailing-slash redirect, `.well-known` bypass, `404.html`). See
  [14](14-deployment.md).

A static site may grow into a dynamic one; when it does, add `useAPI` + `api-client/` + `auth.global`
then — don't scaffold them up front.

### Static site with docs

Choose [`static-site-with-docs`](../templates/static-site-with-docs/) when a project site also needs
Markdown documentation — a landing page plus a sidebar-navigated docs section, still fully static.
It is `static-site` plus:

- **`@nuxt/content`** in `modules`, with one `page` collection in
  [`content.config.ts`](../templates/static-site-with-docs/content.config.ts):

  ```ts
  import { defineCollection, defineContentConfig } from "@nuxt/content";

  export default defineContentConfig({
  	collections: {
  		docs: defineCollection({
  			type: "page",
  			source: "docs/**/*.md",
  		}),
  	},
  });
  ```

  Pages are `content/docs/**/*.md` with `title`, `description` and `navigation.title` frontmatter.
- **One renderer**, [`app/pages/docs/[...slug].vue`](../templates/static-site-with-docs/app/pages/docs/[...slug].vue):

  ```vue
  <script setup lang="ts">
  const route = useRoute();

  // The catch-all param is an array for nested pages (`["guides", "getting-started"]`).
  const slug = computed(() => {
  	const param = route.params.slug;
  	return Array.isArray(param) ? param.join("/") : (param ?? "");
  });

  const { data: page } = await useAsyncData(route.path, () =>
  	queryCollection("docs")
  		.path(slug.value ? `/docs/${slug.value}` : "/docs")
  		.first(),
  );

  if (!page.value) {
  	throw createError({ statusCode: 404, statusMessage: "Page not found", fatal: true });
  }

  usePageSeo({
  	title: `${page.value.title} — <ProjectName> Docs`,
  	description: page.value.description,
  });
  </script>

  <template>
  	<DocsPage :toc="page?.body?.toc?.links ?? []" :source-path="page?.stem">
  		<ContentRenderer v-if="page" :value="page" class="prose prose-invert max-w-none" />
  	</DocsPage>
  </template>
  ```

  `route.params.slug` is an array for pages in sub-folders — join it with `/`, never
  `.toString()` (that joins with commas and 404s every nested page). The template keeps one nested
  page (`content/docs/guides/getting-started.md`) so this path stays exercised.

- **`components/docs/DocsPage.vue`** — the docs shell, driven by
  [`app/data/docs.ts`](../templates/static-site-with-docs/app/data/docs.ts): a sticky sidebar
  (`components/docs/DocsNavigation.vue` — sections, page icons, active link with
  `aria-current="page"`), the same navigation in a "Docs menu" `USlideover` below `lg`, an "On
  this page" `UContentToc` from `page.body.toc.links` (right column from `xl`, collapsed above the
  content below it), and prev/next cards. It compares paths without a trailing slash — `.htaccess`
  strips them in production, but they still reach the app in `nuxt dev`, `nuxt preview` and from
  external links.
- **"Edit this page"** is opt-in: set `docsEditBaseUrl` in `app/data/docs.ts` to the repo's edit URL
  ending in the content folder (`https://github.com/<org>/<repo>/edit/main/content`); each page
  links to `<base>/<page.stem>.md`. `null` (the default) hides the link.
- **Register every page in `app/data/docs.ts`** (`docsSections` → `{ to, title, description, icon }`).
  The sidebar and prev/next read only this file, not the content collection — a Markdown file that
  isn't registered is unreachable from the navigation and, since prerendering crawls links, is not
  generated unless another page links to it. `tests/docs-nav.test.ts` fails on a page missing from
  either side.
- **MDC components** go in `components/content/` and are usable from Markdown. The template ships
  `IconCardGrid.vue`, used as `::icon-card-grid` with YAML props (`cards:`); it wraps itself in
  `not-prose` so typography styles don't leak in. Each card with a `to` is one link (no links
  inside it); `target: _blank` cards show an external-link hint whose text is `linkLabel`
  (default "Open").
- **Code-block icons:** `app.config.ts` sets `ui.prose.codeIcon` to the Lucide map in
  [`app/data/code-icons.ts`](../templates/static-site-with-docs/app/data/code-icons.ts) — Nuxt UI
  defaults to vscode-icons. Label code blocks with a name or extension from the map, or a plain
  label without a dot; see [15 — Icons](15-design-system.md#icons).
- **Prerender:** `crawlLinks: true` from `routes: ["/"]`, with `/__nuxt_content/**` ignored and
  `routeRules: { "/__nuxt_content/**": { prerender: false } }` so Nitro doesn't try to prerender
  `@nuxt/content`'s internal query endpoints.
- **Layout:** `layouts/default.vue` has no `UContainer`; marketing pages wrap themselves in
  `<UContainer>`, and `DocsPage` has its own `max-w-7xl` container.
- **Deliberately absent:** search, i18n and sitemap modules. Add them when a project needs them.
- **Biome:** `noUnusedImports` / `noUnusedVariables` are `"off"` in this template's `biome.json`
  (template-only bindings, see above).

## Checklist

- [ ] Nuxt 4 `app/` srcDir; no `compatibilityVersion`/`srcDir` settings; `compatibilityDate` pinned.
- [ ] Tailwind v4 via CSS import; no `tailwind.config.js`.
- [ ] `app.config.ts` sets `primary`, `neutral: slate`, `radius: 0.5`, `blackAsPrimary: false`.
- [ ] Lucide icons only (`i-lucide-*`); server apps set `icon.fallbackToApi: false`.
- [ ] Server apps set `nitro.compressPublicAssets: true`.
- [ ] Server apps send the security headers through `routeRules` (`SECURITY_HEADERS`).
- [ ] Server preset from the build script (`--preset bun`); static sites `nitro.preset: "static"`.
- [ ] Public URLs via `runtimeConfig.public` + `useRuntimeAppConfigs`; the right `updateAPIClient`
      variant for the shape (`apiUrl` verbatim with the version prefix, or `<origin>/api/v1`).
- [ ] `auth.global.ts` constants tuned, with `utils/routeGuard.ts` beside it; `rewrites.global.ts`
      in `app/middleware/`.
- [ ] Unused template routes, layouts and components deleted; placeholders replaced.
- [ ] Components used by auto-import names; stores imported explicitly from `composables/stores/`.
- [ ] No `biome --unsafe` fixes on `.vue` files.
- [ ] `useAPI` is the only API call path; no raw `$fetch`; errors via `useToast().add(...)`.
- [ ] Global state uses `AbstractStore` over `useState`.
- [ ] Every page sets SEO meta (`useSeoMeta` in app pages, `usePageSeo` on landing/static pages).
- [ ] Generated client in `app/api-client/` is committed but never hand-edited.
- [ ] Static sites: `usePageSeo` everywhere, `runtimeConfig.public.appUrl` set, typography
      `@plugin` after the imports, data in `app/data/`, robots/sitemap maintained (robots points
      at `/static/utils/sitemap.xml`); docs pages registered in `app/data/docs.ts` and the sitemap.
- [ ] Static sites: icons bundled locally (`icon.provider: "none"`), no requests to
      `api.iconify.design`.
