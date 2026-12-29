---
name: verify
description: Run the guide's own checks (Biome, types, copies) and those of every changed template, and report what fails. Use before committing.
---

Check the current work. Run every step, even when an earlier one fails:

1. At the repository root: `bun run check:ci`, `bun run typecheck` and `bun run test`. The tests fail
   when `shared/` or the full-stack template no longer matches the template it is copied from.
2. In every template that changed: `bun install`, `bun run check:ci`, `bun run typecheck` and
   `bun test`; `bun run db:generate` first when `src/db/schema.ts` or `server/lib/db/schema.ts`
   changed. After a change to a `.vue` file also `bun run build`.

On Windows, Biome's formatter also reports files that Git checked out with CRLF line endings; those
aren't findings.

Don't commit. Report what passed and what failed, with the output that shows it.
