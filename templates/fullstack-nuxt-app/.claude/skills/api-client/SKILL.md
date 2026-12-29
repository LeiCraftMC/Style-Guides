---
name: api-client
description: Regenerate the typed API client in app/api-client/ after the routes or models in server/lib/ changed.
---

1. `bun run api-client:generate` — it starts the API in the same process, so no server has to run.
2. Read the diff of `app/api-client/`: it should hold only what changed in the API.
3. `bun run typecheck`, and adapt the code that used a changed operation.

Never edit the generated `*.gen.ts` files by hand. If generating fails, the error is in the API's
startup or in a route's OpenAPI description.
