# AGENTS.md — operating manual for AI coding agents

You are working in a LeiCraftMC full-stack Nuxt app (Nuxt frontend + Hono backend in `server/`).
Follow the LeiCraftMC Style Guides: https://github.com/LeiCraftMC/Style-Guides.

## Style guide sync

Created from the `fullstack-nuxt-app` template. Last synced with the guide at commit
`<style-guide-commit>` (`<YYYY-MM-DD>`). To sync, list what changed since then in a clone of the
guide, apply what fits this project, run the checks and update both values:
`git log --oneline <style-guide-commit>..main -- templates/fullstack-nuxt-app shared docs`
([docs/16](https://github.com/LeiCraftMC/Style-Guides/blob/main/docs/16-ai-tooling.md#syncing-a-project-with-the-guide)).

## Must read

- [docs/00-overview.md](https://github.com/LeiCraftMC/Style-Guides/blob/main/docs/00-overview.md)
- [docs/01-project-structure.md](https://github.com/LeiCraftMC/Style-Guides/blob/main/docs/01-project-structure.md) — the full-stack Nuxt shape
- [docs/04-backend-hono.md](https://github.com/LeiCraftMC/Style-Guides/blob/main/docs/04-backend-hono.md) — Mounting Hono in Nitro
- [docs/05-api-contract.md](https://github.com/LeiCraftMC/Style-Guides/blob/main/docs/05-api-contract.md)
- [docs/06-frontend-nuxt.md](https://github.com/LeiCraftMC/Style-Guides/blob/main/docs/06-frontend-nuxt.md)
- [docs/07-state-and-data.md](https://github.com/LeiCraftMC/Style-Guides/blob/main/docs/07-state-and-data.md)

## Non-negotiable

- Nuxt 4 `app/` srcDir; Tailwind v4 CSS-first; no `tailwind.config.js`. Dark-only (no toggle).
- The Hono backend lives in `server/` and owns `/api` — no `Bun.serve`, no `Main.main()`; init in
  `server/plugins/startup.ts`.
- Every API response uses the `{ success, code, message, data }` envelope via `APIResponse.*`
  (errors omit `data`).
- Validate with `hono-openapi`'s validator (`import { validator as zValidator } from "hono-openapi"`); routes in `server/lib/api/versions/v<n>/routes/<resource>/{index.ts, model.ts}`.
- Auth uses opaque bearer tokens (`<prefix>_<kind>_<id>:<base>`, base stored as SHA3-256) — not JWT.
  See docs/10-auth.md.
- `DB.transaction` callbacks are synchronous: `.run()` / `.get()` / `.all()`, no `await` inside
  (docs/08-database.md › Transaction boundaries).
- Frontend API access only through `useAPI`; global state via `AbstractStore` over `useState`;
  component-local form/UI state with `reactive()`/`ref()` is fine.
- Lucide icons only (`i-lucide-*`). Never hand-edit `*.gen.ts` under `app/api-client/` —
  regenerate with `bun run api-client:generate`.
- `nitro.rollupConfig.external: ["bun:sqlite"]` in `nuxt.config.ts`. WebSocket routes
  (`server/routes/ws/`) require `nitro.experimental.websocket = true` (Bun preset).
- Format with Biome before finishing. Conventional Commits.

Replace `<ProjectName>`, the `APPPREFIX` env prefix / `appprefix` token prefix
(`server/lib/utils/constants.ts`) and the `<PREFIX>` session-cookie name
(`app/composables/useAppCookies.ts`) with the real project values.
