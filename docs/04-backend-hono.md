# 04 — Backend architecture (Hono)

The reference implementation is [`templates/backend-service/`](../templates/backend-service/) (and
the same code under `server/lib/` in
[`templates/fullstack-nuxt-app/`](../templates/fullstack-nuxt-app/)). The core utilities are mirrored
in [`shared/backend/`](../shared/backend/); feature modules (email, tasks, cron, crypto, DB schema,
routes) are template-only.

## Lifecycle: `Main → API → VersionRouter → Routes`

A backend service is a static-class stack. There is no DI container and no `new` at the top level
besides the framework instances Hono itself needs.

```
Main.main()                                   // src/index.ts, self-invoked at the bottom
  ├─ process.once(SIGINT | SIGTERM | uncaughtException | unhandledRejection)
  ├─ ConfigHandler.loadConfig()
  ├─ Logger.setLogLevel(LOG_LEVEL)
  ├─ DB.init(DB_PATH, DB_AUTO_MIGRATE, CONFIG_BASE_DIR, DB_MIGRATION_DIR)   // bun-sqlite, migrations, initial admin
  ├─ Utils.ensureDirectoryExists(LOG_DIR)
  ├─ EmailService.init()                      // SMTP, or disabled when SMTP_HOST is unset
  ├─ CronJobHandler.init() + startAll()
  ├─ TaskScheduler.processQueue()             // not awaited: resume pending/paused background tasks
  ├─ API.init([APP_URL], API_DISABLE_DOCS === true)
  │   ├─ security headers, prettyJSON, cors, onError
  │   ├─ /v1  → APIv1Router (authMiddlewareV1 → auth / account / admin routers)
  │   ├─ /docs/v1, /docs/v1/openapi           // unless docs are disabled
  │   └─ /health, /
  └─ API.start(API_PORT, API_HOST)            // Bun.serve: also under /api, bodies ≤ 1 MiB
```

Shutdown is handled **inline in `Main`** — there is no separate shutdown module. From
[`src/index.ts`](../templates/backend-service/src/index.ts) (trimmed):

```ts
// biome-ignore format: keep the hand-formatted Main lifecycle layout
export class Main {
	static async main() {
		process.once("SIGINT", (type) => Main.gracefulShutdown(type, 0));
		process.once("SIGTERM", (type) => Main.gracefulShutdown(type, 0));

		process.once("uncaughtException", Main.handleUncaughtException);
		process.once("unhandledRejection", Main.handleUnhandledRejection);

		const config = await ConfigHandler.loadConfig();

		Logger.setLogLevel(config.LOG_LEVEL ?? "info");
		Logger.log(`Starting ${AppConstants.APP_NAME} API...`);

		await DB.init(
			config.DB_PATH,
			config.DB_AUTO_MIGRATE,
			config.CONFIG_BASE_DIR,
			config.DB_MIGRATION_DIR,
		);

		await Utils.ensureDirectoryExists(config.LOG_DIR ?? "./data/logs");

		await EmailService.init();

		await CronJobHandler.init();
		await CronJobHandler.startAll();

		// Not awaited: it runs the queued tasks to completion. Started before the API so that no
		// request can enqueue first (TaskHandler then skips loading the stored pending/paused tasks).
		TaskScheduler.processQueue().catch((err) => {
			Logger.error("Task queue processing failed:", err);
		});

		await API.init([config.APP_URL], config.API_DISABLE_DOCS === true);

		await API.start(config.API_PORT, config.API_HOST);
	}

	private static async gracefulShutdown(type: NodeJS.Signals, code: number) {
		try {
			Logger.log(`Received ${type}, shutting down...`);

			await CronJobHandler.stopAll();

			await API.stop();

			await EmailService.reset();
			await TaskScheduler.stopProcessing();

			await DB.close();

			Logger.log("Shutdown complete, exiting.");
			process.exit(code);
		} catch {
			Logger.critical("Error during shutdown, forcing exit");
			Main.forceShutdown();
		}
	}

	// forceShutdown(), handleUncaughtException(), handleUnhandledRejection() — see src/index.ts
}

Main.main().catch((err) => {
	Logger.error("Fatal startup error:", err);
	process.exit(1);
});
```

Rules:

- Keep the order: config → log level → DB → everything that needs the DB → API last. Shutdown runs
  in reverse (cron, API, email, tasks, DB).
- Start the task queue **after** email (tasks may send mail) and cron, **right before** the API,
  without awaiting it: `processQueue()` runs every queued task to completion, which must not hold
  back the API. It is started before the API because `TaskHandler` only loads the stored
  pending/paused tasks when its in-memory queue is empty — a request that enqueues first would
  leave them unloaded until the next restart. The `.catch` keeps a storage failure in the queue
  from becoming an unhandled rejection (which `Main` treats as fatal).
- Defaults live in the config schema, so `Main` passes `config.*` straight through (see
  [09 — Config & logging](09-config-and-logging.md)).
- The `// biome-ignore format` comment keeps the one-step-per-paragraph layout; keep it.

## `APIVersionRouter`

Each major API version is a subclass of `APIVersionRouter` from
[`shared/backend/src/api/utils/apiVersionRouter.ts`](../shared/backend/src/api/utils/apiVersionRouter.ts).
The base stores `version`, `openAPIConfig`, and a `router` (`routes` accepts one Hono instance or an
array of Hono instances / `{ router }` objects). The template builds **one** v1 router, attaches the
auth middleware to it, and mounts the feature routers
([`versions/v1/index.ts`](../templates/backend-service/src/api/versions/v1/index.ts), trimmed):

```ts
import { Hono } from "hono";
import { type GenerateSpecOptions } from "hono-openapi";
import { AppConstants } from "../../../utils/constants";
import { APIVersionRouter } from "../../utils/apiVersionRouter";
import { authMiddlewareV1 } from "./middleware/auth";
import { router as accountRouter } from "./routes/account";
import { router as adminRouter } from "./routes/admin";
import { router as authRouter } from "./routes/auth";

const openAPIConfig: Partial<GenerateSpecOptions> = {
	documentation: {
		info: {
			title: `${AppConstants.APP_NAME} API`,
			version: "1.0.0",
			description: `API for ${AppConstants.APP_NAME} Frontend and third-party clients`,
		},
		// components, security, servers, x-tagGroups, tags — see "OpenAPI setup" below
	},
};

const router = new Hono();

router.use(authMiddlewareV1);

router.route("/", authRouter);
router.route("/", accountRouter);
router.route("/", adminRouter);

export class APIv1Router extends APIVersionRouter {
	constructor() {
		super({
			version: 1,
			openAPIConfig,
			routes: router,
		});
	}
}
```

