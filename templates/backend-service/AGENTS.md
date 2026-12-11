# AGENTS.md — operating manual for AI coding agents

You are working in a LeiCraftMC backend service. Follow the LeiCraftMC Style Guides:
https://github.com/LeiCraftMC/Style-Guides.

## Style guide sync

Created from the `backend-service` template. Last synced with the guide at commit
`<style-guide-commit>` (`<YYYY-MM-DD>`). To sync, list what changed since then in a clone of the
guide, apply what fits this project, run the checks and update both values:
`git log --oneline <style-guide-commit>..main -- templates/backend-service shared docs`
([docs/16](https://github.com/LeiCraftMC/Style-Guides/blob/main/docs/16-ai-tooling.md#syncing-a-project-with-the-guide)).

## Must read

- [docs/00-overview.md](https://github.com/LeiCraftMC/Style-Guides/blob/main/docs/00-overview.md)
- [docs/04-backend-hono.md](https://github.com/LeiCraftMC/Style-Guides/blob/main/docs/04-backend-hono.md)
- [docs/05-api-contract.md](https://github.com/LeiCraftMC/Style-Guides/blob/main/docs/05-api-contract.md)
- [docs/08-database.md](https://github.com/LeiCraftMC/Style-Guides/blob/main/docs/08-database.md)
- [docs/12-testing.md](https://github.com/LeiCraftMC/Style-Guides/blob/main/docs/12-testing.md)

## Non-negotiable

- Every route uses the `{ success, code, message, data }` envelope via `APIResponse.*` helpers
  (errors omit `data`).
- Validate with `hono-openapi`'s validator (`import { validator as zValidator } from "hono-openapi"`).
- Auth uses opaque bearer tokens (`<prefix>_<kind>_<id>:<base>`, base stored as SHA3-256).
  See docs/10-auth.md.
- Never hand-edit generated files (Drizzle migrations in `drizzle/migrations/`).
- Static classes for services (`API`, `DB`, `Logger`, `ConfigHandler`, `AuthHandler`).
- `DB.transaction` callbacks are synchronous: `.run()` / `.get()` / `.all()`, no `await` inside
  (docs/08-database.md › Transaction boundaries).
- Format with Biome before finishing (`bun run check:ci`).
- Conventional Commits.

Replace `<ProjectName>` and the `APPPREFIX` env prefix / `appprefix` token prefix
(see `src/utils/constants.ts`) with the real project values.
