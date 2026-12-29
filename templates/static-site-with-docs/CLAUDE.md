# CLAUDE.md — Claude Code specifics

Read `AGENTS.md` first. This file adds Claude-Code-specific notes.

## Skills

`.claude/skills/` holds `/verify` — Biome, types, tests, and the page itself after a `.vue` change.

## MCP servers

`.mcp.json` (Claude Code) and `.vscode/mcp.json` (VS Code) both register `nuxt` and `nuxt-ui` for
component/styling help.

## Static generation

Run `bun run generate` before deploying. The output is in `.output/public/`.

## Docs

Docs are markdown files in `content/docs/`. The sidebar and prev/next links are driven by
`app/data/docs.ts`. The docs renderer is `app/pages/docs/[...slug].vue` and uses
`app/components/docs/DocsPage.vue` for layout (`DocsNavigation.vue` is the sidebar).
