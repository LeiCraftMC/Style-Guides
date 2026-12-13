# 10 — Authentication

The reference implementation is the backend-service template's
[`authHandler.ts`](../templates/backend-service/src/api/utils/authHandler.ts),
[`middleware/auth.ts`](../templates/backend-service/src/api/versions/v1/middleware/auth.ts) and the
`auth` / `account` / `admin` routes, plus the Nuxt templates' `app/` for the frontend half
(`nuxt-app` and `fullstack-nuxt-app` share it). The handler and middleware are mirrored in
[`shared/backend/`](../shared/backend/src/api/utils/authHandler.ts); they need the template's DB
schema and `LCrypt`.

## Model

The ecosystem uses **opaque random bearer tokens** — not JWTs. Browser clients get session tokens;
scripts and integrations get API keys. Both travel in `Authorization: Bearer <token>`. The token
indexes a DB row that stores only a **hash** of the token's secret half. Nothing in the token is
meaningful to a client, and nothing signed is trusted — the server re-resolves the token against the
DB on every request.

There are two token kinds, dispatched by prefix (`AppConstants.APP_KEYS_PREFIX`, placeholder
`appprefix`):

| Kind | Prefix | Table | Lifetime |
| --- | --- | --- | --- |
| Session | `appprefix_sess_` | `sessions` | ends after 7 days without use and 30 days after login ([Session lifetime](#session-lifetime)) |
| API key | `appprefix_apikey_` | `api_keys` | 7 / 30 / 90 / 180 / 365 days or never; an expired key is rejected (the row stays until deleted), and so is the key of a disabled user |

The full token is `<prefix><id>:<base>`:

- `id` — 32 random bytes as hex; the row's primary key, so the lookup is O(1).
- `base` — 32 random bytes as hex; stored only as `hashed_token = AuthUtils.digestTokenBase(base)`,
  its SHA3-256 as hex ([Token hashes](#token-hashes)). The full token is returned to the client
  **once**, at creation.

The OpenAPI `securitySchemes.bearerAuth` is `type: "http", scheme: "bearer"` (plus a description) —
**no `bearerFormat: "JWT"`**; see [04 — OpenAPI setup](04-backend-hono.md#openapi-setup).

Auth state is a discriminated union whose authenticated members carry the full DB row:

```ts
export namespace AuthHandler {
	export type AuthenticatedAuthContext = SessionAuthContext | ApiKeyAuthContext;
	export type AuthContext = AuthenticatedAuthContext | UnauthenticatedAuthContext;

	export interface SessionAuthContext extends DB.Models.Session {
		readonly type: "session";
	}

	export interface ApiKeyAuthContext extends DB.Models.ApiKey {
		readonly type: "apiKey";
	}

	export interface UnauthenticatedAuthContext {
		readonly type: "unauthenticated";
	}
}
```

So a handler reads `ctx.user_id`, `ctx.user_role`, `ctx.expires_at`, and (API keys)
`ctx.description` straight from the context. There are no permission scopes.

## `authHandler.ts`

`src/api/utils/authHandler.ts` is split into static classes, matching the house style. Every
method that touches the DB takes an optional trailing `tx: DrizzleDB = DB.instance()`, so it can
run inside a caller's transaction. The ones that write run their statements synchronously, so they
stay inside a `DB.transaction` callback ([08](08-database.md#transaction-boundaries)).

| Class | Methods |
| --- | --- |
| `AuthUtils` | `getUserRole(userID)`, `isLastAdmin(userID, tx?)` (the only *active* admin), `createRandomTokenID()`, `createBaseToken()`, `getFullToken(prefix, id, base)`, `getTokenParts(fullToken)` (→ `{ prefix, id, base }` or `null`), `digestTokenBase(base)` (SHA3-256 hex), `hashTokenBase(base)` (`@deprecated`, argon2id), `isLegacyTokenHash(hash)`, `verifyHashedTokenBase(base, hash)` |
| `SessionHandler` | `SESSION_TOKEN_PREFIX`, `createSession(userID, tx?, details?)` (→ `{ token, user_id, user_role, created_at, expires_at, password_change_required }`; `details`: user agent, client address, `passwordChangeRequired`), `getSession(tokenParts)`, `isValidSession(session)` (deletes an ended session, renews a valid one), `renewSession(session)`, `getAbsoluteExpiry(session)`, `SESSION_IDLE_TIMEOUT_MS` / `SESSION_ABSOLUTE_TIMEOUT_MS` / `SESSION_RENEW_INTERVAL_MS`, `inValidateSession(tokenID)`, `inValidateAllSessionsForUser(userID)` / `inValidateOtherSessionsForUser(userID, keepSessionID)` (both return the count), `changeUserRoleInSessions(userID, role)` |
| `APIKeyHandler` | `API_KEY_PREFIX`, `createApiKey(userID, description, expiresInDays?)`, `getApiKey(tokenParts)`, `isValidApiKey(key)` (also refuses a disabled user's key), `deleteApiKey(id)`, `deleteAllApiKeysForUser(userID)`, `changeUserRoleInApiKeys(userID, role)`, `changeUserDisabledInApiKeys(userID, disabled)` |
| `AuthHandler` | `getTokenType(token)`, `getAuthContext(fullToken)`, `isValidAuthContext(ctx)`, `invalidateAuthContext(ctx)`, `invalidateAllAuthContextsForUser(userID)` (sessions **and** API keys), `changeUserRoleInAuthContexts(userID, role)` |
| `AuthHandler.AuthContext` | `get(c)`, `getAsSession(c)`, `getAsApiKey(c)`, `set(c, ctx)` — the only way routes touch `c.get("authContext")` |

The DB column is `hashed_token` on both `sessions` and `api_keys`.

### Session lifetime

A session ends after **7 days without a request** (`SESSION_IDLE_TIMEOUT_MS`) and **30 days after
login** at the latest (`SESSION_ABSOLUTE_TIMEOUT_MS`), however active it is. `isValidSession`
deletes an ended session and renews a valid one: `renewSession` moves `expires_at` to 7 days from
now, capped by the absolute limit. It writes only when that moves `expires_at` by at least an hour
(`SESSION_RENEW_INTERVAL_MS`), so most requests don't write. `expires_at` in the login response and
in `GET /v1/auth/session` is the current idle limit. The nightly housekeeping job deletes ended
sessions that are never presented again ([04 › Service utilities](04-backend-hono.md#service-utilities)).
Why these limits: [17 #35](17-decisions.md#35-sessions-slide-7-days-idle-30-days-at-most).

### Token hashes

`digestTokenBase` hashes `base` with `LCrypt.sha256` (SHA3-256), the same helper reset tokens use.
`verifyHashedTokenBase` hashes the presented `base` and compares it with `hashed_token`
timing-safe. A fast hash is enough because `base` is 32 random bytes: nobody can guess it, so a
slow hash would cost every request time and memory without making a leaked database any less
useful to an attacker ([17 #30](17-decisions.md#30-token-secrets-are-stored-as-sha3-256)).
Passwords, anything else a person picks, and short codes still need `Bun.password`.

Template versions before the switch stored `Bun.password.hash(base)` (argon2id, `$argon2id$…`);
`hashTokenBase` still returns that and is `@deprecated` in favour of `digestTokenBase`.
`verifyHashedTokenBase` accepts both (`isLegacyTokenHash`), and `getSession` / `getApiKey` rewrite
an argon2id row to SHA3-256 the first time its token is used. The column stays `text`, so there is
no migration file:

- Sessions are all converted or expired within 7 days.
- An API key is converted on first use. An unused one keeps its old hash, so the fallback stays.
- The switch is one-way: code from before it throws on a converted row, so after a rollback every
  request with such a token fails with 500 until the new version is deployed again. The template
  frontend then drops its cookie and asks the user to sign in; API-key clients see the 500s. The
  same happens while an old and a new backend serve the same database side by side.

## Middleware and guards

`authMiddlewareV1` runs on every `/v1` request. It **resolves** the context; it does not decide
access, except for rejecting bad credentials:

```ts
// Endpoints that stay reachable with a malformed, invalid or expired token (login, signup,
// password reset), so a stale session cookie can never lock a user out of signing in again.
const PUBLIC_AUTH_PATHS = [
	"/v1/auth/login",
	"/v1/auth/signup",
	"/v1/auth/reset-password",
	"/v1/auth/invitations",
	"/v1/auth/email",
	"/v1/auth/methods",
	"/v1/auth/passkey",
	"/v1/auth/oidc",
];

// What a session signed in with a temporary password may do until the password is changed,
// besides the public auth paths.
const PASSWORD_CHANGE_ROUTES = [
	"GET /v1/account",
	"PUT /v1/account/password",
	"GET /v1/auth/session",
	"POST /v1/auth/logout",
];

// What a session may do while its user must use a second factor (`AUTH_REQUIRE_2FA`) and it hasn't
// proved one: set one up (docs/10 › Two-factor authentication).
const SECOND_FACTOR_SETUP_ROUTES = [
	"GET /v1/account",
	"GET /v1/auth/session",
	"POST /v1/auth/logout",
	"GET /v1/account/2fa",
	"POST /v1/account/2fa/totp",
	"POST /v1/account/2fa/totp/confirm",
	"GET /v1/account/passkeys",
	"POST /v1/account/passkeys/options",
	"POST /v1/account/passkeys",
];

// `c.req.path` is the full request path. Compare from `/v1/` on, so this also works when the
// API is mounted under a prefix (the full-stack template serves it at `/api/v1/...`).
function versionedPath(fullPath: string) {
	return fullPath.slice(Math.max(fullPath.indexOf("/v1/"), 0)).replace(/\/$/, "");
}

function isPublicAuthPath(fullPath: string) {
	const path = versionedPath(fullPath);
	return PUBLIC_AUTH_PATHS.some((publicPath) => path.startsWith(publicPath));
}

export const authMiddlewareV1 = createMiddleware(async (c, next) => {
	const authHeader = c.req.header("Authorization");

	if (!authHeader) {
		AuthHandler.AuthContext.set(c, {
			type: "unauthenticated",
		} satisfies AuthHandler.UnauthenticatedAuthContext);

		return await next();
	}

	if (!authHeader.startsWith("Bearer ")) {
		if (isPublicAuthPath(c.req.path)) {
			AuthHandler.AuthContext.set(c, {
				type: "unauthenticated",
			} satisfies AuthHandler.UnauthenticatedAuthContext);

			return await next();
		}

		return APIResponse.unauthorized(c, "Invalid Authorization header");
	}

	const token = authHeader.substring("Bearer ".length);

	const authContext = await AuthHandler.getAuthContext(token);

	if (!authContext || !(await AuthHandler.isValidAuthContext(authContext))) {
		if (isPublicAuthPath(c.req.path)) {
			AuthHandler.AuthContext.set(c, {
				type: "unauthenticated",
			} satisfies AuthHandler.UnauthenticatedAuthContext);

			return await next();
		}

		return APIResponse.unauthorized(c, "Invalid or expired token");
	}

	// A restricted session may still do what anyone may (the public auth paths).
	if (authContext.type === "session" && !isPublicAuthPath(c.req.path)) {
		const route = `${c.req.method} ${versionedPath(c.req.path)}`;
		if (authContext.password_change_required) {
			if (!PASSWORD_CHANGE_ROUTES.includes(route)) {
				return APIResponse.forbidden(c, "Change your temporary password first");
			}
		} else if (
			AuthUtils.mustSetUpSecondFactor(authContext) &&
			!SECOND_FACTOR_SETUP_ROUTES.includes(route)
		) {
			return APIResponse.forbidden(c, "Set up a second factor first");
		}
	}

	AuthHandler.AuthContext.set(c, authContext);

	return await next();
});
```

- No header → `unauthenticated`, continue. A bad header or token → 401, except on the public auth
  paths (prefix match, so `/v1/auth/reset-password/request` is included).
- A session signed in with a temporary password reaches only `PASSWORD_CHANGE_ROUTES`, and one that
  must set up a second factor only `SECOND_FACTOR_SETUP_ROUTES`; everything else answers 403
  ([Account states](#account-states-and-user-management),
  [Two-factor authentication](#two-factor-authentication)). The public auth paths stay open to
  both.

**Access is enforced by router guards and handlers:**

| Where | Rule | Failure |
| --- | --- | --- |
| `account` router (`router.use("*", …)`) — includes `apikeys/` and `preferences/` | `type === "session"` | 401 `"Your Auth Context is not a session"` |
| `admin` router guard | authenticated **and** `user_role === "admin"` (sessions or API keys) | 401 `"Authentication required"` / 403 `"This endpoint is restricted to administrators"` |
| `GET /auth/session`, `POST /auth/logout` | `type === "session"` (in the handler) | 401 |
| `POST /auth/login`, `POST /auth/login/second-factor` | `type === "unauthenticated"` | 403 `"You are already authenticated"` |
| `POST /auth/reset-password`, `…/request`, `…/second-factor/passkey/options` | `type === "unauthenticated"` | 401 `"You are already authenticated"` |
| `POST /auth/invitations/accept` | `type === "unauthenticated"` | 403 `"You are signed in. Sign out to accept the invitation."` |

There are no `requireSession` / `requireAdmin` helpers — write a guard on the router (see
[04 — Authentication middleware](04-backend-hono.md#authentication-middleware)) or check
`AuthHandler.AuthContext.get(c).type` in the handler.

## Login hardening

`POST /v1/auth/login` ([`routes/auth/index.ts`](../templates/backend-service/src/api/versions/v1/routes/auth/index.ts))
takes `{ username, password }` and does four things:

1. **Rejects authenticated callers** with 403.
2. **In-memory rate limiting** in a 5-minute window, keyed by the client's IP (see below) — an
   IPv4 address as is, an IPv6 address by its **/64** (`getClientRateLimitKey`), since one IPv6
   host usually controls a whole /64:
   - at most **5 attempts per client + username** (`LOGIN_MAX_ATTEMPTS`);
   - at most **20 per client** across usernames (`LOGIN_MAX_CLIENT_ATTEMPTS`), against password
     spraying;
   - **no hard per-username lock.** Once a username collects 15 attempts from all clients
     (`LOGIN_USERNAME_ALERT_ATTEMPTS`), only clients without a failure for it may still try. A
     distributed attack gets one guess per new client, and knowing the username is not enough to
     lock the owner out: they can still log in from any client where they have not mistyped in
     this window (one typo while it is under attack blocks that client until the window ends).

   An attempt is registered *before* the password check (check and register run synchronously,
   so concurrent requests cannot all slip under a limit) and taken back on a successful login, so
   the counters effectively count failures. The take-back only touches the window the attempt was
   counted in, so a login that outlives its window cannot cancel newer failures. The client +
   username key is `JSON.stringify([client, username])` — a `:`-joined key would be ambiguous with
   IPv6. Over a limit → 429 with `Retry-After: 300` (the window, in seconds). The counters are
   [`RateLimiter`](../shared/backend/src/api/utils/rateLimiter.ts)s: fixed windows per key with a
   synchronous check-and-count, take-back, and bounded memory.
3. **Timing-safe failure.** For an unknown username it verifies against `DUMMY_PASSWORD_HASH`
   (a real `Bun.password` hash computed at module load), so a missing user costs the same time as a
   wrong password; both return 401 `"Invalid username or password"`.
4. **Session creation** in a transaction that first reads the user again, so a change committed
   while the password hash ran is not skipped:

   - a changed password (another request reset it) → 401, as for a wrong password;
   - a disabled account → 403 `"This account is disabled. Contact an administrator."`;
   - an expired temporary password → 403. Both 403s come only after the right password.

   Otherwise it creates the session (with the user agent, the client's network and, for a
   temporary password, `password_change_required`), sets `last_login_at` and records the sign-in
   in the audit log. `data` is `{ token, user_id, user_role, created_at, expires_at,
   password_change_required }` (the token is shown only here).

### Client address

`getClientIP(c)` ([`api/utils/clientIP.ts`](../shared/backend/src/api/utils/clientIP.ts)) returns
the client's IP or `null`:

- With `API_TRUST_PROXY` on, **only** the last `X-Forwarded-For` entry — the address the trusted
  proxy saw. Earlier entries are sent by the client and can be forged. Without the header the
  result is `null`, never the socket address: that is the proxy's, and counting it would make every
  visitor one client. Only turn the setting on when every request goes through a proxy that
  appends the header (nginx needs `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`;
  the compose files bind the port to loopback for exactly this reason, see
  [14](14-deployment.md)). Behind two proxies (a CDN in front of nginx) the last entry is the
  CDN's; adapt the helper there.
- Never use h3's `getRequestIP(event, { xForwardedFor: true })`: it returns the **first**
  `X-Forwarded-For` entry, which the client controls.
- With it off, a `clientIP` env binding (the full-stack bridge passes
  `app.fetch(request, { clientIP })`), else the Bun server's socket address via `getConnInfo(c)`
  from `hono/bun`. That works in the backend shape (`Bun.serve({ fetch: app.fetch })` passes the
  server as `env`) and throws without one, e.g. under `app.request()` in tests; the helper then
  returns `null`.

A **loopback** address (`127.0.0.0/8`, `::1`) is `null` as well: it is a reverse proxy on the same
host (or a local tool), never a remote client. Without that rule a backend behind nginx with the
setting left off would count every visitor as `127.0.0.1`, and 20 failed logins would lock out the
whole site. A proxy that reaches the service from a private address (Docker's bridge gateway,
another container) cannot be told apart from a LAN client — there the setting is the only
protection. IPv4-mapped IPv6 addresses (`::ffff:203.0.113.5`) come back as plain IPv4.

In the **full-stack** shape there is no socket address in production: Nitro's Bun preset hands
requests to h3 through a mock Node request with an empty `remoteAddress`, so the binding only
carries a value under `nuxt dev`. Full-stack deployments therefore need `API_TRUST_PROXY` behind
their reverse proxy.

Without an address every visitor shares one `"unknown"` client: the per-client limit is skipped (it
would block everyone), the per-client + username limit becomes a per-username limit again, and the
first such login logs a warning. The password-reset limit per client is skipped the same way. The
counters live in process memory; multi-instance deployments need a shared store.

**Server-side rendering** loads a page's data from the Nuxt server, not from the visitor's browser
([07 › `useAPI` helpers](07-state-and-data.md#useapi-helpers)): the API sees the server as the
client, with no address over loopback and otherwise the server's own, for every visitor. The
templates limit per client only what the browser sends itself (sign-in, codes, reset links,
sign-ups), so nothing is miscounted. Keep it that way: a per-client limit on data that pages load
during SSR would count all visitors as one client. Limit such routes per account (the session token
travels with the call), if at all. Passing the visitor's address along is part of the client-address
work that waits for Nuxt 5 ([17 › Known future work](17-decisions.md#known-future-work-not-yet-decided)).

## Authorization

Roles are a simple enum: `UserAccountSettings.Roles = ["admin", "user"]` (type
`UserAccountSettings.Role`) in `shared-models/accountData.ts`, stored on `users.role` and **cached**
as `user_role` on every session and API-key row, so checks never join `users`:

```ts
const authContext = AuthHandler.AuthContext.get(c);
if (authContext.type === "unauthenticated") {
	return APIResponse.unauthorized(c, "Authentication required");
}
if (authContext.user_role !== "admin") {
	return APIResponse.forbidden(c, "This endpoint is restricted to administrators");
}
```

When an admin changes a user's role (`PUT /v1/admin/users/:userId`), the route calls
`AuthHandler.changeUserRoleInAuthContexts(userId, role)` to update the cached copies. Do the same
anywhere you change `users.role`.

**At least one active admin must remain.** `AuthUtils.isLastAdmin(userID, tx?)` is true for the
only admin who isn't disabled. It guards every way to lose them: demoting, disabling or deleting
them through the admin routes, and deleting one's own account (`DELETE /v1/account`); each answers
409. The admin routes also refuse to act on the acting admin's own account (role, disabling,
deleting, password actions), so there the guard is a fallback. The seed admin is only created on
an empty `users` table, so without the guard recovery means editing the database. The check is
synchronous; call it in the transaction that makes the change.

Services that need roles per resource keep them next to the site role (LeiOS's API-Server, not in
the templates): a `PermissionHelper` static class with an `OrgRoles` enum (`ADMIN`, `MAINTAINER`,
`DEVELOPER`, `VIEWER`), granted per publisher and per package (the higher of the two counts), and a
role → permissions matrix. `await PermissionHelper.can({ authContext, publisher | publisherId,
packageId?, check })` is `true` for site admins and the publisher's owner, and otherwise applies
`check(permissions, role)` to the effective role; the handler turns `false` into
`APIResponse.forbidden`. It is async because it reads the memberships. These checks live inside
handlers, not in middleware.

## Route-level security

Use `APIRouteSpec.authenticated(...)` so OpenAPI lists `bearerAuth` for the endpoint and
`APIRouteSpec.unauthenticated(...)` for public routes. There is no `/me` endpoint:
`GET /v1/auth/session` returns the current session and `GET /v1/account` the user's profile
(without `password_hash`).

```ts
router.get(
	"/session",

	APIRouteSpec.authenticated({
		summary: "Get Current Session",
		description: "Retrieve the current user's session information",
		tags: [DOCS_TAGS.AUTHENTICATION],

		responses: APIResponseSpec.describeBasic(
			APIResponseSpec.success("Session info retrieved successfully", AuthModel.Session.Response),
			APIResponseSpec.unauthorized(
				"Unauthorized: Invalid or missing session token / Your Auth Context is not a session",
			),
		),
	}),

	async (c) => {
		const authContext = AuthHandler.AuthContext.get(c);
		if (authContext.type !== "session") {
			return APIResponse.unauthorized(c, "Your Auth Context is not a session");
		}

		return APIResponse.success(c, "Session info retrieved successfully", {
			user_id: authContext.user_id,
			user_role: authContext.user_role,
			created_at: authContext.created_at,
			expires_at: authContext.expires_at,
		} satisfies AuthModel.Session.Response);
	},
);
```

Account endpoints (all session-only):

| Endpoint | Notes |
| --- | --- |
| `GET /v1/account` | Profile fields (`id`, `username`, `display_name`, `email`, `role`, `email_verified_at`, `last_login_at`, `created_at`; an allow-list), `pending_email`, `onboarding_completed`, `password_change_required` and `second_factor_setup_required`. |
| `PUT /v1/account` | Partial profile update of exactly `username`, `display_name` and `email` (an allow-list, [08](08-database.md#zod-schemas-from-tables)). `current_password` only to change the username or email, which can hand over the account ([17 #49](17-decisions.md#49-the-password-protects-what-can-hand-over-the-account)); a password sent anyway must be right. 409 on a taken username or email (any case). `role` is not part of the body — only admins change roles. |
| `PUT /v1/account/password` | `{ current_password, new_password }` (they must differ). Ends the user's **other** sessions; this one stays signed in. API keys survive. Deletes open reset links and replaces a temporary password. An account without a password sets its first one without `current_password` ([Accounts without a password](#accounts-without-a-password)). |
| `DELETE /v1/account` | In one transaction: all sessions **and** API keys, reset tokens, preferences, then the user. 409 for the last active admin; with a second factor, it has to be confirmed first ([sudo mode](#two-factor-authentication)). |
| `GET /v1/account/sessions` | The user's sessions, most recently used first: `id`, `current`, `created_at`, `last_used_at` (to the hour), `expires_at`, `user_agent`, `ip` (the network only: an IPv4 /24 or IPv6 /48). |
| `DELETE /v1/account/sessions` | Signs out all other sessions; `data` is `{ revoked }`. |
| `DELETE /v1/account/sessions/:sessionId` | Signs out one session of the user (404 for anyone else's); the current one logs out. |

A wrong `current_password` answers **400** `"Current password is incorrect"`, never 401: `useAPI`
treats every 401 as an expired session, clears the token and redirects to the login page, so a typo
would sign the user out.

## API keys

API keys use the same `<prefix><id>:<base>` shape and hashed-base storage as sessions.

| Endpoint (session-only) | Body / result |
| --- | --- |
| `GET /v1/account/apikeys` | `[{ id, description, created_at, expires_at }]` |
| `POST /v1/account/apikeys` | body `{ description: string (1–255), expires_at: "7d" \| "30d" \| "90d" \| "180d" \| "365d" \| null }` → **200** `{ id, token }` — the only time the token is returned |
| `GET /v1/account/apikeys/:apiKeyID` | `{ id, description, created_at, expires_at }`; 404 for someone else's key |
| `DELETE /v1/account/apikeys/:apiKeyID` | deletes the key |

- **No scopes.** A key acts as its user, with the role cached at creation (updated by
  `changeUserRoleInAuthContexts`).
- Keys are managed with a session and **used** everywhere the guards allow an API key: in the
  template that is the admin routes (for admin users) and whatever routes you add. The account and
  session routes are session-only.
- Expired keys get a 401 `"Invalid or expired token"`; they are not deleted automatically.

A gateway-style service may instead scope keys by model: an `allowedModels` or `denyModels` list
(mutually exclusive) checked per-route. See the compatibility-proxy note in
[04 — Backend architecture](04-backend-hono.md#compatibility-proxy-backend).

## Webhooks from other services

A service that calls the API when something happens (a payment, a finished build) isn't a user. It
proves itself with a signature over the request, not with a session or an API key:

- **The signature covers a timestamp and the raw body:** `HMAC-SHA256(secret, "<timestamp>.<body>")`,
  sent e.g. as `X-Signature: t=<unix seconds>,v1=<hex>`. Read the body as text and verify it before
  parsing: JSON parsed and written again doesn't match.
- **Old ones are refused:** more than 5 minutes off. A replay within those minutes is caught by the
  event's id: keep the ids handled, and answer a repeat with 200 without doing it again.
- **Compare in constant time** (`timingSafeEqual`, on buffers of the same length).
- **Rotate with two secrets:** accept either while the sender switches, then drop the old one.
- The route is public for the auth middleware (no `Authorization` header); give it its own rate
  limit. A sender with its own scheme (Stripe, GitHub) is verified their way, with their library.

```ts
import { createHmac, timingSafeEqual } from "node:crypto";

const TOLERANCE_S = 5 * 60;

/** Whether `header` (`t=<unix seconds>,v1=<hex>`) signs `body` with one of `secrets`. */
export function verifyWebhook(
	header: string | undefined,
	body: string,
	secrets: string[],
	now = Date.now(),
) {
	const parts = new Map((header ?? "").split(",").map((part) => part.split("=", 2) as [string, string]));
	const timestamp = Number(parts.get("t"));
	const signature = Buffer.from(parts.get("v1") ?? "", "hex");
	if (!Number.isInteger(timestamp) || Math.abs(now / 1000 - timestamp) > TOLERANCE_S) return false;
	return secrets.some((secret) => {
		const expected = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest();
		return expected.length === signature.length && timingSafeEqual(expected, signature);
	});
}

router.post("/webhooks/builds", async (c) => {
	const body = await c.req.text();
	if (!verifyWebhook(c.req.header("X-Signature"), body, webhookSecrets())) {
		return APIResponse.unauthorized(c, "Invalid signature");
	}
	const event = JSON.parse(body);
	// …: record event.id in the transaction that handles it; a repeat answers 200 right away.
	return APIResponse.successNoData(c, "Received");
});
```

## Password reset

[`routes/auth/reset-password/index.ts`](../templates/backend-service/src/api/versions/v1/routes/auth/reset-password/index.ts)
has two unauthenticated endpoints (authenticated callers get 401):

**`POST /v1/auth/reset-password/request`** — body `{ email }`.

- Always answers 200 `"If an account uses this email address, a reset link has been sent to it"` — no account
  enumeration.
- **Without email** (`EmailService.isEnabled()` false) it does nothing: no link could be delivered,
  and replacing links would let anyone invalidate the initial admin's setup link, whose address is
  guessable.
- Rate limit: 1 request per email per 15 minutes; a limited request gets the same 200 and does
  nothing.
- A disabled account gets no link either.
- The email is matched in any case. For a known one, in one transaction: delete the user's earlier
  **`reset`** links, then insert `hashResetToken(token)` with purpose `reset` and a **1-hour**
  expiry, where `token = randomBytes(64)` as hex and `hashResetToken` is
  `LCrypt.sha256(token).toHex()` — **SHA3-256**. Links with purpose **`setup`** stay valid.
- Emails `{APP_URL}/auth/reset-password?token=<token>` (fire-and-forget; failures are logged).

**`POST /v1/auth/reset-password`** — body `{ reset_token, new_password }`; `new_password` follows
the [password policy](#password-policy).

- An unknown or expired token → 400 `"Invalid reset token"`. After 10 of those from one client
  (IPv6 by /64) within 15 minutes → 429 with `Retry-After`. Tokens are 64 random bytes, so this
  doesn't stop guessing (nothing needs to); it keeps one client from hammering the endpoint.
  Without a client address the limit is skipped.
- The new password is hashed first. Then, in one transaction, the token and the account (not
  disabled) are checked again, the new `password_hash` is set and a temporary password cleared, **all sessions and API keys** of the user are invalidated
  (`AuthHandler.invalidateAllAuthContextsForUser`), all of the user's links are deleted, whatever
  their purpose, and a pending change of email address is cancelled
  ([Email addresses](#email-addresses)).

**With a second factor** the link alone sets no password
([17 #58](17-decisions.md#58-a-reset-link-needs-the-second-factor-too)); otherwise whoever reads
the account's mail could change the password and sign the owner out everywhere.

- Without `second_factor` the reset answers **202** `{ second_factor: { methods } }` and changes
  nothing.
- Sent again with `second_factor`: `{ method: "totp" | "recovery_code", code }`, or
  `{ method: "passkey", response }` for the options of
  `POST /v1/auth/reset-password/second-factor/passkey/options` `{ reset_token }` (409 without a
  passkey). It is checked in the transaction that sets the password, so a code is used up only
  with the change. The next sign-in asks for the second factor again, with a new code.
- A wrong one answers 401 (`"Invalid code"`, `"The passkey couldn't be verified"`); 5 per account
  within 15 minutes → 429. An account whose second factor can't be checked (TOTP without its key,
  nothing else left) gets 403: an admin resets it.
- An admin's `setup` link needs it the same way.

Setting a password any other way — `PUT /v1/account/password` or an admin's
`PUT /v1/admin/users/:userId/password` — also deletes the user's open links, so a link mailed earlier
can't undo the change, and cancels a pending change of email address. The nightly housekeeping job
deletes expired links.

The initial-admin seed writes a `setup` link to the same table with the same hash (see
[08 — Database](08-database.md#initial-admin-user)). Never store reset tokens in plaintext.

## Passwords and hashing

| Secret | Hash | Why |
| --- | --- | --- |
| Passwords | `Bun.password.hash` / `Bun.password.verify` (argon2id) | slow, salted |
| Session / API-key `base` | SHA3-256 via `AuthUtils.digestTokenBase(base)` (`LCrypt.sha256`) | 32 random bytes can't be guessed, so a fast hash is enough; the row is found by `id` ([Token hashes](#token-hashes)) |
| Reset tokens | SHA3-256 via `LCrypt.sha256(token).toHex()` | deterministic, so the row can be looked up by hash; tokens are 64 random bytes and short-lived |

Never store plaintext; test fixtures hash a known password (`seedUser`).

### Password policy

A password being set must be **15–128 characters** of any kind, and **not one of the 3000 most
common passwords** in any case. 15 is NIST SP 800-63B-4's minimum for a password that is the only
factor. There are no character-class rules ("an upper-case letter, a digit…"): they make
passwords harder to remember, not harder to guess (OWASP ASVS 5.0 6.2;
[17 #34](17-decisions.md#34-password-policy-length-and-a-common-password-list)).
Logins don't check the policy, so existing passwords keep working.

- `UserDataPolicies.Password` (Zod) checks the length. The frontend forms take that rule from the
  generated client (`zPutAccountPasswordBody.shape.new_password`), so both sides agree.
- Every handler that sets a password also checks `UserDataPolicies.isCommonPassword(password)`
  and answers 400 with `UserDataPolicies.COMMON_PASSWORD_MESSAGE`. The check sits in the handler,
  not the schema, because zValidator's own 400 carries no message the frontend can show
  ([05](05-api-contract.md)). In the template that is reset, change password, sign-up, accepting
  an invitation, admin create-user and admin set-password; add it to every new route that sets a
  password.
- The list is `shared-models/commonPasswords.ts`: the 3000 most common passwords of 15–128
  characters from SecLists' `xato-net-10-million-passwords-1000000.txt` (MIT License), lower-cased.

## Accounts without a password

Some accounts have no password of their own (`users.has_password` false; `password_hash` is then
of a random one nobody knows): the initial admin and users an admin created, until they use their
link, and accounts that sign in only with a passkey or a provider
([17 #50](17-decisions.md#50-accounts-without-a-password-confirm-with-a-recent-sign-in)).

- Password sign-in refuses them like a wrong password.
- Where the current password is asked (a new username or email, second factors and passkeys), a
  recent sign-in stands in: the session was created, or proved a second factor, within the last
  10 minutes (`refuseUnconfirmed` in `routes/account/currentPassword.ts`). Otherwise the answer is
  403 `"Sign in again to confirm it's you"`.
- `PUT /v1/account/password` without `current_password` sets the first password, with a recent
  sign-in; from then on the account has one. The security page offers "Set a Password", and the
  frontend doesn't ask for a password such an account doesn't have.

## Account states and user management

The admin user routes ([`routes/admin/users`](../templates/backend-service/src/api/versions/v1/routes/admin/users/index.ts))
cover the account's life ([17 #39](17-decisions.md#39-disabled-accounts-keep-their-api-keys),
[#40](17-decisions.md#40-admins-dont-choose-permanent-passwords)):

| Endpoint | What it does |
| --- | --- |
| `GET /v1/admin/users/list` | A page of users, `{ items, total }`: `limit` (≤ 100), `offset`, `search`, `role`, `status` (`active` / `disabled`), `verified` (`true` / `false`), `sort` (`created_at`, `username`, `last_login_at`), `order`. |
| `GET /v1/admin/users` | **Deprecated:** the same users as a plain array, without the total ([05 › List responses](05-api-contract.md#list-responses)). |
| `POST /v1/admin/users` | Creates a user. Without `password`, the user gets a link to choose one (7 days); with one, it is a temporary password. |
| `GET /v1/admin/users/:userId` | The user, with `active_sessions` and `api_keys` counts and `two_factor`. |
| `PUT /v1/admin/users/:userId` | `username`, `display_name`, `email`, `role` (not your own role). |
| `POST /v1/admin/users/:userId/disable` | `{ reason? }`: see below. |
| `POST /v1/admin/users/:userId/enable` | Undoes it; the API keys work again. |
| `POST /v1/admin/users/:userId/sign-out` | `{ include_api_keys? }`: ends all sessions and cancels a pending change of email address; deletes the API keys too if asked. |
| `POST /v1/admin/users/:userId/password-link` | A link to choose a new password (72 hours), replacing the user's open links. |
| `PUT /v1/admin/users/:userId/password` | `{ password }`: a temporary password. |
| `POST /v1/admin/users/:userId/2fa/reset` | Removes the user's second factors and recovery codes, and ends their sessions ([Two-factor authentication](#two-factor-authentication)). |
| `DELETE /v1/admin/users/:userId` | Deletes the user and their data. |

None of them works on the acting admin's own account, except editing the profile; admins use their
own settings for that. Every change is recorded in the [audit log](#audit-log).

**Disabled accounts** can't sign in: login says so with a 403, but only after the right password.
Disabling ends the account's sessions in the same transaction, deletes its open password links,
cancels a pending change of email address, and marks its API keys `user_disabled`: they are kept but refused until the account is enabled
again, so a temporary suspension doesn't break the user's integrations for good. A disabled
account gets no reset link. `disabled_reason` and `disabled_by` are for admins; the user never
sees the reason.

**Admins don't choose permanent passwords.** The default is a link: `password-link` (and creating
a user without a password) emails it, or returns it once (`{ email_sent, link, expires_at }`)
when it can't be emailed, for the admin to pass on. The link is a reset link with purpose
`setup`, so the user's own reset requests don't replace it, and the current password keeps
working until it is used. A **temporary password** (`PUT …/password`, or `password` on create)
ends the user's sessions, deletes their API keys and open links, and cancels a pending change of
email address. It stops working after 72
hours (`temporary_password_expires_at`). A session signed in with it carries
`password_change_required`: until the password is changed, only `GET /v1/account`,
`PUT /v1/account/password`, `GET /v1/auth/session` and `POST /v1/auth/logout` answer; every other
route answers 403 `"Change your temporary password first"`. Changing it lifts that for the same
session, and the frontend's route guard keeps the user on the security page until then.

## Invitations

Admins invite people to create an account
([17 #43](17-decisions.md#43-invitations-are-on-by-default)). An invitation is bound to an email
address and a role; accepting it creates the account with that address, already verified, and
signs in.

| Endpoint | What it does |
| --- | --- |
| `GET /v1/admin/invitations` | `{ items, total }` with each invitation's `status` (`pending`, `accepted`, `expired`); `status`, `limit`, `offset`. |
| `POST /v1/admin/invitations` | `{ email, role?, valid_for_days? }` (1–30, default 7). Emails the link, or returns it once in `delivery` when it can't be emailed. |
| `POST /v1/admin/invitations/:invitationId/resend` | A new link (the old one stops working), valid for as long as first chosen; works for expired invitations. |
| `DELETE /v1/admin/invitations/:invitationId` | Revokes an invitation that isn't accepted. |
| `POST /v1/auth/invitations/inspect` | `{ token }` → the invitation's address, role, expiry and the inviting admin's display name. |
| `POST /v1/auth/invitations/accept` | `{ token, username, display_name, password }` → the login response. |

- One open invitation per address (a partial unique index on `lower(email)`), and none for an
  address that has an account (409 for both). An expired invitation is replaced by a new one.
- The token is 32 random bytes; the row keeps its SHA3-256. The public endpoints take it in a POST
  body, so it stays out of request logs, and they are public auth paths, so a stale session cookie
  doesn't get in the way.
- Accepting looks the token up **before** hashing the password, so unknown tokens cost no argon2;
  after 10 unknown or expired tokens from one client within 15 minutes it answers 429. It checks
  the invitation again in the transaction that creates the account, and answers 409
  `"Username already in use"` or `"An account with this email already exists"` separately.
- Accepting is refused while signed in (403). The page `/invitation?token=…` says so and offers to
  sign out, instead of sending the visitor away.
- Housekeeping deletes invitations 30 days after they expired and clears the address of accepted
  ones 30 days after acceptance.
- Every step is recorded in the audit log (`invitation.create`, `.resend`, `.revoke`, `.accept`).

## Registration

`AUTH_REGISTRATION` says who creates accounts
([17 #44](17-decisions.md#44-registration-is-closed-by-default)):

| Mode | Accounts come from |
| --- | --- |
| `closed` (default) | Admins: [invitations](#invitations), or creating the user. |
| `approval` | Sign-ups: once the address is confirmed, an admin approves or rejects. |
| `open` | Sign-ups: confirming the address creates the account and signs in. |

Both sign-up modes confirm the address by email, so without email (no `SMTP_HOST`) the mode in
effect is `closed`, whatever is configured, and the server warns at startup. The same without
[password sign-in](#turning-password-sign-in-off).
`AUTH_REGISTRATION_EMAIL_DOMAINS` limits sign-ups to those domains, and
`AUTH_REGISTRATION_ALTCHA` adds a bot check (below). Invitations work in every mode.

| Endpoint | What it does |
| --- | --- |
| `GET /v1/auth/methods` | What the login and sign-up pages offer: `local_login`, `registration` (the mode in effect), `email`, `altcha`, `passkeys`, `providers` (`{ id, name }`, [Sign-in with a provider](#sign-in-with-a-provider)). |
| `POST /v1/auth/signup` | `{ username, display_name, email, password, altcha? }` → 200 `"Check your inbox to confirm your email address"`. |
| `GET /v1/auth/signup/altcha` | A bot-check challenge, while the check is on (else 404); 30 per client per minute. |
| `POST /v1/auth/signup/confirm` | `{ token }` → `{ awaiting_approval, session }`: with `open`, the new account's login response; with `approval`, `awaiting_approval: true`. |
| `POST /v1/auth/signup/resend` | `{ email }`: a new link for a sign-up that waits for its address; the old link stops working. Same answer either way. |
| `GET /v1/admin/signups` | `{ items, total }`; `status` (`unconfirmed`, `awaiting_approval`), `limit`, `offset`. |
| `POST /v1/admin/signups/:signupId/approve` | Creates the account of a confirmed sign-up (its address counts as verified) and tells the person by email. |
| `POST /v1/admin/signups/:signupId/reject` | Deletes the sign-up; a confirmed one is told by email. |

- **A sign-up isn't an account.** It waits in the `signups` table, with the password's hash, until
  it is confirmed and, with `approval`, approved. An unconfirmed address never becomes a user that
  blocks the username, gets reset links or needs cleaning up. One sign-up per address; a new one
  replaces the last. Unconfirmed sign-ups expire after 24 hours, confirmed ones waiting for
  approval after 30 days, and housekeeping deletes them.
- **The answer doesn't say whether the address has an account.** A new address gets the
  confirmation link; one with an account gets a mail that names its username and points to the
  login. The password is hashed either way, so both take as long, and the mail is sent without
  waiting for it. A taken username gets 409 at once: usernames aren't secret.
- **Limits:** 10 sign-ups and resends per client (IPv6 by /64) per hour; one mail per address per
  15 minutes, whatever is asked for it; 10 unknown or expired confirmation links per client per
  15 minutes. The password follows the [password policy](#password-policy).
- **Bot check (optional):** with `AUTH_REGISTRATION_ALTCHA=true`, a sign-up needs an answer to an
  [ALTCHA](https://altcha.org) challenge, a proof of work: the browser spends a few seconds on it
  while the form is filled in, and the server checks it with two HMACs. It is self-hosted, so no
  third party sees the visitor, and it sets no cookies. Challenges expire after 10 minutes; each
  answer works once. The secrets that sign them are random per process, so a restart only spoils
  challenges in progress. The check runs before any other, so a script learns nothing (not even
  whether a username is taken) without doing the work; `Altcha.difficulty` sets how much work.
  The frontend's `FormAltcha` loads the widget in the browser only; it needs HTTPS (or
  localhost).
- **Signed in:** signing up answers 403, and the page `/confirm/signup?token=…` asks a signed-in
  visitor to sign out first, like the invitation page.
- **Links take a click.** The pages behind email links (`/confirm/signup`, `/confirm/email`) send
  the token in a POST when the visitor presses the button, not on load, so a mail scanner that
  opens links doesn't use them up. Tokens are 32 random bytes; the rows keep their SHA3-256.
- **The frontend asks `GET /v1/auth/methods`:** the login page links to the sign-up page only while
  registration isn't `closed`, and without email it says to ask an administrator instead of
  linking to the reset page. The admin menu shows Sign-ups only while registration isn't `closed`;
  the page stays reachable for sign-ups left from before.

## Email addresses

An address is **verified** (`email_verified_at`) once its owner showed they receive its mail: by
confirming a sign-up, accepting an invitation or opening a verification link
([17 #45](17-decisions.md#45-a-new-email-address-waits-for-its-link)).

- **A change waits for its link.** With email on, `PUT /v1/account` (which needs the current
  password) keeps the old address and sends a link to the new one, valid for 24 hours;
  `GET /v1/account` shows it as `pending_email`, and the old address gets a notice. Confirming it
  (`POST /v1/auth/email/confirm`, `{ token }`, public) sets the address, verified, and deletes the
  account's open password links, which went to the old address. A new request replaces the pending
  one. Without email the change applies at once, unverified.
- **Cancelling it:** `DELETE /v1/account/email/pending`. A password change or reset, and an admin's
  disable, sign-out or temporary password, cancel it too: whoever asked for it may have used a
  stolen password, and must not get the account once the owner has reacted.
- **Verifying the current address:** `POST /v1/account/email/verify` sends it a link (one per
  15 minutes), e.g. for an account an admin created.
- **An admin's change** (`PUT /v1/admin/users/:userId`) applies at once, unverified, deletes the
  user's open password links and tells the old address ([Security notices](#security-notices)).
- Confirming answers 409 when another account took the address meanwhile, and 429 after 10 unknown
  or expired links from one client within 15 minutes.

## Two-factor authentication

A second factor makes the password alone not enough to sign in
([17 #46](17-decisions.md#46-two-factor-authentication-is-optional-and-can-be-required)). The
template has an authenticator app (TOTP, [`twoFactor.ts`](../templates/backend-service/src/api/utils/twoFactor.ts)),
[passkeys](#passkeys) and one-time recovery codes.

**Signing in** takes two steps for an account with a second factor:

1. `POST /v1/auth/login` with the right password answers **202** instead of a session:
   `{ second_factor: { token, methods, expires_at } }`. The 200 response stays as it was, so a
   client that doesn't know 2FA keeps working for accounts without it.
2. `POST /v1/auth/login/second-factor` with `{ token, method, code }` (`totp` or `recovery_code`)
   answers like a login: the session, with `second_factor_at` set. With a passkey:
   `POST /v1/auth/login/second-factor/passkey/options` `{ token }`, then
   `POST /v1/auth/login/second-factor/passkey` `{ token, response }`.

- The sign-in waits 5 minutes and takes 5 wrong codes, then starts over. It lives in memory, so a
  restart asks for the password again. A password changed in between ends it too.
- Wrong codes are also limited per client (10 per 15 minutes) and **per account** (5 per 15
  minutes), since whoever tries knows the password. When an account reaches its limit, its owner
  gets an email: someone knows your password.
- The second step checks the account again (disabled, temporary password expired) and is audited
  as `auth.login` with `details.second_factor`.

**The authenticator app:**

| Endpoint | What it does |
| --- | --- |
| `GET /v1/account/2fa` | `enabled`, `required` (`AUTH_REQUIRE_2FA`), `totp: { available, enabled }`, `recovery_codes_left`, `confirmed_until`. |
| `POST /v1/account/2fa/totp` | `{ current_password }` → `{ secret, uri }`: a new secret, to type in or scan as a QR code. |
| `POST /v1/account/2fa/totp/confirm` | `{ code }` → `{ recovery_codes }`. Turns TOTP on with a code from the app. As the account's first second factor it creates the recovery codes and signs out the other sessions. |
| `POST /v1/account/2fa/totp/disable` | `{ current_password }`: turns it off, or cancels a setup. Without a second factor left, the recovery codes go too. |
| `POST /v1/account/2fa/recovery-codes` | `{ current_password }` → `{ recovery_codes }`: new ones replace the old. |
| `POST /v1/account/2fa/confirm` | `{ method, code }` → `{ confirmed_until }`: proves the second factor again ("sudo mode", below). |
| `POST /v1/account/2fa/confirm/passkey/options`, `POST /v1/account/2fa/confirm/passkey` | The same with a passkey. |

- Codes are what authenticator apps expect: SHA-1, 6 digits, 30 seconds (`otpauth`). The one
  before and after counts too (clock drift), and each code works once: the last one used is
  stored.
- **The secret is encrypted** with AES-256-GCM under a key derived (HKDF) from `AUTH_SECRET_KEY`,
  and bound to the user's id ([17 #47](17-decisions.md#47-totp-secrets-are-encrypted-with-a-key-outside-the-database)).
  A stolen database file or backup alone reveals no secret. Without the key, TOTP is off: setup
  answers 409 and accounts with TOTP sign in with a recovery code. Changing or losing the key has
  the same effect for existing secrets; then an admin resets those accounts.
- **Recovery codes:** 10 per account, `xxxx-xxxx-xxxx-xxxx` (80 random bits), shown once and
  stored as SHA3-256. Each signs in once; case and dashes don't matter.

**Sensitive actions** need the second factor proven in the last 10 minutes ("sudo mode"), for
accounts that have one: changing second factors (with the current password as well), creating an
API key (it signs in without a second factor) and deleting the account. Otherwise they answer 403
`"Confirm it's you with your second factor first"`. A sign-in with a second factor counts; later,
`POST /v1/account/2fa/confirm`. The frontend's `useSecondFactorConfirmation().ensure()` asks for the
code in a modal when needed. Check `TwoFactor.isConfirmed(session)` in every new route of that
kind.

**`AUTH_REQUIRE_2FA`** (`none`, `admins` or `all`) makes a second factor mandatory. A session of
such an account that hasn't proved one (`second_factor_at` null, e.g. signed in before the account
had one) reaches only `SECOND_FACTOR_SETUP_ROUTES` until one is set up; `GET /v1/account` says so
(`second_factor_setup_required`), and the frontend's route guard keeps the user on the security
page. Such an account can't remove its last second factor.

**A reset link** sets a new password only with the second factor too
([Password reset](#password-reset)).

**Lost second factor:** a recovery code signs in, or an admin removes the account's second factors
(authenticator app, passkeys, recovery codes) with `POST /v1/admin/users/:userId/2fa/reset`, which
also ends its sessions. Make sure it is really the account's owner who asks.

## Passkeys

A passkey signs in on its own, without a username or password, and it is a second factor after a
password ([17 #48](17-decisions.md#48-passkeys-sign-in-on-their-own-and-are-a-second-factor)):
the authenticator only answers after the device's PIN or biometrics (user verification), which
the server requires. [`passkeys.ts`](../templates/backend-service/src/api/utils/passkeys.ts) wraps
`@simplewebauthn/server`; the frontend's `usePasskeys()` wraps `@simplewebauthn/browser`.

| Endpoint | What it does |
| --- | --- |
| `POST /v1/auth/passkey/options`, `POST /v1/auth/passkey` | Sign in: options any passkey of the app can answer, then `{ response }` → the login response (30 option requests per client per minute; 10 failures per 15 minutes). |
| `GET /v1/account/passkeys` | The account's passkeys: `id`, `name`, `created_at`, `last_used_at`, `backed_up` (synced). |
| `POST /v1/account/passkeys/options` | `{ current_password }` → options for `navigator.credentials.create()`. |
| `POST /v1/account/passkeys` | `{ response, name? }` → `{ passkey, recovery_codes }`. As the first second factor it creates recovery codes and signs out the other sessions, like the authenticator app. |
| `PATCH /v1/account/passkeys/:passkeyId` | `{ name }`. |
| `POST /v1/account/passkeys/:passkeyId/remove` | `{ current_password }`; an account that must use a second factor keeps its last one. |

- **The relying party** is `AUTH_PASSKEY_RP_ID`, or `APP_URL`'s host; the origin is `APP_URL`'s.
  Passkeys work only there, so a phishing site gets nothing. Set the ID once: changing it makes
  every passkey stop working. A parent domain (`example.com`) shares passkeys between subdomains.
- **Challenges** live in memory for 5 minutes and work once. Each is bound to what it was made for:
  a sign-in, a pending sign-in's second step, a session adding a passkey or confirming one. An
  answer made for one doesn't count for another.
- Passkeys are discoverable (`residentKey: "required"`), carry a random handle per account
  (`users.webauthn_user_id`), so an authenticator keeps one passkey per account, and are stored
  without attestation (`attestationType: "none"`): the server checks the signature, not the maker.
  A counter that goes backwards is refused; synced passkeys don't count, which is fine.
- Adding, removing and confirming follow the [two-factor](#two-factor-authentication) rules:
  current password, and an existing second factor confirmed in the last 10 minutes.
- A sign-in with a passkey counts as the second factor (`second_factor_at`), so `AUTH_REQUIRE_2FA`
  is met. It skips a temporary password, which only applies to password sign-ins.
- **The login page** shows "Sign in with a passkey" and offers passkeys in the username field's
  autofill (`autocomplete="username webauthn"`). WebAuthn needs HTTPS, or `localhost`.

## Sign-in with a provider

Users can sign in with an account they have at an OpenID Connect provider (Keycloak, Authentik,
Entra ID, Google, …): the authorization code flow with PKCE, `state` and `nonce`, in
[`oidc.ts`](../templates/backend-service/src/api/utils/oidc.ts) on `openid-client`
([17 #51](17-decisions.md#51-sign-in-with-openid-connect-providers)).

**Providers** come from the settings: one from the `AUTH_OIDC_*` variables
([09](09-config-and-logging.md#environment-variables)), any number from the JSON array in
`AUTH_OIDC_PROVIDERS_FILE`, with the same fields:

```json
[
	{
		"id": "corp",
		"name": "Corp SSO",
		"issuer": "https://sso.example.com/realms/corp",
		"clientId": "my-app",
		"clientSecret": "…",
		"createUsers": true,
		"emailDomains": ["example.com"],
		"roleAttributePath": "contains(groups[*], 'app-admins') && 'admin' || 'user'"
	}
]
```

| Field (`AUTH_OIDC_…`) | Default | Meaning |
| --- | --- | --- |
| `id` (`ID`) | `oidc` | In the callback URL: lower-case letters, digits, `-` and `_`. |
| `name` (`NAME`) | `Single Sign-On` | On the login page's button: `Sign in with <name>`. |
| `issuer` (`ISSUER`) | — | The provider's issuer; its discovery document is read from there. `https://`, or `http://` for localhost only. Links store it: a new issuer unlinks every account. |
| `clientId`, `clientSecret` (`CLIENT_ID`, `CLIENT_SECRET`) | — | The app's client at the provider. The secret goes in the Authorization header (`client_secret_basic`), or in the body for a provider that takes only that; without one, a public client (PKCE only). |
| `scopes` (`SCOPES`) | `openid profile email` | `openid` is always asked for; add e.g. `groups` for roles. |
| `createUsers` (`CREATE_USERS`) | `false` | Create an account for someone without one, whatever `AUTH_REGISTRATION` says. |
| `emailDomains` (`EMAIL_DOMAINS`) | any | Create accounts only for verified addresses at these domains. |
| `linkByEmail` (`LINK_BY_EMAIL`) | `false` | Link the account with the same address at the first sign-in, if the provider verified it. |
| `syncProfile` (`SYNC_PROFILE`) | `false` | Username, display name and email follow the provider and can't be changed in the app. |
| `roleAttributePath` (`ROLE_ATTRIBUTE_PATH`) | none | A JMESPath expression over the claims that gives the role, like Grafana's `role_attribute_path`. |
| `roleAttributeStrict` (`ROLE_ATTRIBUTE_STRICT`) | `false` | Refuse the sign-in when the expression gives no role; otherwise the role is `user`. |
| `skipRoleSync` (`SKIP_ROLE_SYNC`) | `false` | Give new accounts their role, then leave roles to the app's admins. |

Register `<APP_URL>/oidc/callback/<id>` at the provider as the callback (redirect) URL; the server
logs it at startup. A bad setting stops the server. A provider that can't be reached is logged at
startup and tried again at each sign-in (502 meanwhile).

**Signing in:**

1. `POST /v1/auth/oidc/:provider/start` → `{ authorization_url, binding }`. The frontend
   (`useOIDC()`) keeps the binding in the tab's `sessionStorage` and sends the browser to the
   provider.
2. The provider sends it back to the frontend's `/oidc/callback/<provider>`, which posts the query
   and the binding to `POST /v1/auth/oidc/:provider/callback`: the login response, or 202 for the
   account's own [second factor](#two-factor-authentication).

- **Only the browser that started a sign-in finishes it**: the API checks the binding. A callback
  URL someone got from the provider for themselves and passes on (login CSRF) signs nobody in. A
  sign-in waits 15 minutes and works once; it lives in memory. 30 starts per client per minute.
- The server exchanges the code with the PKCE verifier and checks the ID token (signature, issuer,
  audience, expiry, nonce) and the `iss` that comes with the code. Each provider has its own
  callback URL, so an answer from another provider is refused (mix-up). The userinfo's claims are
  added to the ID token's (`groups` are often only there).
- **No provider token is kept**: the ID token and the userinfo only say who signed in. Signing out
  ends the app's session, not the provider's.

**Which account:**

- **The linked one.** A link (`oidc_links`) stores the provider's issuer and the person's `sub`,
  which OIDC promises never changes; emails and usernames can.
- **The first time, with `linkByEmail`:** the account with the address the provider says it
  verified. Not an account with a second factor: the provider would replace the factor its owner
  chose, so they link it themselves. Nor one linked to another identity at that provider.
- **Else, with `createUsers`:** a new account with the provider's email (required; with
  `emailDomains`, verified and at one of them), its name, and a username from `preferred_username`
  (the part before an `@`), the email or the name, made valid and numbered when short or taken.
  It has [no password](#accounts-without-a-password); its address counts as verified if the
  provider says so.
- **Otherwise 403:** the user signs in another way and links the provider (below). A disabled
  account is refused, as with every sign-in.

**Roles:** with `roleAttributePath`, the role follows the claims at every sign-in: the expression
gives `admin` or `user` (any case), e.g. `contains(groups[*], 'app-admins') && 'admin' || 'user'`,
or `app_role` for a claim of that name. When it gives neither, the sign-in is refused
(`roleAttributeStrict`) or the role is `user`. The last active admin stays an admin. A change
updates the open sessions and API keys and is recorded as `user.update` by `system`. Without
`roleAttributePath`, roles are the app's alone; with `skipRoleSync`, only new accounts get theirs.

**Profile:** with `syncProfile`, the username, display name and email follow the provider at every
sign-in, and when linking. A username or address another account has stays as it was. `GET
/v1/account` names the provider in `profile_managed_by`, `PUT /v1/account` refuses changes to those
fields (403), and the profile page shows them read-only. A new address is verified only if the
provider says so; reset links to the old one go.

**The account's own second factor:** by default a provider's sign-in counts as both factors, since
the provider decides how its users sign in
([17 #53](17-decisions.md#53-a-providers-sign-in-counts-as-the-second-factor)): it sets
`second_factor_at`, so `AUTH_REQUIRE_2FA` is met and sudo mode starts. A user can have their own
second factor asked for after it (`PUT /v1/account/oidc/second-factor`), and
`AUTH_OIDC_REQUIRE_LOCAL_2FA=true` does so for everyone: then the callback answers 202 for an
account with a second factor, and only that step sets `second_factor_at`.

**Linking** (the security page's "Sign-in Providers"):

| Endpoint | What it does |
| --- | --- |
| `GET /v1/account/oidc` | `links` (`id`, `provider`, `name`, `email`, `created_at`, `last_used_at`) and `second_factor` (`enabled`, `required`). |
| `POST /v1/account/oidc/:provider/start` | `{ current_password }` → `{ authorization_url, binding }`; with a second factor, it must be confirmed in the last 10 minutes, as for adding a passkey. |
| `POST /v1/account/oidc/:provider/callback` | `{ query, binding }` → the link; only in the session that started it. 409 when the identity is linked to another account, or the account to another identity at that provider. |
| `POST /v1/account/oidc/:linkId/remove` | `{ current_password }`. The account must keep a way to sign in: its password, a passkey or another provider. Removing a passkey checks the same. |
| `PUT /v1/account/oidc/second-factor` | `{ enabled, current_password? }`; turning it off needs the password and a confirmed second factor. |

An account without a password confirms with a recent sign-in instead
([above](#accounts-without-a-password)). The callback page is outside `/auth`, because a link comes
back signed in. The admin's user page lists the account's providers.

## Turning password sign-in off

`AUTH_LOCAL_LOGIN=false` turns off signing in with a password, for every account
([17 #54](17-decisions.md#54-password-sign-in-can-be-turned-off)). Passkeys and
[providers](#sign-in-with-a-provider) sign in as before. With it go:

- `POST /v1/auth/login` (403), sign-ups (`registration` is `closed`, whatever `AUTH_REGISTRATION`
  says), invitations (sending, sending again, opening and accepting one answer 403) and password
  links (reset requests and links, an admin's link or temporary password: 403).
- An admin creates users without a password; they sign in with a provider that links them by email
  (`linkByEmail`).
- A password no longer counts as a way to sign in when a provider is unlinked or a passkey removed.
  Accounts that have one still confirm changes with it.
- `GET /v1/auth/methods` says `local_login: false`: the login page shows only the passkey and
  provider buttons (and "Remember me"), and the admin pages leave out what needs a password.

**The setting is the way back in.** When the provider fails, or no admin can sign in with it, set
`AUTH_LOCAL_LOGIN=true` and restart: accounts with a password sign in again, and the initial admin's
setup link works. There is no other way around it. With password sign-in off from the first start,
the first admin comes from a provider (a role from `roleAttributePath`), or start with it on, set the
admin's password and link a provider, then turn it off.

## Audit log

[`auditLog.ts`](../shared/backend/src/api/utils/auditLog.ts) keeps a security trail in the
`audit_log` table: who did what to which account, from where, and with what outcome
([17 #38](17-decisions.md#38-the-audit-log-is-a-security-trail)). It is not an activity feed;
record security-relevant actions only.

| Action | Recorded |
| --- | --- |
| `auth.login` | success (with `second_factor` when one was used); failure (wrong password, unknown username, wrong second factor); denied (rate limited, second factor can't be checked) |
| `auth.logout` | |
| `session.revoke` | a user signing out one of their sessions, or all others |
| `password.change`, `password.reset_request`, `password.reset` | also a wrong current password, an invalid reset link and a wrong second factor at a reset |
| `api_key.create`, `api_key.delete` | |
| `account.update`, `account.delete` | the user's own profile; a changed username or email from → to |
| `account.signup` | an account created by confirming a sign-up, or by a provider (`details.method: "oidc"`) |
| `two_factor.totp_enable`, `two_factor.totp_disable`, `two_factor.recovery_codes`, `two_factor.confirm` | the user's own second factors; for `two_factor.confirm`, only wrong codes |
| `two_factor.oidc_enable`, `two_factor.oidc_disable` | the user asking for their second factor after a provider's sign-in, or not |
| `oidc_link.create`, `oidc_link.delete` | the user's own links to providers; `details.by_email` when the first sign-in linked by address |
| `passkey.create`, `passkey.delete` | the user's own passkeys; a sign-in with one is `auth.login` with `details.method` |
| `account.email_change_request`, `account.email_change`, `account.email_change_cancel`, `account.email_verify` | a new address asked for, confirmed or cancelled (from → to), and the current one verified |
| `user.create`, `user.update`, `user.disable`, `user.enable`, `user.sign_out`, `user.password_link`, `user.password_set`, `user.two_factor_reset`, `user.delete` | an admin's actions; a changed role, username or email from → to; a role from a provider as `user.update` by `system` |
| `invitation.create`, `invitation.resend`, `invitation.revoke`, `invitation.accept` | |
| `signup.approve`, `signup.reject` | an admin's decision on a sign-up |

An entry has an actor (`user` for a session, `api_key`, `system` for the server itself,
`anonymous`) with the actor's user id and username at the time and the session's or API key's
id, the action, the outcome (`success`, `failure`, `denied`), a target (type, id and a label such
as the username), the client's IP address and user agent, and `details`.

- **Record a change in its transaction:** `AuditLog.record(c, event, tx)` inside the change's
  `DB.transaction`. The entry commits or rolls back with the change, and a failed write undoes it.
- **Record a refused or failed attempt with `AuditLog.recordFailure(c, event)`**, outside any
  transaction. It never throws and records at most 20 per client within 15 minutes; requests
  without a known address share one such limit, so a flood can't fill the table.
- **Never record secrets:** no password, token or request body in `details`, and not the username
  typed into a failed login when no such account exists, since it may be a password typed into the
  wrong field. A wrong password for an existing account names that account as the target.
- Every entry is also logged as one line (`[audit] {…}`) once its transaction has committed
  (`DB.afterCommit`), without IP address and user agent: a copy outside the database.
- **No foreign keys:** an entry keeps its actor's and target's id and username after the account
  is deleted, until retention removes it.
- **Retention:** the nightly housekeeping job deletes entries older than
  `AUDIT_LOG_RETENTION_DAYS` (365) and clears IP address and user agent after
  `AUDIT_LOG_IP_RETENTION_DAYS` (30); `0` keeps them forever. State both in the privacy notice.
- **Reading it:** `GET /v1/admin/audit-log` (admins only) returns `{ items, next_cursor }`, newest
  first; pass `next_cursor` as `before` for the next page. Filters: `action` (an action, or the
  part before the dot), `outcome`, `user_id` (by or about that user), `actor_user_id`,
  `target_type` + `target_id`, `from` / `to`. The page `/dashboard/admin/audit-log` filters by a
  click on an actor or target. No endpoint changes or deletes entries.
- **Your own actions:** add them to `AuditLog.ACTIONS`, and a label in the frontend's
  `utils/auditLog.ts`.

## Security notices

A change to how an account signs in is emailed to it
([17 #57](17-decisions.md#57-changes-to-how-an-account-signs-in-are-emailed)): whoever made it was
signed in, and if that wasn't the owner, this is how they find out (ASVS 4.0.3 2.5.5).

| Change | Notice |
| --- | --- |
| A new password, a first password, a password reset with a link | "Your password was changed" (…set, …reset) |
| An authenticator app set up or removed, new recovery codes | yes |
| A passkey added or removed | with the passkey's name |
| A provider linked (also by email at its first sign-in) or unlinked; its sign-ins no longer asking for the second factor | with the provider's name |
| An API key created | with its description |
| An administrator's temporary password, or removing the second factors | "If you didn't ask an administrator for this, tell one." |
| An administrator's change of the email address | the same, to the old address |

- `EmailService.notifySecurityChange(userID, change, tx)` goes next to the change's
  `AuditLog.record`, in its transaction: it reads the address there and sends after the commit, so
  a change that rolled back sends nothing. Add a feature's own changes to
  `EmailService.SecurityChange`.
- Best-effort: without email nothing is sent, or logged. A new email address the user asks for has
  its own notice, to the old address ([Email addresses](#email-addresses)).

## Frontend session handling

The session token lives in a cookie named `<prefix>_session_token` (e.g. `dla_session_token`),
accessed only through [`useAppCookies()`](../shared/frontend/app/composables/useAppCookies.ts) —
never raw `useCookie("<prefix>_session_token")`. Its defaults (`SESSION_COOKIE_OPTIONS`) are
`path: "/"`, `sameSite: "lax"`, `httpOnly: false` — the client must read the token to hand it to
`updateAPIClient` — and it is `secure` on HTTPS pages (on plain HTTP, e.g. an address in the LAN, the browser would drop a secure cookie, and the token travels in clear text there anyway).

**Login** ([`pages/auth/login.vue`](../templates/nuxt-app/app/pages/auth/login.vue), trimmed):

```ts
// Only follow paths on this site (`/…`, never `//evil.example` or `/\evil.example`).
const redirectUrl = safeRedirectPath(route.query.url, "/dashboard");
const { finish } = useSignIn();

async function onSubmit(payload: FormSubmitEvent<Schema>) {
	const result = await useAPI(
		(api) =>
			api.postAuthLogin({
				body: { username: payload.data.username, password: payload.data.password },
			}),
		true,
	);

	if (!result.success) {
		// 401 → "Invalid Username or Password" toast; anything else → result.message
		return;
	}

	remember.value = payload.data.remember === true;
	if (result.code === 202) {
		// A second factor: `AuthSecondFactorStep` asks for it and emits the session it gives.
		pending.value = result.data.second_factor;
		return;
	}
	await finish(result.data, { remember: remember.value, redirect: redirectUrl });
}
```

[`useSignIn().finish`](../templates/nuxt-app/app/composables/useSignIn.ts) is what every sign-in
ends with (password, passkey, the second step, a provider's callback page):

```ts
updateAPIClient(session.token);
// Wait for the cookie write: with "remember me" it lands on Vue's next flush, and the store
// refresh below reads the cookie to decide whether to fetch.
await useAppCookies().sessionToken.set(session.token, {
	// The session's absolute limit; it also ends after 7 days without use. Without "remember me"
	// the cookie lasts until the browser closes.
	maxAge: options.remember ? 60 * 60 * 24 * 30 : undefined,
});

// Fresh per-user state for the new session.
await useUserInfoStore().refresh();
await useOnboardingStore().clear();

// Then a temporary password or a second factor to set up first, else `options.redirect`.
```

- `useAPI(..., true)` disables the auth redirect, so a wrong password shows a toast instead of
  bouncing to the login page.
- Without "remember me" the cookie is a browser-session cookie; with it, 30 days, the session's
  absolute limit. The session also ends after 7 days without use
  ([Session lifetime](#session-lifetime)); the 401 handling below cleans up the stale cookie.
- `safeRedirectPath(requested, fallback)` (`app/utils/`) parses the target the way a browser does
  and keeps it only if it stays on this site: `//host`, `/\host` and paths with tabs or line breaks
  are refused.

**`useAPI` redirect rules** (client side, unless `disableAuthRedirect`): no cookie → navigate to
`/auth/login?url=<current path>`; any result with `code === 401` → clear the client token and the
cookie, then redirect the same way. The rule is deliberately "any 401", not message matching. See
[05 — API contract](05-api-contract.md#updateapiclient-and-useapi).

**Logout** ([`components/dashboard/UserMenu.vue`](../templates/nuxt-app/app/components/dashboard/UserMenu.vue)):

```ts
async function logout() {
	const result = await useAPI((api) => api.postAuthLogout({}), true);

	// Clear local state regardless of the API result.
	await userInfoStore.clear();
	useAppCookies().sessionToken.set(null);

	// toast: "logged out" (or a warning if the server call failed)

	await navigateTo("/auth/login");
}
```

**Server-ended sessions.** After a successful password change the backend has already invalidated
every session, and after an account deletion the user is gone, so
[`pages/dashboard/settings/security.vue`](../templates/nuxt-app/app/pages/dashboard/settings/security.vue)
drops the local session too:

```ts
/** Drop the local session after the server invalidated it. */
async function endSession(redirectTo: string) {
	await useUserInfoStore().clear();
	useAppCookies().sessionToken.set(null);
	await navigateTo(redirectTo);
}
```

(`endSession("/auth/login")` after a password change, `endSession("/")` after deleting the account.)

The forgot-password and reset-password pages call `postAuthResetPasswordRequest` /
`postAuthResetPassword` with `useAPI(..., true)`; the reset page reads the token from
`?token=…`. The sign-up page posts to `POST /v1/auth/signup` ([Registration](#registration)).

## Route guard (`auth.global.ts`)

[`app/middleware/auth.global.ts`](../shared/frontend/app/middleware/auth.global.ts) is prefix-based.
Tune the constants per project:

```ts
const HOME_ROUTE = "/dashboard";
const PROTECTED_PREFIXES = ["/dashboard"];
const ADMIN_PREFIXES = ["/dashboard/admin"];
const PUBLIC_ROUTES: string[] = [];
const ONBOARDING_ROUTE = "/welcome";
const PASSWORD_CHANGE_ROUTE = "/dashboard/settings/security";
const SECOND_FACTOR_SETUP_ROUTE = "/dashboard/settings/security";
const REQUIRE_ONBOARDING = true;
```

- `/auth/**` is for signed-out users: with a valid session → `HOME_ROUTE`; with an invalid or
  expired cookie → the cookie is cleared and the page is shown.
- `PROTECTED_PREFIXES` and `ONBOARDING_ROUTE` need a valid session (checked by loading
  `useUserInfoStore()`, i.e. `GET /v1/account`); otherwise the cookie is cleared and the user goes
  to `/auth/login?url=<target>`.
- `PUBLIC_ROUTES` are exceptions inside a protected prefix, matched with `SimpleRouteMatcher`
  (`[param]` segments supported).
- **Onboarding gate:** with `REQUIRE_ONBOARDING`, a signed-in user whose `GET /v1/account` says
  `onboarding_completed: false` is sent to `/welcome` before any other protected page; `/welcome`
  marks it complete (finish or skip). The flag is part of the account response so the guard needs
  one request; `useOnboardingStore().update()` updates the user store's copy after saving. Only an
  explicit `false` gates: when the flag is missing (a backend from before it, or a preference row
  that can't be read) the gate is skipped rather than sending every user to `/welcome`. Deploy the
  backend before the frontend when both change.
- **Restricted sessions:** a user whose `GET /v1/account` says `password_change_required` is kept
  on `PASSWORD_CHANGE_ROUTE`, and then one with `second_factor_setup_required` on
  `SECOND_FACTOR_SETUP_ROUTE`, matching what the API still answers
  ([Account states](#account-states-and-user-management),
  [Two-factor authentication](#two-factor-authentication)).
- **Admin gate:** `ADMIN_PREFIXES` additionally need `role === "admin"`, otherwise → `HOME_ROUTE`.
  The UI hides admin navigation for non-admins too, but the backend admin guard is the real check.
- Everything else (landing page, marketing pages) is public. With a session cookie the guard still
  loads the user there, so the layout's header and the page find it loaded instead of both
  requesting it at once. For a login-only app use `PROTECTED_PREFIXES = ["/"]` and
  `HOME_ROUTE = "/"`.

## Checklist

- [ ] Tokens are opaque `<prefix>_<sess|apikey>_<id>:<base>`; `base` stored only as its SHA3-256
  (`digestTokenBase`) in `hashed_token`, compared timing-safe; legacy argon2id rows are rewritten on
  first use.
- [ ] `bearerFormat: "JWT"` is **not** set in the OpenAPI security scheme.
- [ ] `AuthContext` is the `session` / `apiKey` / `unauthenticated` union; read it via
  `AuthHandler.AuthContext.*`.
- [ ] `authMiddlewareV1` resolves the context; bad tokens get 401 except on the public auth paths.
- [ ] Access enforced by router guards (account: session-only; admin: `user_role === "admin"`).
- [ ] Login: authenticated callers 403, rate limit (5 per client + user, 20 per client, no hard
  per-user lock, IPv6 per /64, 5 min, `Retry-After`), dummy-hash verify, session created in a
  transaction.
- [ ] Client IP via `getClientIP(c)` (loopback → `null`); `API_TRUST_PROXY` only behind a proxy
  that appends `X-Forwarded-For` (always for full-stack deployments, and for a backend behind a
  proxy on another address).
- [ ] A wrong `current_password` answers 400, not 401.
- [ ] Sessions end after 7 days without use and 30 days after login (deleted on access and by the
  nightly job); renewal writes at most once an hour; expired API keys rejected.
- [ ] Role changes update the cached `user_role` (`changeUserRoleInAuthContexts`).
- [ ] The last active admin cannot be demoted, disabled or deleted (`AuthUtils.isLastAdmin`,
  409); the admin routes refuse the acting admin's own account.
- [ ] Login re-reads the user in the session's transaction: disabled or an expired temporary
  password → 403 after the right password only.
- [ ] Disabling ends sessions and refuses (keeps) API keys; admins send password links or set
  temporary passwords, never permanent ones; a temporary-password session reaches only the
  password-change routes.
- [ ] A password change ends the other sessions and keeps the current one; users can list and
  end their sessions.
- [ ] API keys: no scopes, token returned once, managed from a session.
- [ ] Password reset: enumeration-safe, rate-limited per email and (invalid tokens) per client,
  64 random bytes, SHA3-256 hash, 1-hour expiry; nothing happens without email; requests replace
  only `reset` links, never `setup` links; consuming one invalidates sessions **and** API keys;
  any password change deletes open links; with a second factor, a link needs it too.
- [ ] Password policy: 15–128 characters, no character-class rules, common passwords refused in
  every handler that sets a password.
- [ ] `AUTH_LOCAL_LOGIN=false` refuses password sign-in, sign-ups, invitations and password links;
  turning it back on is the documented way in.
- [ ] Provider sign-ins: only the browser that started one finishes it (binding), each provider has
  its own callback URL, no provider tokens are stored; accounts link by issuer + `sub`, by email
  only when the provider verified it and the account has no second factor.
- [ ] Security-relevant changes write an audit entry with `AuditLog.record(c, event, tx)` in their
  transaction, refused attempts with `recordFailure`; no secrets or typed usernames in entries.
- [ ] `APIRouteSpec.authenticated` / `unauthenticated` used consistently.
- [ ] Session cookie only via `useAppCookies()`; `maxAge` only with "remember me".
- [ ] `useAPI` redirects on a missing cookie or any `code === 401`; login redirects only to
  paths on this site (`safeRedirectPath`).
- [ ] Logout, password change, and account deletion clear the store and the cookie.
- [ ] Route guard constants (`PROTECTED_PREFIXES`, `ADMIN_PREFIXES`, `PUBLIC_ROUTES`, onboarding)
  tuned per project.
