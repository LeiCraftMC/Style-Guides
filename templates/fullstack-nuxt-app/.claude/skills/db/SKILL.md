---
name: db
description: Generate and apply a Drizzle migration after server/lib/db/schema.ts changed.
---

1. `bun run db:generate` writes the migration to `drizzle/migrations/`.
2. Read the generated SQL. A `DROP` or a new `NOT NULL` column without a default needs a look at the
   rows that exist.
3. The app applies it at the next start (`APPPREFIX_DB_AUTO_MIGRATE`, on by default);
   `bun run db:migrate` applies it right away.

Never edit a migration that has been released. Report what the migration changes.
