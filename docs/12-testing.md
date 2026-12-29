# 12 — Testing

## Test runner

All tests run with `bun:test`:

```bash
bun run test      # = bun test
bun run test:ci   # + coverage table and a JUnit report in ./junit.xml (what GitLab CI runs)
```

Test files are named `*.test.ts` and live in the project's root **`tests/`** directory, with
helpers in `tests/helpers/`. Every template ships at least one test so `bun test` and the `tests/`
type-check pass from day one.

In this style-guide repo, `bun run test` at the root runs two tests of its own (the templates' own
tests run inside each template):

- `tests/mirrors.test.ts` fails when a copy no longer matches its original: `shared/` against the
  templates; the full-stack template's API, frontend, generated API client, tests and scripts
  against backend-service and nuxt-app; the CLI tool's compile script against backend-service. The
  differences that are on purpose are listed in the test, each as the edit that turns the original
  into the copy, with the reason.
- `tests/messages.test.ts` fails when the frontend no longer recognises something the backend sends:
  the two messages that ask for a second factor or a new sign-in, and the audit log's actions, which
  each need a label in `app/utils/auditLog.ts`.

| Template | Tests | Preload |
| --- | --- | --- |
| `backend-service` | `tests/{accounts,account-security,admin-actions,api-routes-v1,audit-log,bounded-store,email,foundations,invitations,local-login,oidc,passkeys,registration,second-factor-limits,security-notices,security-rules,two-factor}.test.ts` + `tests/helpers/{api,preload,seed,memory-transport,passkey,oidc-provider,accounts,second-factor}.ts` (`passkey.ts`: a software authenticator; `oidc-provider.ts`: an OpenID Connect provider on port 12540, with the providers in `oidc-providers.json`; `accounts.ts` and `second-factor.ts`: below) | `bunfig.toml` → `tests/helpers/preload.ts` |
| `fullstack-nuxt-app` | copies of both: backend-service's tests and helpers (importing `../server/lib/`) + nuxt-app's | the same |
| `nuxt-app` | `tests/{safe-redirect-path,audit-log-display,format,account-rules,link-token,route-guard,second-factor-confirmation,composables}.test.ts` + `tests/helpers/nuxt.ts` ([Frontend tests](#frontend-tests)) | none |
| `static-site`, `cli-tool` | placeholder `tests/basic.test.ts` | none |
| `static-site-with-docs` | placeholder `tests/basic.test.ts` + `tests/code-icons.test.ts` (code-block labels in `content/` map to Lucide icons) + `tests/docs-nav.test.ts` (`app/data/docs.ts` and the Markdown files in `content/docs/` list the same pages) | none |

## Service test harness (`bunfig.toml` preload)

Services register the preload in `bunfig.toml`
([`shared/config/bunfig.toml`](../shared/config/bunfig.toml)):

```toml
[test]
preload = ["./tests/helpers/preload.ts"]
# Keep the test harness out of the coverage numbers (`bun run test:ci`).
coveragePathIgnorePatterns = ["tests/**"]
```

[`tests/helpers/preload.ts`](../shared/backend/tests/helpers/preload.ts) registers **module-level**
`beforeAll` / `afterAll` hooks, so they wrap the whole test run (trimmed):

```ts
let TMP_ROOT: string | null = null;

beforeAll(async () => {
	TMP_ROOT = await createIsolatedDataDir(); // fs.mkdtemp("<cwd>/tmp-data-")

	setTestEnv(TMP_ROOT); // APPPREFIX_* env vars, typed `satisfies ENVConfigLike`

	const config = await ConfigHandler.loadConfig();

	await DB.init(path.join(TMP_ROOT, "db.sqlite"), true, TMP_ROOT, "./drizzle/migrations");

	// EmailService is NOT initialised here — tests that need it call
	// EmailService.init(mockTransport) in their own beforeAll.

	await API.init([config.APP_URL], false);

	await API.start(12500, "::");
});

afterAll(async () => {
	await API.stop();

	await DB.close();

	if (TMP_ROOT) {
		await removeDirWithRetry(TMP_ROOT);
	}
});
```

- Each run gets a fresh `tmp-data-*` directory in the project root with a real SQLite file: the
  real migrations and the initial-admin seed run, and the directory is deleted afterwards
  (`removeDirWithRetry` retries around Windows `EBUSY`). `tmp-data-*` is gitignored; a crashed run
  can leave one behind — delete it.
- `setTestEnv` points `DB_PATH`, `LOG_DIR`, and `CONFIG_BASE_DIR` into the temp directory and sets
  the rest of the config (docs enabled, SMTP pointed at `127.0.0.1:12587`).
- The backend-service preload also calls `API.start(12500, "::")`, so stop a running `bun run dev`
  on port 12500 before `bun test`. Only the tests of `API.start()` need that server; all other
  requests go through `API.getApp()` in-process, so the full-stack preload starts none (the call is
  commented out).

## `makeAPIRequest`

[`tests/helpers/api.ts`](../shared/backend/tests/helpers/api.ts):

```ts
export async function makeAPIRequest<ReturnBody = any>(
	path: string,
	opts: {
		method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
		authToken?: string;
		body?: Record<string, any>;
		expectedBodySchema?: ZodType<ReturnBody>;
		additionalOptions?: RequestInit;
	} = {},
	expectedCode?: number,
) { /* … */ }
```

- Calls `API.getApp().request(path, options)` — in-process, no network. Paths start at `/v1/…`,
  also in the full-stack template (no `/api` prefix).
- Sets `Content-Type: application/json` when `body` is given and `Authorization: Bearer <authToken>`
  when `authToken` is given; `additionalOptions.headers` are merged on top.
- Asserts the status with bun's `expect`: one of `200, 201, 202, 204` when `expectedCode` is
  omitted, otherwise exactly `expectedCode`. On a mismatch it logs the response body first.
- Returns the envelope's **`data`** (not the whole body). With `expectedBodySchema` it asserts that
  `data` parses and returns the parsed value, typed as the schema's output.
- To assert on `success` / `message`, call `API.getApp().request(...)` directly (the `/health` test
  does this).

## Seed helpers

[`tests/helpers/seed.ts`](../shared/backend/tests/helpers/seed.ts):

- `seedUser(role = "user", overrides = {}, password = "TestP@ssw0rd")` inserts a user with a random
  username/email (unless overridden) and a real `Bun.password` hash; returns the row without
  `password_hash`, plus `password`.
- `seedSession(userId)` calls `SessionHandler.createSession` and returns `{ token, user_id,
  user_role, created_at, expires_at }`.

Types: `SeededUser`, `SeededSession`.

## Backend route tests

From [`tests/api-routes-v1.test.ts`](../templates/backend-service/tests/api-routes-v1.test.ts)
(trimmed):

```ts
import { beforeAll, describe, expect, test } from "bun:test";
import { AuthHandler } from "../src/api/utils/authHandler";
import { AuthModel } from "../src/api/versions/v1/routes/auth/model";
import { AppConstants } from "../src/utils/constants";
import { makeAPIRequest } from "./helpers/api";
import { type SeededUser, seedUser } from "./helpers/seed";

let testUser: SeededUser;

beforeAll(async () => {
	testUser = await seedUser("user", { username: "testuser" }, "UserP@ss1");
});

describe("Auth routes and access checks", async () => {
	let session_token: string;

	test("POST /v1/auth/login authenticates and creates session", async () => {
		const data = await makeAPIRequest("/v1/auth/login", {
			method: "POST",
			body: { username: testUser.username, password: testUser.password },
			expectedBodySchema: AuthModel.Login.Response,
		});

		expect(data.token.startsWith(`${AppConstants.APP_KEYS_PREFIX}_sess_`)).toBe(true);

		session_token = data.token;

		const session = await AuthHandler.getAuthContext(data.token);
		expect(session?.user_id).toBe(testUser.id);
	});

	test("GET /v1/auth/session returns current session info", async () => {
		const data = await makeAPIRequest("/v1/auth/session", {
			authToken: session_token,
			expectedBodySchema: AuthModel.Session.Response,
		});

		expect(data.user_id).toBe(testUser.id);
		expect(data.user_role).toBe("user");
	});

	test("GET /v1/admin/users as non-admin fails", async () => {
		// with auth token
		await makeAPIRequest("/v1/admin/users", { authToken: session_token }, 403);

		// without auth token
		await makeAPIRequest("/v1/admin/users", {}, 401);
	});
});
```

Guidelines:

- Validate response `data` with the route's own model (`AuthModel.Login.Response`, …) via
  `expectedBodySchema` — that is the contract coverage.
- Test the failure paths too: wrong credentials (401), wrong role (403), unknown ids (404),
  validation errors (400).
- The in-memory rate limiters (login, password reset) are module-level and persist for the whole
  run. Use a fresh `seedUser(...)` per rate-limit test, as the templates do.
- `app.request()` carries no client address, and without one the routes skip their per-client limits
  ([10 › Client address](10-auth.md#client-address)). A test that asserts such a limit sends from an
  address of its own: `newClientIP()` and `post(path, body, { token, clientIP })` from
  `tests/helpers/second-factor.ts` pass it as the `clientIP` env binding, as the full-stack bridge
  does. So does a test that reads the audit entries of failures: their limit counts all requests
  without an address as one client, for the whole run.
- The [stores in memory](10-auth.md#state-in-memory) are shared by every test file of the run. Don't
  fill one: it would push out the sign-ins of other tests. Test a limit on a store of the test's
  own, as `tests/bounded-store.test.ts` does.
- Writes that follow slow work check the session again
  ([08 › Transaction boundaries](08-database.md#transaction-boundaries)).
  `tests/helpers/accounts.ts` makes the slow work happen: `requestWithSlowBody(path, { token,
  body }, meanwhile)` sends a body that arrives only when the API reads it, after the auth
  middleware, and runs `meanwhile` (a sign-out, a role taken away) then; `whileHashing(meanwhile,
  action)` runs `meanwhile` during the next password hash, `whileVerifying` during the next check of
  a password.
- `tests/helpers/second-factor.ts` covers the second-factor routes: TOTP codes (`totpCode`,
  `wrongTotpCode`), `enableTotp` and `addPasskey` through the API (both return the rotated token),
  `makeConfirmationStale`, `login`, `startSignIn`, `resetLink`, `endSession`, and `countStatuses`
  for requests sent at once (`Promise.all`), which is how the tests check that a limit holds.
- Tests share one DB per run. Don't depend on another file's rows; seed what you need.

## Email tests

[`tests/helpers/memory-transport.ts`](../templates/backend-service/tests/helpers/memory-transport.ts)
builds a nodemailer transport that pushes every mail into an array. Inject it with
`EmailService.init(transport)` and reset afterwards
([`tests/email.test.ts`](../templates/backend-service/tests/email.test.ts), trimmed):

```ts
const capturedEmails: CapturedEmail[] = [];

describe("Password reset email integration", () => {
	beforeAll(() => {
		EmailService.init(createMemoryTransport(capturedEmails));
	});

	afterAll(() => {
		EmailService.reset();
	});

	test("POST /auth/reset-password/request sends email for existing user", async () => {
		const user = await seedUser("user");
		capturedEmails.length = 0;

		await makeAPIRequest(
			"/v1/auth/reset-password/request",
			{ method: "POST", body: { email: user.email } },
			200,
		);

		expect(capturedEmails).toHaveLength(1);
		expect(capturedEmails[0]!.to).toBe(user.email);
		expect(capturedEmails[0]!.subject).toBe(`${AppConstants.APP_NAME} — Password Reset Request`);
	});
});
```

The preload never initialises `EmailService`, so other files run with email disabled; always call
`EmailService.reset()` in `afterAll`.

## Calls to other services

Code that calls another service over HTTP is tested without that service: the tests would depend
on the network and its data, and could change it.

- **A protocol client** (OpenID Connect, anything that discovers, signs or verifies): the test runs
  a small server that plays the other side, so the client code stays as in production.
  [`tests/helpers/oidc-provider.ts`](../templates/backend-service/tests/helpers/oidc-provider.ts) is
  such a provider: `Bun.serve` on its own port, keys made at start, `authorize()` instead of a
  browser at its login page. Its `MockAnswer` makes it misbehave on purpose: refuse, answer with an
  error status, late, or with a body that never ends or breaks off. A timeout is tested with such an
  answer while `AbortSignal.timeout` is shortened with `spyOn`.
- **Plain requests** (a webhook out, a third-party API): the module fetches through a function the
  tests can swap:

```ts
// src/api/utils/http.ts
type Fetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

let fetcher: Fetcher = fetch;

/** `fetch`, or the fake a test set with `setFetcher`. */
export function httpFetch(input: string | URL | Request, init?: RequestInit) {
	return fetcher(input, init);
}

/** For tests: answer every request with `fake`. `setFetcher(fetch)` puts the real one back. */
export function setFetcher(fake: Fetcher) {
	fetcher = fake;
}
```

```ts
// tests/…
setFetcher(async () => Response.json({ status: "ok" }));
try {
	// … the code under test calls httpFetch
} finally {
	setFetcher(fetch);
}
```

## Frontend tests

The frontend tests are those of the `nuxt-app` row above (nuxt-app, fullstack-nuxt-app),
`tests/{code-icons,docs-nav}.test.ts` (static-site-with-docs) and the placeholder test
(static-site); each template's `tsconfig/tsconfig.typecheck.json` type-checks `tests/`.

Plain `bun test` has no Nuxt runtime (no auto-imports, `useState`, `useCookie`), so test
framework-free code first — `app/utils/*`, `app/data/*`, pure helpers — and import it explicitly
(`safe-redirect-path.test.ts` imports `app/utils/safeRedirectPath.ts` this way). Logic a composable
or middleware needs goes into such a pure util for that reason: the route guard's decisions
(`utils/routeGuard.ts`, tested in tables, including that every navigation settles within three
redirects), the retry after a second-factor demand (`utils/secondFactorConfirmation.ts`), reading an
emailed link's token (`utils/linkToken.ts`):

```ts
import { describe, expect, test } from "bun:test";
import { SimpleRouteMatcher } from "../app/utils/routeMatcher";

describe("SimpleRouteMatcher", () => {
	test("matches [param] segments", () => {
		const match = SimpleRouteMatcher.match("/dashboard/apikeys/abc", ["/dashboard/apikeys/[id]"]);

		expect(match).toEqual({ route: "/dashboard/apikeys/[id]", params: { id: "abc" } });
	});
});
```

What only shows when a composable runs, such as which 401 ends the session or that a double click
opens one prompt, is tested on the composable itself.
[`tests/helpers/nuxt.ts`](../templates/nuxt-app/tests/helpers/nuxt.ts) runs the app's own files
without Nuxt, and [`tests/composables.test.ts`](../templates/nuxt-app/tests/composables.test.ts)
shows how:

- `importComposable(name)` loads `app/composables/<name>.ts` as the browser build would
  (`import.meta.client` is `true`) and returns the composable; `importFromApp(path)` returns any
  module of the app, such as `middleware/auth.global`.
- `provideGlobals({ … })` gives them the auto-imports they use as globals while the test file runs:
  the real ones (`ref` from `vue`, the app's own utils) or fakes the test looks into (`useCookie`,
  `navigateTo`).
- Imports behind Nuxt's aliases (`~/…`, `@/…`, `#components`) are replaced with `mock.module`, before
  the composable is imported.

Components, and composables that need more of Nuxt than that, require `@nuxt/test-utils` (not set up
in the templates). For end-to-end coverage, add Playwright if the project needs it; the guide does
not mandate it.

## CLI tests

The CLI template has no preload and ships the placeholder `tests/basic.test.ts`. Test commands by
calling their logic directly (keep it in functions/classes the command's handler calls) rather than
spawning the binary.

## Schema tests

Test that shared policies and route models accept expected shapes and reject bad data:

```ts
import { expect, test } from "bun:test";
import { UserDataPolicies } from "../src/api/utils/shared-models/accountData";

test("UserDataPolicies.Password wants at least 15 characters", () => {
	expect(UserDataPolicies.Password.safeParse("TestP@ssw0rd").success).toBe(false);
	expect(UserDataPolicies.Password.safeParse("a long test passphrase").success).toBe(true);
});
```

## CI

CI runs the tests next to `check:ci` and `typecheck`. GitLab's `test:unit` job runs
`bun run test:ci`:

```json
"test:ci": "bun test --coverage --reporter=junit --reporter-outfile=./junit.xml"
```

- The two templates with an API add `--timeout 30000`. Bun stops a test after 5 seconds by default,
  and one that hashes several passwords takes longer than that on a small CI runner. It has to be
  the flag: Bun has no `bunfig.toml` key for it, and `setDefaultTimeout` in the preload reaches
  only the first test file.
- `--reporter=junit` writes `./junit.xml` (gitignored) and still prints the normal console output.
  GitLab reads the file as a unit test report: the merge request's test summary and the
  pipeline's **Tests** tab list every test, with the failure message of each failing one.
- `--coverage` prints bun's coverage table, and GitLab reads the line coverage from its `All files`
  row. The service templates' `bunfig.toml` excludes `tests/**`, so the harness doesn't count as
  covered code. Placeholder tests that import no source print no table, so GitLab shows no
  coverage for those projects.
- Keep the report at `./junit.xml`. Bun doesn't create a missing parent directory for
  `--reporter-outfile`; the report is then silently missing and the run still exits 0.

GitHub Actions has no built-in JUnit view, so its `ci.yml` runs `bun test --timeout 30000`. Locally, use
`bun run test`. See [13 — Git & CI](13-git-and-ci.md#ci--gitlab) for the job.

## Checklist

- [ ] Tests live in `tests/*.test.ts`; helpers in `tests/helpers/`.
- [ ] `test:ci` (= `bun test --coverage --reporter=junit --reporter-outfile=./junit.xml`) exists;
      services add `--timeout 30000` and exclude `tests/**` from coverage in `bunfig.toml`.
- [ ] Services preload `tests/helpers/preload.ts` via `bunfig.toml` (temp `tmp-data-*` dir, real
  migrations, `API.init`; backend-service also `API.start`).
- [ ] Route tests use `makeAPIRequest(path, opts?, expectedCode?)` and assert failure codes
  explicitly.
- [ ] `expectedBodySchema` validates response `data` with the route's model.
- [ ] Rows come from `seedUser` / `seedSession`; rate-limit tests use fresh users.
- [ ] Email tests inject the memory transport and call `EmailService.reset()` afterwards.
- [ ] Frontend tests target framework-free code, and composables through `tests/helpers/nuxt.ts`,
  unless `@nuxt/test-utils` is set up.
- [ ] Schema tests cover happy and error paths.
