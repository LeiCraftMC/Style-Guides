# LeiCraftMC Style Guides

The single source of truth for how code is written, designed, and structured across the
**LeiCraftMC** ecosystem — `git.leicraftmc.de/LeiCraftMC` & `github.com/LeiCraftMC` — and all of
its subprojects: **LeiOS**, **Delivr**, **NowIP**, **NetIgnite**, **Vault**, **MindCode**, the
LeiCraftMC sites, and everything that comes after.

This repo is for **two audiences**:

- **Humans** — read [`docs/`](docs/) in order to learn the house style before contributing.
- **AI coding tools** — read [`AGENTS.md`](AGENTS.md) (or [`CLAUDE.md`](CLAUDE.md) for Claude Code)
  first, then the relevant `docs/` pages. Copy from [`shared/`](shared/) and scaffold from
  [`templates/`](templates/) instead of inventing patterns.

Everything here is derived from how the ecosystem **already** writes code (14 reference repos were
audited), then makes opinionated calls to close the gaps where practice diverged.

## Tech stack at a glance

| Layer | Choice |
| --- | --- |
| Runtime & package manager | **Bun** (also the test runner; server Nuxt apps build with the Nitro `bun` preset) |
| Language | **TypeScript**, ESM, `"private": true`, strict |
| Formatter & linter | **Biome** (org standard — see [`docs/02-tooling.md`](docs/02-tooling.md)) |
| Backend | **Hono** + **Zod** + **hono-openapi** (Scalar UI) + **Drizzle** (SQLite) |
| Frontend | **Nuxt 4** (`app/` dir) + **NuxtUI v4** + **Tailwind v4** (CSS-first) |
| CLI tooling | **`@cleverjs/cli`** + `bun build --compile` |
| API contract | OpenAPI generated at runtime → `@hey-api/openapi-ts` typed client |
| Response shape | `{ success, code, message, data }` envelope, end-to-end |
| CI | GitLab CI (`oven/bun`) in the templates; GitHub Actions workflows are opt-in from `shared/config/github-actions/`; **Renovate** everywhere |
| License | **AGPL-3.0** (every template ships a `LICENSE`) |
| Commits | **Conventional Commits** |

## Repo layout

```
Style-Guides/
├── README.md            ← you are here
├── AGENTS.md            ← read this first if you are an AI coding agent
├── CLAUDE.md            ← Claude-Code-specific layer on top of AGENTS.md
├── docs/                ← the spec, one focused page per topic (00 → 17)
├── shared/              ← the templates' core files (logger, config, APIResponse, auth, useAPI, stores, CI, …), same paths
├── assets/              ← brand logos, icons, and design-system guidance
└── templates/           ← ready-to-use scaffolds — the source of truth (see below)
```

## Templates

| Template | What it is | Default port |
| --- | --- | --- |
| [`backend-service`](templates/backend-service/) | Hono API service, compiled to one binary, Docker image | 12500 |
| [`nuxt-app`](templates/nuxt-app/) | Nuxt frontend for a separate backend-service (landing, auth, dashboard, admin) | 12510 |
| [`fullstack-nuxt-app`](templates/fullstack-nuxt-app/) | nuxt-app + backend-service in one codebase (API under `/api`) | 12520 |
| [`static-site`](templates/static-site/) | Static Nuxt site (`nuxt generate`, rsync deploy) | 12530 |
| [`static-site-with-docs`](templates/static-site-with-docs/) | static-site + `@nuxt/content` docs section | 12531 |
| [`cli-tool`](templates/cli-tool/) | `@cleverjs/cli` tool, released as binaries on `v*` tags | — |

The templates are deliberately rich (cron jobs, background tasks, email, admin area, onboarding, …):
delete what your project doesn't need.

## How to use this

