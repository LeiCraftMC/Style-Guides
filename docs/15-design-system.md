# 15 — Design system and brand

## Brand assets

Brand assets live in [`assets/`](../assets/):

```
assets/
  logos/
    lcms-logo-mark.svg     # LeiCraftMC org mark — 8×8 pixel "LC" (the favicon base)
    leios-logo.svg         # LeiOS — LC mark + "LeiOS" wordmark (primary: sky)
    mindcode-logo.svg      # MindCode — braces-asterisk glyph + wordmark (primary: orange)
    nowip-logo.svg         # NowIP — globe glyph + "NowIP" wordmark (primary: emerald)
  colors/
    palette.md             # hex values
  fonts/
    README.md              # Rubik (primary sans); loaded automatically via @nuxt/fonts
```

Use the official assets in apps and sites. Do not recreate the logo with a different font or shape.

## Colors

Primary colors are project-specific, but the neutral palette and dark background are consistent:

| Token | Value | Usage |
| --- | --- | --- |
| `neutral` | `slate` | text, borders, subtle surfaces |
| `background` | `rgb(2 6 23)` (`slate-950`) | main app background (`.main-bg-color`) |
| `primary` | `sky` / `emerald` / `orange` | CTAs, active states, project identity |

Project primaries:

- **LeiOS / Delivr / LeiCraftMC sites** — `sky`
- **NowIP** — `emerald`
- **MindCode** — `orange`

**Background.** Every template defines `.main-bg-color { background-color: rgb(2 6 23); }` in
`main.css` and applies it to each layout root (`default`, `auth`, `onboarding`, the dashboard's
`UDashboardGroup` and sidebar `:ui` slots, `error.vue`) and to dropdown viewports
(`:ui="{ viewport: 'main-bg-color' }"`). The value is per-project — Delivr uses pure black
`rgb(0 0 0)`, Personal-Website `#0b0c1b` — so change it in one place. Set the static sites'
`theme-color` meta to the same value (the templates use `#020617`, slate-950).

**Surfaces and text** used throughout the templates: cards `border-slate-800 bg-slate-900/60`
(landing cards `bg-slate-900/50`), dividers `divide-slate-800`, headings `text-white`, body
`text-slate-100` (layout root), secondary text `text-slate-400`, muted `text-slate-500`. Use
`primary-*` rather than a hard-coded palette color for accents so a project can switch primaries in
`app.config.ts`.

## Typography

Default sans font is **Rubik**. Declare it in `app/assets/css/main.css`:

```css
@theme {
	--font-sans: "Rubik", sans-serif;
}
```

That's the whole setup. Every Nuxt template uses `@nuxt/ui`, which registers `@nuxt/fonts`
automatically; `@nuxt/fonts` scans `--font-*` CSS variables by default, resolves the family, and
self-hosts it locally — no manual `@font-face` or Google Fonts `<link>` required.

## NuxtUI configuration

Copy [`shared/frontend/app/app.config.ts`](../shared/frontend/app/app.config.ts) and tune only
`primary`:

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

## Icons

Use Lucide only. NuxtUI exposes them as `i-lucide-*`:

```vue
<UButton icon="i-lucide-save" label="Save" />
<UInput icon="i-lucide-search" />
```

