---
name: api-client
description: Regenerate the typed API client in app/api-client/ after the backend's routes or models changed.
---

1. The backend must be running on port 12500 with its docs enabled (`APPPREFIX_API_DISABLE_DOCS`
   not `true`).
2. `bun run api-client:generate`
3. Read the diff of `app/api-client/`: it should hold only what changed in the backend.
4. `bun run typecheck`, and adapt the code that used a changed operation.

Never edit the generated `*.gen.ts` files by hand. If generating fails, check that
`http://localhost:12500/docs/v1/openapi` answers.
