# AGENTS.md — operating manual for AI coding agents

You are working in a LeiCraftMC Nuxt app (frontend only — the backend is a separate service, the
"split-repo" shape; see docs/01-project-structure.md). Follow the LeiCraftMC Style Guides:
https://github.com/LeiCraftMC/Style-Guides.

## Style guide sync

Created from the `nuxt-app` template. Last synced with the guide at commit
`<style-guide-commit>` (`<YYYY-MM-DD>`). To sync, list what changed since then in a clone of the
guide, apply what fits this project, run the checks and update both values:
`git log --oneline <style-guide-commit>..main -- templates/nuxt-app shared docs`
([docs/16](https://github.com/LeiCraftMC/Style-Guides/blob/main/docs/16-ai-tooling.md#syncing-a-project-with-the-guide)).

## Must read

- [docs/00-overview.md](https://github.com/LeiCraftMC/Style-Guides/blob/main/docs/00-overview.md)
- [docs/01-project-structure.md](https://github.com/LeiCraftMC/Style-Guides/blob/main/docs/01-project-structure.md) — split-repo shape
- [docs/06-frontend-nuxt.md](https://github.com/LeiCraftMC/Style-Guides/blob/main/docs/06-frontend-nuxt.md)
- [docs/07-state-and-data.md](https://github.com/LeiCraftMC/Style-Guides/blob/main/docs/07-state-and-data.md)
- [docs/10-auth.md](https://github.com/LeiCraftMC/Style-Guides/blob/main/docs/10-auth.md) — frontend session handling

## Non-negotiable

- Nuxt 4 `app/` srcDir. Tailwind v4 CSS-first; no `tailwind.config.js`. Dark-only (no toggle).
- All API access through `useAPI` (wraps the generated SDK); no raw `$fetch`/`useFetch`.
- Global state via `AbstractStore` over `useState`; component-local form/UI state with
  `reactive()`/`ref()` is fine.
- Session cookie via `useAppCookies()` (`sameSite=lax`, `httpOnly: false`, `secure` on HTTPS
  pages); `useAPI` ends the session and goes to the login page on a 401. See docs/10-auth.md.
- Lucide icons only (`i-lucide-*`). Never hand-edit `*.gen.ts` under `app/api-client/` —
  regenerate with `bun run api-client:generate`.
- `openapi-ts.config.ts` `input` points at the separate backend's `/docs/v1/openapi`.
- Format with Biome before finishing. Conventional Commits.

Replace `<ProjectName>` and the `<PREFIX>` cookie/env prefix with the real project values.
