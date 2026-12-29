# CLAUDE.md — Claude Code specifics

Read `AGENTS.md` first. This file adds Claude-Code-specific notes.

## Skills

`.claude/skills/` holds `/verify` — Biome, types and the relevant tests.

## MCP servers

This is a backend service, so it ships no MCP config. If it grows a Nuxt frontend, copy `.mcp.json`
and `.vscode/mcp.json` from the Style Guide's `nuxt-app` template.

## Project prefix

Replace the `APPPREFIX` env prefix and `appprefix` token prefix in
`src/utils/constants.ts`, `example.env`, and the test env (`tests/helpers/preload.ts`) with the
real project prefix before writing domain code. The `docker/` files (`Dockerfile`,
`docker-compose.yml`) carry the same prefix in their `ENV`/env keys plus the
`my-project`/`my-project-api` path and image-name placeholders — replace those too.