Do not mix FontAwesome, Heroicons, or custom SVG icons unless the icon does not exist in Lucide — in
that case, add a single-purpose component in `components/img/` (the templates keep their brand
marks there: `AppIcon.vue`, `AppLogo.vue`, and the static sites' inline-SVG `LCMCIcon.vue`).

Static sites bundle every icon at build time and never fetch from the Iconify API (`icon.provider:
"none"`, see [06](06-frontend-nuxt.md#static-content-sites)), so an icon whose name is built at
runtime (`` `i-lucide-${name}` ``) must be listed in `icon.clientBundle.icons`. Server apps load
icons from their own endpoint and never from Iconify either (see
[06 › Icon system](06-frontend-nuxt.md#icon-system)).

**Code-block labels.** Nuxt UI shows a filename icon for ` ```lang [label] ` blocks and defaults to
vscode-icons. static-site-with-docs maps every default key to Lucide in
[`app/data/code-icons.ts`](../templates/static-site-with-docs/app/data/code-icons.ts) (wired up as
`ui.prose.codeIcon` in `app.config.ts`). A label is therefore either a file name or extension from
that map (`[nuxt.config.ts]`, `[install.sh]`) or a plain label without a dot (`[Docker]`, no icon).
Anything else falls back to vscode-icons; extend the map instead. `tests/code-icons.test.ts` fails
on unmapped labels in `content/`.

## Dark mode

All apps are **dark-only** — there is no light theme and no toggle UI. Pin it in `nuxt.config.ts`
and `main.css`:

```ts
colorMode: { preference: "dark", fallback: "dark", classSuffix: "" },
```

```css
:root { color-scheme: dark; }
```

Do not add a `ColorModeButton`/toggle. Components must look correct on the project's dark background
by default.

## Favicons and logos

Every Nuxt template ships the same placeholder icons, based on the 8×8 LeiCraftMC mark
(`assets/logos/lcms-logo-mark.svg`):

- `public/favicon.ico` (32×32 + 48×48) — the static sites link it in `app.head.link`; the app
  templates rely on the browser's default `/favicon.ico` request.
- `public/static/logo/icon.svg` + `icon.png` (460×460) — in the app templates
  `components/img/AppIcon.vue` renders `<img src="/static/logo/icon.svg" alt="ProjectName" />` and
  `AppLogo.vue` = `ImgAppIcon` + the project name in `text-xl font-bold`. The static sites draw the
  mark inline instead (`components/img/LCMCIcon.vue`).

Replace these files (and the name in `AppLogo.vue`) with the project's own mark. No PWA icon set
or PWA module is shipped; an app that becomes one adds them with the
[PWA recipe](06-frontend-nuxt.md#progressive-web-app-opt-in).

## Layouts

The app templates ship four layouts
([`templates/nuxt-app/app/layouts/`](../templates/nuxt-app/app/layouts/)):

| Layout | Used by | Shape |
| --- | --- | --- |
| `default` | `/`, `error.vue` | `div.main-bg-color.flex.min-h-screen.flex-col.text-slate-100` → `<LayoutHeader>` + `<UMain class="flex-1">` + `<LayoutFooter>` |
| `auth` | `/auth/*`, `/confirm/*`, `/invitation`, `/oidc/callback/*` | `default` + loading bar + a `via-primary/5` gradient overlay; the page sits in a centered `UPageCard class="w-full max-w-md border-slate-800"` |
| `onboarding` | `/welcome` | no header; centered `ImgAppLogo` (`mb-8 h-8`), a `max-w-2xl` column, and a one-line `UFooter class="bg-neutral-900"` |
| `dashboard` | `/dashboard/**` | `UDashboardGroup` + sidebar (below) + loading bar |

Pages pick a layout with `definePageMeta({ layout: "dashboard" })`; child pages of a nested route
inherit the parent's.

An internal-only app (no public site) deletes `default` and `components/layout/`; `auth` and
`error.vue` then take the `onboarding` shape instead, with no header or footer and a centered
`ImgAppLogo` above the card. See
[06 › What the templates ship](06-frontend-nuxt.md#what-the-templates-ship).

## Component idioms

The canonical copy-paste versions of the dashboard components live in
[`shared/frontend/app/components/`](../shared/frontend/app/components/):
`dashboard/{DashboardPageHeader,DashboardPageBody,DashboardSectionCard,DashboardStatCard,DashboardModal,DashboardDeleteModal,DataTable}.vue`
and `form/DateRangePicker.vue`. Copy them to the same paths under `app/components/`. The chart
components in `chart/` are optional ([Charts](#charts)). The sidebar
`dashboard/UserMenu.vue`, `Gravatar.vue`, `layout/` and `img/` are template-only
([`templates/nuxt-app/app/components/`](../templates/nuxt-app/app/components/)). Use components by
their auto-import names (`<DashboardDataTable>`, `<FormDateRangePicker>`, `<LayoutHeader>`).

### Dashboard shell

[`layouts/dashboard.vue`](../templates/nuxt-app/app/layouts/dashboard.vue): `UDashboardGroup` +
a collapsible, resizable `UDashboardSidebar` whose `:ui` slots carry the background:

```vue
<UDashboardGroup class="main-bg-color text-slate-100">
	<UDashboardSidebar
		collapsible
		resizable
		:ui="{
			header: 'main-bg-color',
			body: 'main-bg-color',
			content: 'main-bg-color',
			footer: 'border-t border-default main-bg-color',
		}"
		:min-size="18"
		:default-size="20"
		:max-size="30"
	>
		<template #header="{ collapsed }">
			<NuxtLink to="/dashboard" :class="`${!collapsed ? 'ms-2.5' : ''} flex items-center gap-1.5`">
				<ImgAppLogo v-if="!collapsed" class="h-7" />
				<ImgAppIcon v-else class="h-8 w-8" />
			</NuxtLink>
		</template>

		<template #default="{ collapsed }">
			<UNavigationMenu :collapsed="collapsed" :items="mainItems" orientation="vertical" />
			<UNavigationMenu :collapsed="collapsed" :items="settingsItems" orientation="vertical" />
			<UNavigationMenu
				v-if="isAdmin"
				:collapsed="collapsed"
				:items="adminItems"
				orientation="vertical"
			/>
			<UNavigationMenu
				:collapsed="collapsed"
				:items="footerItems"
				orientation="vertical"
				class="mt-auto"
			/>
		</template>

		<template #footer="{ collapsed }">
			<DashboardUserMenu :collapsed="collapsed" />
		</template>
	</UDashboardSidebar>

	<slot />
</UDashboardGroup>
```

- Groups are separate `NavigationMenuItem[]` arrays: **main** (Overview, `exact: true`),
  **settings** (a `type: "label"` header, then General / Security / API Keys), **admin**
  (`v-if="isAdmin"`, from the user store's `role`), and **footer** ("Back to Home", pushed down with
  `mt-auto`). Items use `i-lucide-*` icons and `to`.
- `DashboardUserMenu` is a `UDropdownMenu` (`viewport: 'main-bg-color'`) on a ghost, full-width
  button showing the display name + `i-lucide-chevrons-up-down`; items: name label, Settings,
  Manage Users (admins), Log out.

### Dashboard page

Every dashboard page is a `UDashboardPanel` with `#header` and `#body` slots:

```vue
<UDashboardPanel>
	<template #header>
		<DashboardPageHeader title="API Keys" icon="i-lucide-key" description="Manage your API keys" />
	</template>
	<template #body>
		<DashboardPageBody> <!-- = <div class="space-y-6"><slot /></div> -->
			<!-- … -->
		</DashboardPageBody>
	</template>
</UDashboardPanel>
```

`DashboardPageHeader` wraps `UDashboardNavbar`. Props: `title`, `icon`, `description`,
`breadcrumbItems` (`BreadcrumbItem[]`). When `breadcrumbItems` is non-empty a `UBreadcrumb`
**replaces the title**; `description` renders in `#trailing` (`text-slate-400`, hidden below `sm`).
Slots `leading`, `title`, `trailing`, `left`, default and `right` pass through (put page actions in
`#right`).

**Sub-navigation** (settings, API key detail): a `UDashboardToolbar` under the header with a
highlighted `UNavigationMenu`; `-mx-1` aligns it with the sidebar collapse button:

```vue
<template #header>
	<DashboardPageHeader title="Settings" icon="i-lucide-settings" />

	<UDashboardToolbar>
		<UNavigationMenu :items="links" highlight class="-mx-1 flex-1" />
	</UDashboardToolbar>
</template>
```

`links` is a `NavigationMenuItem[][]`, static in `settings.vue` or generated by
`useSubrouterPathDynamics` ([07](07-state-and-data.md#usesubrouterpathdynamics)).

### Stat cards

[`DashboardStatCard`](../shared/frontend/app/components/dashboard/DashboardStatCard.vue) is the
overview tile; the dashboard home renders a row of them in a
`grid gap-4 sm:grid-cols-2 lg:grid-cols-3`:

```vue
<DashboardStatCard
	label="API Keys"
	:value="apiKeys?.length ?? 0"
	:loading="loadingApiKeys"
	icon="i-lucide-key"
	icon-color="primary"
/>
```

- Props: `label`, `value` (`string | number`), `icon`, `iconColor` (`"primary" | "amber" |
  "emerald" | "error" | "neutral"`, default `primary` — the same static class map as
  `DashboardModal`), `hint` (an optional third line) and `loading` (shows `…` instead of the
  value).
- Markup: `UCard class="border-slate-800 bg-slate-900/60"` with a `flex items-center gap-4` row —
  an icon tile (`flex h-12 w-12 shrink-0 items-center justify-center rounded-lg bg-slate-800`, icon
  `text-xl`) and a `min-w-0` text column: value `text-2xl font-bold`, label `text-sm
  text-slate-400`, hint `text-xs text-slate-500`.

### Charts

Charts are inline SVG and HTML, with no chart library
([17 #59](17-decisions.md#59-charts-are-inline-svg-without-a-library)). Three components in
[`shared/frontend/app/components/chart/`](../shared/frontend/app/components/chart/) cover what
dashboards need. The templates don't use them: copy them to `app/components/chart/` when a
dashboard shows numbers over time or usage.

| Component | Use |
| --- | --- |
| `<ChartTimeSeries :points :label :unit :max :from :to :time-format :loading>` | One series over time, as a line with an area: a metric between 0 and `max` (default 100, `unit` `%`). The crosshair snaps to the nearest sample on hover and moves with the arrow keys, Home and End; keyboard focus alone (`:focus-visible`, not a click) shows it at the latest sample. A missing value (`null`) or a gap longer than 3× the median interval (repeated timestamps don't count) breaks the line instead of joining it, and a sample alone between gaps is a dot. Dots, the end marker, the pointer, the keys, the accessible name and the screen-reader table use only the samples between `from` and `to` (default: the data's extent); without one the chart says "No data in this range yet". Time labels appear once the chart is mounted: the server renders them empty, the browser fills them in its own time zone, so there is no hydration mismatch. |
| `<ChartColumns :items :label :loading>` | One series of buckets (days, months): `items` are `{ key, label, value, title? }`. The scale rounds up to 1, 2 or 5 × 10ⁿ, and each axis label stands under the centre of its column. The chart is one tab stop (a roving tabindex: the column focused last, at first the latest); ArrowLeft, ArrowRight, Home and End move between the columns, and the focused one shows its exact value in a `UTooltip` (the axis shortens numbers from 10,000 on). |
| `<ChartMeter :label :value :detail :warn-at :critical-at>` | Usage from 0 to 100 %. The fill turns amber from `warnAt` (80) and red from `criticalAt` (90), and those states also show an icon and "High" / "Critical". |

```vue
<DashboardSectionCard title="Usage" icon="i-lucide-gauge">
	<div class="space-y-5">
		<ChartMeter label="Disk" :value="disk.usedPercent" :detail="`${disk.free} free`" />
		<ChartTimeSeries :points="cpu" label="CPU" :from="range.from" :to="range.to" />
	</div>
</DashboardSectionCard>
```

The rules, for these components and any chart a project adds:

- **One series per chart**, in `primary-*`. Several series become small multiples (one chart each
  with a heading), not one chart with a legend.
- Lines 2 px (`vector-effect="non-scaling-stroke"`) over a 10 % area wash (`fill-primary-500/10`);
  columns at most 24 px wide (`max-w-6`) with 4 px rounded caps and 2 px gaps.
- Grid lines `slate-800`, axis text `text-xs text-slate-500`; text never in the series color.
- Every chart has a **readout on hover and keyboard focus** and the same data in a table
  inside an `sr-only` element (on the table itself, the class leaves its caption visible), and a name
  (`role="img"` + `aria-label` with a summary, or `role="list"` / `role="meter"`).
- Arrow keys, Home and End pressed with Alt, Ctrl, Meta or Shift stay the browser's (Alt+Left goes
  back).
- Severity (meters, status) is never shown by color alone: an icon and a word go with it.
- `loading` dims the chart (`opacity-50`) instead of swapping it for a spinner, so the layout
  doesn't jump on refresh.
- Minimum, maximum and latest value come from one loop over the data, never from
  `Math.max(...values)`: spreading a long series overflows the call stack. The screen-reader table
  is keyed by position, since two samples may share a timestamp.

### Data table

[`DataTable.vue`](../shared/frontend/app/components/dashboard/DataTable.vue)
(`<DashboardDataTable>`, `<script setup generic="T extends Record<string, any>">`) wraps `UTable`
(TanStack, client-side filtering and pagination) in a `UCard class="border-slate-800 bg-slate-900/60"`.

- **Props:** `data: T[] | Ref<T[]>` and `loading: boolean | Ref<boolean>` (so a
  `useAPIAsyncData` result can be passed as-is), `columns: TableColumn<T>[]`, `filters`,
  `defaultPageSize` (10), `pageSizeOptions` ([10, 25, 50, 100]), `showRefresh`, `showPagination`,
  `showPageSizeSelector` (all `true`), `emptyTitle` / `emptyDescription` / `emptyIcon`.
- **Filters** (`FilterConfig[]`): `{ column, type?, placeholder?, icon?, class?, options?,
  filterFn?, label? }`. `type` is `"text"` (default), `"number"`, `"date"` (a
  `FormDateRangePicker`, value `{ start, end }`), `"select"`, `"multi-select"` (`options:
  { label, value }[]`) or `"custom"`. A `filterFn` overrides the built-in matcher for any type;
  `"custom"` renders no control — put your own in `#header-left` and drive it through the exposed
  `tableApi`.
- **Built-in matchers:** text — case-insensitive substring (a `null` cell counts as `""`); number
  — numeric equality; select — strict equality, so `true` / `false` / `0` work as option values
  (`null` / `""` mean "all"); multi-select — any of the picked values; date — inclusive day range.
  An empty control removes its filter, so every row shows until the user filters.
- **Refresh:** the Refresh button emits `refresh`; wire it to the data's `refresh()`.
- **Slots:** `header-left`, `header-right` (primary action, e.g. "New API Key"), `empty` (replaces
  the `UEmpty`), `empty-actions`, `footer-left` (replaces the page-size `USelect`), `footer-right`
  (replaces `UPagination`), plus `<column>-cell` / `<column>-header` / `<column>-footer`
  passthrough.
- **States:** loading = `<UIcon name="i-lucide-loader-2" class="animate-spin text-3xl
  text-slate-400" />`; empty = `UEmpty variant="naked"`.

```vue
<DashboardDataTable
	:data="users ?? []"
	:columns="columns"
	:loading="loading"
	:filters="[
		{ column: 'username', type: 'text', placeholder: 'Search users...' },
		{ column: 'role', type: 'select', placeholder: 'All Roles', options: roleOptions },
	]"
	empty-title="No users"
	empty-icon="i-lucide-users"
	@refresh="refresh"
>
	<template #header-right>
		<UButton label="New User" icon="i-lucide-user-plus" @click="showCreateModal = true" />
	</template>
	<template #role-cell="{ row }">
		<UBadge :color="getRoleColor(row.original.role)" variant="soft">
			{{ row.original.role }}
		</UBadge>
	</template>
</DashboardDataTable>
```

### Forms

`UForm` + a Zod schema (generated from `~/api-client/zod.gen` when it matches the request body —
see [07](07-state-and-data.md#forms-and-generated-zod-schemas)) + `UFormField`, with `@submit`
typed as `FormSubmitEvent<Schema>`. Local `reactive()` form state is fine.

**Settings row layout** — label/description left, input right, stacked on mobile:

```vue
<UForm :schema="profileSchema" :state="profile" class="divide-y divide-slate-800" @submit="onSubmit">
	<UFormField
		name="username"
		label="Username"
		description="Your unique username for logging in."
		required
		class="flex items-start justify-between gap-4 py-4 first:pt-0 last:pb-0 max-sm:flex-col"
		:ui="{ root: 'w-full sm:w-auto', container: 'w-full sm:w-auto' }"
	>
		<UInput v-model="profile.username" placeholder="Enter username" class="w-full sm:w-96" />
	</UFormField>

	<div class="pt-4">
		<UButton label="Save Changes" type="submit" :loading="loading" icon="i-lucide-save" />
	</div>
</UForm>
```

**Section card** — each form or group sits in a
[`DashboardSectionCard`](../shared/frontend/app/components/dashboard/DashboardSectionCard.vue), a
card with an icon header:

```vue
<DashboardSectionCard
	title="Profile Information"
	description="Update your account profile details"
	icon="i-lucide-user"
>
	<UForm …>…</UForm>
</DashboardSectionCard>
```

Props: `title`, `description` (optional), `icon`, `tone` (`"default"` | `"danger"`, below) and
`flush` (drops the body's `p-6` for content that brings its own padding, e.g. the `divide-y` step
list in `welcome.vue`). Slots: default (the body) and `actions` (header buttons, right-aligned;
they wrap under the title on narrow screens). It renders:

```vue
<div class="overflow-hidden rounded-xl border border-slate-800 bg-slate-900/60 backdrop-blur-sm">
	<div class="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 px-6 py-4">
		<div class="flex items-center gap-3">
			<div class="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary/10">
				<UIcon name="i-lucide-user" class="h-5 w-5 text-primary-400" />
			</div>
			<div>
				<h3 class="font-medium text-white">Profile Information</h3>
				<p class="text-sm text-slate-400">Update your account profile details</p>
			</div>
		</div>
		<!-- #actions: <div class="flex flex-wrap items-center gap-2"> -->
	</div>
	<div class="p-6"><!-- default slot --></div>
</div>
```

Sub-pages open with `<h2 class="text-xl font-semibold text-white">` + `<p class="mt-1 text-sm
text-slate-400">`.

**Danger zone** — the same card with `tone="danger"`, which switches it to red: card
`border-red-900/50 bg-red-950/20`, header `border-red-900/50`, icon tile `bg-red-500/10` +
`text-red-400`, title `text-red-400`. Use the `i-lucide-alert-triangle` icon and put a
`UButton color="error" variant="soft"` in the body that opens a `DashboardDeleteModal`:

```vue
<DashboardSectionCard
	title="Danger Zone"
	description="Irreversible and destructive actions"
	icon="i-lucide-alert-triangle"
	tone="danger"
>
	<div class="flex flex-col gap-4 md:flex-row md:items-center">
		<div class="flex-1">
			<h4 class="font-medium text-white">Delete Account</h4>
			<p class="mt-1 text-sm text-slate-400">Permanently delete your account and all its data.</p>
		</div>
		<UButton
			label="Delete Account"
			color="error"
			variant="soft"
			icon="i-lucide-trash-2"
			@click="deleteConfirmOpen = true"
		/>
	</div>
</DashboardSectionCard>
```

**Cross-field rules** (password confirmation, "new ≠ current") go in a `:validate` function
returning `FormError[]`, next to the schema:

```ts
function validate(state: Partial<Schema>): FormError[] {
	const errors: FormError[] = [];
	if (state.password && state.confirm_password && state.password !== state.confirm_password) {
		errors.push({ name: "confirm_password", message: "Passwords do not match" });
	}
	return errors;
}
```

**Auth pages** use `UAuthForm` inside the `auth` layout — fields as `AuthFormField[]`, plus
`:schema`, `:validate`, `:submit="{ label: 'Login', loading }"`, `title`/`description`/`icon`, and
links in `#footer`:

```vue
<UAuthForm
	:schema="schema"
	title="Login"
	description="Enter your credentials to access your account."
	icon="i-lucide-user"
	:fields="fields"
	:submit="{ label: 'Login', loading }"
	@submit="onSubmit"
>
	<template #footer>
		<div class="text-center text-sm">
			Forgot your password?
			<NuxtLink to="/auth/forgot-password" class="text-primary hover:underline">
				Reset here
			</NuxtLink>
		</div>
	</template>
</UAuthForm>
```

### Modals

[`DashboardModal`](../shared/frontend/app/components/dashboard/DashboardModal.vue) wraps `UModal`
(`content: 'sm:max-w-lg'`, footer right-aligned):

- `v-model:open` is **required**.
- Props: `title` (required), `description`, `icon`, `iconColor` (`"primary" | "info" | "amber" |
  "emerald" | "error" | "neutral"`, default `primary`), `loading` (spinner replaces the body),
  `width` (the dialog's max-width class instead of `sm:max-w-lg`, e.g. `sm:max-w-3xl` for a form
  with an editor). Other `UModal` props pass through (`:dismissible="false"`, `:close="false"`
  for a must-acknowledge dialog).
- Icon colors come from a static class map (`primary: "text-primary-400"`, `error:
  "text-red-400"`, …) — never interpolate `text-${color}-400`; Tailwind can't see dynamic class
  names.
- Slots: default (body) and `footer`; without a `footer` slot there is no footer bar.

[`DashboardDeleteModal`](../shared/frontend/app/components/dashboard/DashboardDeleteModal.vue)
builds on it: description "This action is permanent", `i-lucide-alert-triangle` in `error`, a red
warning panel (`border-red-900/50 bg-red-950/50`, `text-red-300`) showing `warningText`, and a
**type-`DELETE`-to-confirm** input; the confirm button (labelled with `title`) stays disabled until
it matches.

```vue
<DashboardDeleteModal
	v-model:open="deleteConfirmOpen"
	title="Delete API Key"
	warning-text="Anything using this API key will stop working. This action cannot be undone."
	:on-delete="onDeleteApiKey"
/>
```

The `onDelete` contract: resolve → the modal closes (unless `preventAutoClose`); **throw** → it
stays open. The handler shows its own error toast, then throws:

```ts
async function onDeleteApiKey() {
	const apiKeyID = deleteTargetId.value;
	if (!apiKeyID) return;

	const res = await useAPI((api) => api.deleteAccountApikeysByApiKeyId({ path: { apiKeyID } }));
	if (!res.success) {
		toast.add({ title: "Failed to delete API key", description: res.message, color: "error" });
		throw new Error(res.message);
	}
	toast.add({ title: "API key deleted", color: "success" });
	await apiKeys.refresh();
}
```

### Feedback

- **Toasts:** `useToast().add({ title, description, icon: "i-lucide-…", color })` with `color`
  `"success"` / `"error"` / `"warning"`; icons `i-lucide-check`, `i-lucide-alert-circle`.
- **Empty state:** `UEmpty` with `:icon`/`:title`/`:description` and an `#actions` slot.
- **Loading:** `<UIcon name="i-lucide-loader-2" class="animate-spin …" />` in place of content;
  `:loading` on buttons; `NuxtLoadingIndicator color="var(--ui-primary)"` in the `auth` and
  `dashboard` layouts.
- **Error page:** `app/error.vue` → `<LayoutHeader>` + `<UMain class="flex-1"><UError :error="error"
  /></UMain>` + `<LayoutFooter>` on `main-bg-color`. Inside a page (e.g. a parent route that failed
  to load) render `<UError :error="error" />` instead of `<NuxtPage />`. Without the header
  (internal-only apps), center `ImgAppLogo` + `UError` in `UMain` and pass
  `:ui="{ root: 'min-h-0' }"`: `UError`'s root otherwise reserves
  `min-h-[calc(100vh-var(--ui-header-height))]`.

### Helpers

- **`<Gravatar>`** ([`components/Gravatar.vue`](../templates/nuxt-app/app/components/Gravatar.vue))
  — `UAvatar` props + `email`; resolves the Gravatar URL (`useGravatarURL`: SHA-256 of the trimmed,
  lower-cased address) without blocking render and falls back to the avatar's initials/icon:
  `<Gravatar :email="user.email" :alt="user.display_name" size="xl" />`.
- **`getRoleColor(role)`** ([`utils/roles.ts`](../templates/nuxt-app/app/utils/roles.ts)) — one
  source for role badge colors: `admin` → `error`, `user` → `primary`, else `neutral`. Use as
  `<UBadge :color="getRoleColor(role)" variant="soft">`.
- **`formatDate(ts)`** ([`utils/format.ts`](../templates/nuxt-app/app/utils/format.ts)) — en-US
  "Sep 25, 2026, 10:30 AM" style, `"-"` for empty; `formatDateISO` / `parseDateISO` for
  `datetime-local` inputs; `formatDuration(seconds)` → `45s` / `12m` / `3h` / `2d`.

### Public site

[`components/layout/Header.vue`](../templates/nuxt-app/app/components/layout/Header.vue):
`UHeader class="backdrop-blur-xl"` with `<ImgAppLogo class="h-8" />` in `#title` (UHeader links it
to `/`), `UNavigationMenu :items` in the default slot, a vertical copy in `#body` (mobile), and a
**user-aware `#right`**: signed-in users see their display name + a soft "Dashboard" button,
everyone else a solid "Login" button (`?url=` back to the current page).

[`components/layout/Footer.vue`](../templates/nuxt-app/app/components/layout/Footer.vue):
`USeparator` + `UFooter` with `UFooterColumns` — brand name (gradient), a one-line pitch and the
social ghost `UButton`s in `#left`, link columns (Product, Legal → legal.leicraftmc.de), and the
copyright row in `#bottom`. The columns' `:ui` is `root: 'grid gap-10 w-full lg:grid-cols-3'` and
`center: 'grid grid-flow-row auto-cols-auto grid-cols-2 gap-8 sm:grid-cols-4 lg:col-span-2'` —
two columns on phones, up to four from `sm`, the brand block taking a third from `lg`. Keep
`grid-flow-row auto-cols-auto` and the `lg:` classes when you add columns: tailwind-merge only
replaces Nuxt UI's defaults (`grid-flow-col auto-cols-fr`, `xl:grid-cols-3`, `xl:col-span-2`) that
are overridden, and the leftovers squeeze three or four columns into one narrow row where long
labels overlap.

Landing page ([`pages/index.vue`](../templates/nuxt-app/app/pages/index.vue)) sections:

- **Hero:** `relative flex min-h-[90vh] items-center overflow-hidden` with a radial top glow and
  two blurred orbs (`bg-primary-500/10 blur-3xl`); a soft `UBadge size="xl"` tagline; an
  `h1` (`text-4xl … md:text-7xl font-bold tracking-tight`) with a gradient word; the lead in
  `text-slate-400`; two `size="xl"` buttons (a user-aware primary CTA — "Open Dashboard" or
  "Get Started" — and an outline "Learn more"); a stats row in `text-primary-400`.
- **Gradient text:** `bg-linear-to-tr from-primary-400 to-primary-200 bg-clip-text
  text-transparent`.
- **Sections** alternate `bg-slate-950/50` with a `bg-linear-to-b from-transparent
  via-primary-500/5 to-transparent` overlay; each opens with a soft `UBadge` + `h2` + lead.
- **Feature cards:** a `UCard` grid (`border-slate-800 bg-slate-900/50 hover:-translate-y-1
  hover:border-primary-400/50`) with a `bg-primary-500/10` icon tile.

The hero's radial glow is hard-coded `rgba(56,189,248,0.15)` (sky-400) — adjust it if your primary
isn't `sky`.

### Static site styling

Static sites share the Tailwind v4 CSS-first setup (plus `@tailwindcss/typography`). Keep layouts
minimal; put project-specific branding (hero gradients, feature cards) in components, not global CSS.
The templates' idioms:

- **Layout:** `layouts/default.vue` is a flex column (`min-height: 100vh` via a scoped
  `.app-layout` class) on `main-bg-color`: `Header` + `UMain` (static-site: `py-8` + `UContainer`;
  with-docs: pages bring their own `UContainer`) + `Footer`.
- **Header:** `UHeader class="backdrop-blur-xl"`; `#title` = `LCMCIcon` (`h-10 w-10`) + the name in
  `text-3xl font-extrabold`, wrapped in a `<span>`. `UHeader` already links the title to `/`, so
  never put a `NuxtLink` there (nested `<a>` is invalid HTML). If the title is only a logo image,
  set `title="<Name>"` on `UHeader` — the link's `aria-label` otherwise falls back to "Nuxt UI".
  Social ghost buttons (`hover:scale-110`) in `#right`, hidden below `lg` and repeated in the
  mobile `#body` menu. static-site-with-docs adds a solid primary "Docs" button.
- **Footer:** `UFooter class="mt-8 bg-neutral-900"`, centered `text-sm text-slate-500`:
  `© 2021 - {{ new Date().getFullYear() }} LeiCraft_MC. All rights reserved.` and Impressum |
  Datenschutz links (`hover:text-slate-300`). Sites with many pages may use the column footer
  from the app templates instead (see [Public site](#public-site)); its Legal column still links
  to legal.leicraftmc.de.
- **`ProjectCard`:** a `NuxtLink` card (`bg-[#1a1b2e] rounded-lg p-6`, hover `bg-[#22233a]
  scale-[1.02]`) with logo, a status pill, title, slot text and tag chips (`bg-neutral-800
  text-neutral-300`).
- **Prose:** `prose prose-invert max-w-none` for Markdown/legal text; custom blocks inside prose
  (`IconCardGrid`, the docs prev/next) use `not-prose`.
- **Docs shell** (`DocsPage.vue` + `DocsNavigation.vue`): sticky `w-56` sidebar (scrolls on its
  own, `max-h-[calc(100vh-6rem)] overflow-y-auto`) with uppercase `text-xs text-slate-500` section
  labels, each link showing its `docs.ts` icon, and the active link `bg-primary-500/10
  text-primary-400` + `aria-current="page"`. Below `lg` the same navigation opens from a "Docs
  menu" button in a left `USlideover`. An "On this page" `UContentToc` sits in a right-hand
  column from `xl` and above the content (collapsed) below it. Prev/next cards and `IconCardGrid`
  cards are `border-slate-800 bg-slate-900/50 hover:border-primary-400/50`.

### Domain-specific examples

- **Status indicators (Status-Page):** `StatusBadge` = `UBadge variant="soft"` + a leading `UIcon`,
  color/icon chosen from status; uptime bars = a row of per-day `UTooltip` buckets colored by
  status (`bg-emerald-500` up / `bg-red-500` down / `bg-amber-500` degraded / `bg-slate-600`
  unknown). Overall banner switches `rounded-2xl border p-6` classes on `overallStatus`.
- **Chat UI (MindCode):** message bubbles (`bg-slate-800/60 border border-slate-700/50 rounded-2xl`),
  collapsible thinking blocks (`<details>` with `i-lucide-brain` + a chevron that rotates on
  `group-open`), `ClaudeToolCall` showing input/output in `<pre>` (Edit diffs with red-removed /
  green-added), inline interactive cards (`ClaudePermissionCard` with Allow/Deny `UButton`), a
  `UTextarea` input whose submit `UButton` swaps to a stop button while processing, and a
  keyboard-navigable slash-command menu `Teleport`-ed to `body`.

## Checklist

- [ ] Logo assets come from `assets/logos/`; `favicon.ico`, `static/logo/icon.{svg,png}` and
      `AppLogo.vue` replaced with the project's mark and name.
- [ ] `primary` matches the project identity; `neutral: slate` everywhere; accents use `primary-*`.
- [ ] `.main-bg-color` value picked once in `main.css` and applied to every layout root;
      `theme-color` (static sites) matches it.
- [ ] Rubik is the default sans font.
- [ ] Only Lucide icons (`i-lucide-*`) used — code-block filename labels included.
- [ ] Dark-only — `color-scheme: dark` + `colorMode` pinned to dark, no toggle.
- [ ] `Dashboard*` / `DataTable` / `DateRangePicker` copied from `shared/frontend/app/components/`,
      not re-invented; used by auto-import names.
- [ ] Dashboard pages = `UDashboardPanel` + `DashboardPageHeader` (+ `UDashboardToolbar` for
      sub-navigation) + `DashboardPageBody`.
- [ ] Forms use the row layout inside a `DashboardSectionCard`; destructive actions in a
      `tone="danger"` card behind `DashboardDeleteModal`, whose `onDelete` throws on failure.
- [ ] Overview numbers use `DashboardStatCard`, not hand-built `UCard` tiles.
- [ ] Charts come from `shared/frontend/app/components/chart/`, no chart library: one series in
      `primary-*`, a readout on hover and focus, an `sr-only` data table.
- [ ] Modal and stat-card icon colors via the `iconColor` static class map, never interpolated
      class names.
- [ ] Feedback via `useToast().add(...)`, `UEmpty`, `UError`.
- [ ] Internal-only apps: no `LayoutHeader` / `LayoutFooter`; `auth` and `error.vue` use the
      onboarding shape, with `UError` `:ui="{ root: 'min-h-0' }"`.