**Starting a new project** — copy a template from [`templates/`](templates/), then follow its
`README.md`: replace `<ProjectName>`, the `APPPREFIX` env prefix / `appprefix` token prefix, the
`<PREFIX>` session-cookie name (Nuxt), and give the app its **own port** (the defaults above, never
`3000`; see [docs/02 — Ports](docs/02-tooling.md#ports--one-unique-port-per-app-dev--prod)).
Fill in the **Style guide sync** section of its `AGENTS.md` with the guide commit you copied from.
In an existing project, pull the core files from [`shared/`](shared/) — they sit at the same paths as
in the templates — rather than re-implementing them. To sync a project with the guide, start from
the commit in that section ([docs/16](docs/16-ai-tooling.md#syncing-a-project-with-the-guide)).

**Contributing to an existing project** — read the relevant [`docs/`](docs/) pages first. When in
doubt, the existing codebase + this guide are the authority; generic internet advice is not.

**As an AI agent** — start at [`AGENTS.md`](AGENTS.md).

## The spec — `docs/`

Read top to bottom on first pass; jump to a page on demand.

1. [00 — Overview](docs/00-overview.md) — purpose, audience, the guiding principle
2. [01 — Project structure](docs/01-project-structure.md) — repo layout per project type
3. [02 — Tooling](docs/02-tooling.md) — Bun, TypeScript, Biome, scripts, Renovate, MCP
4. [03 — Naming & TypeScript style](docs/03-naming-and-typescript.md)
5. [04 — Backend (Hono)](docs/04-backend-hono.md) — app lifecycle, routes, OpenAPI, the envelope
6. [05 — API contract](docs/05-api-contract.md) — OpenAPI as the bridge, generated client
7. [06 — Frontend (Nuxt)](docs/06-frontend-nuxt.md) — Nuxt 4, NuxtUI v4, Tailwind v4
8. [07 — State & data](docs/07-state-and-data.md) — `useAPI`, `AbstractStore`, cookies
9. [08 — Database](docs/08-database.md) — Drizzle, the `DB` class, migrations
10. [09 — Config & logging](docs/09-config-and-logging.md) — `ConfigSchema`, `Logger`
11. [10 — Auth](docs/10-auth.md) — opaque tokens, `AuthContext`, middleware
12. [11 — CLI & infra](docs/11-cli-and-infra.md) — `@cleverjs/cli`, compile, graceful shutdown
13. [12 — Testing](docs/12-testing.md) — `bun:test`, the preload harness, integration tests
14. [13 — Git & CI](docs/13-git-and-ci.md) — Conventional Commits, GitLab/GitHub pipelines
15. [14 — Deployment](docs/14-deployment.md) — compiled-binary Docker, Nuxt `.output` on Bun, static rsync
16. [15 — Design system](docs/15-design-system.md) — dark-first, palette, fonts, logos, status semantics
17. [16 — AI tooling](docs/16-ai-tooling.md) — `CLAUDE.md`/`AGENTS.md`, skills, MCP
18. [17 — Decisions & divergences](docs/17-decisions.md) — the opinionated calls and why

## Locked decisions

Four foundational standards were set for the org (rationale in
[`docs/17-decisions.md`](docs/17-decisions.md)):

- **Biome** for formatting + linting (the ecosystem had no enforced formatter before).
- **AGPL-3.0** as the default license for templates and services.
- **Copy-paste snippets now, published `@leicraftmc/*` package later** for shared utilities.
- **Conventional Commits** (`feat:` / `fix:` / `chore:` …).

## Contributing

This guide is itself a LeiCraftMC project: it is formatted with Biome and type-checked with `tsc`.
Before committing, run `bun install && bun run check:ci && bun run typecheck`. The root Biome
config excludes `templates/` and `shared/config/`: when you change a template, run its own
`bun run check:ci`, `bun run typecheck` and `bun test` inside it, and keep `shared/` in sync with it.
A change that would break code copied from an earlier version keeps the old API as `@deprecated`
instead of removing it; only security fixes and bugs every project must fix anyway may break
directly (see [`docs/17-decisions.md` #26](docs/17-decisions.md#26-breaking-template-changes-go-through-deprecation)).
In Claude Code, `/verify` runs all of these checks (see [docs/16](docs/16-ai-tooling.md#skills)). The
pipeline runs them for every template on a merge request that changes one
([docs/13](docs/13-git-and-ci.md#the-guides-own-pipeline)).

## License

[AGPL-3.0](LICENSE). The shared utilities and templates inherit it by default; permissive licensing
for standalone libraries/tools is a case-by-case decision (see
[`docs/17-decisions.md`](docs/17-decisions.md)).