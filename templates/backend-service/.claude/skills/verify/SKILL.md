---
name: verify
description: Run this project's checks (Biome, types, tests) and report what fails. Use before finishing a code change.
---

Check the current work. Run every step, even when an earlier one fails:

1. `bun run check:ci`
2. `bun run typecheck`
3. `bun test <file>` for the tests that cover the change, or `bun test` when that isn't obvious.

Fix what the current change broke. Report what passed, what failed with the command that showed it,
and what is left.
