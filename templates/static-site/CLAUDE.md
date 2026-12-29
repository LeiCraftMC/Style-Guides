# CLAUDE.md — Claude Code specifics

Read `AGENTS.md` first. This file adds Claude-Code-specific notes.

## Skills

`.claude/skills/` holds `/verify` — Biome, types, tests, and the page itself after a `.vue` change.

## MCP servers

`.mcp.json` (Claude Code) and `.vscode/mcp.json` (VS Code) both register `nuxt` and `nuxt-ui` for
component/styling help.

## Static generation

Run `bun run generate` before deploying. The output is in `.output/public/`.