There is no per-version health router — `/health` lives on the root app.

## `API` class skeleton

The `API` class ([`src/api/index.ts`](../templates/backend-service/src/api/index.ts)) is a static
singleton. It owns the root Hono app, registers versions and docs, and wraps `Bun.serve`. Keep it
focused on HTTP plumbing; business logic lives in route modules and the `AuthHandler` / `DB` /
service classes. Trimmed:

```ts
import { Scalar } from "@scalar/hono-api-reference";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import { prettyJSON } from "hono/pretty-json";
import { openAPIRouteHandler } from "hono-openapi";
import { AppConstants } from "../utils/constants";
import { Logger } from "../utils/logger";
import type { APIVersionRouter } from "./utils/apiVersionRouter";
import { SecurityHeaders } from "./utils/securityHeaders";
import { APIv1Router } from "./versions/v1";

export class API {
	protected static server: Bun.Server<undefined> | null = null;
	protected static app: Hono | null;

	protected static latestVersion: number | null = null;

	/** Bun answers a bigger request body with 413. Raise it for uploads (docs/14). */
	static readonly MAX_REQUEST_BODY_SIZE = 1024 * 1024;

	protected static registerVersion(versionRouter: APIVersionRouter, disableDocs: boolean) {
		if (!this.app) {
			throw new Error("API not initialized. Call API.init() first.");
		}

		this.app.route(`/v${versionRouter.version}`, versionRouter.router);

		if (!this.latestVersion || versionRouter.version > this.latestVersion) {
			this.latestVersion = versionRouter.version;
		}

		if (!disableDocs) {
			this.app.get(
				`/docs/v${versionRouter.version}/openapi`,
				openAPIRouteHandler(versionRouter.router, versionRouter.openAPIConfig),
			);

			this.app.get(
				`/docs/v${versionRouter.version}`,
				// Relative, so the docs page also finds its spec when the API is mounted under a prefix.
				Scalar({ url: `./v${versionRouter.version}/openapi` }),
			);
		}
	}

	static async init(frontendUrls: string[], disableDocs: boolean) {
		this.app = new Hono();

		this.app.use(SecurityHeaders.middleware());

		this.app.use(prettyJSON());

		this.app.use(
			"*",
			cors({
				origin: frontendUrls,
				allowHeaders: ["Content-Type", "Authorization"],
				// Every method a route uses; a missing one fails only cross-origin (split deployments).
				allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
				maxAge: 600,
				credentials: true,
			}),
		);

		this.app.onError((err, c) => {
			if (err instanceof HTTPException) {
				// Return only safe error metadata — never leak Zod validation details
				return c.json(
					{ success: false, code: err.status, message: "Your input is invalid" },
					err.status,
				);
			}

			Logger.error("Unhandled API error:", err);
			return c.json({ success: false, code: 500, message: "Internal Server Error" }, 500);
		});

		this.registerVersion(new APIv1Router(), disableDocs);

		this.app.get("/health", (c) => {
			return c.json({
				success: true,
				code: 200,
				message: `${AppConstants.APP_NAME} API is running`,
				data: null,
			});
		});

		// `/` → `<mount prefix>/docs/v<latest>`, or a "Documentation is disabled." envelope
		// when disableDocs is true — see src/api/index.ts
	}

	static async start(port: number, hostname: string) {
		if (!this.app) {
			throw new Error(`${AppConstants.APP_NAME} API not initialized. Call API.init() first.`);
		}
		this.server = Bun.serve({
			port,
			hostname,
			fetch: this.getServerFetch(),
			maxRequestBodySize: this.MAX_REQUEST_BODY_SIZE,
		});
		// logs "<APP_NAME> API listening on http://[::]:12500"
	}

	static async stop() {
		if (this.server) {
			this.server.stop();
			Logger.log(`${AppConstants.APP_NAME} API server stopped.`);
		}
	}

	static getApp(): Hono {
		if (!this.app) {
			throw new Error(`${AppConstants.APP_NAME} API not initialized. Call API.init() first.`);
		}
		return this.app;
	}

	/** What `start()` serves: the API at `/` and again under `/api`. */
	static getServerFetch() {
		const app = this.getApp();
		const prefixed = new Hono().route("/api", app);

		return (request: Request, server?: Bun.Server<undefined>) => {
			const { pathname } = new URL(request.url);
			const target = pathname === "/api" || pathname.startsWith("/api/") ? prefixed : app;
			return target.fetch(request, server);
		};
	}
}
```

What it serves:

| Path | What |
| --- | --- |
| `/v1/**` | The v1 router. |
| `/docs/v1` | Scalar UI. Its spec URL is **relative** (`./v1/openapi`) so it works under `/api`. |
| `/docs/v1/openapi` | Raw OpenAPI JSON (the contract the frontend client is generated from). |
| `/health` | `{ success: true, code: 200, message: "<APP_NAME> API is running", data: null }` |
| `/` | Redirect to `<mount prefix>/docs/v<latest>` (keeps e.g. `/api`), or a JSON envelope saying docs are disabled. |

