# CLAUDE.md — Claude Code specifics

Read `AGENTS.md` first. This file adds Claude-Code-specific notes.

## Skills

Defined in `.claude/skills/`:

- `/api-client` — regenerate the typed API client after a backend change.
- `/verify` — Biome, types, tests, and the page itself after a `.vue` change.

## MCP servers

`.mcp.json` (Claude Code) and `.vscode/mcp.json` (VS Code) both register `nuxt` and `nuxt-ui`.
Use them when editing components, composables, or NuxtUI styling.

## API client

Run `bun run api-client:generate` after backend route changes (the backend must be running on
port 12500 with docs enabled). The generated files live in `app/api-client/`.

## Frontend conventions

- Route map and access rules: see the header of `app/middleware/auth.global.ts` (its decisions are
  in `app/utils/routeGuard.ts`) and the Frontend section of `README.md`. The template is
  deliberately rich; delete unused parts instead of working around them.
- Reference components by their Nuxt auto-import names (`LayoutHeader`, `ImgAppLogo`,
  `DashboardDataTable`, `FormDateRangePicker`, …). Don't add explicit imports that only the
  `<template>` uses: Biome can't see template usage, reports them as unused, and an `--unsafe` fix
  would delete them.
- If a `<script>` binding is used as a type there and as a value in the `<template>` (e.g. a Zod
  schema for `UForm :schema`), also reference it as a value in `<script>`
  (`const createSchema = zPostAdminUsersBody`). Otherwise Biome's `useImportType` safe fix turns it
  into `import type` and breaks the page at runtime.
- In `.vue` files, Biome *warnings* about unused variables/imports are expected (template usage).
  Biome *errors* are not.
- Per-user stores live in `app/composables/stores/` (`useUserInfoStore`, `useOnboardingStore`).
  `useSignIn().finish()` refreshes/clears them for a new session and `useSignIn().signOut()` clears
  them (with both session cookies); don't do either by hand.
