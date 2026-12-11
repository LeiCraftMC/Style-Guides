# AGENTS.md — operating manual for AI coding agents

You are working in a LeiCraftMC static site with docs. Follow the LeiCraftMC Style Guides:
https://github.com/LeiCraftMC/Style-Guides.

## Style guide sync

Created from the `static-site-with-docs` template. Last synced with the guide at commit
`<style-guide-commit>` (`<YYYY-MM-DD>`). To sync, list what changed since then in a clone of the
guide, apply what fits this project, run the checks and update both values:
`git log --oneline <style-guide-commit>..main -- templates/static-site-with-docs shared docs`
([docs/16](https://github.com/LeiCraftMC/Style-Guides/blob/main/docs/16-ai-tooling.md#syncing-a-project-with-the-guide)).

## Must read

- [docs/00-overview.md](https://github.com/LeiCraftMC/Style-Guides/blob/main/docs/00-overview.md)
- [docs/06-frontend-nuxt.md](https://github.com/LeiCraftMC/Style-Guides/blob/main/docs/06-frontend-nuxt.md)

## Non-negotiable

- Nuxt 4 `app/` srcDir.
- Tailwind v4 CSS-first; no `tailwind.config.js`. Dark-only (no toggle).
- `nitro: { preset: "static" }`.
- No `useAPI` / `api-client/` / `auth.global.ts` / `AbstractStore` — this shape has no backend.
- Use the `usePageSeo` composable for per-page SEO (+ JSON-LD), not inlined `useSeoMeta`.
- `@tailwindcss/typography` for prose content; static data in `app/data/`.
- Lucide icons only (`i-lucide-*`).
- Format with Biome before finishing.
- Conventional Commits.

Replace `<ProjectName>` with the real project name, `runtimeConfig.public.appUrl` in
`nuxt.config.ts` with the public site URL, and the domain in `public/robots.txt` /
`public/static/utils/sitemap.xml`.

## Docs

- Add new docs as `.md` files in `content/docs/`.
- Update `app/data/docs.ts` when adding or removing docs pages (sidebar + prev/next), and
  `public/static/utils/sitemap.xml`.
- Label code blocks with a file name or extension from `app/data/code-icons.ts`, or a plain label
  without a dot (`[Docker]`); `tests/code-icons.test.ts` fails otherwise.
- Keep docs content generic; project-specific details go in the generated project, not the template.