`start()` serves every path twice: as listed, and under `/api` (`/api/v1/**`, `/api/health`, …),
so a reverse proxy can forward `app.example.com/api/v1/…` without rewriting the path
([14 › The API on the app's domain](14-deployment.md#the-api-on-the-apps-domain-recommended)).
Every response gets the security headers ([14 › Security headers](14-deployment.md#security-headers)),
and `start()` refuses a body over `API.MAX_REQUEST_BODY_SIZE` (1 MiB)
([14 › Request size](14-deployment.md#request-size)).

`init()` never listens; `start(port, hostname)` does. The full-stack shape calls only `init()` and
mounts `API.getApp()` itself. Tests drive `API.getApp()` in-process; the backend preload also
starts the server, for the tests of `start()`.

## Route conventions

A route folder mirrors the URL path. It contains an `index.ts` for handlers and a `model.ts` for
Zod schemas + inferred types. The template's tree:

```
src/api/
  index.ts                     # API class
  utils/                       # api-res, specHelpers, apiVersionRouter, authHandler, rateLimiter, …
                               # (Service utilities, below), shared-models/
  versions/v1/
    index.ts                   # openAPIConfig + APIv1Router
    docs/index.ts              # DOCS_TAGS
    middleware/auth.ts         # authMiddlewareV1
    routes/
      auth/                    # POST /login (+ /login/second-factor…), GET /methods, GET /session, POST /logout
        reset-password/        # POST /request, POST / (use the link)
        invitations/  signup/  email/  passkey/  oidc/
      account/                 # session guard; GET, PUT /; PUT /password; POST /delete
        apikeys/               # GET /, POST /, GET /:apiKeyID, DELETE /:apiKeyID
        preferences/           # GET / (all), GET /onboarding, PUT /onboarding
        sessions/  email/  two-factor/ (path /2fa)  passkeys/  oidc/
      admin/                   # admin guard (user_role === "admin")
        users/                 # GET, POST /; GET /list; GET, PUT, DELETE /:userId; actions such as POST /:userId/disable
        invitations/  signups/  audit-log/
```

So the full paths are `/v1/auth/login`, `/v1/account/apikeys/:apiKeyID`, `/v1/admin/users/:userId`,
and so on (prefixed with `/api` in the full-stack shape). [10](10-auth.md) describes the auth,
account and admin routes.

Each router is a plain `Hono` with a `basePath`; sub-routers are mounted at the end of the parent
file with a dynamic import, and their `basePath` is relative to the parent's:

```ts
// routes/account/index.ts
export const router = new Hono().basePath("/account");
// … guard + routes …
router.route("/", (await import("./apikeys")).router);
router.route("/", (await import("./preferences")).router);
```

Register each endpoint as **`APIRouteSpec.*` first, then `zValidator(...)`, then the handler**. The
validator is hono-openapi's `validator` — there is no `zValidator` export, so alias it on import
(some template files import it as plain `validator`; it is the same function). The whole
preferences router ([`routes/account/preferences/index.ts`](../templates/backend-service/src/api/versions/v1/routes/account/preferences/index.ts),
GET-all route trimmed):

```ts
import { Hono } from "hono";
import { validator as zValidator } from "hono-openapi";
import { APIResponse } from "../../../../../utils/api-res";
import { AuthHandler } from "../../../../../utils/authHandler";
import { UserPreferencesHandler } from "../../../../../utils/preferences";
import { APIResponseSpec, APIRouteSpec } from "../../../../../utils/specHelpers";
import { DOCS_TAGS } from "../../../docs";
import { AccountPreferencesModel } from "./model";

export const router = new Hono().basePath("/preferences");

router.get(
	"/onboarding",

	APIRouteSpec.authenticated({
		summary: "Get onboarding state",
		description:
			"Retrieve whether the authenticated user has completed the one-time, platform-wide welcome onboarding.",
		tags: [DOCS_TAGS.ACCOUNT_PREFERENCES],

		responses: APIResponseSpec.describeBasic(
			APIResponseSpec.success(
				"Onboarding state retrieved successfully",
				AccountPreferencesModel.Onboarding.Response,
			),
		),
	}),

	async (c) => {
		const authContext = AuthHandler.AuthContext.getAsSession(c);

		const preference = await UserPreferencesHandler.getOnboarding(authContext.user_id);

		return APIResponse.success(c, "Onboarding state retrieved successfully", preference);
	},
);

router.put(
	"/onboarding",

	APIRouteSpec.authenticated({
		summary: "Update onboarding state",
		description:
			"Set whether the authenticated user has completed the one-time, platform-wide welcome onboarding.",
		tags: [DOCS_TAGS.ACCOUNT_PREFERENCES],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.successNoData("Onboarding state updated successfully"),
		),
	}),

	zValidator("json", AccountPreferencesModel.Onboarding.Body),

	async (c) => {
		const authContext = AuthHandler.AuthContext.getAsSession(c);

		const body = c.req.valid("json");

		await UserPreferencesHandler.setOnboarding(authContext.user_id, body);

		return APIResponse.successNoData(c, "Onboarding state updated successfully");
	},
);
```

Use `describeWithWrongInputs(...)` whenever the route validates a body, query, or params; it appends
the 400 response. For routes without input use `describeBasic(...)`. See
[05 — API contract](05-api-contract.md) for the response builders and model conventions.

A router whose middleware hands a value to its handlers declares it in Hono's `Variables`, so
`c.set` / `c.get` are typed: the admin user routes use
`new Hono<{ Variables: { targetUser: DB.Models.User } }>()`. Read and write the auth context only
through `AuthHandler.AuthContext.get(c)` / `getAsSession(c)` / `getAsApiKey(c)` / `set(c, ctx)`.
`getAsSession` / `getAsApiKey` are unchecked casts — use them only behind a guard that already
established the context type (the account router's session guard, for example).

### Serving files

A route that sends back bytes it didn't produce itself (an upload, a file from another service)
would otherwise let an uploaded `.html` or `.svg` run scripts in the API's origin. Such a route
sets:

- `Content-Security-Policy: sandbox`, which replaces `API_CSP` (the middleware keeps a header the
  route set);
- `Content-Disposition: attachment` unless the file is meant to be shown in the browser;
- a `Content-Type` the server chose (from an allow-list or its own detection), not the uploader's,
  so `nosniff` keeps the browser from guessing;
- `Cross-Origin-Resource-Policy: same-site`, or `cross-origin` for files other sites may embed.

## Error handling

Do **not** throw inside route handlers to return client errors. Use the typed `APIResponse.*`
helpers so the runtime shape, the OpenAPI spec, and the generated client stay in sync:

```ts
if (!apiKey) {
	return APIResponse.notFound(c, "API key not found");
}
if (authContext.user_role !== "admin") {
	return APIResponse.forbidden(c, "This endpoint is restricted to administrators");
}
```

Unexpected failures are either caught in the handler (`Logger.error(...)` +
`APIResponse.serverError(c, "Failed to …")`, the template's pattern around transactions) or bubble
up to `onError`, which logs and returns `{ success: false, code: 500, message: "Internal Server
Error" }`.

Validation errors take two paths — know both:

- **Malformed JSON** (and other `HTTPException`s) go through `onError` and return the envelope
  `{ success: false, code: 400, message: "Your input is invalid" }`.
- **Schema failures** from `zValidator` are answered directly by `@hono/standard-validator` with
  status 400 and its own body, `{ success: false, error: [/* Zod issues */], data: <the input> }` —
  **not** the envelope (no `code`/`message`), and it echoes the input and the issues. The templates
  accept this; if a project needs the envelope here, pass a hook as the validator's third argument
  that returns `APIResponse.badRequest(...)`.

## Authentication middleware

Auth is covered in detail in [10 — Authentication](10-auth.md). The short form:

- `authMiddlewareV1` ([`shared/backend/src/api/versions/v1/middleware/auth.ts`](../shared/backend/src/api/versions/v1/middleware/auth.ts))
  runs on every `/v1` request (`router.use(authMiddlewareV1)`).
- No `Authorization` header → an `unauthenticated` context, request continues.
- A non-Bearer header or an unknown/expired token → 401 (`"Invalid Authorization header"` /
  `"Invalid or expired token"`), **except** on the public auth paths (`/v1/auth/login…`,
  `/v1/auth/signup…`, `/v1/auth/reset-password…`, `/v1/auth/invitations…`, `/v1/auth/email…`,
  `/v1/auth/methods`, `/v1/auth/passkey…`, `/v1/auth/oidc…`), where the request continues as
  `unauthenticated` so a stale cookie can't lock anyone out. They match whole path segments
  (`/v1/auth/login/second-factor` is one, `/v1/auth/login-history` wouldn't be). The path check
  starts at `/v1/`, so it also works under `/api`.
- A valid token → `AuthHandler.AuthContext.set(c, ctx)` with the session or API-key row.

**Enforcement lives in router guards and handlers**, not in the middleware. The admin guard
([`routes/admin/index.ts`](../templates/backend-service/src/api/versions/v1/routes/admin/index.ts)):

```ts
export const router = new Hono().basePath("/admin");

router.use("*", async (c, next) => {
	const authContext = AuthHandler.AuthContext.get(c);

	if (authContext.type === "unauthenticated") {
		return APIResponse.unauthorized(c, "Authentication required");
	}

	if (authContext.user_role !== "admin") {
		return APIResponse.forbidden(c, "This endpoint is restricted to administrators");
	}

	await next();
});
```

The account router has the same kind of guard, but session-only
(`authContext.type !== "session"` → 401 `"Your Auth Context is not a session"`). Mark bearer routes
with `APIRouteSpec.authenticated(...)` and public ones with `APIRouteSpec.unauthenticated(...)` so
the spec matches.

## OpenAPI setup

The spec is generated per version router by `openAPIRouteHandler(versionRouter.router,
versionRouter.openAPIConfig)` from the `describeRoute` metadata that `APIRouteSpec.*` attaches. The
OpenAPI JSON is the contract; the frontend client is generated from it (see
[05 — API contract](05-api-contract.md)).

Everything document-level goes under `openAPIConfig.documentation` — the security scheme under
`documentation.components` (from `versions/v1/index.ts`, trimmed):

```ts
documentation: {
	info: { /* title, version, description */ },
	components: {
		securitySchemes: {
			bearerAuth: {
				type: "http",
				scheme: "bearer",
				description: "Enter your bearer token in the format **Bearer &lt;token&gt;**",
			},
		},
	},
	security: [{ bearerAuth: [] }],
	servers: [
		{
			url: `http://localhost:${AppConstants.APP_API_DEFAULT_PORT}/v1`,
			description: "Local development server",
		},
		{ url: `${AppConstants.APP_API_DEFAULT_PROD_URL}/v1`, description: "Production server" },
	],
	"x-tagGroups": [
		{
			name: "Account & Authentication",
			tags: [
				DOCS_TAGS.ACCOUNT,
				DOCS_TAGS.ACCOUNT_API_KEYS,
				DOCS_TAGS.ACCOUNT_PREFERENCES,
				DOCS_TAGS.AUTHENTICATION,
			],
		},
		{ name: DOCS_TAGS.ADMIN_API.BASE, tags: [DOCS_TAGS.ADMIN_API.USERS] },
	],
	tags: [
		{ name: DOCS_TAGS.ACCOUNT, description: "Endpoints for user account management" },
		{
			name: DOCS_TAGS.ACCOUNT_API_KEYS,
			// @ts-ignore
			"x-displayName": "API Keys",
			summary: "API Keys",
			parent: DOCS_TAGS.ACCOUNT,
			description: "Endpoints for managing account API keys",
		},
		// … one entry per tag
	],
},
```

- **No `bearerFormat`.** The tokens are opaque, not JWTs; see
  [17 — Decisions](17-decisions.md#12-opaque-bearer-tokens-not-jwt).
- Routes reference tags through the `DOCS_TAGS` constant
  ([`versions/v1/docs/index.ts`](../templates/backend-service/src/api/versions/v1/docs/index.ts)).
  The `tags` and `x-tagGroups` entries reference the same constants instead of repeating the
  strings, and a test in `tests/api-routes-v1.test.ts` fails when an operation uses an undeclared
  tag or a declared tag has no operations.
- `APIRouteSpec.authenticated(...)` adds `security: [{ bearerAuth: [] }]` to the operation;
  `APIRouteSpec.unauthenticated(...)` sets `security: []`.

## Mounting Hono in Nitro

For the full-stack Nuxt shape (see [01 — Project structure](01-project-structure.md)), the same
`API` class (`server/lib/api/index.ts`, identical to the backend-service file) runs **inside Nitro**.
Three things change:

1. **No `Main`.** Nitro owns the process. `server/plugins/startup.ts` runs the same init sequence
   once at boot — without `API.start()`. Nitro doesn't await async plugins, so the server already
   listens while it runs (`/api/**` answers 503 until `API.init()`). The shutdown is registered on
   Nitro's `close` hook **and**, in production builds, on `SIGINT`/`SIGTERM`/`uncaughtException`/
   `unhandledRejection`: the Bun preset's server entry (`nuxt build --preset bun`) installs no signal
   or error handlers and never calls the `close` hook, so without them `docker stop` would kill
   running tasks mid-step and never close the DB. `import.meta.dev` keeps them out of `nuxt dev`,
   whose Nitro worker is reloaded (and does call `close`).
2. **A catch-all Nitro route** (`server/routes/api/[...].ts`) mounts `API.getApp()` at `/api` in a
   wrapper Hono app and forwards each request. Endpoints become `/api/v1/<resource>`,
   `/api/health`, `/api/docs/v1`.
3. **Config has no `API_HOST` / `API_PORT`** — Nitro listens on `PORT` (12520 in the template).

[`server/plugins/startup.ts`](../templates/fullstack-nuxt-app/server/plugins/startup.ts) (imports
trimmed):

```ts
import { defineNitroPlugin } from "nitropack/runtime";

// Runs once at Nitro boot — replaces Main.main() from the standalone backend shape.
export default defineNitroPlugin(async (nitroApp) => {
	let shutdownPromise: Promise<boolean> | null = null;

	// Idempotent: every caller awaits the same run. Resolves to false if a step failed.
	function shutdown(reason: string) {
		shutdownPromise ??= (async () => {
			try {
				Logger.log(`Received ${reason}, shutting down...`);

				await CronJobHandler.stopAll();

				await API.stop();

				await EmailService.reset();
				await TaskScheduler.stopProcessing();

				await DB.close();

				Logger.log("Shutdown complete, exiting.");
				return true;
			} catch {
				Logger.critical("Error during shutdown, forcing exit");
				return false;
			}
		})();
		return shutdownPromise;
	}

	nitroApp.hooks.hook("close", async () => {
		await shutdown("close");
	});

	// The Bun preset installs no signal or error handlers and never calls the `close` hook.
	// Registered first: Nitro doesn't await this plugin, so the server already listens during startup.
	if (!import.meta.dev) {
		for (const signal of ["SIGINT", "SIGTERM"] as const) {
			process.once(signal, async () => {
				process.exit((await shutdown(signal)) ? 0 : 1);
			});
		}

		process.once("uncaughtException", async (error) => {
			Logger.critical(
				`Uncaught Exception:\n${Error.isError(error) ? (error.stack ?? error.message) : error}`,
			);
			await shutdown("uncaughtException");
			process.exit(1);
		});

		process.once("unhandledRejection", async (reason) => {
			Logger.critical(
				`Unhandled Rejection:\n${Error.isError(reason) ? (reason.stack ?? reason.message) : reason}`,
			);
			await shutdown("unhandledRejection");
			process.exit(1);
		});
	}

	const config = await ConfigHandler.loadConfig();

	Logger.setLogLevel(config.LOG_LEVEL ?? "info");
	Logger.log(`Starting ${AppConstants.APP_NAME}...`);

	await DB.init(
		config.DB_PATH,
		config.DB_AUTO_MIGRATE,
		config.CONFIG_BASE_DIR,
		config.DB_MIGRATION_DIR,
	);

	await Utils.ensureDirectoryExists(config.LOG_DIR ?? "./data/logs");

	await EmailService.init();

	await CronJobHandler.init();
	await CronJobHandler.startAll();

	// Not awaited: it runs the queued tasks to completion. Started before the API so that no
	// request can enqueue first (TaskHandler then skips loading the stored pending/paused tasks).
	TaskScheduler.processQueue().catch((err) => {
		Logger.error("Task queue processing failed:", err);
	});

	await API.init([config.APP_URL], config.API_DISABLE_DOCS === true);
});
```

[`server/routes/api/[...].ts`](../templates/fullstack-nuxt-app/server/routes/api/%5B...%5D.ts) — the
bridge from Nitro to Hono:

```ts
import { defineEventHandler, getRequestIP, setResponseStatus, toWebRequest } from "h3";
import { Hono } from "hono";
import { API } from "../../lib/api";

let wrapper: Hono | null = null;

// Only cache the wrapper once `API.getApp()` succeeds. A request that arrives while
// `server/plugins/startup.ts` is still running `API.init()` must not cache an empty router.
function getWrapper(): Hono | null {
	if (wrapper) return wrapper;
	try {
		const app = new Hono();
		app.route("/api", API.getApp());
		wrapper = app;
		return wrapper;
	} catch {
		return null;
	}
}

export default defineEventHandler(async (event) => {
	const app = getWrapper();
	if (!app) {
		setResponseStatus(event, 503);
		return {
			success: false,
			code: 503,
			message: "API is starting, please retry shortly",
		};
	}

	return app.fetch(toWebRequest(event), { clientIP: getRequestIP(event) });
});
```

- **Use `toWebRequest(event)`, not a hand-built `Request` with `readRawBody(event)`.**
  `readRawBody` decodes the body as UTF-8 unless called with `false`, which corrupts every binary
  upload (files, `multipart/form-data`). It also throws 405 for methods without a body, so CORS
  preflights (`OPTIONS`) never reach Hono's `cors()`. `toWebRequest` passes the bytes through and
  gives bodiless methods no body.
- The `{ clientIP }` env binding feeds `getClientIP(c)`
  ([10](10-auth.md#client-address)). Under the Bun preset `getRequestIP(event)` is always
  `undefined` — Nitro passes h3 a mock request without a socket address — so production relies on
  `API_TRUST_PROXY`; the binding only carries a value under `nuxt dev`.

The relevant [`nuxt.config.ts`](../templates/fullstack-nuxt-app/nuxt.config.ts) bits:

```ts
nitro: {
	rollupConfig: {
		external: ["bun:sqlite"],

		output: {
			banner: (function () {
				const mappings = {
					APPPREFIX_APP_URL: "APP_URL",
				};

				const bannerCode = `
					(function () {
						const mappings = ${JSON.stringify(mappings)};
						const env = globalThis.process?.env ?? {};
						for (const [envName, runtimeName] of Object.entries(mappings)) {
							if (!env['NUXT_PUBLIC_' + runtimeName] && env[envName]) {
								env['NUXT_PUBLIC_' + runtimeName] = env[envName];
							}
						}
					})();
				`;

				return bannerCode.replace(/^\s+|\s+$/g, "").replace(/\n\s*/g, " ");
			})(),
		},
	},

	esbuild: {
		options: {
			target: "esnext",
		},
	},
},

