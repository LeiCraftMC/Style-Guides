---
name: verify
description: Run this project's checks (Biome, types, tests) and report what fails. Use before finishing a code change.
---

Check the current work. Run every step, even when an earlier one fails:

1. `bun run check:ci` — errors must be zero; warnings about unused bindings in `.vue` files are
   expected (Biome can't see what the `<template>` uses).
2. `bun run typecheck` — it skips `.vue` files.
3. `bun test`
4. After a change to a `.vue` file: open the page on the dev server (`bun run dev`), or at least run
   `bun run build`.

Fix what the current change broke. Report what passed, what failed with the command that showed it,
and what is left.
