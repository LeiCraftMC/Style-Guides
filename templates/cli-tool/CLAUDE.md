# CLAUDE.md — Claude Code specifics

Read `AGENTS.md` first. This file adds Claude-Code-specific notes.

## Skills

Defined in `.claude/skills/`:

- `/verify` — Biome, types and the relevant tests.
- `/compile` — build the standalone binary and check that it runs.

## Releases

The template ships no release job. On GitHub, copy the Style Guide's
`shared/config/github-actions/release.yml` to `.github/workflows/release.yml`; pushing a `v*` tag
then builds all platforms and attaches the binaries to a GitHub Release. Bump `"version"` in
`package.json` first — the binaries report it, not the tag.

```bash
git tag v1.2.3
git push origin v1.2.3
```
