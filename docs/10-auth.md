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
| `AuthUtils` | `getUserRole(userID)`, `isLastAdmin(userID, tx?)` (the only *active* admin), `isLocalLoginEnabled()` (`AUTH_LOCAL_LOGIN`), `isSecondFactorRequired(role)` (`AUTH_REQUIRE_2FA`), `mustSetUpSecondFactor(session)`, `createRandomTokenID()`, `createBaseToken()`, `getFullToken(prefix, id, base)`, `getTokenParts(fullToken)` (→ `{ prefix, id, base }` or `null`), `digestTokenBase(base)` (SHA3-256 hex), `hashTokenBase(base)` (`@deprecated`, argon2id), `isLegacyTokenHash(hash)`, `verifyHashedTokenBase(base, hash)` |
| `SessionHandler` | `SESSION_TOKEN_PREFIX`, `createSession(userID, tx?, details?)` (→ `{ token, user_id, user_role, created_at, expires_at, password_change_required }`; `details`: `userAgent`, `ip`, `passwordChangeRequired`, `secondFactorAt`), `rotateSession(sessionID, tx?)` (gives the session a new token and returns it, [Session rotation](#session-rotation)), `getSession(tokenParts)`, `isValidSession(session)` (deletes an ended session, renews a valid one), `renewSession(session)`, `getAbsoluteExpiry(session)`, `SESSION_IDLE_TIMEOUT_MS` / `SESSION_ABSOLUTE_TIMEOUT_MS` / `SESSION_RENEW_INTERVAL_MS`, `inValidateSession(tokenID)`, `inValidateAllSessionsForUser(userID)` / `inValidateOtherSessionsForUser(userID, keepSessionID)` (both return the count), `changeUserRoleInSessions(userID, role)` |
| `APIKeyHandler` | `API_KEY_PREFIX`, `createApiKey(userID, description, expiresInDays?)` (copies `user_disabled` like the role), `getApiKey(tokenParts)`, `isValidApiKey(key)` (also refuses a disabled user's key), `deleteApiKey(id)`, `deleteAllApiKeysForUser(userID)`, `changeUserRoleInApiKeys(userID, role)`, `changeUserDisabledInApiKeys(userID, disabled)` |
| `AuthHandler` | `getTokenType(token)`, `getAuthContext(fullToken)`, `isValidAuthContext(ctx)`, `isStillActive(ctx, tx?)` (the session or key still exists and hasn't expired, and a key's user isn't disabled: for writes after slow work, [08](08-database.md#transaction-boundaries)), `invalidateAuthContext(ctx)`, `invalidateAllAuthContextsForUser(userID)` (sessions **and** API keys), `changeUserRoleInAuthContexts(userID, role)` |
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
	// Whole path segments only: `/v1/auth/login` covers `/v1/auth/login/second-factor`, not a later
	// `/v1/auth/login-history`.
	return PUBLIC_AUTH_PATHS.some(
		(publicPath) => path === publicPath || path.startsWith(`${publicPath}/`),
	);
}

/**
 * The answer to a token that doesn't work (any more). Routes give the same one when the session or
 * API key ended while the request waited (`AuthHandler.isStillActive` in their transaction).
 */
export function sessionEnded(c: Context) {
	return APIResponse.unauthorized(c, "Invalid or expired token");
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

		return sessionEnded(c);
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
  paths. They match whole path segments: `/v1/auth/reset-password/request` is included, a route
  added later at `/v1/auth/login-history` isn't.
- A session signed in with a temporary password reaches only `PASSWORD_CHANGE_ROUTES`, and one that
  must set up a second factor only `SECOND_FACTOR_SETUP_ROUTES`; everything else answers 403
  ([Account states](#account-states-and-user-management),
  [Two-factor authentication](#two-factor-authentication)). The public auth paths stay open to
  both.
- Routes use the exported `sessionEnded(c)` too: when the session or API key ended while the request
  waited, they answer with the same 401
  ([08 › Transaction boundaries](08-database.md#transaction-boundaries)).

**Access is enforced by router guards and handlers:**

| Where | Rule | Failure |
| --- | --- | --- |
| `account` router (`router.use("*", …)`) — includes `apikeys/` and `preferences/` | `type === "session"` | 401 `"Your Auth Context is not a session"` |
| `admin` router guard | authenticated **and** `user_role === "admin"` (sessions or API keys) | 401 `"Authentication required"` / 403 `"This endpoint is restricted to administrators"` |
| `GET /auth/session`, `POST /auth/logout` | `type === "session"` (in the handler) | 401 |
| Signing in: `POST /auth/login…`, `/auth/passkey…`, `/auth/oidc/…` | `type === "unauthenticated"` | 403 `"You are already authenticated"` |
| `POST /auth/reset-password`, `…/request`, `…/second-factor/passkey/options` | `type === "unauthenticated"` | 401 `"You are already authenticated"` |
| `POST /auth/signup` | `type === "unauthenticated"` | 403 `"You are already signed in"` |
| `POST /auth/signup/confirm` | `type === "unauthenticated"` | 403 `"You are signed in. Sign out to finish the sign-up."` |
| `POST /auth/invitations/accept` | `type === "unauthenticated"` | 403 `"You are signed in. Sign out to accept the invitation."` |

There are no `requireSession` / `requireAdmin` helpers — write a guard on the router (see
[04 — Authentication middleware](04-backend-hono.md#authentication-middleware)) or check
`AuthHandler.AuthContext.get(c).type` in the handler.

## Login hardening

`POST /v1/auth/login` ([`routes/auth/index.ts`](../templates/backend-service/src/api/versions/v1/routes/auth/index.ts))
takes `{ username, password }` and does four things:

1. **Rejects authenticated callers** with 403.
2. **In-memory rate limiting** in a 5-minute window, keyed by the client (`getClientKey(c)`, see
   below): an IPv4 address as is, an IPv6 address by its **/64**, since one IPv6 host usually
   controls a whole /64:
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

**Bounded input.** Strings that the auth routes turn into rate-limit keys, map keys or hash input
have a maximum length: the login's `username` 256 and `password` 1024 characters (generous, so
passwords from older rules still sign in), email addresses 254 (RFC 5321; `z.email()` alone takes
longer ones), `reset_token` 512, `current_password` 1024, a pending sign-in's `token` 256 and codes
64. Longer input gets the validator's 400 before the handler counts or hashes anything.

### Client address

`getClientIP(c)` ([`api/utils/clientIP.ts`](../shared/backend/src/api/utils/clientIP.ts)) returns
the client's IP or `null`. Per-client limits use `getClientKey(c)`: the same address as a rate-limit
key, an IPv6 one by its /64 (`getClientRateLimitKey(ip)` does that for a bare address), or `null`
when it is unknown. Where the address comes from:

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
carries a value under `nuxt dev`. Full-stack deployments therefore need a reverse proxy and
`API_TRUST_PROXY`: without them every visitor is the one unknown client below
([14](14-deployment.md#full-stack-nuxt-hono-in-server)).

Without an address every visitor is the same unknown client. The per-client limits are skipped,
since they would block everyone: failed logins, wrong codes at the second sign-in step, invalid
links, sign-ups, passkey and provider sign-ins. The login's limit per client + username becomes one
per username, and the first such login logs a warning. What visitors share instead lets them get in
each other's way:

- An account's sign-ins that wait for their second factor share one limit of 5, so someone else who
  knows the password can keep ending the owner's ([State in memory](#state-in-memory)). A passkey
  alone still signs in.
- In the stores in memory they are one group: a flood of passkey or provider sign-ins ends everyone's
  that are in progress, and those people have to start again.
- The audit log counts their failures against one limit ([Audit log](#audit-log)).

Behind a proxy, `API_TRUST_PROXY` avoids all of this. The counters live in process memory;
multi-instance deployments need a shared store.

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
them through the admin routes and deleting one's own account (`POST /v1/account/delete`) answer
409, and a provider's role sync leaves them an admin. The admin routes also refuse every action
on the acting admin's own account, profile edits and sign-out included
([Account states](#account-states-and-user-management)), so there the guard is a fallback. The
seed admin is only created on an empty `users` table, so without the guard recovery means editing
the database. The check is synchronous; call it in the transaction that makes the change.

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
| `GET /v1/account` | Profile fields (`id`, `username`, `display_name`, `email`, `role`, `has_password`, `email_verified_at`, `last_login_at`, `created_at`; an allow-list), `asks_current_password` ([Current password](#current-password)), `pending_email`, `profile_managed_by` and `profile_managed_fields` ([Sign-in with a provider](#sign-in-with-a-provider)), `onboarding_completed`, `password_change_required` and `second_factor_setup_required`. |
| `PUT /v1/account` | Partial profile update of exactly `username`, `display_name` (trimmed, 1–64 characters) and `email` (an allow-list, [08](08-database.md#zod-schemas-from-tables)); only what differs from the account is written. `current_password` only to change the username or email, which can hand over the account ([17 #49](17-decisions.md#49-the-password-protects-what-can-hand-over-the-account)); while the account asks for one, a password sent anyway must be right ([Current password](#current-password)). A new address can be asked for 5 times per account per hour (429 with `Retry-After`); a refused password gives the try back, a 409 for an address in use doesn't. 409 on a taken username or email (any case), and when the username or the address changed meanwhile (`"Your account was changed meanwhile. Try again."`); 403 for a field a linked provider keeps. `role` is not part of the body — only admins change roles. |
| `PUT /v1/account/password` | `{ current_password?, new_password }` → `{ session_token }`. `current_password` while the account asks for one (the two must differ), else a recent sign-in confirms; an account without a password sets its first one this way ([Accounts without a password](#accounts-without-a-password)). Ends the user's **other** sessions; this one stays signed in with a new token ([Session rotation](#session-rotation)). API keys survive, and the message and the notice say to review them. Deletes open reset links, replaces a temporary password and cancels a pending change of email address. 409 when the password changed while the new one was hashed. |
| `POST /v1/account/delete` | `{ current_password? }`: deletes the account ([Deleting your account](#deleting-your-account)). |
| `GET /v1/account/sessions` | The user's sessions, most recently used first: `id`, `current`, `created_at`, `last_used_at` (to the hour), `expires_at`, `user_agent`, `ip` (the network only: an IPv4 /24 or IPv6 /48). |
| `DELETE /v1/account/sessions` | Signs out all other sessions; `data` is `{ revoked }`. |
| `DELETE /v1/account/sessions/:sessionId` | Signs out one session of the user (404 for anyone else's); the current one logs out. |

A wrong `current_password` answers **400** `"Current password is incorrect"`, never 401: `useAPI`
treats every 401 as an expired session, clears the token and redirects to the login page, so a typo
would sign the user out.

## Current password

Changes that can hand over the account ask for the current password, while the account **asks for
one**: it has a password, and password sign-in is on (`asksCurrentPassword(user)`;
`asks_current_password` in `GET /v1/account` tells the frontend). Where none is asked for, a recent
sign-in or second factor confirms instead, a password sent anyway is ignored, and nothing is counted
([Accounts without a password](#accounts-without-a-password)).

The routes go through `refuseUnconfirmed(c, session, user, password, action)` in
[`routes/account/currentPassword.ts`](../templates/backend-service/src/api/versions/v1/routes/account/currentPassword.ts),
and share one limit per account: **5 wrong passwords within 15 minutes**
(`CURRENT_PASSWORD_MAX_FAILURES`, `CURRENT_PASSWORD_WINDOW_MS`;
[17 #62](17-decisions.md#62-wrong-current-passwords-are-limited-per-account)). They are
`PUT /v1/account` (a new username or email), `PUT /v1/account/password`,
`POST /v1/account/delete`, setting up and removing an authenticator app, new recovery codes, adding
and removing a passkey, linking and unlinking a provider, and turning off the second factor after a
provider.

- Whoever guesses holds one of the account's sessions, so the limit is per account, not per
  client. An attempt is counted before the hash is checked (`tryHit`, in one synchronous step with
  the limit) and given back when the password is right, so guesses sent at once can't all get past
  it.
- At the limit: **429** `"Too many wrong passwords. Try again in <n>s"` with `Retry-After`, for any
  password, the right one too. The session stays signed in; a 401 would sign the frontend out.
- The owner gets "Someone is guessing your password" once per window.
- A missing password is 400 `"Enter your current password"`, a wrong one 400 `"Current password is
  incorrect"`. Each wrong one is audited as a `failure` of the route's action with
  `reason: "wrong_current_password"`, each refusal at the limit as `denied` with
  `reason: "rate_limited"`.
- **The second factor comes first.** Routes that also need a recently confirmed second factor
  check it before the password: a session that hasn't confirmed it gets 403
  `"Confirm it's you with your second factor first"` whatever password it sent, and the password is
  neither checked nor counted. Such a session can't use these routes to guess the password or to
  use up the owner's five tries. That covers `POST /v1/account/2fa/totp`, `/2fa/totp/disable`,
  `/2fa/recovery-codes`, `POST /v1/account/passkeys/options`, `/passkeys/:passkeyId/remove`,
  `POST /v1/account/oidc/:provider/start`, `/oidc/:linkId/remove`, turning off
  `PUT /v1/account/oidc/second-factor`, and `POST /v1/account/delete`.

- `currentUser(c, tx?)` in the same file gives the signed-in user's row. When the account was deleted
  while the body arrived, it ends the request with the 401 of an ended session: it throws an
  `HTTPException` with a `res`, which the API's error handler returns as it is.

## Session rotation

A password change and the account's first second factor give the current session a **new token**
([17 #64](17-decisions.md#64-a-password-change-and-the-first-second-factor-rotate-the-session)):
a copy of the old one that someone took stops working with the change.

- `SessionHandler.rotateSession(sessionID, tx)` changes the row's `id` and `hashed_token` in the
  transaction of the change, after the other sessions were ended, and returns the new token. It
  throws when the session is gone, so check `isStillActive` in the same transaction first.
- A table of your own that references `sessions.id` needs `onUpdate: "cascade"` next to its
  `onDelete`, because the `id` changes too: without it the password change fails for every user with
  a row there ([08 › Foreign keys](08-database.md#foreign-keys)).
- It stays the same session: `created_at` (so the [absolute limit](#session-lifetime) doesn't move),
  `expires_at`, `second_factor_at`, the user agent and the network are kept.
- `PUT /v1/account/password` answers `{ session_token }`. `POST /v1/account/2fa/totp/confirm` and
  `POST /v1/account/passkeys` answer `session_token` too: a string when the change made the
  account's first second factor (the recovery codes come with it), else `null`.
- The old token answers 401 at once. The frontend keeps the new one with
  `useSignIn().replaceSessionToken(token)` before its next API call
  ([Frontend session handling](#frontend-session-handling)).
- API keys stay. The success message and the security notice say to review them: "Your other
  sessions were signed out; your API keys keep working, so delete any you don't recognize."
- The audit entries of that request carry the old session id (`auth_context_id`); nothing links it
  to the new one.

## Deleting your account

`POST /v1/account/delete` `{ current_password? }` (session only) deletes the user's own account
([17 #63](17-decisions.md#63-deleting-an-account-and-handing-one-over-need-a-fresh-confirmation)).
It is a POST, like `/passkeys/:passkeyId/remove`, because some clients and proxies drop the body of
a DELETE.

1. With a second factor, it must have been confirmed in the last 10 minutes, else 403
   `"Confirm it's you with your second factor first"`; the password is then neither checked nor
   counted.
2. The [current password](#current-password): 400 when it is missing or wrong, 429 at the account's
   limit. Where none is asked for, send `{}`: it takes a sign-in (or a second factor) in the last 10
   minutes, else 403 `"Sign in again to confirm it's you"`
   ([Accounts without a password](#accounts-without-a-password)).
3. In the transaction: the session must still be active (401 `"Invalid or expired token"`), and the
   account must not be the last active admin (409).

In that transaction it then queues the "Your account was deleted" notice (the address is read
there, the mail goes after the commit), deletes all sessions and API keys, reset links and
preferences, revokes the open invitations and password links the user sent as an admin
([Invitations](#invitations)), audits `account.delete` and deletes the user; its other rows (second factors, provider links,
pending addresses) go with it by cascade.

The security page's "Delete Account" asks for the second factor (`ensure()`), then for "DELETE"
typed in, then for the current password (`useCurrentPassword`, nothing where none is asked for). It
sends `POST /v1/account/delete` through `withConfirmation`, always with a body (`{}` without a
password), then calls `signOut({ callApi: false })` and goes home. Cancelling the password prompt
closes the dialog. When the sign-in is too old, the error toast offers "Sign in again"
([Frontend session handling](#frontend-session-handling)).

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
- Creating a key asks for no password, but with a second factor for one confirmed in the last 10
  minutes ([Two-factor authentication](#two-factor-authentication)).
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
has two unauthenticated endpoints (authenticated callers get 403, since a 401 would sign them out):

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
- Emails `{APP_URL}/auth/reset-password#token=<token>` (fire-and-forget; failures are logged), the
  token in the fragment ([Links with a token](#links-with-a-token)).

**`POST /v1/auth/reset-password`** — body `{ reset_token, new_password }`; `new_password` follows
the [password policy](#password-policy).

- An unknown or expired token → 400 `"Invalid reset token"`. After 10 of those from one client
  (IPv6 by /64) within 15 minutes → 429 with `Retry-After`. Tokens are 64 random bytes, so this
  doesn't stop guessing (nothing needs to); it keeps one client from hammering the endpoint.
  Without a client address the limit is skipped.
- What can refuse a reset comes before the password hash, which is slow on purpose: the token, the
  password policy, the account (not disabled) and its second factor (below). Then, in one
  transaction, the token and the account are checked again, the new `password_hash` is set and a
  temporary password cleared, **all sessions and API keys** of the user are invalidated
  (`AuthHandler.invalidateAllAuthContextsForUser`), all of the user's links are deleted, whatever
  their purpose, and a pending change of email address is cancelled
  ([Email addresses](#email-addresses)).
- **A link that was mailed proves the address.** A `reset` link only ever goes out by mail, so using
  it sets `email_verified_at`. If nobody had confirmed the address before and no admin had entered
  or confirmed it, the reset also unlinks the account's providers (`OIDC.unlinkAll`, audited as
  `oidc_link.delete` with `reason: "unconfirmed_address"`;
  [17 #72](17-decisions.md#72-a-reset-on-an-unconfirmed-address-unlinks-the-providers)): someone may
  have made the account with that address at a provider that doesn't check addresses. The notice
  names the providers and says how to link them again. A `setup` link changes neither, because an
  admin may have passed it on some other way.
- Without a second factor, a link causes at most 5 password hashes within 15 minutes, then 429 with
  `Retry-After`. One hash uses the link up, so more only come from requests sent at once.

**With a second factor** the link alone sets no password
([17 #58](17-decisions.md#58-a-reset-link-needs-the-second-factor-too)); otherwise whoever reads
the account's mail could change the password and sign the owner out everywhere.

- Without `second_factor` the reset answers **202** `{ second_factor: { methods } }` and changes
  nothing.
- Sent again with `second_factor`: `{ method: "totp" | "recovery_code", code }`, or
  `{ method: "passkey", response }` for the options of
  `POST /v1/auth/reset-password/second-factor/passkey/options` `{ reset_token }` (409 without a
  passkey; 30 per minute per link, then 429). A code is checked in the transaction that sets the
  password, so it is used up only with the change; a passkey is checked before the new password is
  hashed, and its use recorded in that transaction. The next sign-in asks for the second factor
  again, with a new code.
- A wrong one answers 401 (`"Invalid code"`, `"The passkey couldn't be verified"`). A typed code
  counts toward the account's limit of wrong codes, which the sign-in and the confirmation of
  sensitive actions share (5 within 15 minutes, then 429,
  [Two-factor authentication](#two-factor-authentication)); it is counted before the new password
  is hashed. A passkey isn't counted there and works past that limit; instead a link takes 10
  passkey attempts within 15 minutes, counted before the passkey is checked, then 429
  `"Too many passkey attempts. Try again in <n>s"`. An account whose second factor can't be checked
  (TOTP without its key, nothing else left) gets 403: an admin resets it.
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
  ([05](05-api-contract.md)). In the template that is reset, change password, finishing a sign-up,
  accepting an invitation, admin create-user and admin set-password; add it to every new route that
  sets a password.
- The list is `shared-models/commonPasswords.ts`: the 3000 most common passwords of 15–128
  characters from SecLists' `xato-net-10-million-passwords-1000000.txt` (MIT License), lower-cased.

## Accounts without a password

Some accounts have no password of their own (`users.has_password` false; `password_hash` is then
of a random one nobody knows): the initial admin and users an admin created, until they use their
link, and accounts that sign in only with a passkey or a provider
([17 #50](17-decisions.md#50-accounts-without-a-password-confirm-with-a-recent-sign-in)).

- Password sign-in refuses them like a wrong password.
- Where the [current password](#current-password) would be asked (a new username or email, second
  factors and passkeys, providers, deleting the account), a recent sign-in stands in: the session
  was created, or proved a second factor, within the last 10 minutes (`refuseUnconfirmed` in
  `routes/account/currentPassword.ts`). Otherwise the answer is 403
  `"Sign in again to confirm it's you"`, and the frontend offers to do that. An account that couldn't
  sign in again (say its password was its only way in, and password sign-in was turned off) gets
  another text, which tells the user to ask an administrator, and no such button: signing out would
  lock them out.
- `PUT /v1/account/password` without `current_password` sets the first password, with a recent
  sign-in; from then on the account has one. The security page offers "Set a Password".
- While password sign-in is off, every account is treated this way, also one that still has a
  password ([Turning password sign-in off](#turning-password-sign-in-off)). The frontend asks for a
  password only while `asks_current_password` is true.

## Account states and user management

The admin user routes ([`routes/admin/users`](../templates/backend-service/src/api/versions/v1/routes/admin/users/index.ts))
cover the account's life ([17 #39](17-decisions.md#39-disabled-accounts-keep-their-api-keys),
[#40](17-decisions.md#40-admins-dont-choose-permanent-passwords)):

| Endpoint | What it does |
| --- | --- |
| `GET /v1/admin/users/list` | A page of users, `{ items, total }`: `limit` (≤ 100), `offset`, `search`, `role`, `status` (`active` / `disabled`), `verified` (`true` / `false`), `sort` (`created_at`, `username`, `last_login_at`), `order`. |
| `GET /v1/admin/users` | **Deprecated:** the same users as a plain array, without the total ([05 › List responses](05-api-contract.md#list-responses)). |
| `POST /v1/admin/users` | Creates a user. Without `password`, the user gets a link to choose one (7 days); with one, it is a temporary password. The address counts as entered by an admin ([Email addresses](#email-addresses)). Creating an admin hands over an account (below). |
| `GET /v1/admin/users/:userId` | The user, with `active_sessions` and `api_keys` counts, `two_factor` and the linked `providers` (with the links' ids). |
| `PUT /v1/admin/users/:userId` | `username`, `display_name`, `email`, `role`. A new address applies at once, unverified and entered by an admin. A new address and the admin role hand over an account (below). Demoting an admin revokes the open invitations and password links they sent ([Invitations](#invitations)). |
| `POST /v1/admin/users/:userId/disable` | `{ reason? }`: see below. |
| `POST /v1/admin/users/:userId/enable` | Undoes it; the API keys work again. |
| `POST /v1/admin/users/:userId/sign-out` | `{ include_api_keys? }`: ends all sessions and cancels a pending change of email address; deletes the API keys too if asked. |
| `POST /v1/admin/users/:userId/password-link` | A link to choose a new password (72 hours), replacing the user's open links. Hands over the account (below). |
| `PUT /v1/admin/users/:userId/password` | `{ password }`: a temporary password. Hands over the account (below). |
| `POST /v1/admin/users/:userId/2fa/reset` | Removes the user's second factors (authenticator app, passkeys) and recovery codes, and ends their sessions; API keys stay. Hands over the account (below). 409 when the user has none, or when a passkey is their last way to sign in. |
| `POST /v1/admin/users/:userId/email/confirm` | `{ email }`: the address is the user's, as if an admin had entered it, so a provider may link by it ([Sign-in with a provider](#sign-in-with-a-provider)). Hands over the account (below). 409 when the account has another address by now, or a confirmed one. |
| `DELETE /v1/admin/users/:userId/oidc/:linkId` | Unlinks a provider, ends the user's sessions and cancels a pending change of email address; API keys stay. Hands over the account (below). 409 when it is their last way to sign in. |
| `DELETE /v1/admin/users/:userId` | Deletes the user and their data, and revokes the open invitations and password links they sent. |

- **Not on the acting admin's own account:** every change answers 409 there, profile edits and
  sign-out included ([17 #39](17-decisions.md#39-disabled-accounts-keep-their-api-keys)). The admin
  route takes no password and applies a new address at once, so it would hand over the account;
  admins use their own settings, which ask for the password.
- **Handing over an account** takes more than the admin role
  ([17 #63](17-decisions.md#63-deleting-an-account-and-handing-one-over-need-a-fresh-confirmation),
  [#69](17-decisions.md#69-making-an-admin-and-changing-an-address-need-a-fresh-confirmation-too)).
  Whoever does one of these can end up in control of an account:
  - a password link (it comes back to the admin without email), a temporary password, a two-factor
    reset;
  - a new address for another account, which then receives its reset links;
  - confirming an account's address or unlinking its provider: whoever has that address at a
    provider with `linkByEmail` can then sign in to it
    ([#74](17-decisions.md#74-admins-confirm-an-address-and-unlink-a-provider));
  - making an admin: creating, promoting or inviting one, also by sending the invitation again.

  They need a signed-in session (an API key gets 403 `"Use a signed-in session for this"`) and, when
  the acting admin has a second factor, one confirmed in the last 10 minutes (403
  `"Confirm it's you with your second factor first"`; `ActingAdmin.refuseUnconfirmed` in
  `routes/admin/actingAdmin.ts`). An API key can still create and invite normal users and change the
  other fields.
- **A two-factor reset leaves a way to sign in:** it answers 409 when it would remove the passkeys
  of an account that has no other way in. Other ways are a password (while password sign-in is on),
  a link to a configured provider, and a provider that links the account by its address
  (`linkByEmail`, for an address that is verified or entered by an admin). Set a temporary password
  first, then reset; a password link doesn't help, because it asks for the lost second factor. With
  password sign-in off, such an account first needs a provider that links it by email, or password
  sign-in turned on again.
- **So does unlinking a provider.** Another way to sign in is a password, a passkey, another
  configured provider, or one that links the account by its confirmed address, which none does for
  an account with a second factor. A link to a provider that is no longer configured can always go.
- **The acting admin and the user are checked again:** every admin write starts its transaction with
  `ActingAdmin.refuseRevoked(c, tx)`. It answers 401 when the admin's session or API key ended (or
  the key's user was disabled) while the request waited, and 403 when the role copied onto it is no
  longer `admin`. A user deleted meanwhile is 404 `"User not found"`.
- Every change is recorded in the [audit log](#audit-log).

The admin pages ask for the acting admin's second factor before a password link, a temporary password
and a two-factor reset (`useSecondFactorConfirmation().ensure()`, before the dialog opens or the link
is requested) and send them through `withConfirmation`. Creating and editing a user and inviting
someone need it only sometimes, so those forms go through `withConfirmation` alone: the prompt opens
over the form when the API asks for it, and cancelling it leaves the form with what was typed. The
reset dialog says what it removes and shows its 409, and so does the one that unlinks a provider
(`DashboardAdminUserProviders` on the user's page). "Confirm email address" is offered while the app
has a provider and nobody has confirmed the address. Both ask for the second factor first. On their
own account an admin is offered only
"View details" (in the list) and "Account settings". The demote hint and the disable dialog say that
the admin's open invitations are revoked. The create form checks and sends the temporary password
only while "Set a temporary password" is chosen.

**Disabled accounts** can't sign in: login says so with a 403, but only after the right password.
Disabling ends the account's sessions in the same transaction, deletes its open password links,
cancels a pending change of email address, revokes the open invitations and password links it sent,
and marks its API keys `user_disabled`: they are kept but refused until the account is enabled again, so a temporary
suspension doesn't break the user's integrations for good. A disabled account gets no reset link.
`disabled_reason` and `disabled_by` are for admins; the user never sees the reason.

**Admins don't choose permanent passwords.** The default is a link: `password-link` (and creating
a user without a password) emails it, or returns it once (`{ email_sent, link, expires_at }`)
when it can't be emailed, for the admin to pass on. The routes that hand back a link wait at most 8
seconds for the mail server (`EmailService.sentInTime`): Bun closes a connection that waits for 10,
and the link would be lost. The mail may still arrive later, with the same link. The link is a reset link with purpose
`setup`, so the user's own reset requests don't replace it, and the current password keeps
working until it is used. It ends when the admin who made it loses the role
(`password_resets.issued_by`; [Invitations](#invitations)). A **temporary password** (`PUT …/password`, or `password` on create)
ends the user's sessions, deletes their API keys and open links, and cancels a pending change of
email address. It stops working after 72 hours (`temporary_password_expires_at`). A session signed
in with it carries `password_change_required`: until the password is changed, only
`GET /v1/account`, `PUT /v1/account/password`, `GET /v1/auth/session` and `POST /v1/auth/logout`
answer; every other route answers 403 `"Change your temporary password first"`. Changing it lifts
that for the same session, and the frontend's route guard keeps the user on the security page until
then.

## Invitations

Admins invite people to create an account
([17 #43](17-decisions.md#43-invitations-are-on-by-default)). An invitation is bound to an email
address and a role; accepting it creates the account with that address and signs in. The address is
verified if the mail server took the mail with that link (`invitations.emailed_at`); a link the
admin passed on by hand doesn't prove it, so the address then counts as entered by an admin
([Email addresses](#email-addresses)).

| Endpoint | What it does |
| --- | --- |
| `GET /v1/admin/invitations` | `{ items, total }` with each invitation's `status` (`pending`, `accepted`, `expired`); `status`, `limit`, `offset`. |
| `POST /v1/admin/invitations` | `{ email, role?, valid_for_days? }` (1–30, default 7). Emails the link, or returns it once in `delivery` when it can't be emailed. |
| `POST /v1/admin/invitations/:invitationId/resend` | A new link (the old one stops working), valid for as long as first chosen; works for expired invitations, not for an address that has an account by now (409; 404 when the invitation is gone). The admin who sends it again becomes its inviter (`invited_by`): the mail names them. |
| `DELETE /v1/admin/invitations/:invitationId` | Revokes an invitation that isn't accepted. |
| `POST /v1/auth/invitations/inspect` | `{ token }` → the invitation's address, role, expiry and the inviting admin's display name. |
| `POST /v1/auth/invitations/accept` | `{ token, username, display_name, password }` → the login response. |

- One open invitation per address (a partial unique index on `lower(email)`), and none for an
  address that has an account (409 for both). An expired invitation is replaced by a new one.
- **The inviter must still be able to invite**
  ([17 #65](17-decisions.md#65-invitations-need-an-inviter-who-can-still-invite)). Demoting,
  disabling or deleting an admin revokes the invitations they sent that aren't accepted, expired
  ones included; so do the admin deleting their own account and a provider's role sync taking the
  role. Each is audited as `invitation.revoke` with
  `details.reason` `inviter_demoted`, `inviter_disabled` or `inviter_deleted` (by `system` for a
  provider). Inspecting and accepting check too that `invited_by` exists, is an admin and isn't
  disabled (`Invitations.inviterCanInvite`), which covers changes made some other way: 409
  `"The administrator who sent this invitation can no longer invite. Ask an administrator for a new
  one."` Accepting checks it before hashing the password and again in its transaction, audited as
  `invitation.accept` denied with `inviter_not_admin`.
- **So must the admin behind a password link.** The same changes delete the links to choose a
  password that the admin made, for a new account too: without email they come back to the admin, who
  could use one after losing the role. Each is audited as `user.password_link_revoke`
  (`issuer_demoted`, `issuer_disabled`, `issuer_deleted`); another admin sends a new one.
  `AdminGrants.revoke(c, adminID, reason, tx)` does both: call it wherever your own code takes the
  admin role from someone.
- **Inviting an admin**, also by sending the invitation again, hands over an account: it needs a
  signed-in session and a recently confirmed second factor
  ([Account states](#account-states-and-user-management)).
- The token is 32 random bytes; the row keeps its SHA3-256. The public endpoints take it in a POST
  body, so it stays out of request logs, and they are public auth paths, so a stale session cookie
  doesn't get in the way.
- Accepting checks the token, the inviter, the password policy, the username and the address
  **before** it hashes the password, and the invitation, username and address again in the
  transaction that creates the account. A taken username and an address that has an account answer
  409 separately: `"Username already in use"`, `"An account with this email already exists"`.
- 429 after 10 unknown or expired tokens from one client within 15 minutes, and after 5 password
  hashes for one invitation within 15 minutes.
- Accepting is refused while signed in (403). The page `/invitation#token=…` says so and offers to
  sign out, instead of sending the visitor away. It shares its form with the sign-up page
  (`<AuthNewAccountForm>`) and finishes like any sign-in
  (`useSignIn().finish(session, { newAccount: true })`), so a second factor the account must set up
  comes first. It shows the inspect's errors itself: "Ask the person who invited you to send it
  again" only for a 400 (unknown, used or expired) or a link without a token; a 409, 403 or 429
  shows the API's message alone.
- Housekeeping deletes invitations 30 days after they expired and clears the address of accepted
  ones 30 days after acceptance.
- Every step is recorded in the audit log (`invitation.create`, `.resend`, `.revoke`, `.accept`).

## Registration

`AUTH_REGISTRATION` says who creates accounts
([17 #44](17-decisions.md#44-registration-is-closed-by-default)):

| Mode | Accounts come from |
| --- | --- |
| `closed` (default) | Admins: [invitations](#invitations), or creating the user. |
| `approval` | Sign-ups: the address gets a link, whoever opens it chooses the username and password, then an admin approves or rejects. |
| `open` | Sign-ups, without the admin: finishing one creates the account and signs in. |

Both sign-up modes need email, so without it (no `SMTP_HOST`) the mode in effect is `closed`,
whatever is configured, and the server warns at startup. The same without
[password sign-in](#turning-password-sign-in-off).
`AUTH_REGISTRATION_EMAIL_DOMAINS` limits sign-ups to those domains, and
`AUTH_REGISTRATION_ALTCHA` adds a bot check (below). Invitations work in every mode.

| Endpoint | What it does |
| --- | --- |
| `GET /v1/auth/methods` | What the login and sign-up pages offer: `local_login`, `registration` (the mode in effect), `email`, `altcha`, `passkeys`, `providers` (`{ id, name }`, [Sign-in with a provider](#sign-in-with-a-provider)). |
| `POST /v1/auth/signup` | `{ email, altcha? }` → 200 `"Check your inbox to finish your sign-up"`, whatever mail the address gets. 400 for an address of another domain and for a failed bot check. |
| `GET /v1/auth/signup/altcha` | A bot-check challenge, while the check is on (else 404); 30 per client per minute. |
| `POST /v1/auth/signup/inspect` | `{ token }` → `{ email, needs_approval, expires_at }`: what a sign-up link is for. It changes nothing. |
| `POST /v1/auth/signup/confirm` | `{ token, username, display_name, password }` → `{ awaiting_approval, session }`: with `open`, the new account's login response; with `approval`, `awaiting_approval: true` and no session. |
| `GET /v1/admin/signups` | `{ items, total }`: the sign-ups waiting for an admin, newest first; `limit`, `offset`. |
| `POST /v1/admin/signups/:signupId/approve` | Creates the account (its address counts as verified) and tells the person by email. 409 when an account has the username or the address by now, 404 when the sign-up is gone, 403 while password sign-in is off: the account couldn't sign in. |
| `POST /v1/admin/signups/:signupId/reject` | Deletes the sign-up and tells the person by email; 404 when it is gone. |

- **The mail comes first**
  ([17 #71](17-decisions.md#71-sign-ups-choose-the-password-after-the-mail)). Signing up asks only
  for the address; whoever reads its mail chooses the username and the password behind the link. So
  a stranger who signs up with someone's address can neither take it nor keep its owner from signing
  up.
- **A sign-up isn't an account.** A link waits in `signup_links` for 24 hours, with the token's hash
  and the address only. With `approval`, the finished sign-up waits in `signups` for 30 days, with
  the password's hash. Housekeeping deletes both once they expire. An address nobody confirmed never
  becomes a user that gets reset links or needs cleaning up.
- **Every mailed link works until it expires.** Signing up again sends another one next to the
  earlier ones, and using one deletes all links of the address. A sign-up that waits for approval is
  never replaced: its address gets no further mail (a link still open answers 409), and its username
  counts as taken for other sign-ups. It goes when its address gets an account another way: created by
  an admin or a provider, or by accepting an invitation (`Registration.dropSignup`).
- **The answer doesn't say whether the address has an account**, and neither does the time it takes:
  the server looks the address up after it has answered. One with an account gets a mail that names
  its username and points to the login. Usernames aren't secret: a taken one gets 409 when finishing.
- **Finishing** checks the link, the password policy and the username before it hashes the password,
  and the link and the username again in the transaction. While registration is closed, a link sent
  before answers 403 `"Registration is closed"`.
- **Limits:** 10 sign-ups per client (IPv6 by /64) per hour; 10 unknown or expired links per client
  per 15 minutes; 5 password hashes per link per 15 minutes. Each answers 429 with `Retry-After`.
  And one mail per address per 15 minutes, whatever it says and whoever asks: sooner, the answer is
  the same and no mail goes out. Addresses are at most 254 characters. The password follows the
  [password policy](#password-policy).
- **Bot check (optional):** with `AUTH_REGISTRATION_ALTCHA=true`, a sign-up needs an answer to an
  [ALTCHA](https://altcha.org) challenge, a proof of work: the browser spends a few seconds on it
  while the form is filled in, and the server checks it with two HMACs. It is self-hosted, so no
  third party sees the visitor, and it sets no cookies. Challenges expire after 10 minutes; each
  answer works once. The secrets that sign them are random per process, so a restart only spoils
  challenges in progress. A script gets no mail sent without doing the work; `Altcha.difficulty`
  sets how much it is (as set, 7–10 seconds in Firefox on a desktop computer). The frontend's
  `FormAltcha` loads the widget in the browser only; it needs HTTPS (or localhost). A submit while
  the work still runs waits for it, which needs `novalidate` on the form.
- **Signed in:** signing up and finishing answer 403; the page `/confirm/signup#token=…` asks a
  signed-in visitor to sign out first, like the invitation page.
- **The pages:** `/auth/signup` asks for the address, then says that a link is on its way if the
  address can sign up; "ask again" brings the form back, filled in. `/confirm/signup` inspects the
  link and shows the invitation page's form, with "Send for approval" or "Create account" on its
  button. With `open` it finishes like any sign-in
  (`useSignIn().finish(session, { newAccount: true })`). For an unknown or expired link it offers to
  sign up again.
- **The frontend asks `GET /v1/auth/methods`:** the login page links to the sign-up page only while
  registration isn't `closed`, and without email it says to ask an administrator instead of
  linking to the reset page. The admin menu shows Sign-ups only while registration isn't `closed`;
  the page stays reachable for sign-ups left from before.

## Email addresses

An address is **verified** (`email_verified_at`) once its owner showed they receive its mail: by
finishing a sign-up, accepting an invitation that was mailed, using a reset link or confirming a
verification link ([17 #45](17-decisions.md#45-a-new-email-address-waits-for-its-link)). It is **entered by an admin**
(`users.email_set_by_admin`) when an admin typed it, creating the account, changing its address or
passing on an invitation's link by hand, or confirmed the one the account has; the flag goes once the user changes the address themselves (confirmed, or at once while email is
off) or a provider sets it. Together with `email_verified_at` it decides whether a provider may
link the account by its address ([Sign-in with a provider](#sign-in-with-a-provider)).

- **A change waits for its link.** With email on, `PUT /v1/account` (which asks for the
  [current password](#current-password)) keeps the old address and sends a link to the new one
  (`/confirm/email#token=…`), valid for 24 hours; `GET /v1/account` shows it as `pending_email`, and
  the old address gets a notice.
  Confirming it (`POST /v1/auth/email/confirm`, `{ token }`, public) sets the address, verified, and
  deletes the account's open password links, which went to the old address. A new request replaces
  the pending one; an account may ask for a new address 5 times per hour (429 with `Retry-After`).
  Without email the change applies at once, unverified.
- **Cancelling it:** `DELETE /v1/account/email/pending`. A password change or reset, and an admin's
  disable, sign-out or temporary password, cancel it too: whoever asked for it may have used a
  stolen password, and must not get the account once the owner has reacted.
- **Verifying the current address:** `POST /v1/account/email/verify` sends it a link (one per
  15 minutes), e.g. for an account an admin created.
- **An admin's change** (`PUT /v1/admin/users/:userId`) applies at once, unverified and entered by
  an admin, deletes the user's open password and address links and tells the old address
  ([Security notices](#security-notices)).
- Confirming answers 409 when another account took the address meanwhile, and 429 after 10 unknown
  or expired links from one client within 15 minutes.

## Links with a token

Emailed links carry their token in the URL fragment
([17 #66](17-decisions.md#66-email-links-carry-their-token-in-the-fragment)):
`{APP_URL}/auth/reset-password#token=…` (reset and setup links, the initial admin's too),
`/invitation#token=…`, `/confirm/signup#token=…` and `/confirm/email#token=…`. Browsers never send
a fragment to a server, so the token stays out of the access logs of the proxy and of the server
that renders the page, and out of `Referer` headers.

- The pages read it in the browser once they are mounted, with `useLinkToken()`; the pure part is
  `readLinkToken(location.hash, route.query)` in `app/utils/linkToken.ts`, tested in
  `tests/link-token.test.ts`. A `?token=…`, as older backends send it, works too: the fragment
  wins, and an empty or repeated `?token=` counts as none.
- Then the token is removed from the address with `router.replace`, which keeps the other query
  parameters, so it isn't kept in the history or shared with the address. Not
  `history.replaceState` alone: vue-router writes the address it knows back into the history entry
  at its next navigation.
- Another link opened in the same tab changes only the fragment, which loads nothing by itself:
  `useLinkToken()` listens for `hashchange` and reloads the page when the new fragment has a token.
- Until the token is read, the server and the first render in the browser show a neutral loading
  state ("Opening your link…", "Checking your link…", "Checking your invitation…"): no "invalid
  link" flash, and no hydration mismatch.
- **Opening a link uses nothing up**, so a mail scanner that opens links can't either:
  `/confirm/email` confirms on a click, the reset, the sign-up and the invitation use the token when
  their form is sent, and the inspect routes behind the last two only read. The token goes to the
  API only in POST bodies.
- Every login link (`?url=`) leaves the fragment out: the header's, the route guard's, `useAPI`'s and
  "Sign in again" all come from `loginPathFor`.
- A redirect from the server carries the fragment over to its target, as browsers do when the
  redirect names none, so a signed-in visitor sent away from `/auth/reset-password#token=…` arrives
  with the token in the address. The route guard therefore removes a leftover `#token=…` on protected
  pages and on `HOME_ROUTE`.
- The frontend has to read the fragment before the backend sends such links: deploy it first, or both
  together ([14 › Nuxt apps](14-deployment.md#nuxt-apps)).

## Two-factor authentication

A second factor makes the password alone not enough to sign in
([17 #46](17-decisions.md#46-two-factor-authentication-is-optional-and-can-be-required)). The
template has an authenticator app (TOTP, [`twoFactor.ts`](../templates/backend-service/src/api/utils/twoFactor.ts)),
[passkeys](#passkeys) and one-time recovery codes.

**Signing in** takes two steps for an account with a second factor:

1. `POST /v1/auth/login` with the right password answers **202** instead of a session:
   `{ second_factor: { token, methods, expires_at } }`. The 200 response is the same as without
   2FA, so a client that doesn't know it keeps working for accounts without a second factor.
2. `POST /v1/auth/login/second-factor` with `{ token, method, code }` (`totp` or `recovery_code`)
   answers like a login: the session, with `second_factor_at` set. With a passkey:
   `POST /v1/auth/login/second-factor/passkey/options` `{ token }` (30 per minute per sign-in),
   then `POST /v1/auth/login/second-factor/passkey` `{ token, response }`.

- The sign-in waits 5 minutes and takes 5 wrong second factors, passkeys included, then starts
  over. It lives in memory, so a restart asks for the password again. A password changed in between
  ends it too.
- Each client keeps at most 5 sign-ins waiting per account
  (`TwoFactor.SIGN_IN_MAX_PENDING_PER_CLIENT`). One more ends that client's oldest, so someone else
  who knows the password can't end the owner's ([State in memory](#state-in-memory)).
- The second step checks the account again (disabled, temporary password expired) and is audited
  as `auth.login` with `details.second_factor`.

**Wrong codes** share one count per account
([17 #61](17-decisions.md#61-wrong-codes-share-one-count-per-account-passkeys-dont-count)):

- Wrong typed codes (authenticator app or recovery code) are counted per account: 5 within 15
  minutes (`TwoFactor.MAX_CODE_FAILURES`, `CODE_FAILURE_WINDOW_MS`). The sign-in's second step, a
  password reset with a typed second factor and `POST /v1/account/2fa/confirm` share the count.
- `TwoFactor.tryCodeAttempt(userID, client?)` counts a code before it is checked, in one synchronous
  step with the limit and before any await, so codes sent at once can't get past it. Settle the
  attempt once the code is checked: `fail()` keeps a wrong one, `release()` takes back one that was
  right or never checked.
- Past the limit: **429** `"Too many wrong codes. Try again in <n>s"` with `Retry-After`
  (`TwoFactor.codeRetryAfterSeconds`). A wrong code itself answers 401 `"Invalid code"` at the
  sign-in and the reset, and 400 at the confirmation (a 401 would sign the frontend out).
- When the account reaches its limit, the owner gets one email per window: "Someone is guessing
  your second factor". Whoever got that far has the password, a reset link or one of the account's
  sessions.
- Passkeys aren't counted and still work past the limit: they can't be guessed, so someone who has
  the password can't lock the owner out of signing in with one.
- The sign-in step also counts wrong codes per client: 10 within 15 minutes
  (`MAX_CODE_FAILURES_PER_CLIENT`).

**The authenticator app:**

| Endpoint | What it does |
| --- | --- |
| `GET /v1/account/2fa` | `enabled`, `required` (`AUTH_REQUIRE_2FA`), `totp: { available, enabled }`, `passkeys` (how many), `recovery_codes_left`, `confirmed_until`. |
| `POST /v1/account/2fa/totp` | `{ current_password? }` → `{ secret, uri }`: a new secret, to type in or scan as a QR code. A setup not finished before is replaced. |
| `POST /v1/account/2fa/totp/confirm` | `{ code }` → `{ recovery_codes, session_token }`. Turns TOTP on with a code from the app. As the account's first second factor it creates the recovery codes, signs out the other sessions and gives this one a new token ([Session rotation](#session-rotation)); otherwise both are `null`. 409 when no setup was started, or it is older than 15 minutes (`TOTP_SETUP_TTL_MS`, from `created_at`): that setup is deleted and starts over with a new secret. Wrong codes here have a limit of their own, 10 per account within 15 minutes, and don't count toward the account's: they are typos of whoever holds the new secret. |
| `POST /v1/account/2fa/totp/disable` | `{ current_password? }`: turns it off, or cancels a setup. Without a second factor left, the recovery codes go too. |
| `POST /v1/account/2fa/recovery-codes` | `{ current_password? }` → `{ recovery_codes }`: new ones replace the old. |
| `POST /v1/account/2fa/confirm` | `{ method, code }` → `{ confirmed_until }`: proves the second factor again ("sudo mode", below). |
| `POST /v1/account/2fa/confirm/passkey/options`, `POST /v1/account/2fa/confirm/passkey` | The same with a passkey (options: 30 per minute per session). |

- `current_password` is needed while the account asks for one ([Current password](#current-password));
  otherwise send `{}`.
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
accounts that have one: changing second factors and passkeys, linking and unlinking providers
(these with the current password as well, checked after the second factor:
[Current password](#current-password)), creating an API key (it signs in without a second factor),
deleting the account, and what lets an admin hand over an account: a password link, a temporary
password, a two-factor reset, another account's email address, and making or inviting an admin
([Account states](#account-states-and-user-management)). Otherwise they answer 403
`"Confirm it's you with your second factor first"` (`TwoFactor.CONFIRMATION_REQUIRED_MESSAGE`). A
sign-in with a second factor counts; later, `POST /v1/account/2fa/confirm`. Check
`TwoFactor.isConfirmed(session)` in every new route of that kind, before the password.

These routes check `AuthHandler.isStillActive(session, tx)` first in their transaction: a session
that ended while the request waited (a password hash, a WebAuthn check, a body that arrived slowly)
gets 401 `"Invalid or expired token"` (`sessionEnded(c)`), and nothing is written
([08 › Transaction boundaries](08-database.md#transaction-boundaries)).

In the frontend, `useSecondFactorConfirmation()` returns `ensure()` and `withConfirmation(request)`:

- `ensure()` asks beforehand: it compares `confirmed_until` from `GET /v1/account/2fa` with the
  browser's clock, a minute early, and opens `DashboardSecondFactorModal` when needed.
- That clock may run behind the server's, so sensitive actions run through `withConfirmation`: on
  the 403 above it asks for the second factor and runs the action once more, never more often. A
  cancelled prompt leaves the refusal to show. The pure parts, `asksForSecondFactor(answer)` and
  `retryAfterConfirmation(request, confirm)`, are in `app/utils/secondFactorConfirmation.ts`
  (tested in `tests/second-factor-confirmation.test.ts`), with `asksForSignIn(answer)` for the 403
  that wants a new sign-in ([Accounts without a password](#accounts-without-a-password)). They
  recognise the two by their messages, so the frontend's copies must stay the same as the backend's;
  this guide's `tests/messages.test.ts` compares them.
- The template sends 2FA, passkey and provider changes, API-key creation, account deletion and the
  admin pages' hand-over actions through `withConfirmation`. Where the second factor is always
  needed and a dialog opens first, `ensure()` comes before the dialog: account deletion, a password
  link, a temporary password, a two-factor reset.
- `useCurrentPassword().ask(title, change)` asks for the second factor first, then the password
  (nothing while `asks_current_password` is false), in the order the API checks them. It resolves to
  whether the change was done.
- Both composables open each prompt with `overlay.create(Component, { destroyOnClose: true })`, so
  it is removed once closed, and only one at a time: a second click while the first is still being
  asked does nothing (`utils/oneAtATime.ts`). When the calling component goes away, an open prompt
  closes and no new one opens. Call both in `setup`.
- After the code limit (429), `AuthSecondFactorStep`, `DashboardSecondFactorModal` and the reset
  page add "Your passkey still works." when the account has a passkey (the sign-in step and the
  reset page: one this browser can use). The sign-in step starts over on a 400, for a code or a
  passkey: the sign-in expired or used up its attempts, or the password was changed or the provider
  unlinked meanwhile. The modal shows errors when it offers only a passkey.
- `DashboardSettingsTwoFactorCard` keeps a returned `session_token`, and emits `changed` only once
  the recovery-codes dialog is closed, so a required setup moves on to the dashboard after the
  codes are put away. Only "I saved them" closes that dialog: the codes are shown once. Copying them
  reports a missing clipboard (pages on plain HTTP have none) and points to Download; the download's
  object URL is revoked a minute later. The setup's 409 (expired or not started) closes the setup
  dialog with a toast.

**`AUTH_REQUIRE_2FA`** (`none`, `admins` or `all`) makes a second factor mandatory. A session of
such an account that hasn't proved one (`second_factor_at` null, e.g. signed in before the account
had one) reaches only `SECOND_FACTOR_SETUP_ROUTES` until one is set up; `GET /v1/account` says so
(`second_factor_setup_required`), and the frontend's route guard keeps the user on the security
page. Such an account can't remove its last second factor.

**A reset link** sets a new password only with the second factor too
([Password reset](#password-reset)).

**Lost second factor:** a recovery code signs in, or an admin removes the account's second factors
(authenticator app, passkeys, recovery codes) with `POST /v1/admin/users/:userId/2fa/reset`, which
also ends its sessions; its API keys stay. The admin needs a signed-in session and, with a second
factor of their own, a recent confirmation. The reset is refused while a passkey is the account's
last way to sign in: set a temporary password first
([Account states](#account-states-and-user-management)). Make sure it is really the account's owner
who asks.

## Passkeys

A passkey signs in on its own, without a username or password, and it is a second factor after a
password ([17 #48](17-decisions.md#48-passkeys-sign-in-on-their-own-and-are-a-second-factor)):
the authenticator only answers after the device's PIN or biometrics (user verification), which
the server requires. [`passkeys.ts`](../templates/backend-service/src/api/utils/passkeys.ts) wraps
`@simplewebauthn/server`; the frontend's `usePasskeys()` wraps `@simplewebauthn/browser`.

| Endpoint | What it does |
| --- | --- |
| `POST /v1/auth/passkey/options`, `POST /v1/auth/passkey` | Sign in: options any passkey of the app can answer, then `{ response }` → the login response. 30 option requests per client per minute; 10 failures per client within 15 minutes, counted before the passkey is checked and taken back unless it didn't verify. An answer to options that expired or were used is 400 `"This sign-in has expired. Try again."`: no failed sign-in, so it is neither counted nor audited. |
| `GET /v1/account/passkeys` | The account's passkeys: `id`, `name`, `created_at`, `last_used_at`, `backed_up` (synced). |
| `POST /v1/account/passkeys/options` | `{ current_password? }` → options for `navigator.credentials.create()`. |
| `POST /v1/account/passkeys` | `{ response, name? }` → `{ passkey, recovery_codes, session_token }`. As the first second factor it creates recovery codes, signs out the other sessions and gives this one a new token, like the authenticator app ([Session rotation](#session-rotation)); otherwise both are `null`. |
| `PATCH /v1/account/passkeys/:passkeyId` | `{ name }`. |
| `POST /v1/account/passkeys/:passkeyId/remove` | `{ current_password? }`. 409 when the account must use a second factor and this is its last one, or when the passkey is its only way to sign in (no password while password sign-in is on, no other passkey, no link to a configured provider). |

- **The relying party** is `AUTH_PASSKEY_RP_ID`, or `APP_URL`'s host; the origin is `APP_URL`'s.
  Passkeys work only there, so a phishing site gets nothing. Set the ID once: changing it makes
  every passkey stop working. A parent domain (`example.com`) shares passkeys between subdomains.
- **Challenges** live in memory for 5 minutes and work once ([State in memory](#state-in-memory)).
  Each is bound to what it was made for: a sign-in, a pending sign-in's second step, a session
  adding a passkey or confirming its second factor, a reset link. An answer made for one doesn't
  count for another. Each session, pending sign-in and reset link keeps at most 5 open challenges;
  signing in without a username has no such limit, only the 30 option requests per minute.
- A binding (`Passkeys.Binding`) holds hashes: pass `TwoFactor.hashSignInToken(token)` and the reset
  token as it is stored, never the tokens themselves.
- Passkeys are discoverable (`residentKey: "required"`), carry a random handle per account
  (`users.webauthn_user_id`), so an authenticator keeps one passkey per account, and are stored
  without attestation (`attestationType: "none"`): the server checks the signature, not the maker.
  A counter that goes backwards is refused; synced passkeys don't count, which is fine.
- Adding and removing follow the [two-factor](#two-factor-authentication) rules: an existing
  second factor confirmed in the last 10 minutes, checked first, and the current password, or a
  recent sign-in where none is asked for.
- A sign-in with a passkey counts as the second factor (`second_factor_at`), so `AUTH_REQUIRE_2FA`
  is met. It skips a temporary password, which only applies to password sign-ins.
- **The login page** shows "Sign in with a passkey" and offers passkeys in the username field's
  autofill (`autocomplete="username webauthn"`). The options behind the autofill expire after 5
  minutes, but the browser offers passkeys for as long as the page is open: `signInByAutofill()` asks
  for new ones every 4 minutes. WebAuthn needs HTTPS, or `localhost`.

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
| `issuer` (`ISSUER`) | — | The provider's issuer, or the URL of its `.well-known/openid-configuration`. `https://`, or `http://` for localhost only. Compared as a URL: `https://sso.example.com/` is `https://sso.example.com`. Two providers with the same issuer (compared that way) are a bad setting. The provider may report another issuer than the setting, e.g. Entra ID set up with a tenant's domain name or `organizations`, or Azure AD B2C: that works too (see "Which account" below). |
| `clientId`, `clientSecret` (`CLIENT_ID`, `CLIENT_SECRET`) | — | The app's client at the provider. The secret goes in the Authorization header (`client_secret_basic`), or in the body for a provider that takes only that; without one, a public client (PKCE only). |
| `scopes` (`SCOPES`) | `openid profile email` | `openid` is always asked for; add e.g. `groups` for roles. |
| `createUsers` (`CREATE_USERS`) | `false` | Create an account for someone without one, whatever `AUTH_REGISTRATION` says. |
| `emailDomains` (`EMAIL_DOMAINS`) | any | Create accounts only for verified addresses at these domains. |
| `linkByEmail` (`LINK_BY_EMAIL`) | `false` | Link the account with the same address at its first sign-in, when the provider says it verified the address and the account's address is verified or was entered by an admin (below). |
| `syncProfile` (`SYNC_PROFILE`) | `false` | The display name and email follow the provider at every sign-in, and when linking, and can't be changed in the app. |
| `syncUsername` (`SYNC_USERNAME`) | `false` | With `syncProfile`, the username follows the provider too. Needs `syncProfile`: without it the server doesn't start. Off by default: the username is how the user signs in with a password, and the provider's can change. |
| `roleAttributePath` (`ROLE_ATTRIBUTE_PATH`) | none | A JMESPath expression over the claims that gives the role, like Grafana's `role_attribute_path`. |
| `roleAttributeStrict` (`ROLE_ATTRIBUTE_STRICT`) | `false` | Refuse the sign-in when the expression gives no role; otherwise the role is `user`. With `skipRoleSync` it refuses only new accounts: existing ones keep their role when the claims give none. |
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
  URL someone got from the provider for themselves and passes on (login CSRF) signs nobody in. The
  binding is in the tab's `sessionStorage`, so a provider that sends the browser back in a new tab
  fails ("This sign-in has expired or was started in another tab. Start again.").
- A sign-in waits 15 minutes and works once; it lives in memory ([State in memory](#state-in-memory)).
  30 starts per client per minute, but no limit on a client's sign-ins in progress, since many people
  can share an address. Without a known client address there is no limit per minute either
  ([Client address](#client-address)).
- The server exchanges the code with the PKCE verifier and checks the ID token's issuer, audience,
  expiry and nonce, and the `iss` that comes with the code. It doesn't check the ID token's
  signature: the token comes straight from the provider's token endpoint, so TLS vouches for it, as
  OpenID Connect allows for this flow (Core §3.1.3.7). A proxy that breaks TLS open between the
  server and the provider is trusted with it.
- Each provider has its own callback URL, so an answer from another provider is refused (mix-up).
  The userinfo's claims are added to the ID token's (`groups` are often only there).
- **Errors:** 502 `"<Provider> can't be reached right now. Try again later."` when the provider is
  down: no complete answer within 10 seconds per request, a connection that breaks off, a 5xx from
  discovery, token or userinfo, or `server_error` / `temporarily_unavailable` on the way back. 400 `"… didn't work. Try again."` for
  an answer that fails the checks (state, nonce, ID token, issuer mix-up, a 4xx such as a refused
  code), and `"… was cancelled or refused."` for `access_denied` and other refusals. They are audited
  as `auth.login` failures with `reason` `oidc_unreachable`, `oidc_failed`, `oidc_denied` or
  `oidc_expired`.
- **No provider token is kept**: the ID token and the userinfo only say who signed in. Signing out
  ends the app's session, not the provider's.
- **The callback page** reads the provider's query once and calls `router.replace` to the bare path
  before any API call. Its API calls pass `disableAuthRedirect`, so a 401 never becomes
  `/auth/login?url=<address with the code>`. Until the page has mounted, the server-rendered
  header's login link still carries the query in its `?url=`.

**Which account:**

- **The linked one.** A link (`oidc_links`) stores the issuer and the `sub` of the provider's ID
  token. Together they name the person, and OIDC promises that they never change; emails and
  usernames can. `configured_issuer` keeps the provider's `issuer` setting as of the last sign-in
  with it.
- **A link's provider** (`OIDC.providerOf(link)`) is the one whose setting is the link's
  `configured_issuer`, else the one whose setting is the issuer the link stores; no request is
  needed for that. So the setting may be spelled another way later. A link that then matches neither
  way shows as "Not offered anymore" until the next sign-in with it, which works and updates the
  link. With another provider's issuer in the setting, the links belong to no provider.
- **The first time, with `linkByEmail`:** the account with the address the provider says it
  verified, if that account's address is verified (its owner confirmed it, or it came from an
  invitation or a sign-up) or was entered or confirmed by an admin (`users.email_set_by_admin`)
  ([17 #60](17-decisions.md#60-linking-by-email-needs-a-verified-or-admin-entered-address)).
  Anyone can type in any other address (a change made while email is off, an account another provider
  created from an address it didn't verify, the initial admin's placeholder
  `admin@<DEFAULT_EMAIL_FROM_HOST>`), and linking it would hand the account to whoever has that
  address at the provider. Such an account is refused with 409 (audit reason
  `account_email_unverified`); its owner signs in another way and links the provider by hand. Not
  an account with a second factor either: the provider would replace the factor its owner chose,
  so they link it themselves. Nor one linked to another identity at that provider.
- **Else, with `createUsers`:** a new account with the provider's email (required; with
  `emailDomains`, verified and at one of them), its name, and a username from `preferred_username`
  (the part before an `@`), the email or the name, made valid and numbered when short or taken.
  It has [no password](#accounts-without-a-password); its address counts as verified if the
  provider says so.
- **Otherwise 403:** the user signs in another way and links the provider (below), or asks an
  administrator: while password sign-in is off, there may be no other way. A disabled account is
  refused, as with every sign-in.
- **What an administrator can do** about a refused sign-in, on the user's page
  ([Account states and user management](#account-states-and-user-management)): an account whose
  address nobody verified (`account_email_unverified`) can be linked by email once they confirm the
  address, after making sure that it is the person's. When a provider made a person's account anew,
  with another `sub`, their old link stands in the way (`linked_elsewhere`): unlink it, and the next
  sign-in links the new one if `linkByEmail` may.
- **Microsoft Entra ID** sends no `email_verified` claim, so no address it gives counts as
  verified: `linkByEmail` never links, and with `emailDomains` no account is created. The issuer can
  name the tenant by its id or its domain name, or be the one for `organizations` or `common`; links
  store the issuer of the person's own tenant. For the last two, set the issuer
  (`https://login.microsoftonline.com/organizations/v2.0`), not its `.well-known` URL: openid-client
  puts the tenant's id into the expected issuer only when it gets the issuer, so with the URL every
  sign-in fails.
- **Existing projects:** the migration that adds `users.email_set_by_admin` gives every account
  `false`, so a provider links only those whose address is verified. To have it link accounts an
  admin created before, confirm their addresses, or set the column for all of them in a data
  migration.

**Roles:** with `roleAttributePath`, the role follows the claims at every sign-in: the expression
gives `admin` or `user` (any case), e.g. `contains(groups[*], 'app-admins') && 'admin' || 'user'`,
or `app_role` for a claim of that name. When it gives neither, the sign-in is refused
(`roleAttributeStrict`) or the role is `user`. The last active admin stays an admin. A change
updates the open sessions and API keys and is recorded as `user.update` by `system`; demoting an
admin also revokes the open invitations and password links they sent (by `system`, reasons
`inviter_demoted` and `issuer_demoted`). Without `roleAttributePath`, roles are the app's alone; with `skipRoleSync`,
only new accounts get theirs, and `roleAttributeStrict` refuses only new accounts.

**Profile:** with `syncProfile`, the display name and email follow the provider at every sign-in,
and when linking; with `syncUsername`, the username too
([17 #67](17-decisions.md#67-providers-keep-the-username-in-step-only-with-syncusername)). A
username another account has gets a number. An address another account has isn't taken: the account
keeps its own, and a later sign-in takes the provider's once it is free.
`GET /v1/account` names the provider in `profile_managed_by` and the fields it keeps in
`profile_managed_fields` (`OIDC.lockedProfileFields`; `OIDC.profileManager` is `@deprecated` in its
favour). `PUT /v1/account` refuses (403) changes to those fields only. The profile page disables
them and leaves them out of the request; only an unlocked username or email change asks for the
current password, and Save is hidden only when all three are kept.

The address follows the provider's **changes**, not its value: it is taken when the provider is
linked, and when it differs from the one at the last sign-in (`oidc_links.email`). So an address an
admin sets stays until the provider has another one, and two linked providers with different
addresses don't take turns. The email is locked only if the provider gives one. Linking such a
provider cancels a change of address the user had asked for. When the address changes:

- it is verified only if the provider says `email_verified` (otherwise `email_verified_at` becomes
  null), and it is no longer entered by an admin;
- its reset links and a requested change of address go;
- the old address gets "Your email address was changed", naming the provider and whether the address
  changed there or came with the link ([Security notices](#security-notices)).

An unchanged address becomes verified when the provider now verifies it.

**The account's own second factor:** by default a provider's sign-in counts as both factors, since
the provider decides how its users sign in
([17 #53](17-decisions.md#53-a-providers-sign-in-counts-as-the-second-factor)): it sets
`second_factor_at`, so `AUTH_REQUIRE_2FA` is met and sudo mode starts. A user can have their own
second factor asked for after it (`PUT /v1/account/oidc/second-factor`), and
`AUTH_OIDC_REQUIRE_LOCAL_2FA=true` does so for everyone: then the callback answers 202 for an
account with a second factor, and only that step sets `second_factor_at`. Until that step,
nothing changes: no role or profile sync, no link created, no `last_used_at`. They happen in the
transaction that finishes the sign-in, against the account as it is then
(`TwoFactor.PendingSignIn.complete(tx, user, c)`, which returns the user, or `null` to start over),
so someone who has only the provider account changes nothing. When the link was removed meanwhile,
the second step answers 400 `"This sign-in has expired. Sign in again."` and undoes everything, so a
recovery code isn't used up; the audit log gets `auth.login` as denied, with `provider_link_gone`.

**Linking** (the security page's "Sign-in Providers"):

| Endpoint | What it does |
| --- | --- |
| `GET /v1/account/oidc` | `links` (`id`, `provider`, `name`, `email`, `created_at`, `last_used_at`) and `second_factor` (`enabled`, `required`). |
| `POST /v1/account/oidc/:provider/start` | `{ current_password? }` → `{ authorization_url, binding }`. 10 per session per minute (429, counted first); with a second factor, it must be confirmed in the last 10 minutes, checked before the password, as for adding a passkey. 409 when the account has a link to that provider already (`OIDC.isLinked`), 502 when the provider can't be reached. A session keeps its 5 newest. |
| `POST /v1/account/oidc/:provider/callback` | `{ query, binding }` → the link; only in the session that started it. 409 when the identity is linked to another account, or the account to another identity at that provider, also when two entries in the settings turn out to be the same provider. With `syncProfile` the profile becomes the provider's (above). |
| `POST /v1/account/oidc/:linkId/remove` | `{ current_password? }`, after a confirmed second factor. The account must keep a way to sign in: its password (while password sign-in is on), a passkey or another provider. Else 409, whose text says what to add first: a password only while one could sign in. Removing a passkey checks the same. |
| `PUT /v1/account/oidc/second-factor` | `{ enabled, current_password? }`; turning it off needs a confirmed second factor, then the password. |

The callback, remove and the toggle answer 401 when the session ended while the request waited (the
callback: while the provider answered), and write nothing; after the callback's 401 the callback
page signs out locally (`signOut({ callApi: false })`) and opens
`/auth/login?url=/dashboard/settings/security`. Where no password is asked for, a recent sign-in
confirms instead ([above](#accounts-without-a-password)). Linking sends the account's address
"<Provider> was linked" and, when `syncProfile` changes the address, "Your email address was
changed" too, both to the old address. The callback page is outside `/auth`, because a link comes
back signed in. The admin's user page lists the account's providers.

## Turning password sign-in off

`AUTH_LOCAL_LOGIN=false` turns off signing in with a password, for every account
([17 #54](17-decisions.md#54-password-sign-in-can-be-turned-off)). Passkeys and
[providers](#sign-in-with-a-provider) sign in as before. With it go:

- `POST /v1/auth/login` (403), sign-ups (`registration` is `closed`, whatever `AUTH_REGISTRATION`
  says; approving one left from before answers 403), invitations (sending, sending again, opening and
  accepting one answer 403) and password links (reset requests and links, an admin's link or temporary
  password: 403).
- An admin creates users without a password; they sign in with a provider that links them by email
  (`linkByEmail`: an address an admin entered counts).
- A password no longer counts as a way to sign in when a provider is unlinked or a passkey removed.
- **No change asks for a password**, also not from an account that still has one
  ([17 #70](17-decisions.md#70-nothing-asks-for-the-password-while-password-sign-in-is-off)): a
  sign-in or a second factor from the last 10 minutes confirms
  ([Current password](#current-password)). On the security page such an account can still change its
  password, with a note that it isn't used at the moment; an account without one sees no password
  card.
- `GET /v1/auth/methods` says `local_login: false`: the login page shows only the passkey and
  provider buttons (and "Remember me"), and the admin pages leave out what needs a password.

**The setting is the way back in.** When the provider fails, or no admin can sign in with it, set
`AUTH_LOCAL_LOGIN=true` and restart: accounts with a password sign in again. The initial admin's
setup link works only within 7 days of the first start; after that, only an account with a password
gets back in this way. There is no other way around it. With password sign-in off from the first
start, the first admin comes from a provider (a role from `roleAttributePath`), or start with it
on, set the admin's password and link a provider, then turn it off. In the first case the
placeholder admin (`admin`, without a password) stays an active admin: the last-admin rule counts
it, so it doesn't keep the provider's admin from being demoted or deleted
([Authorization](#authorization)). Delete it once a real admin can sign in.

## State in memory

Some short-lived state lives in the process's memory, not in the database: sign-ins waiting for
their second factor, passkey challenges, and sign-ins and links in progress at a provider (the rate
limits too). Each of these stores is a `BoundedStore`
([`boundedStore.ts`](../templates/backend-service/src/api/utils/boundedStore.ts);
[17 #68](17-decisions.md#68-in-memory-stores-are-capped-and-a-flood-pushes-out-its-own-entries)):

- Every entry expires. Most have an **owner** (a session, a reset link, one client of an account) who
  keeps only a few: one more ends that owner's oldest, never someone else's.
- A store holds 10,000 entries, and a new one always gets in. When it is full, expired entries go
  first. Then the **group** that holds the most, such as an account or a client's network, gives up
  its oldest: a flood pushes out its own entries, not other people's.

| Store | Key | Owner, how many | Group | Lives |
| --- | --- | --- | --- | --- |
| Pending sign-ins (`TwoFactor`) | SHA3-256 of the sign-in token | `user:<id>:<client>`, 5 (`SIGN_IN_MAX_PENDING_PER_CLIENT`) | `user:<id>` | 5 minutes |
| Passkey challenges (`Passkeys`) | the challenge | `session:<id>` (adding a passkey, confirming), `signin:<SHA3-256 of the sign-in token>` (the second step), `reset:<hashed reset token>` (a reset link); 5 each (`MAX_CHALLENGES_PER_OWNER`) | `user:<id>` | 5 minutes |
| Passkey sign-ins without a username | the challenge | no limit | the client's network | 5 minutes |
| Provider sign-ins (`OIDC`) | SHA3-256 of the `state` | no limit | the client's network | 15 minutes |
| Provider links | SHA3-256 of the `state` | `session:<id>`, 5 (`MAX_LINKS_PER_SESSION`) | the session | 15 minutes |

- A client's network is its IPv4 address or its IPv6 /48 (`getClientNetwork`), which one person often
  holds whole. Clients without a known address are one group ([Client address](#client-address)).
- Anyone may start a passkey sign-in without a username or a provider sign-in, so those have stores
  of their own: they can't push out pending sign-ins or what signed-in users started. They have no
  limit per client, because people behind one address would end each other's sign-ins.
- No raw sign-in token is kept: keys, owners, challenge bindings and limiter keys use its SHA3-256.
- The option and start routes are limited too: 30 requests per minute per pending sign-in, per
  reset link and per session (confirming); 30 per client per minute for passkey and provider
  sign-ins; 10 link starts per session per minute. Options for adding a passkey have no such limit:
  they ask for the current password, or a recent sign-in.
- A restart empties the stores: a sign-in in progress starts again. Several instances of one app
  need a shared store, for these and for the rate limits.
- `new BoundedStore<V>({ ttlMs, maxSize, maxPerOwner? })`;
  `set(key, value, owner, { expiresAt?, group? })` (`owner` `null`: no limit of its own; the group is
  the owner unless given), `get`, `take` (for values that work once), `delete` and `size`. Not for
  anything that must not disappear early.

## Audit log

[`auditLog.ts`](../shared/backend/src/api/utils/auditLog.ts) keeps a security trail in the
`audit_log` table: who did what to which account, from where, and with what outcome
([17 #38](17-decisions.md#38-the-audit-log-is-a-security-trail)). It is not an activity feed;
record security-relevant actions only.

| Action | Recorded |
| --- | --- |
| `auth.login` | success (with `second_factor` when one was used); failure (wrong password, unknown username, invalid passkey, wrong second factor; at a provider: a failed answer, `oidc_*`, or no account it may sign in to, such as `not_linked` or `account_email_unverified`); denied (rate limited, disabled account, expired temporary password, second factor can't be checked; at a provider also `no_role`, `email_domain` and `provider_link_gone`, the link removed before the second step) |
| `auth.logout` | |
| `session.revoke` | a user signing out one of their sessions, or all others |
| `password.change`, `password.reset_request`, `password.reset` | also a wrong current password, an invalid reset link and a wrong second factor at a reset |
| `api_key.create`, `api_key.delete` | |
| `account.update`, `account.delete` | the user's own profile; a changed username or email from → to |
| `audit.failures_suppressed` | one client reached its limit of recorded failures; `details` is `{ limit, window_minutes }` (below) |
| `account.signup` | an account created by finishing a sign-up, or by a provider (`details.method: "oidc"`) |
| `two_factor.totp_enable`, `two_factor.totp_disable`, `two_factor.recovery_codes`, `two_factor.confirm` | the user's own second factors; for `two_factor.confirm`, only failures: a wrong code, or a passkey that couldn't be verified |
| `two_factor.oidc_enable`, `two_factor.oidc_disable` | the user asking for their second factor after a provider's sign-in, or not |
| `oidc_link.create`, `oidc_link.delete` | the user's own links to providers; `details.by_email` when the first sign-in linked by address, `details.reason` `unconfirmed_address` when a reset removed one |
| `passkey.create`, `passkey.delete` | the user's own passkeys; a sign-in with one is `auth.login` with `details.method` |
| `account.email_change_request`, `account.email_change`, `account.email_change_cancel`, `account.email_verify` | a new address asked for, confirmed or cancelled (from → to), and the current one verified |
| `user.create`, `user.update`, `user.disable`, `user.enable`, `user.sign_out`, `user.password_link`, `user.password_link_revoke`, `user.password_set`, `user.two_factor_reset`, `user.email_confirm`, `user.oidc_unlink`, `user.delete` | an admin's actions; a changed role, username or email from → to; a role from a provider as `user.update` by `system`; a password link revoked because its admin lost the role, with `details.reason` (`issuer_demoted`, `issuer_disabled`, `issuer_deleted`) |
| `invitation.create`, `invitation.resend`, `invitation.revoke`, `invitation.accept` | a revocation because the inviter can no longer invite with `details.reason` (`inviter_demoted`, `inviter_disabled`, `inviter_deleted`); an accept refused for that reason as denied (`inviter_not_admin`), one with an unknown or expired link as a failure (`invalid_token`) |
| `signup.approve`, `signup.reject` | an admin's decision on a sign-up |

The routes that ask for the current password record a wrong one as a failure of their own action
(`reason: "wrong_current_password"`) and a refusal at the limit as denied
(`reason: "rate_limited"`; [Current password](#current-password)).

An entry has an actor (`user` for a session, `api_key`, `system` for the server itself,
`anonymous`) with the actor's user id and username at the time and the session's or API key's
id, the action, the outcome (`success`, `failure`, `denied`), a target (type, id and a label such
as the username), the client's IP address and user agent, and `details`.

- **Record a change in its transaction:** `AuditLog.record(c, event, tx)` inside the change's
  `DB.transaction`. The entry commits or rolls back with the change, and a failed write undoes it.
- **Record a refused or failed attempt with `AuditLog.recordFailure(c, event)`**, outside any
  transaction. It never throws, and one client can't fill the table with it. Within 15 minutes
  (`FAILURE_WINDOW_MS`) it records a client's first 20 failures (`FAILURES_PER_CLIENT`). After that,
  only the first of each kind (the same actor, action and target), up to 50 more
  (`EXTRA_KINDS_PER_CLIENT`), so a flood against one account can't hide an attack on another.
- Failures left out reach the application log only, as the line below without an `id`. One
  `audit.failures_suppressed` entry per window says that some are missing (outcome `failure`, by
  `system`, with the client's address). Requests without a known address share one limit.
- **Never record secrets:** no password, token or request body in `details`, and not the username
  typed into a failed login when no such account exists, since it may be a password typed into the
  wrong field. A wrong password for an existing account names that account as the target.
- Every entry is also logged as one line (`[audit] {…}`) once its transaction has committed
  (`DB.afterCommit`): a copy outside the database. The line holds ids, codes and types only (`id`,
  `created_at`, `actor_type`, `actor_user_id`, `auth_context_id`, `action`, `outcome`,
  `target_type`, `target_id`). Labels and details can hold an email address, and IP address and
  user agent stay in the database, which clears them after `AUDIT_LOG_IP_RETENTION_DAYS`; a log
  keeps whatever it got.
- **No foreign keys:** an entry keeps its actor's and target's id and username after the account
  is deleted, until retention removes it.
- **Retention:** the nightly housekeeping job deletes entries older than
  `AUDIT_LOG_RETENTION_DAYS` (365) and clears IP address and user agent after
  `AUDIT_LOG_IP_RETENTION_DAYS` (30); `0` keeps them forever. State both in the privacy notice.
- **Reading it:** `GET /v1/admin/audit-log` (admins only) returns `{ items, next_cursor }`, newest
  first; pass `next_cursor` as `before` for the next page. Filters: `action` (an action, or the
  part before the dot), `outcome`, `user_id` (by or about that user), `actor_user_id`,
  `target_type` + `target_id`, `from` / `to`. The page `/dashboard/admin/audit-log` filters by a
  click on an actor or target. Its table (`DashboardAuditLogTable`) drops an answer that arrives
  after a newer load started, and starts again at the first page whenever a filter changes. No
  endpoint changes or deletes entries.
- **Your own actions:** add them to `AuditLog.ACTIONS`, and a label in the frontend's
  `utils/auditLog.ts`, which also spells out the `details.reason` codes (`rate_limited` → "too
  many attempts"); a code without one shows with spaces for its underscores.

## Security notices

A change to how an account signs in is emailed to it
([17 #57](17-decisions.md#57-changes-to-how-an-account-signs-in-are-emailed)): whoever made it was
signed in, and if that wasn't the owner, this is how they find out (ASVS 4.0.3 2.5.5).

| Change | Notice |
| --- | --- |
| A new password, a first password, a password reset with a link | "Your password was changed" (…set, …reset); a reset that unlinked providers names them ([Password reset](#password-reset)) |
| An authenticator app set up or removed, new recovery codes | yes |
| A passkey added or removed | with the passkey's name |
| A provider linked (also by email at its first sign-in) or unlinked; its sign-ins no longer asking for the second factor | with the provider's name |
| An API key created | with its description |
| An administrator's temporary password, removing the second factors or unlinking a provider | "If you didn't ask an administrator for this, tell one." |
| An administrator's change of the email address | the same, to the old address |
| A provider changing the email address at a sign-in (`syncProfile`) | to the old address: "If you didn't change your address at <provider>, tell an administrator." |
| Linking a provider that replaces the email address (`syncProfile`) | to the old address: "If you didn't link <provider>, unlink it, change your password and tell an administrator right away." |
| Deleting your own account | "Your account was deleted", the last mail, without a button |

- The other notices end with the same advice: "If this wasn't you, someone else can use your
  account: sign out your other sessions, delete any API key you don't recognize, change your
  password and tell an administrator." API keys are named because a stolen session can create
  one, and the key outlives the session.
- `EmailService.notifySecurityChange(userID, change, tx)` goes next to the change's
  `AuditLog.record`, in its transaction: it reads the address there and sends after the commit, so
  a change that rolled back sends nothing. For `account_deleted`, call it before the delete. Add a
  feature's own changes to `EmailService.SecurityChange`.
- Best-effort: without email nothing is sent, or logged. A new email address the user asks for has
  its own notice, to the old address ([Email addresses](#email-addresses)).
- Two warnings go out at most once per 15-minute window: "Someone is guessing your second factor"
  when an account reaches its limit of wrong codes
  ([Two-factor authentication](#two-factor-authentication)), and "Someone is guessing your
  password" when it reaches its limit of wrong current passwords
  ([Current password](#current-password)).

## Frontend session handling

The session token lives in a cookie named `<prefix>_session_token` (e.g. `dla_session_token`),
accessed only through [`useAppCookies()`](../shared/frontend/app/composables/useAppCookies.ts) —
never raw `useCookie("<prefix>_session_token")`. Its defaults (`SESSION_COOKIE_OPTIONS`) are
`path: "/"`, `sameSite: "lax"`, `httpOnly: false` — the client must read the token to hand it to
`updateAPIClient` — and it is `secure` on HTTPS pages (on plain HTTP, e.g. an address in the LAN,
the browser would drop a secure cookie, and the token travels in clear text there anyway).
A second cookie, `<prefix>_session_remember`, is `"1"` while the session cookie outlives the
browser ("Remember me"), so a new token for the same session is kept the same way
([Session rotation](#session-rotation)).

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
ends with (password, passkey, the second step, a provider's callback page, a finished sign-up or
invitation):

```ts
updateAPIClient(session.token);
// Wait for the cookie write: with "remember me" it lands on Vue's next flush, and the store
// refresh below reads the cookie to decide whether to fetch.
const cookies = useAppCookies();
// The session's absolute limit; it also ends after 7 days without use. Without "remember me"
// the cookie lasts until the browser closes.
const maxAge = options.remember ? REMEMBER_MAX_AGE_S : undefined;
await cookies.sessionToken.set(session.token, { maxAge });
await cookies.sessionRemember.set(options.remember ? "1" : null, { maxAge });

// Fresh per-user state for the new session.
await useUserInfoStore().refresh();
await useOnboardingStore().clear();

// Then a temporary password or a second factor to set up first, else `options.redirect`.
```

- `useAPI(..., true)` disables the auth redirect, so a wrong password shows a toast instead of
  bouncing to the login page.
- Without "remember me" the cookie is a browser-session cookie; with it, 30 days
  (`REMEMBER_MAX_AGE_S`), the session's absolute limit. The session also ends after 7 days without
  use ([Session lifetime](#session-lifetime)); the 401 handling below cleans up the stale cookie.
- `safeRedirectPath(requested, fallback)` (`app/utils/`) parses the target the way a browser does
  and keeps it only if it stays on this site: `//host`, `/\host` and paths with tabs or line breaks
  are refused, and so is a path that parsing turns into one, such as `/..//evil.example`,
  `/%2e%2e//evil.example` or `/a/..//evil.example`. Paths that stay on the site come back
  normalized (`/dashboard/../settings` becomes `/settings`). Tested in
  `tests/safe-redirect-path.test.ts`.
- `loginPathFor(fullPath)`, in the same file, builds every login link with a `?url=`. It leaves the
  fragment out, which may hold an emailed link's token ([Links with a token](#links-with-a-token)).

**`useAPI` on a missing or refused token** (client side):

- No cookie: it navigates to `/auth/login?url=<current path>`.
- Any result with `code === 401`: it clears the client token and both session cookies (awaited),
  then navigates the same way, unless the call went without a token: that one was sent to the login
  page already. The rule is deliberately "any 401", not message matching.
- Only while the cookie still holds the token the request was sent with, though. A password change
  or a first second factor replaces the token, also from another tab, and a late 401 for the old one
  must not end the session.
- `disableAuthRedirect` leaves out the two redirects; a 401 clears the cookies all the same.

See [05 — API contract](05-api-contract.md#updateapiclient-and-useapi).

**The token's other changes**
([`useSignIn()`](../templates/nuxt-app/app/composables/useSignIn.ts) besides `finish`):

- `replaceSessionToken(token)` keeps the new token of the current session: a password change
  (`PUT /v1/account/password` answers `data.session_token`) and the account's first second factor
  (`session_token` from `POST /v1/account/2fa/totp/confirm` and `POST /v1/account/passkeys`, a
  string only then) rotate it ([Session rotation](#session-rotation)). Call it before any other API
  call, since the old token answers 401 at once. It keeps "Remember me" through
  `<prefix>_session_remember`.
- `signOut({ callApi? })` is the only sign-out; don't clear cookies by hand. It sends
  `POST /v1/auth/logout` with the auth redirect off (skip it with `callApi: false` when the API has
  ended the session already), then clears both session cookies, the API client's token,
  `useUserInfoStore` and `useOnboardingStore`, whatever the API answered. It resolves to `true`
  when the session is known to be over: the API confirmed it, or answered 401.
- `signInAgainAction(message)` gives an error toast its button when the API wants a new sign-in
  (`"Sign in again to confirm it's you"`, [Accounts without a password](#accounts-without-a-password)):
  "Sign in again" signs out and opens the login page, which leads back to the current one. For any
  other message it is `undefined`.

The user menu signs out like this
([`components/dashboard/UserMenu.vue`](../templates/nuxt-app/app/components/dashboard/UserMenu.vue)):

```ts
async function logout() {
	// The local session goes either way; the toast says whether the server confirmed it.
	const confirmed = await signOut();

	// toast: "logged out", or a warning when the server logout failed (`confirmed` false)

	await navigateTo("/auth/login");
}
```

After a password change the security page calls `replaceSessionToken(data.session_token)` and
says: "Your other sessions were signed out; this one stays signed in. Your API keys keep working:
review them under API Keys." After a temporary password it says "Your own password replaced the
temporary one." (setting the temporary password deleted the API keys already). After deleting the
account it calls `signOut({ callApi: false })` and goes home
([Deleting your account](#deleting-your-account)).

**Only a 401 ends the session**
([17 #73](17-decisions.md#73-only-a-401-ends-the-frontends-session)). When the account can't be loaded for
another reason (the API is down, a proxy answers in its place), `useUserInfoStore().loadFailed` is
set, the cookies stay, and a loaded account stays too. The route guard answers a protected page with
a 503 error page then ("Your account couldn't be loaded. You are still signed in: try again in a
moment."); public pages and `/auth/**` open as for a visitor.

The profile page and the admin's edit form send only the fields the user edited
(`changedFields(form, before)`, `app/utils/changedFields.ts`), so a change made elsewhere since the
page was loaded isn't undone, and doesn't ask for a password for an address nobody touched. After a
409, or a 400, the profile page shows the message and loads the account again; the fields the user
hasn't edited follow it.

The forgot-password and reset-password pages call `postAuthResetPasswordRequest` /
`postAuthResetPassword` with `useAPI(..., true)`; the reset page reads the token with
`useLinkToken()` ([Links with a token](#links-with-a-token)). The sign-up page posts the address to
`POST /v1/auth/signup` ([Registration](#registration)).

## Route guard (`auth.global.ts`)

[`app/middleware/auth.global.ts`](../shared/frontend/app/middleware/auth.global.ts) is prefix-based.
Its decisions are plain functions in
[`app/utils/routeGuard.ts`](../shared/frontend/app/utils/routeGuard.ts), so they can be tested
without Nuxt: `routeAccess(path, settings)` says whom a path is for (`"auth"`, `"protected"` or
`"public"`), and `routeGuardRedirect(to, user, settings)` where a navigation goes instead (a path,
or `{ path: ONBOARDING_ROUTE, query: { url: fullPath } }`), or `null`. `to` needs `path`, `fullPath`
and `hash`, as the router's routes have them. The middleware keeps the constants and maps them into
a `RouteGuardSettings` object. With a session cookie it loads the user once (`useUserInfoStore()`,
i.e. `GET /v1/account`), on public pages too; on any other page it drops both session cookies when
the API doesn't take the token (a 401), unless the cookie holds another one by then. When the account
can't be loaded otherwise, the cookies stay and a protected page answers 503
([above](#frontend-session-handling)). Without a cookie it clears the user store, so the header
doesn't go on showing a user who signed out in another tab. Then it follows the redirect. Copy both files, with `utils/safeRedirectPath.ts` and `utils/routeMatcher.ts`, which they
import, and tune the constants per project:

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

The checks, in this order:

1. **`/auth/**`** is for signed-out users: a valid session goes on to `HOME_ROUTE`; with an invalid
   or expired cookie the cookies are cleared and the page is shown. It comes first, so
   `PROTECTED_PREFIXES = ["/"]` leaves it reachable.
2. **A leftover token goes:** a `#token=…` on a protected page or on `HOME_ROUTE` is removed from the
   address ([Links with a token](#links-with-a-token)).
3. **Public pages** pass: everything outside `PROTECTED_PREFIXES` and `ONBOARDING_ROUTE` (landing
   page, marketing pages), and the `PUBLIC_ROUTES` inside a protected prefix (matched with
   `SimpleRouteMatcher`, `[param]` segments supported). The pages that emailed links and providers
   open (`/invitation`, `/confirm/*`, `/oidc/callback/*`) are public whatever the constants say.
   Loading the user there means the layout's header and the page find it loaded instead of both
   requesting it at once.
4. **No valid session:** `/auth/login?url=<target>`, the target without its fragment.
5. **A restricted session** stays on its route, and no other rule applies there: one whose
   `GET /v1/account` says `password_change_required` is kept on `PASSWORD_CHANGE_ROUTE`; otherwise
   one with `second_factor_setup_required` on `SECOND_FACTOR_SETUP_ROUTE`, matching what the API
   still answers ([Account states](#account-states-and-user-management),
   [Two-factor authentication](#two-factor-authentication)). Onboarding and admin pages wait until
   the restriction is lifted; public pages stay reachable. Otherwise the onboarding gate would send
   a new user from the security page to `/welcome` and the restriction straight back: a redirect
   loop for every temporary-password user, and with `AUTH_REQUIRE_2FA` for every new one.
6. **Onboarding gate:** with `REQUIRE_ONBOARDING`, a signed-in user whose `GET /v1/account` says
   `onboarding_completed: false` is sent to `/welcome` before any other protected page; `/welcome`
   marks it complete (finish or skip). The flag is part of the account response so the guard needs
   one request; `useOnboardingStore().update()` updates the user store's copy after saving. Only an
   explicit `false` gates: when the flag is missing (a backend from before it, or a preference row
   that can't be read) the gate is skipped rather than sending every user to `/welcome`.
7. **Admin gate:** `ADMIN_PREFIXES` additionally need `role === "admin"`, otherwise → `HOME_ROUTE`.
   The UI hides admin navigation for non-admins too, but the backend admin guard is the real check.

`tests/route-guard.test.ts` checks the decisions in tables, without Nuxt, including that every
navigation settles within three redirects. A login-only app sets `PROTECTED_PREFIXES = ["/"]` and
`HOME_ROUTE = "/"`, nothing else: `PUBLIC_ROUTES` is for public pages of your own.

## Checklist

- [ ] Tokens are opaque `<prefix>_<sess|apikey>_<id>:<base>`; `base` stored only as its SHA3-256
  (`digestTokenBase`) in `hashed_token`, compared timing-safe; legacy argon2id rows are rewritten on
  first use.
- [ ] `bearerFormat: "JWT"` is **not** set in the OpenAPI security scheme.
- [ ] `AuthContext` is the `session` / `apiKey` / `unauthenticated` union; read it via
  `AuthHandler.AuthContext.*`.
- [ ] `authMiddlewareV1` resolves the context; bad tokens get 401 except on the public auth paths,
  which match whole path segments.
- [ ] Access enforced by router guards (account: session-only; admin: `user_role === "admin"`).
- [ ] Login: authenticated callers 403, rate limit (5 per client + user, 20 per client, no hard
  per-user lock, IPv6 per /64, 5 min, `Retry-After`), dummy-hash verify, session created in a
  transaction.
- [ ] Request strings that become keys or hash input have a maximum length (username 256,
  passwords 1024, email 254, tokens, codes).
- [ ] Client IP via `getClientIP(c)` (loopback → `null`), per-client limits by `getClientKey(c)`;
  `API_TRUST_PROXY` only behind a proxy that appends `X-Forwarded-For` (always for full-stack
  deployments, and for a backend behind a proxy on another address).
- [ ] A wrong `current_password` answers 400, not 401; wrong ones are limited per account (5 per
  15 minutes, then 429 and a mail to the owner), and a route that also needs a recent second
  factor checks it first. Without a password, or while password sign-in is off, none is asked for:
  a recent sign-in confirms.
- [ ] Wrong typed codes share one count per account (5 per 15 minutes) across the sign-in, the
  reset and the confirmation, counted before any await; passkeys don't count, but a reset link takes
  only 10 passkey attempts.
- [ ] Writes after slow work check again in their transaction that the session or key still
  stands (`AuthHandler.isStillActive`, `ActingAdmin.refuseRevoked` in admin writes).
- [ ] Pending sign-ins, passkey challenges and provider flows live in capped `BoundedStore`s; a full
  one drops the oldest entry of the group that holds the most.
- [ ] Sessions end after 7 days without use and 30 days after login (deleted on access and by the
  nightly job); renewal writes at most once an hour; expired API keys rejected.
- [ ] What takes the admin role from someone calls `AdminGrants.revoke` in its transaction.
- [ ] The frontend ends a session only on a 401; any other failure keeps the cookies.
- [ ] Role changes update the cached `user_role` (`changeUserRoleInAuthContexts`).
- [ ] The last active admin cannot be demoted, disabled or deleted (`AuthUtils.isLastAdmin`,
  409); the admin routes refuse every action on the acting admin's own account.
- [ ] Login re-reads the user in the session's transaction: disabled or an expired temporary
  password → 403 after the right password only.
- [ ] Disabling ends sessions and refuses (keeps) API keys; admins send password links or set
  temporary passwords, never permanent ones; a temporary-password session reaches only the
  password-change routes. A password link, a temporary password, a two-factor reset, another
  account's new address and making or inviting an admin need the acting admin's session and recent
  second factor.
- [ ] Demoting, disabling or deleting an admin revokes the open invitations they sent; accepting
  checks that the inviter can still invite.
- [ ] A password change ends the other sessions and keeps the current one with a new token
  (`rotateSession`), as the account's first second factor does; users can list and end their
  sessions.
- [ ] Deleting one's own account takes the current password (or a recent sign-in) and a recent
  second factor, and emails a notice.
- [ ] API keys: no scopes, token returned once, managed from a session.
- [ ] Password reset: enumeration-safe, rate-limited per email and (invalid tokens) per client,
  64 random bytes, SHA3-256 hash, 1-hour expiry; nothing happens without email; requests replace
  only `reset` links, never `setup` links; consuming one invalidates sessions **and** API keys;
  any password change deletes open links; with a second factor, a link needs it too. What can refuse
  a reset is checked before the password is hashed.
- [ ] Emailed links carry their token in the URL fragment (`#token=…`); the pages read it after
  mount and remove it from the address. Opening a link uses nothing up.
- [ ] Sign-ups ask for the address first; the username and the password come with the mailed link.
  Neither the answer nor its timing says whether the address has an account.
- [ ] Password policy: 15–128 characters, no character-class rules, common passwords refused in
  every handler that sets a password.
- [ ] `AUTH_LOCAL_LOGIN=false` refuses password sign-in, sign-ups, invitations and password links,
  and no change asks for a password; turning it back on is the documented way in.
- [ ] Provider sign-ins: only the browser that started one finishes it (binding), each provider has
  its own callback URL, no provider tokens are stored; accounts link by issuer + `sub`, by email
  only when the provider verified it, the account's address is verified or admin-entered and the
  account has no second factor; nothing is written before the account's own second factor.
- [ ] Security-relevant changes write an audit entry with `AuditLog.record(c, event, tx)` in their
  transaction, refused attempts with `recordFailure`; no secrets or typed usernames in entries.
- [ ] `APIRouteSpec.authenticated` / `unauthenticated` used consistently.
- [ ] Session cookie only via `useAppCookies()`; `maxAge` only with "remember me".
- [ ] `useAPI` redirects on a missing cookie or any `code === 401` for the token the cookie still
  holds; login redirects only to paths on this site (`safeRedirectPath`).
- [ ] Signing out goes through `useSignIn().signOut()` (both cookies, the client's token, the
  stores); a rotated token is kept with `replaceSessionToken`.
- [ ] Route guard constants (`PROTECTED_PREFIXES`, `ADMIN_PREFIXES`, `PUBLIC_ROUTES`, onboarding)
  tuned per project; a restricted session stays on its route before the onboarding gate applies.
