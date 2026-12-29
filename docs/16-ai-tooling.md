# 16 — AI tooling

## `AGENTS.md` and `CLAUDE.md`

Every repo has an AI operating manual at its root:

- [`AGENTS.md`](../AGENTS.md) — generic instructions for any AI coding agent. Put project-wide rules
  here.
- [`CLAUDE.md`](../CLAUDE.md) — Claude-Code-specific additions. Point at the skills in
  `.claude/skills/` and the MCP servers in `.mcp.json`.

In this style-guide repo, both files reference [`docs/`](.) and [`shared/`](../shared/) heavily. In
application repos, keep them short: point to this guide, then list repo-specific exceptions.

Every template ships both files, ready to adapt:

- `AGENTS.md` — a **Style guide sync** section
  ([below](#syncing-a-project-with-the-guide)), "Must read" links into this guide for the shape,
  then the shape's non-negotiables
  (e.g. `useAPI` only, never hand-edit `*.gen.ts`, Biome before finishing, Conventional Commits).
  `static-site-with-docs` adds a **Docs** section (new pages go in `content/docs/`, register them in
  `app/data/docs.ts`).
- `CLAUDE.md` — the skills and MCP setup, plus shape notes: backend-service explains the
  `APPPREFIX`/`appprefix` placeholders, cli-tool the tag-triggered release, fullstack-nuxt-app the
  backend in `server/`, the static sites `bun run generate`.
- nuxt-app and fullstack-nuxt-app `CLAUDE.md` carry a **Frontend conventions** section: where the
  route map lives (`app/middleware/auth.global.ts`), auto-import component names, the Biome-in-`.vue`
  gotchas ([02](02-tooling.md#biome-in-vue-files)), and the per-user
  stores in `app/composables/stores/`. Keep that section when you adapt the file.

## Skills

A skill is a prompt for a job that comes up again. It lives in `.claude/skills/<name>/SKILL.md`; a
person starts it with `/<name>`, and Claude Code picks it up on its own when its `description` fits
the task. From the backend service's
[`verify`](../templates/backend-service/.claude/skills/verify/SKILL.md):

```markdown
---
name: verify
description: Run this project's checks (Biome, types, tests) and report what fails. Use before finishing a code change.
---

Check the current work. Run every step, even when an earlier one fails:
…
```

| Skill | Where | What it does |
| --- | --- | --- |
| `verify` | this repo, every template | `check:ci`, `typecheck` and the tests; in this repo also those of every changed template |
| `api-client` | nuxt-app, fullstack-nuxt-app | regenerates `app/api-client/` and reads the diff |
| `db` | fullstack-nuxt-app | generates a migration, reads its SQL, applies it |
| `compile` | cli-tool | builds the binary and runs it once |

Write a skill only for a job with several steps or something to know. One that only runs a
`package.json` script adds nothing: the agent finds the script, and every skill's description takes
up context in every session.

A new project gets the skills with its template. An existing one copies `.claude/skills/` from the
template of its shape and adjusts the prompts to its scripts and ports.

### No settings file

The guide ships no `.claude/settings.json`. Permission grants are the user's to manage, so it never
ships `permissions.allow` entries ([17 #10](17-decisions.md#10-no-claudesettingsjson-permission-grants)),
and nothing else needs one: Claude Code's content search already skips what `.gitignore` lists
(`node_modules/`, `.nuxt/`, `data/`, …).

Projects created before December 2026 have a `.claude/settings.json` with `commands`, `mcpServers`
and `fileScan`. Claude Code reads none of the three, so the commands and servers in it never
existed. Copy `.claude/skills/` and `.mcp.json` from the template, then delete the three keys.

## MCP servers

Nuxt-based projects (nuxt-app, fullstack-nuxt-app, static-site, static-site-with-docs) register the
Nuxt and NuxtUI MCP servers in **two** places, because the tools read different files:

1. `.mcp.json` — for Claude Code, which asks each user once before it uses a project's servers:

   ```json
   {
   	"mcpServers": {
   		"nuxt": { "type": "http", "url": "https://nuxt.com/mcp" },
   		"nuxt-ui": { "type": "http", "url": "https://ui.nuxt.com/mcp" }
   	}
   }
   ```

2. `.vscode/mcp.json` — for VS Code, which calls the list `servers`:

   ```json
   {
   	"servers": {
   		"nuxt": { "type": "http", "url": "https://nuxt.com/mcp" },
   		"nuxt-ui": { "type": "http", "url": "https://ui.nuxt.com/mcp" }
   	}
   }
   ```

Copy both from a Nuxt template. Backend / CLI projects carry no MCP config.

## Verifying `.vue` work

`bun run typecheck` does **not** type-check `.vue` files yet (see the known gap in
[06 › Type checking](06-frontend-nuxt.md#type-checking)), so a passing typecheck doesn't cover an
edited page or component. An agent that edited `.vue` files must:

- Run `bun run check:ci` — Biome errors must be zero; unused-binding **warnings** in `.vue` files
  are expected.
- Exercise the page (dev server, or at least `bun run build` / `bun run generate`).

## Prompting conventions

When asking an AI to work in a LeiCraftMC repo, include enough context:

1. Reference the relevant `docs/` page.
2. Mention the project shape (backend / Nuxt / full-stack / static / CLI).
3. Point to the shared utility or template file that already solves the problem.

Example prompt:

> Add a POST /v1/servers route for LeiOS following docs/04-backend-hono.md and docs/05-api-contract.md.
> Use APIRouteSpec.authenticated + APIResponse.created. Derive the response schema from DB.Tables.servers
> with drizzle-zod. Add tests with makeAPIRequest from tests/helpers/api.ts.

## Avoiding generic advice

The guide exists so AI tools do not fall back to generic internet patterns. Explicitly forbidden
shortcuts:

- `@hono/zod-validator` — use `hono-openapi`'s validator (`zValidator`).
- Hand-editing `*.gen.ts` — regenerate from OpenAPI.
- Pinia or static `reactive()` for global state — use `AbstractStore` over `useState`.
- ESLint / Prettier — Biome is the formatter/linter.
- `@hono/swagger-ui` — use Scalar via `@scalar/hono-api-reference`.

## Syncing a project with the guide

Projects copy the guide's code instead of installing it
([17 #32](17-decisions.md#32-projects-copy-guide-code-and-record-their-last-synced-commit)), so a
fix reaches a project only when someone syncs it. Every template's `AGENTS.md` therefore has a
**Style guide sync** section: the template the project was created from, and the guide commit and
date it was last synced with.

- **New project:** fill in the guide commit you copied from (`git rev-parse --short HEAD` in the
  guide) and the date.
- **Sync:** in a clone of the guide, list what changed since that commit:
  `git log --oneline <commit>..main -- templates/<template> shared docs`. Apply what fits the
  project — a breaking change comes with a `@deprecated` path and a migration note
  ([17 #26](17-decisions.md#26-breaking-template-changes-go-through-deprecation)) — run the
  project's checks, then update the commit and the date.
- Keep deliberate differences, and note them in the project's `AGENTS.md` or `CLAUDE.md` so the
  next sync doesn't undo them.

Inside the guide, tests keep the copies in step: `bun run test` at the repo root compares `shared/`
and the full-stack template with the templates they are copied from (`tests/mirrors.test.ts`), and
what the frontend recognises with what the backend sends (`tests/messages.test.ts`). A change made in
one place fails them until every copy has it, so what a project copies from `shared/` is what the
templates run. A difference that is on purpose goes into the mirror test's list, with its reason
([12](12-testing.md#test-runner)).

## Checklist

- [ ] `AGENTS.md` and `CLAUDE.md` in every repo root (Nuxt apps keep the Frontend conventions).
- [ ] `AGENTS.md` has a filled-in **Style guide sync** section (template, guide commit, date).
- [ ] `.claude/skills/` copied from the matching template, its prompts adjusted to the project.
- [ ] No `permissions.allow` rules shipped in a `.claude/settings.json`.
- [ ] Nuxt-based projects: `.mcp.json` **and** `.vscode/mcp.json` register `nuxt` + `nuxt-ui`.
- [ ] `.vue` changes pass `bun run typecheck` and `bun run check:ci`.
- [ ] AI prompts reference the correct `docs/` page and `shared/` utility.
