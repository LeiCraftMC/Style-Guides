# AGENTS.md — operating manual for AI coding agents

You are working in a LeiCraftMC CLI tool. Follow the LeiCraftMC Style Guides:
https://github.com/LeiCraftMC/Style-Guides.

## Style guide sync

Created from the `cli-tool` template. Last synced with the guide at commit
`<style-guide-commit>` (`<YYYY-MM-DD>`). To sync, list what changed since then in a clone of the
guide, apply what fits this project, run the checks and update both values:
`git log --oneline <style-guide-commit>..main -- templates/cli-tool shared docs`
([docs/16](https://github.com/LeiCraftMC/Style-Guides/blob/main/docs/16-ai-tooling.md#syncing-a-project-with-the-guide)).

## Must read

- [docs/00-overview.md](https://github.com/LeiCraftMC/Style-Guides/blob/main/docs/00-overview.md)
- [docs/11-cli-and-infra.md](https://github.com/LeiCraftMC/Style-Guides/blob/main/docs/11-cli-and-infra.md)

## Non-negotiable

- Use `@cleverjs/cli` for command handling.
- CLI Logger from `src/utils/logger.ts` (with `logHistory` for crash dumps).
- Global `--log-level` flag on the app.
- `VersionCMD` reads `process.env.APP_VERSION`.
- Compile script in `scripts/compile/` supports `auto`, `all`, and platform targets.
- Format with Biome before finishing.
- Conventional Commits.

Replace `<ProjectName>` with the real project name.
