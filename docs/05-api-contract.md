# 05 — API contract

Every LeiCraftMC service speaks the same envelope. The backend emits it, the OpenAPI spec describes
it, and the generated client consumes it.

## The envelope

```json
{
  "success": true,
  "code": 200,
  "message": "Login successful",
  "data": {
    "token": "appprefix_sess_<id>:<base>",
    "user_id": 1,
    "user_role": "user",
    "created_at": 1790000000000,
    "expires_at": 1790604800000
  }
}
```

Errors use a shape **without `data`** — the field is omitted, not `null`:

```json
{
  "success": false,
  "code": 404,
  "message": "User not found"
}
```

Rules:

- `code` is the HTTP status code and always matches the response status. `message` is a
  human-readable English string.
- `data` is typed per endpoint on success (`data: null` for the `*NoData` helpers and `/health`);
  **on error it is omitted**. The `APIResponse.*` error helpers, the global `onError` handler, and
  the full-stack catch-all's 503 (`"API is starting, please retry shortly"`) all return
  `{ success, code, message }` only.
- **Two exceptions:** schema-validation failures from `zValidator` return 400 with
  `@hono/standard-validator`'s own body `{ success: false, error: [...], data: <input> }`, not the
  envelope (malformed JSON does return the envelope); see
  [04 — Error handling](04-backend-hono.md#error-handling). And a request body over the
  backend's limit gets Bun's 413 with an empty body
  ([14 › Request size](14-deployment.md#request-size)).
- On the frontend, `useAPI` turns thrown exceptions into `{ success: false, code: 500, message,
  data: null }`, so client code can always branch on `result.success` and read `result.data`.

## `APIResponse` helpers

Backend routes never build the envelope by hand. Use the static helpers from
[`shared/backend/src/api/utils/api-res.ts`](../shared/backend/src/api/utils/api-res.ts):

```ts
return APIResponse.success(c, "Login successful", session);
return APIResponse.created(c, "User created successfully", sanitizeUser(createdUser));
return APIResponse.successNoData(c, "Logout successful");
return APIResponse.unauthorized(c, "Invalid username or password");
return APIResponse.conflict(c, "Email already in use");
```

Available helpers map to HTTP codes: `success` 200, `created` 201, `accepted` 202, `badRequest` 400,
`unauthorized` 401, `forbidden` 403, `notFound` 404, `conflict` 409, `tooManyRequests` 429,
`serverError` 500 and `badGateway` 502 (a server this one relies on, such as a sign-in provider,
didn't answer properly). `successNoData` / `createdNoData` send `data: null`. `data` must be an
object or an array (`APIResponse.Types.RequiredReturnData`).

## `APIResponse.Schema.*` factories

`hono-openapi` needs a Zod schema for each documented response. The factories in
`APIResponse.Schema.*` mirror the runtime helpers exactly, and the `APIResponseSpec` builders wrap
them. From the admin users router (trimmed):

```ts
APIRouteSpec.authenticated({
	summary: "Create user",
	description: "Create a user account. …",
	tags: [DOCS_TAGS.ADMIN_API.USERS],

	responses: APIResponseSpec.describeWithWrongInputs(
		APIResponseSpec.created("User created successfully", AdminUsersModel.Create.Response),
		APIResponseSpec.conflict("Conflict: Username already in use / Email already in use"),
	),
}),
```

Under the hood `APIResponseSpec.created(...)` produces:

```ts
{
	201: {
		description: "User created successfully",
		content: {
			"application/json": {
				schema: resolver(
					APIResponse.Schema.created("User created successfully", AdminUsersModel.Create.Response),
				),
			},
		},
	},
}
```

`resolver` (from `hono-openapi`) converts the Zod schema into an OpenAPI schema object; always go
through it (the builders do) rather than passing raw Zod schemas to `describeRoute`.

The description doubles as the schema's `message` **literal** (`z.literal(message)`). For success
responses, pass the same string to the spec and to the runtime helper (`"User created
successfully"` in both places) so the generated types are exact. Error descriptions are often more
generic than the runtime message — client code branches on `code`, never on error message text.
The exceptions are two 403s that the frontend offers a way out of: `asksForSecondFactor` and
`asksForSignIn` tell them from other 403s by their message
([10 › Two-factor authentication](10-auth.md#two-factor-authentication)).

## Documenting responses

Use the builders from
[`shared/backend/src/api/utils/specHelpers.ts`](../shared/backend/src/api/utils/specHelpers.ts):

- `APIResponseSpec.success(description, dataSchema)` / `created(...)` / `accepted(...)`
- `APIResponseSpec.successNoData(description)` / `createdNoData(description)`
- `APIResponseSpec.badRequest(...)` / `unauthorized(...)` / `forbidden(...)` / `notFound(...)` /
  `conflict(...)` / `tooManyRequests(...)` / `serverError(...)` / `badGateway(...)` — each has a
  default message
- `APIRouteSpec.authenticated(spec)` (adds `bearerAuth` security), `unauthenticated(spec)`
  (`security: []`), `custom(spec)`; `APIRouteSpec.basic` and `APIResponseSpec.genericError` are
  deprecated.

Combine with `describeBasic` (just the listed responses) or `describeWithWrongInputs` (listed
responses + `badRequest("Bad Request: Syntax or validation error in request")`). Routes with a body,
query, or path params use `describeWithWrongInputs`; routes without input use `describeBasic`:

```ts
responses: APIResponseSpec.describeBasic(
	APIResponseSpec.successNoData("Logout successful"),
	APIResponseSpec.unauthorized(
		"Unauthorized: Invalid or missing session token / Your Auth Context is not a session",
	),
),
```

`describeWithWrongInputs` merges its generic 400 **last**, so it replaces a `badRequest(...)` you
pass yourself. For a route that also returns a domain-specific 400, use `describeBasic(...)` with an
explicit `APIResponseSpec.badRequest("…")`.

## Generating the frontend client

The frontend never hand-writes API client types. It generates them from the backend's OpenAPI JSON
with `@hey-api/openapi-ts`, configured in `openapi-ts.config.ts` at the project root. Both Nuxt
templates use the same plugins (plain strings) and output folder, with two different generation
flows ([17 — Decisions](17-decisions.md#15-one-api-client-plugin-set-two-generation-flows)):

```ts
plugins: ["@hey-api/client-nuxt", "@hey-api/typescript", "@hey-api/sdk", "zod"],
```

> **`client-nuxt` typecheck quirk:** `@hey-api/client-nuxt` emits internal generics that do not
> line up with Nuxt's `useFetch`/`RequestResult` types, so the raw generator output fails
> `nuxt typecheck` although the runtime code and the public SDK signatures are fine. Generation
> therefore always ends with `scripts/patch-api-client.ts` (see
> [`patch-api-client.ts`](#patch-api-clientts) below), which marks exactly the affected files with
> `// @ts-nocheck` — callers keep their full types. The earlier workaround (switching the plugin
> to `"@hey-api/client-fetch"` and unwrapping `{ data, error }` in `useAPI`) is no longer needed.

Output in `app/api-client/`: `client.gen.ts` (the `client` instance), `sdk.gen.ts` (one function per
operation, e.g. `getAccount`, `postAuthLogin`, `getAdminUsersByUserId`), `types.gen.ts`
(`*Data` / `*Responses` / `*Errors` types), `zod.gen.ts` (Zod schemas), `index.ts`, and the runtime
folders `client/` and `core/`. The generated files are committed — they are the source of truth for
type-checking the app — and never edited by hand. Biome ignores them (`!**/api-client`,
`!**/*.gen.ts`).

### Standalone frontend (`nuxt-app`)

The spec comes from the running backend over HTTP:

```ts
// openapi-ts.config.ts
export default defineConfig({
	input: "http://localhost:12500/docs/v1/openapi",
	output: "app/api-client",
	plugins: ["@hey-api/client-nuxt", "@hey-api/typescript", "@hey-api/sdk", "zod"],
});
```

```json
"api-client:generate": "bun scripts/api-client-generate.ts"
```

- Start the backend first, with docs enabled (`APPPREFIX_API_DISABLE_DOCS` unset or `false`).
- `scripts/api-client-generate.ts` runs `openapi-ts` against the live spec, then
  `scripts/patch-api-client.ts`.
- Hand-editing generated files is forbidden; regenerate with `bun run api-client:generate`.

### Full-stack (`fullstack-nuxt-app`)

The spec is produced **in-process** — no server needs to be running:

```json
"api-client:generate": "bun scripts/api-client-generate.ts"
```

[`scripts/api-client-generate.ts`](../shared/frontend/scripts/api-client-generate.fullstack.ts)
(in `shared/` as `api-client-generate.fullstack.ts`) imports the `API` class, calls
`API.init([], false)`, requests `/docs/v1/openapi` from `API.getApp()`, awaits writing the JSON to
`./data/temp-api-openapi.json`, runs `bunx openapi-ts` (whose config has
`input: "./data/temp-api-openapi.json"`), then `bun scripts/patch-api-client.ts`, and deletes the
temp file.

### `patch-api-client.ts`

Both `api-client:generate` flows end with
[`scripts/patch-api-client.ts`](../shared/frontend/scripts/patch-api-client.ts) — the same file in
both Nuxt templates. It prepends the line
`// @ts-nocheck — patched by scripts/patch-api-client.ts` to `app/api-client/sdk.gen.ts` and
`app/api-client/client/client.gen.ts`, idempotently (files that already start with the marker are
skipped, so reruns are no-ops).

Why those two files: `@hey-api/client-nuxt`'s generated internals do not line up with Nuxt's
`useFetch`/`RequestResult` types, which fails `nuxt typecheck` although the runtime code and the
public SDK signatures are correct. `@ts-nocheck` silences the internal mismatch without weakening
callers — the SDK's exported functions carry explicit `RequestResult<…>` annotations, so consumers
keep full end-to-end types.

Consequences:

- `bun run api-client:generate` is the only entry point — it runs the patch after `openapi-ts`. A
  bare `openapi-ts` run drops the markers and re-breaks `nuxt typecheck` until the next generate.
- A `// @ts-nocheck` marker in a generated file is expected: it is written by the patch script,
  not by hand.

## `updateAPIClient` and `useAPI`

`updateAPIClient(token)` points the generated `client` at the API and attaches
`Authorization: Bearer <token>` (or no header for `null`). It always sets
`ignoreResponseError: true`, so non-2xx responses return the envelope instead of throwing.
The config comes from `getAPIClientConfig(token)` in the same file, which `useAPI` also uses on
the server.

| Template | File | `baseURL` |
| --- | --- | --- |
| `nuxt-app` | [`updateAPIClient.ts`](../shared/frontend/app/composables/updateAPIClient.ts) | `apiUrl` verbatim — `runtimeConfig.public.apiUrl` (from `APPPREFIX_API_URL`; the full base URL including the version prefix, default `http://localhost:12500/v1`) |
| `fullstack-nuxt-app` | [`updateAPIClient.fullstack.ts`](../shared/frontend/app/composables/updateAPIClient.fullstack.ts) (copy as `updateAPIClient.ts`) | `<origin>/api/v1` — the page's origin in the browser; on the server `runtimeConfig.public.appUrl` (from `APPPREFIX_APP_URL`; the Nitro banner maps it to `NUXT_PUBLIC_APP_URL` at server start) |

[`useAPI(handler, disableAuthRedirect = false)`](../shared/frontend/app/composables/useAPI.ts) is
the single gateway for calling the generated SDK:

- **Server (SSR):** calls the SDK with a client of its own that carries the session cookie's token
  (or none), built from `getAPIClientConfig`. Never `updateAPIClient` on the server: every request
  being rendered shares the module-level client, so one request's token could be sent by another
  after an `await`. It does not wrap anything in `useAsyncData` — do that yourself with
  `useAPIAsyncData` (see below).
- **Client:** applies the cookie's token; with no cookie it navigates to
  `/auth/login?url=<current path>` (unless `disableAuthRedirect`) and still makes the call. If the
  result has `code === 401` and the cookie still holds the token that was sent, it clears the client
  token and both session cookies (the token and "Remember me") and redirects the same way (again
  unless `disableAuthRedirect`). A late 401 for a token that was replaced meanwhile changes nothing
  ([10 › Frontend session handling](10-auth.md#frontend-session-handling)).
- **Never throws:** exceptions and answers without a body become
  `{ success: false, code: 500, message, data: null }`.

A page calls it like this (from `pages/dashboard/apikeys/[api_key_id].vue`, trimmed):

```vue
<script setup lang="ts">
const route = useRoute();
const apiKeyId = safeDecodeURIComponent(route.params.api_key_id as string);

const { data: result } = await useAPIAsyncData(
	`account-apikey-${apiKeyId}`,
	async () =>
		await useAPI((api) => api.getAccountApikeysByApiKeyId({ path: { apiKeyID: apiKeyId } })),
);

if (!result.value?.success) {
	// result.value?.code, result.value?.message
}
</script>
```

Use `useAPIAsyncData` / `useAPILazyAsyncData` for SSR-hydrated page data and
`useAPIAsyncRequestTask` / `useAPILazyAsyncRequest` for button-triggered calls. Pass `true` as the
second argument where the page handles 401 itself (login form, stores that probe the session). See
[07 — State & data](07-state-and-data.md).

## Route models

Each route folder has a `model.ts` exporting Zod 4 schemas and their inferred types, **one
namespace per operation** (`AdminUsersModel.GetAll.Query`, `AdminUsersModel.Create.Body`,
`AuthModel.Login.Body`, `AuthModel.Login.Response`). From
[`routes/admin/users/model.ts`](../templates/backend-service/src/api/versions/v1/routes/admin/users/model.ts)
(trimmed):

```ts
import { createInsertSchema, createSelectSchema } from "drizzle-zod";
import z from "zod";
import { DB } from "../../../../../../db";
import {
	UserAccountSettings,
	UserDataPolicies,
} from "../../../../../utils/shared-models/accountData";

export namespace AdminUsersModel {
	const BaseUser = createSelectSchema(DB.Tables.users);

	export const SafeUser = BaseUser.omit({ password_hash: true });
	export type SafeUser = z.infer<typeof SafeUser>;
}

export namespace AdminUsersModel.List {
	export const Query = z.object({
		limit: z.coerce.number().int().min(1).max(100).default(25),
		offset: z.coerce.number().int().min(0).default(0),
		search: z.string().min(1).max(64).optional(),
		role: UserAccountSettings.Role.optional(),
		status: z.enum(["active", "disabled"]).optional(),
		verified: ApiHelperModels.QueryBoolean.optional(),
		sort: z.enum(["created_at", "username", "last_login_at"]).default("created_at"),
		order: z.enum(["asc", "desc"]).default("desc"),
	});
	export type Query = z.infer<typeof Query>;

	export const Response = z.object({
		items: z.array(AdminUsersModel.SafeUser),
		total: z.number().int(),
	});
	export type Response = z.infer<typeof Response>;
}

export namespace AdminUsersModel.Create {
	// Allow-lists here and in Update: a column added to `users` later is not settable by default.
	const InsertSchema = createInsertSchema(DB.Tables.users, {
		username: UserDataPolicies.Username,
		display_name: z.string().min(1).max(64),
		email: z.email().max(254),
	}).pick({
		username: true,
		display_name: true,
		email: true,
		role: true,
	});

	export const Body = InsertSchema.extend({
		// A temporary password; leave it out to send the user a link (docs/10).
		password: UserDataPolicies.Password.optional(),
	});
	export type Body = z.infer<typeof Body>;

	export const Response = AdminUsersModel.SafeUser.extend({
		password_link: AdminUsersModel.PasswordLink.nullable(),
	});
	export type Response = z.infer<typeof Response>;
}

export namespace AdminUsersModel.UserId {
	export const Params = z.object({
		userId: z.coerce.number().int().positive(),
	});
	export type Params = z.infer<typeof Params>;
}
```

- Zod 4 API: `z.email()`, not `z.string().email()`.
- Path and query values arrive as strings: use `z.coerce.number().int().positive()` for numeric ids.
- Derive response schemas from the table (`createSelectSchema`) and `.omit(...)` secrets such as
  `password_hash` and `hashed_token`. A response that isn't an admin's view of the whole row
  (`GET /v1/account`, the login response, a user's sessions) lists its fields with `.pick()`
  instead, so a column added later doesn't reach it. The `Response` schema is what appears inside
  `data`; pass it to `APIResponseSpec.success(...)` so the generated client types are accurate.
- A boolean query parameter is `ApiHelperModels.QueryBoolean`: exactly `"true"` or `"false"`.
  `z.coerce.boolean()` would read `"false"` as true.
- Reuse the shared policies (`UserDataPolicies.*`, `UserAccountSettings.Role`) instead of repeating
  regexes and enums.

## List responses

- A list that can grow returns `{ items, total }` and takes `limit` and `offset`
  (`GET /v1/admin/users/list`); `total` counts all matches, for the number of pages.
- An append-only log returns `{ items, next_cursor }`, newest first; the next page passes
  `next_cursor` as `before` (`GET /v1/admin/audit-log`). Counting every match would cost more
  than the page.
- A short per-user list (API keys, sessions) is a plain array.
- **Never change an existing list's response shape.** Add the paged list on a new path and keep
  the old route, with `deprecated: true` in its spec (the generated SDK marks the function
  `@deprecated`), until the next major version
  ([17 #41](17-decisions.md#41-paged-lists-get-a-new-path)). Register a static path like
  `/users/list` before `/users/:userId` routes: Hono runs handlers in registration order.

## Versioning

Add a new `APIVersionRouter` subclass for a new major version. Keep v1 running while v2 is being
developed. Do not break v1 paths until you are ready to deprecate and communicate the change.

## Checklist

- [ ] Every route response uses `APIResponse.*` helpers.
- [ ] The OpenAPI spec matches the runtime envelope (`APIResponseSpec.*` builders over
  `APIResponse.Schema.*`); success descriptions equal the runtime messages.
- [ ] Error responses set `success: false` and **omit `data`**.
- [ ] Frontend client is generated (`bun run api-client:generate`) into `app/api-client/`, committed,
  and never hand-edited.
- [ ] `openapi-ts.config.ts` uses the plugins `@hey-api/client-nuxt`, `@hey-api/typescript`,
  `@hey-api/sdk`, `zod`.
- [ ] `updateAPIClient` sets `ignoreResponseError: true` and the right `baseURL` for the shape.
- [ ] Route models export one namespace per operation with `Body` / `Query` / `Params` /
  `Response` schemas and paired `z.infer` types.