runtimeConfig: {
	public: {
		//@ts-ignore
		appUrl: process.env.APPPREFIX_APP_URL || "http://localhost:12520",
	},
},

routeRules: {
	"/dashboard/**": { ssr: false },
	"/auth/**": { ssr: false },
	"/**": { ssr: true },
},
```

Notes:

- `rollupConfig.external: ["bun:sqlite"]` keeps Nitro from bundling the native SQLite binding;
  `target: "esnext"` keeps modern syntax such as the route modules' top-level `await` intact.
- One env var drives both sides: the Nitro banner copies `APPPREFIX_APP_URL` →
  `NUXT_PUBLIC_APP_URL` at server start (API side: CORS, reset links; browser side: the runtime
  override of `public.appUrl` the API client uses). Set `NUXT_PUBLIC_APP_URL` only to override the
  prefixed value — see `docker/Dockerfile`.
- While the startup plugin is still running, `/api/**` answers 503 (an error envelope without
  `data`); the wrapper is cached only after `API.getApp()` succeeds.
- Bare `/api` is not routed (Nitro's `[...]` catch-all needs `/api/…`); open the docs at
  `/api/docs/v1`. The client is generated in-process, not over HTTP (see
  [05 — API contract](05-api-contract.md#generating-the-frontend-client)).
- In the full-stack template `AppConstants.APP_API_DEFAULT_PORT` is the Nitro port (12520) and
  `APP_API_DEFAULT_PROD_URL` the app's own URL (no `api.` subdomain); `openAPIConfig.servers`
  appends `/api/v1` to both. Set `APP_API_DEFAULT_PROD_URL` to your production origin.
- Tests drive `API.getApp()` directly — no Nitro, no `/api` prefix, no `API.start()`
  (`makeAPIRequest("/v1/...")`).
- **`server/lib/**` stays Nitro-free** — no `nitropack/*`, `h3`, `#imports` or auto-imported
  `useStorage`/`useRuntimeConfig`. `bun test`, `scripts/api-client-generate.ts` and the compile
  script import it under plain Bun. Bridge Nitro-only capabilities in `server/plugins/startup.ts`
  (see [Server assets](#server-assets-binary-files)).

### Server assets (binary files)

*Ecosystem pattern (LAVIAC), not part of the templates.* Binary files that server code needs at
runtime (fonts, images, document templates) can't live in `public/` (served to everyone), can't be
read relative to `import.meta.url` (Nitro bundles `server/` into `.output/server/chunks/`) and
shouldn't live in the `data/` volume (not part of the image). Use Nitro's **server assets**:

1. Put the file under `server/assets/<group>/<file>`. Nitro mounts that folder as `assets:server`
   by default and bundles it into `.output/` — no `nuxt.config` change.
2. Give the static service that needs it a loader slot, so `server/lib/**` stays Nitro-free:

   ```ts
   export class ReportTemplates {
   	protected static loader: (() => Promise<Uint8Array<ArrayBuffer> | null>) | null = null;

   	static setLoader(loader: () => Promise<Uint8Array<ArrayBuffer> | null>) {
   		this.loader = loader;
   	}

   	static async loadLogo() {
   		return this.loader ? this.loader() : null;
   	}
   }
   ```

3. Register the loader in `server/plugins/startup.ts`, before anything that uses it (tasks,
   `API.init()`):

   ```ts
   import { defineNitroPlugin, useStorage } from "nitropack/runtime";

   ReportTemplates.setLoader(async () => {
   	const raw = await useStorage("assets:server").getItemRaw<Uint8Array>("reports/logo.png");
   	return raw ? new Uint8Array(raw) : null;
   });
   ```

`new Uint8Array(raw)` evens out dev (a `Buffer`) and production (a `Uint8Array`) and yields the
`Uint8Array<ArrayBuffer>` that `Blob`/`fetch` bodies require. Outside Nitro (tests, scripts) no
loader is set, so the service returns `null` and its callers must degrade gracefully. Keep it to
small files: binary assets are inlined into the server bundle as base64; large or mutable data
belongs in the data directory.

### Realtime (WebSocket)

*Ecosystem pattern (MindCode), not part of the templates.* A full-stack Nuxt app that needs
push/streaming adds a WebSocket transport alongside REST. It needs the Bun preset (the templates
build with `nuxt build --preset bun`) and Nitro's experimental WebSocket support:

```ts
export default defineNuxtConfig({
	nitro: {
		experimental: { websocket: true },
	},
});
```

Add a WS route with `defineWebSocketHandler` (crossws) in `server/routes/ws/<name>.ts`, delegating
to your own runner class:

```ts
export default defineWebSocketHandler({
	async open(peer) { await MySessionRunner.handleOpen(peer); },
	async message(peer, message) { await MySessionRunner.handleMessage(peer, message); },
	async close(peer) { await MySessionRunner.handleClose(peer); },
	error(peer, error) { Logger.error("WebSocket error:", error); },
});
```

Drive the work from a static `<Name>SessionRunner` + `<Name>SessionRegistry` pair (the same
static-class house style): the runner routes peers to sessions, the registry holds live state.
**Re-validate the bearer token on every privileged WS message** — don't trust the connection once
it's open. Isolate sessions per user (e.g. under `mindcode/user-{userId}/…`). The frontend talks to
the socket through a `useXxxWebSocketManager` composable; REST is still used for listings/history.

## Compatibility-proxy backend

A service whose job is to be **protocol-compatible with an upstream vendor** (LeiAI API-Gateway
speaking OpenAI/Anthropic) is a documented exception to the CRUD conventions. The rules relax:

- **Responses are vendor-native, not the envelope.** `/v1/chat/completions` returns
  `{ object: "list", data: [...] }`; Anthropic errors return `{ type: "error", error: { type, message } }`.
  The `{ success, code, message, data }` envelope applies **only to `/health` and control-plane
  endpoints**.
- **No `hono-openapi` / no `zValidator` / no Drizzle.** Request validation is manual `JSON.parse` +
  field checks; config lives in Zod-validated JSON files (`gateway.json`, `api-keys.json`), not a DB.
- **Auth is gateway API keys**, not session tokens. `Authorization: Bearer <key>` **or**
  `x-api-key: <key>` (match the client style); per-key model scoping via `allowedModels` **or**
  `denyModels` (mutually exclusive), checked per-route. Error shape is chosen to match the client
  (Anthropic-style vs OpenAI-style).
- The static `API` class + `onError` + versioned-router skeleton still apply; the `prettyJSON` and
  `cors` middleware may be dropped if the proxy is not browser-facing.

This is a special case, not the default. Record the choice in the project's `CLAUDE.md` and
[17 — Decisions › Compatibility-proxy backends](17-decisions.md#14-compatibility-proxy-backends-are-a-noted-exception).

## Service utilities

Besides the HTTP stack, the template ships a set of static service classes. They are **feature
modules — template-only, not in `shared/`**; copy them from the template when you need them (the
full-stack template has the same files under `server/lib/`). Links go to the backend-service copy.

| Utility | File | What it does |
| --- | --- | --- |
| `EmailService` | [`src/api/utils/email.ts`](../templates/backend-service/src/api/utils/email.ts) | nodemailer wrapper. `init()` reads `SMTP_*`; without `SMTP_HOST` it logs a warning and stays disabled. `init(transporter)` injects a test transport. `isEnabled()`, `getFrom()`, `reset()`, and one method per mail, such as `sendPasswordResetEmail(to, rawToken)`: it logs a failure, never throws, and resolves to whether the server accepted the mail; `renderEmail` lays a mail out and escapes every value (`escapeHtml`). Links put their token in the fragment (`#token=…`, [10 › Links with a token](10-auth.md#links-with-a-token)); `notifySecurityChange(userID, change, tx)` sends a security notice once the change has committed ([10 › Security notices](10-auth.md#security-notices)). |
| `TaskScheduler` | [`src/tasks/`](../templates/backend-service/src/tasks/) | `@cleverjs/utils` `TaskHandler` persisted in `scheduled_tasks` (+ `scheduled_tasks_paused_state`). Register task functions in the `Registry` (`sampleTask.ts` shows the shape); `processQueue()` at startup (not awaited) resumes pending and paused tasks, and runs again the ones a restart stopped while they ran (stored as `running`, `storeRunningStatus`); a task whose function is no longer registered fails with a message (`@cleverjs/utils` ≥ 1.2.6); `TaskScheduler.enqueueTask(fn, args, { created_by_user_id }, { storeLogs?, autoDelete? })` queues work and returns the task ID (`TaskQueueUtils` and its two-step `createPendingTaskRecord` / `activatePendingTask` are deprecated). Per-task logs (`storeLogs`) go to `<LOG_DIR>/tasks/task-<id>.log`; a log file that can't be opened is reported via `Logger` and doesn't affect the task. |
| `CronJobHandler` | [`src/utils/cron.ts`](../templates/backend-service/src/utils/cron.ts) | Wraps `Bun.cron`. Declare jobs in `init()`; the template ships one, the nightly `Housekeeping.run()` at 03:30. `new CronJob(expression, fn, { timezone })` reads the expression in an IANA time zone (default: the server's). `startAll()` / `stopAll()`. A job that throws is logged and runs again at its next tick — a rejected `Bun.cron` callback would otherwise end the process. |
| `Housekeeping` | [`src/utils/housekeeping.ts`](../templates/backend-service/src/utils/housekeeping.ts) | `run(now?)` deletes ended sessions, expired password-reset, sign-up and email links, expired sign-ups and long-expired invitations, clears the address of long-accepted invitations, and applies the audit log's retention (`AUDIT_LOG_RETENTION_DAYS`, `AUDIT_LOG_IP_RETENTION_DAYS`), in one transaction, and logs what it removed. Correctness doesn't depend on it (expired rows are refused where they are read); it keeps the tables small and personal data no longer than configured. Add rows of your own features here. |
| `Invitations` | [`src/api/utils/invitations.ts`](../templates/backend-service/src/api/utils/invitations.ts) | Admin invitations: token creation and SHA3-256 hash, `findOpen(token)`, `statusOf`, `deliver` (email, or the link back to the admin), `inviterCanInvite(invitation)`, and `revokeSentBy(c, adminID, reason, tx)` for an admin who can no longer invite. See [10 › Invitations](10-auth.md#invitations). |
| `Altcha` | [`src/api/utils/altcha.ts`](../templates/backend-service/src/api/utils/altcha.ts) | The sign-up bot check (`altcha-lib`): `isEnabled()`, `createChallenge()`, `verify(payload)` (each answer once), `difficulty`. See [10 › Registration](10-auth.md#registration). |
| `Passkeys` | [`src/api/utils/passkeys.ts`](../templates/backend-service/src/api/utils/passkeys.ts) | WebAuthn with `@simplewebauthn/server`: options (`registrationOptions`, `authenticationOptions`) and verification (`verifyRegistration`, `verifyAuthentication`) for adding a passkey, signing in and confirming; a challenge works once and only for its purpose; `recordUse` in the caller's transaction. See [10 › Passkeys](10-auth.md#passkeys). |
| `TwoFactor` | [`src/api/utils/twoFactor.ts`](../templates/backend-service/src/api/utils/twoFactor.ts) | Second factors: `methods(userID)`, `check(userID, method, code)`, TOTP setup (expires after 15 minutes) and secret encryption, recovery codes, the pending sign-ins between password and code (`startSignIn`, `findSignIn`, `finishSignIn`), the account's count of wrong codes (`tryCodeAttempt`), and `isConfirmed(session)` for sensitive actions. See [10 › Two-factor authentication](10-auth.md#two-factor-authentication). |
| `OIDC` | [`src/api/utils/oidc.ts`](../templates/backend-service/src/api/utils/oidc.ts) | Sign-in with OpenID Connect providers (`openid-client`): the providers from the settings, `start` / `finish` of a sign-in or a link, the links by issuer and `sub` and the provider each belongs to (`providerOf`), `lockedProfileFields`, `syncProfile`, `createUser`. See [10 › Sign-in with a provider](10-auth.md#sign-in-with-a-provider). |
| `BoundedStore` | [`src/api/utils/boundedStore.ts`](../templates/backend-service/src/api/utils/boundedStore.ts) | Short-lived entries in process memory: each expires, an owner may keep a few, and a full store drops the oldest entry of the group that holds the most to take a new one. Not for anything that must not disappear early. Holds the pending sign-ins, passkey challenges and provider flows. See [10 › State in memory](10-auth.md#state-in-memory). |
| `Registration` | [`src/api/utils/registration.ts`](../templates/backend-service/src/api/utils/registration.ts) | `mode()` (`AUTH_REGISTRATION`, or `closed` without email or password sign-in), `isAllowedEmail`, `findSignupLink(token, tx)`, `awaitingApproval()` (the condition for sign-ups that wait for an admin), `cancelEmailChange(userID, tx)`, the links' token and SHA3-256 hash and their lifetimes. See [10 › Registration](10-auth.md#registration) and [› Email addresses](10-auth.md#email-addresses). |
| `RuntimeMetadata` | [`src/api/utils/metadata.ts`](../templates/backend-service/src/api/utils/metadata.ts) | Global key/value store in the `metadata` table, one Zod schema per key; protected `getMetadata(key)` (a key without a row reads as its schema default; nothing is written — the deprecated `getMetadata(key, createIfNotFound)` overload keeps the old behaviour: `true` writes the default, `false` throws) / `setMetadata(key, data)` (validates, then upserts) — subclass or extend with typed accessors. |
| `UserPreferences` / `UserPreferencesHandler` | [`src/api/utils/preferences.ts`](../templates/backend-service/src/api/utils/preferences.ts) | Per-user key/value store in `user_preferences`, one Zod schema per key (per-field defaults). `get`, `getAll` (fills defaults, drops unknown keys), `set` (upsert), `deleteAllForUser`, typed `getOnboarding` / `setOnboarding`. Add a key to `UserPreferences.schemas`, then a typed getter/setter and a route. |
| `LCrypt` & co. | [`src/utils/crypto/`](../templates/backend-service/src/utils/crypto/) | `LCrypt.sha256()` — **SHA3-256** despite the name — `randomBytes()`, secp256k1 keys/sign/recover/ECDH, AES-256-GCM `encryptData`/`decryptData`; `ObjectEncryption.encrypt/decrypt(obj, key)`; `PublicKey`/`PrivateKey`/`KeyPair`, `Signature`. |
| `AppConstants` | [`shared/backend/src/utils/constants.ts`](../shared/backend/src/utils/constants.ts) | `APP_NAME`, `APP_ENV_PREFIX` (`APPPREFIX`), `APP_KEYS_PREFIX` (`appprefix`), `APP_API_DEFAULT_PORT`, `APP_API_DEFAULT_PROD_URL`, `DEFAULT_EMAIL_FROM_HOST`, `DEFAULT_SMTP_FROM`, `BINARY_NAME`. Core file (in `shared/`). |
| `AuditLog` | [`shared/backend/src/api/utils/auditLog.ts`](../shared/backend/src/api/utils/auditLog.ts) | The security trail: `record(c, event, tx)` inside the change's transaction, `recordFailure(c, event)` for refused attempts (limited per client; what is left out reaches the application log only, and one entry says so), each entry also logged after commit with ids, codes and types only. See [10 › Audit log](10-auth.md#audit-log). Core file (in `shared/`). |
| `RateLimiter` | [`shared/backend/src/api/utils/rateLimiter.ts`](../shared/backend/src/api/utils/rateLimiter.ts) | In-memory fixed-window counter per key: `isLimited` + `hit` (or `tryHit`) in one synchronous step, `release` / `clear` to take attempts back, `retryAfterSeconds` for `Retry-After`; expired windows purged, at most `maxKeys` (100 000) keys. Key clients with `getClientKey(c)`, and skip a per-client limit when it is `null` (the address is unknown). Behind every limit of the auth routes (login, codes, current passwords, reset links, sign-ups, …). Core file (in `shared/`). |
| `SecurityHeaders` | [`shared/backend/src/api/utils/securityHeaders.ts`](../shared/backend/src/api/utils/securityHeaders.ts) | `BASE` headers and `API_CSP`, added to every API response by `SecurityHeaders.middleware()` (the first middleware in `API.init`); a header the route set itself wins. See [14 › Security headers](14-deployment.md#security-headers). Core file (in `shared/`). |
| `Utils` | [`shared/backend/src/utils/index.ts`](../shared/backend/src/utils/index.ts) | `getRandomU32`, `splitNTimes(Reverse)`, `mergeObjects`, `sleep`, `ensureDirectoryExists`, `asExact`. Core file (in `shared/`). |
| Shared models | [`src/api/utils/shared-models/`](../templates/backend-service/src/api/utils/shared-models/) | `UserDataPolicies.Username` / `.Password` / `.isCommonPassword` (with `commonPasswords.ts`), `UserAccountSettings.Roles` / `.Role`, `ApiHelperModels.ListAll.Query` / `.QueryWithSearch` (limit/offset/order paging). |

Every DB-touching method on these classes takes an optional trailing `tx: DrizzleDB = DB.instance()`
so it can join a caller's transaction; the ones that write run synchronously, as a `DB.transaction`
callback requires (see [08 — Database](08-database.md#transaction-boundaries)).

## Environment, config, and logging

- Load config at startup with `ConfigHandler` from
  [`shared/backend/src/utils/config.ts`](../shared/backend/src/utils/config.ts); env names are
  `APPPREFIX_<KEY>`.
- Set the log level from `APPPREFIX_LOG_LEVEL` right after loading config.
- Use the backend [`Logger`](../shared/backend/src/utils/logger.ts) everywhere; never raw
  `console.log` in production code.
- Store secrets (tokens, DB paths, SMTP credentials) only in env vars, never in code.

See [09 — Config & logging](09-config-and-logging.md).

## Testing routes

Use `makeAPIRequest(path, opts?, expectedCode?)` from
[`shared/backend/tests/helpers/api.ts`](../shared/backend/tests/helpers/api.ts). It calls
`API.getApp().request(...)` in-process, asserts the status, and returns the response's `data`
(validated against `expectedBodySchema` when given):

```ts
const data = await makeAPIRequest("/v1/auth/session", {
	authToken: session_token,
	expectedBodySchema: AuthModel.Session.Response,
});

expect(data.user_id).toBe(testUser.id);

await makeAPIRequest("/v1/admin/users", {}, 401);
```

See [12 — Testing](12-testing.md) for the harness (bunfig preload, temp DB, seed helpers).

## Database touch points

Route handlers go through `DB.instance()` and the tables in `DB.Tables.*` (row types in
`DB.Models.*`); they import query operators (`eq`, `and`, …) from `drizzle-orm`, never table
builders from `drizzle-orm/sqlite-core`. Column helpers and the `DrizzleDB` type are in
[`shared/backend/src/db/utils.ts`](../shared/backend/src/db/utils.ts). See
[08 — Database](08-database.md).

## Checklist

- [ ] `Main.main()` registers its signal/exception handlers first, then runs config → log level →
  DB → email → cron → task queue (not awaited) → `API.init` → `API.start`, and shuts down inline
  in reverse. *(Full-stack Nuxt shape: `server/plugins/startup.ts` registers the shutdown on the
  Nitro `close` hook plus, in production, the signal/exception handlers — first, then the same
  sequence; see [Mounting Hono in Nitro](#mounting-hono-in-nitro).)*
- [ ] `API` is a static class: `init(frontendUrls, disableDocs)`, `start(port, hostname)`, `stop()`,
  `getApp()`; security headers + prettyJSON + CORS + `onError`; `/health` at the root; `start()`
  serves the API under `/api` too and caps bodies at `MAX_REQUEST_BODY_SIZE`.
- [ ] Routes that serve uploaded or proxied bytes set `CSP: sandbox`, `Content-Disposition`, their
  own `Content-Type` and CORP ([Serving files](#serving-files)).
- [ ] Each version is an `APIVersionRouter` subclass with `openAPIConfig.documentation` and one
  router that runs `authMiddlewareV1`.
- [ ] Routers are `new Hono().basePath(...)`; sub-routers mounted via `router.route("/", (await
  import(...)).router)`.
- [ ] Endpoints are `APIRouteSpec.*` → `zValidator(...)` → handler returning `APIResponse.*`.
- [ ] `APIRouteSpec.authenticated` for bearer routes, `unauthenticated` for public routes; access is
  enforced by router guards / handlers.
- [ ] `bearerAuth` is `type: http, scheme: bearer` with no `bearerFormat`; `DOCS_TAGS` match the
  declared `tags`.
- [ ] OpenAPI JSON at `/docs/v1/openapi`, Scalar at `/docs/v1` (relative spec URL), both off with
  `API_DISABLE_DOCS`.
- [ ] Hand-written route clients do not exist; the frontend client is generated.
