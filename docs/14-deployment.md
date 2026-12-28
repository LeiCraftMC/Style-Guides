# 14 — Deployment

## Ports

Every app keeps its own 12xxx port in dev and prod, never `3000` (see
[02 — Ports](02-tooling.md#ports--one-unique-port-per-app-dev--prod)). Template defaults:

| Template | Port | Set in |
| --- | --- | --- |
| backend-service | 12500 | `APPPREFIX_API_PORT` (default), `docker/Dockerfile` `EXPOSE` + `ENV`, compose |
| nuxt-app | 12510 | `dev` / `start` scripts, `docker/Dockerfile` `NITRO_PORT` |
| fullstack-nuxt-app | 12520 | `dev` / `start` scripts, `docker/Dockerfile` `NITRO_PORT` |
| static-site | 12530 | `dev` only (deployed as files) |
| static-site-with-docs | 12531 | `dev` only (deployed as files) |
| cli-tool | — | — |

In production, run HTTP apps behind a reverse proxy (Nginx/Caddy/Traefik) that terminates TLS.

## Reverse proxy

### Compression

The proxy compresses what the apps send uncompressed: the server-rendered HTML and the API's JSON.
The apps don't compress responses themselves; only the Nuxt apps' static files come precompressed
(`nitro.compressPublicAssets`), and the proxies pass responses that are already encoded through
unchanged.

- **Caddy:** `encode zstd gzip` in each site block; it covers the usual text types.
- **nginx:** `gzip on;` alone compresses only `text/html`. List the other types:

  ```nginx
  gzip on;
  gzip_vary on;
  gzip_min_length 1024;
  gzip_types application/json application/javascript text/css text/plain image/svg+xml
      application/manifest+json;
  ```

- **Traefik:** add the `compress` middleware to the routers.

### The API on the app's domain (recommended)

Serve the API on the app's own domain as well, at `/api/v1/`, as the full-stack shape does. A
`nuxt-app` whose API lives only on `api.example.com` sends a CORS preflight (`OPTIONS`) before each
new URL (it may reuse one per URL for ten minutes) and opens a second connection. On one origin
neither happens, and cookies and sign-in redirects deal with a single site
([17 #37](17-decisions.md#37-the-api-on-the-apps-domain-is-recommended)).

backend-service serves the API under `/api` as well as at `/` (`API.getServerFetch`), so the proxy
forwards the path unchanged: `app.example.com/api/v1/…` reaches the API as `/api/v1/…`. Nothing is
rewritten, so an encoded `/` (`%2F`) in an id stays encoded. The app then uses
`APPPREFIX_API_URL=https://app.example.com/api/v1`.

- Forward `/api/v1/`, and without an `api.` host also `/api/docs/` and `/api/health`. Not all of
  `/api/`: Nuxt serves its own routes there (the icon endpoint `/api/_nuxt_icon`).
- Give these locations the API's body-size limit and timeouts ([Request size](#request-size)).
- Run the proxy on the API's host, so the API finds the visitor's address in `X-Forwarded-For`
  ([10 › Client address](10-auth.md#client-address)).
- `api.example.com` is optional. Keep it for API keys, scripts and the API reference, with CORS
  configured for the app's origin, or drop it and reach everything through the app's domain
  (`/api/docs/v1`, `/api/health`).

```caddy
app.example.com {
	encode zstd gzip

	# The API, path unchanged: it serves itself under /api as well.
	@api path /api/v1/* /api/docs/* /api/health
	handle @api {
		reverse_proxy 127.0.0.1:12500
	}
	handle {
		reverse_proxy 127.0.0.1:12510
	}
}

# Optional: the API on a domain of its own as well.
api.example.com {
	encode zstd gzip
	reverse_proxy 127.0.0.1:12500
}
```

```nginx
server {
	server_name app.example.com;
	# listen, TLS, gzip (see Compression), client_max_body_size (see Request size) …

	# The API, path unchanged: with no URI after the address, nginx passes the path as received.
	location ~ ^/api/(v1/|docs/|health$) {
		proxy_pass http://127.0.0.1:12500;
		proxy_set_header Host $host;
		proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
		proxy_set_header X-Forwarded-Proto $scheme;
	}

	location / {
		proxy_pass http://127.0.0.1:12510;
		proxy_set_header Host $host;
		proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
		proxy_set_header X-Forwarded-Proto $scheme;
	}
}
```

### Security headers

The apps send these with every response
([17 #36](17-decisions.md#36-security-headers-from-the-apps-hsts-from-the-proxy)):

| Header | Value |
| --- | --- |
| `X-Content-Type-Options` | `nosniff` |
| `X-Frame-Options` | `DENY` from the API; `SAMEORIGIN` from the Nuxt apps, because Nuxt DevTools shows its panel in a same-origin frame |
| `Referrer-Policy` | `strict-origin-when-cross-origin` |
| `Permissions-Policy` | `camera=(), microphone=(), geolocation=(), payment=(), usb=()` |
| `Cross-Origin-Opener-Policy` | `same-origin-allow-popups`: other sites can't hold on to the app's window, and a sign-in popup the app opens can still reach it |
| `Content-Security-Policy` | API responses other than HTML: `default-src 'none'; frame-ancestors 'none'`. Pages: none by default, see below. |

- The API adds them in `SecurityHeaders.middleware()`
  ([04 › Service utilities](04-backend-hono.md#service-utilities)), keeping any header a route set
  itself ([04 › Serving files](04-backend-hono.md#serving-files)). The Nuxt apps set them through
  `routeRules` in `nuxt.config.ts` (`SECURITY_HEADERS`), which covers pages, static files and, in
  the full-stack shape, the API, whose own values win. A project that needs the camera or wants
  to be framed by another site changes both.
- The API reference page (`/docs/v1`) gets no CSP: it loads Scalar from a CDN.
- **HSTS is set by the reverse proxy**, which terminates TLS:

  ```caddy
  header Strict-Transport-Security "max-age=31536000"
  ```

  ```nginx
  add_header Strict-Transport-Security "max-age=31536000" always;
  ```

  Add `includeSubDomains` only once every subdomain of the domain serves HTTPS.
- Static sites are files: set the headers where they are hosted.

#### A Content-Security-Policy for pages (opt-in)

Nuxt writes inline scripts into every page (its config and the colour-mode script), so a page CSP
without `'unsafe-inline'` has to allow them by hash, per response. A Nitro plugin can do that in
production builds:

```ts
// server/plugins/csp.ts
import { createHash } from "node:crypto";
import { defineNitroPlugin } from "nitropack/runtime";

function inlineScriptHashes(html: string): string {
	const hashes = new Set<string>();
	for (const [, body] of html.matchAll(/<script(?![^>]*\bsrc\s*=)[^>]*>([\s\S]*?)<\/script>/gi)) {
		if (body) hashes.add(`'sha256-${createHash("sha256").update(body).digest("base64")}'`);
	}
	return [...hashes].join(" ");
}

export default defineNitroPlugin((nitroApp) => {
	// In development Vite injects its own scripts and needs a websocket.
	if (import.meta.dev) return;

	nitroApp.hooks.hook("render:response", (response) => {
		if (typeof response.body !== "string") return;
		response.headers = {
			...response.headers,
			"content-security-policy": [
				"default-src 'self'",
				`script-src 'self' ${inlineScriptHashes(response.body)}`,
				"style-src 'self' 'unsafe-inline'", // Nuxt UI writes its theme into a <style> at runtime
				"img-src 'self' data:",
				"font-src 'self' data:",
				"connect-src 'self'", // add the API's origin if it isn't on the app's domain
				"object-src 'none'",
				"base-uri 'self'",
				"form-action 'self'",
				"frame-ancestors 'self'",
			].join("; "),
		};
	});
});
```

- Run Zod without code generation (`z.config({ jitless: true })` in a plugin); otherwise its
  first `new Function` probe shows up as a CSP violation.
- Icons already come from the app itself (`icon.fallbackToApi: false`).
- Check every page with the browser console open: blocked scripts, styles and requests are logged
  there. The `nuxt-security` module is the ready-made alternative.

### Request size

- **backend-service:** `Bun.serve` accepts bodies up to `API.MAX_REQUEST_BODY_SIZE` (1 MiB). It
  answers a bigger one with 413 before any route runs: an empty body rather than the envelope, and
  it closes the connection, so a client that is still uploading may see the connection reset
  instead. Raise the constant if a route takes uploads.
- **Nuxt apps:** Nitro's Bun preset accepts bodies up to Bun's default of 128 MB, and the app can't
  refuse one earlier. Here the proxy's limit is the only one.
- **The proxy:** set the limit on every host and location that reaches the app or the API,
  including `/api/v1/` on the app's domain:

  ```nginx
  client_max_body_size 1m;   # also nginx's default
  ```

  ```caddy
  request_body {
  	max_size 1MB
  }
  ```

## Backend services

Backend services deploy as a **compiled Bun binary** (with the Drizzle migrations embedded via
`--asset`), usually inside a small Docker image. There is no `bun run build` / `dist/` step.

### Compiled binary

Build with the compile script from [11 — CLI & infra](11-cli-and-infra.md#compiling-to-a-single-binary):

```bash
bun run compile linux-x64-baseline --no-version-tag
# → build/bin/my-project-api-linux-x64-baseline  (AppConstants.BINARY_NAME)
```

The binary starts via `scripts/entrypoint.ts`, which forces `APPPREFIX_DB_AUTO_MIGRATE=true`, so a
fresh binary migrates its database on start. The migrations are embedded via
`--asset ./drizzle/migrations` — `DB.init` reads them from the embedded `migrations/` folder when
`Bun.isStandaloneExecutable` is true, so the single file is self-contained and can run directly
under systemd with the `APPPREFIX_*` variables in the unit's environment and nothing else beside
it. For non-compiled runs `DB.init` reads `APPPREFIX_DB_MIGRATION_DIR` instead
(see [08 — Migrations](08-database.md#migrations)); the Docker image below also copies the
migrations next to the binary as a fallback.

Behind a reverse proxy on the same host, set `APPPREFIX_API_HOST=127.0.0.1` so the proxy is the
only client, and `APPPREFIX_API_TRUST_PROXY=true` so the rate limiters read the client IP from
`X-Forwarded-For` ([10](10-auth.md#client-address)). Left off, every request arrives from
loopback and counts as an unknown client: the per-client limits are off, and of the login's limits
only the per-username ones apply.

### Docker image

All templates use the same container layout: `WORKDIR /opt/leicraftmc/<project>` with the app
under `app/` and everything stateful in `data/` + `config/` volumes beside it (`VOLUME` declares
both, `curl` is installed for the `HEALTHCHECK`, and sensible `APPPREFIX_*` defaults are baked in as
`ENV` — deployments only override what differs). Projects group by area when it helps
(`LAVIAC: /opt/leicraftmc/auth/laviac`); standalone products drop the org level
(`Delivr: /opt/delivr/api`).

[`templates/backend-service/docker/Dockerfile`](../templates/backend-service/docker/Dockerfile) —
the binary on `debian:stable-slim`, no Bun runtime, no multi-stage build:

```dockerfile
FROM debian:stable-slim

RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates openssl \
	&& rm -rf /var/lib/apt/lists/*

WORKDIR /opt/leicraftmc/my-project

COPY ./build/bin/my-project-api-linux-x64-baseline ./app/my-project-api
COPY ./drizzle/migrations ./app/drizzle/migrations

RUN chmod u+x ./app/my-project-api

EXPOSE 12500/tcp

ENV NODE_ENV=production

ENV APPPREFIX_API_HOST=::
ENV APPPREFIX_API_PORT=12500

ENV APPPREFIX_DB_PATH=/opt/leicraftmc/my-project/data/db.sqlite
ENV APPPREFIX_DB_AUTO_MIGRATE=true
ENV APPPREFIX_DB_MIGRATION_DIR=/opt/leicraftmc/my-project/app/drizzle/migrations

ENV APPPREFIX_LOG_DIR=/opt/leicraftmc/my-project/data/logs
ENV APPPREFIX_CONFIG_BASE_DIR=/opt/leicraftmc/my-project/config

VOLUME /opt/leicraftmc/my-project/data
VOLUME /opt/leicraftmc/my-project/config

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
	CMD curl -f http://localhost:12500/health || exit 1

ENTRYPOINT ["/opt/leicraftmc/my-project/app/my-project-api"]
```

The binary name must match `AppConstants.BINARY_NAME` (`src/utils/constants.ts`) — replace
`my-project` / `my-project-api` throughout when scaffolding (see [03](03-naming-and-typescript.md)).
The migrations sit in `app/drizzle/migrations` next to the binary as a fallback for non-embedded
runs; `APPPREFIX_DB_MIGRATION_DIR` points at them explicitly. In the compiled binary the embedded
`--asset` copy wins (see [08](08-database.md#migrations)).

A `.dockerignore` in the project root is an **allowlist**: `*`, then `!` lines for exactly what the
Dockerfile copies (`build/bin/` and `drizzle/migrations/` here; `.output/` for Nuxt, plus
`drizzle/migrations/` for full-stack). `node_modules/`, `.env` files, local `data/`/`config/` and
test temp dirs never reach the build context, and new folders stay out without anyone remembering
to list them. A Dockerfile that starts copying something new needs a matching `!` line.

[`docker/docker-compose.yml`](../templates/backend-service/docker/docker-compose.yml) pulls the
registry image — CI builds and pushes `$CI_REGISTRY_IMAGE:latest` from the default branch
(`docker compose -f docker/docker-compose.yml up`, after `docker compose pull`):

```yaml
services:

  my-project-api:
    image: gcr.leicraftmc.de/leicraftmc/my-project:latest
    container_name: my-project-api
    restart: unless-stopped
    # Loopback only: the reverse proxy on this host is the sole client, which is what makes
    # APPPREFIX_API_TRUST_PROXY safe. Without a proxy, publish "12500:12500" and set it to false.
    ports:
      - "127.0.0.1:12500:12500"
    environment:
      APPPREFIX_LOG_LEVEL: info

      APPPREFIX_APP_URL: http://localhost:12510

      APPPREFIX_API_DISABLE_DOCS: false
      APPPREFIX_API_TRUST_PROXY: true

      APPPREFIX_SMTP_HOST: "mail.example.com"
      APPPREFIX_SMTP_PORT: 465
      APPPREFIX_SMTP_USERNAME: "YourSMTPUsernameHere"
      # Secrets come from a .env file next to this one, never from this file; compose refuses to
      # start while one is missing (docs/14 › Docker image).
      APPPREFIX_SMTP_PASSWORD: "${APPPREFIX_SMTP_PASSWORD:?Set APPPREFIX_SMTP_PASSWORD in .env}"
      APPPREFIX_SMTP_FROM: '"App" <system@app.example.com>'
      APPPREFIX_SMTP_SECURE: true

      # Encrypts the authenticator-app secrets: keep it with the other secrets, apart from backups.
      APPPREFIX_AUTH_SECRET_KEY: "${APPPREFIX_AUTH_SECRET_KEY:?Set APPPREFIX_AUTH_SECRET_KEY in .env (openssl rand -hex 32)}"

    volumes:
      - /opt/leicraftmc/my-project/data:/opt/leicraftmc/my-project/data
      - /opt/leicraftmc/my-project/config:/opt/leicraftmc/my-project/config
```

- `APPPREFIX_APP_URL` (required) is the **frontend's** public URL — used for CORS, the links in
  emails and the callback URLs of sign-in providers.
- **Secrets** (the SMTP password, `AUTH_SECRET_KEY`, an OIDC client secret)
  live in a `.env` file next to the compose file, which compose reads for `${…}`: `chmod 600`,
  never committed, kept in the password manager too. `${VAR:?message}` stops `docker compose up`
  with that message while one is missing, instead of starting with a placeholder.
- Everything stateful lives under the two volumes: the SQLite DB and logs in `data/`,
  `CONFIG_BASE_DIR` in `config/` (the first start writes the initial admin's reset link to
  `config/initial_admin_password_reset_token.txt` and logs it).
- The port is bound to **loopback**, for a reverse proxy on the same host. That makes the proxy the
  only client, so `APPPREFIX_API_TRUST_PROXY: true` is safe: the rate limiters read the
  client IP from the last `X-Forwarded-For` entry ([10](10-auth.md#client-address)). Published on
  all interfaces, anyone could send that header and pick their own address — and Docker's
  published ports bypass host firewalls such as ufw. Without a reverse proxy, publish
  `"12500:12500"` and set `APPPREFIX_API_TRUST_PROXY: false`. A proxy in another container
  reaches the service over a shared Docker network instead; drop `ports:` there.

### CI

GitLab's `build.service.yml` compiles `linux-x64-baseline`, builds the image and pushes
`$CI_REGISTRY_IMAGE:latest` — from the **default branch only**, with no version tags and no image
signing ([13](13-git-and-ci.md#ci--gitlab)). Projects that publish images publicly add version tags
and cosign signing themselves (Vault does: `cosign sign --yes <tag>@<digest>`, pre-releases skip
`:latest` — see [11](11-cli-and-infra.md#infrastructure--backup-tools)).

## Nuxt apps

The Bun Nitro preset is selected in the **build script**, not in `nuxt.config.ts`:

```json
{
	"build": "nuxt build --preset bun",
	"start": "PORT=12510 bun run .output/server/index.mjs"
}
```

The Nitro server reads its port from `NITRO_PORT` (or `PORT`) — there is no `--port` flag for
`.output/server/index.mjs`. `.output/` is self-contained (no `node_modules` needed at runtime).
The images bake in `NODE_ENV=production`, `NITRO_HOST=::` and `NITRO_PORT`.

[`templates/nuxt-app/docker/Dockerfile`](../templates/nuxt-app/docker/Dockerfile):

```dockerfile
FROM oven/bun:1-slim

RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates \
	&& rm -rf /var/lib/apt/lists/*

WORKDIR /opt/leicraftmc/my-project

COPY ./.output ./app/.output

EXPOSE 12510/tcp

ENV NODE_ENV=production
ENV NITRO_HOST=::
ENV NITRO_PORT=12510

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
	CMD curl -f http://localhost:12510/ || exit 1

CMD ["bun", "run", "/opt/leicraftmc/my-project/app/.output/server/index.mjs"]
```

This shape is stateless — no volumes, and the `HEALTHCHECK` probes `/` because there is no health
route. Run `bun run build` before `docker build` (GitLab's `build.docker.yml` does both and pushes
`:latest` from the default branch). Point the app at its API at runtime with
`APPPREFIX_API_URL` / `APPPREFIX_APP_URL` — `APPPREFIX_API_URL` is the full API base URL including
the version prefix (e.g. `https://app.example.com/api/v1`, or `https://api.example.com/v1` on a
domain of its own; the client uses it verbatim, see
[The API on the app's domain](#the-api-on-the-apps-domain-recommended)). The Nitro banner in
`nuxt.config.ts` maps them to the `NUXT_PUBLIC_*` overrides at server start (set `NUXT_PUBLIC_*`
directly only to override the prefixed values). The compose file
([`docker/docker-compose.yml`](../templates/nuxt-app/docker/docker-compose.yml)) pulls the
registry image CI pushed, with the port and the two URLs — `restart: unless-stopped`.

When an update changes both apps, the order matters. A page that reads a field or calls a route only
the new backend has (`profile_managed_fields` in `GET /v1/account`) needs the backend first. Emailed
links that older pages can't read ([10 › Links with a token](10-auth.md#links-with-a-token)) need the
frontend first. An update with both goes out together.
[17 #26](17-decisions.md#26-breaking-template-changes-go-through-deprecation) lists what an update
of the templates breaks directly.

### Full-stack Nuxt (Hono in `server/`)

The full-stack shape deploys as **one** image: the Hono API ships inside the same `.output/` and
runs in the same Bun process — no separate backend service.
[`templates/fullstack-nuxt-app/docker/Dockerfile`](../templates/fullstack-nuxt-app/docker/Dockerfile)
adds only the migrations, which `DB.init` reads from `APPPREFIX_DB_MIGRATION_DIR`:

```dockerfile
FROM oven/bun:1-slim

RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates \
	&& rm -rf /var/lib/apt/lists/*

WORKDIR /opt/leicraftmc/my-project

COPY ./.output ./app/.output
COPY ./drizzle/migrations ./app/drizzle/migrations

EXPOSE 12520/tcp

ENV NODE_ENV=production
ENV NITRO_HOST=::
ENV NITRO_PORT=12520

ENV APPPREFIX_DB_PATH=/opt/leicraftmc/my-project/data/db.sqlite
ENV APPPREFIX_DB_AUTO_MIGRATE=true
ENV APPPREFIX_DB_MIGRATION_DIR=/opt/leicraftmc/my-project/app/drizzle/migrations

ENV APPPREFIX_LOG_DIR=/opt/leicraftmc/my-project/data/logs
ENV APPPREFIX_CONFIG_BASE_DIR=/opt/leicraftmc/my-project/config

VOLUME /opt/leicraftmc/my-project/data
VOLUME /opt/leicraftmc/my-project/config

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
	CMD curl -f http://localhost:12520/api/health || exit 1

CMD ["bun", "run", "/opt/leicraftmc/my-project/app/.output/server/index.mjs"]
```

`/api/*` is served by Hono (the Nitro catch-all `server/routes/api/[...].ts`); everything else by
Nuxt. Keep `nitro.rollupConfig.external: ["bun:sqlite"]` in `nuxt.config.ts` so the native SQLite
binding isn't bundled. The template's `scripts/compile/` + `scripts/entrypoint.ts` do **not**
produce a working binary (see [11](11-cli-and-infra.md#entrypoint-script)) — deploy `.output/` as
above. Running it:

```bash
docker run -d -p 127.0.0.1:12520:12520 \
  -e APPPREFIX_APP_URL=https://app.example.com \
  -e APPPREFIX_API_TRUST_PROXY=true \
  -v "$PWD/data:/opt/leicraftmc/my-project/data" \
  -v "$PWD/config:/opt/leicraftmc/my-project/config" \
  registry.example.com/group/project:latest
```

- One URL suffices: `APPPREFIX_APP_URL` configures the API (CORS, emailed links) **and** the
  frontend's `runtimeConfig.public.appUrl` — the Nitro banner in `nuxt.config.ts` copies it to
  `NUXT_PUBLIC_APP_URL` at server start, so the browser calls the right origin without a second
  variable. Set `NUXT_PUBLIC_APP_URL` explicitly only to override the prefixed value.
- Everything stateful lives under the two volumes; `data/` holds the SQLite DB and logs, `config/`
  is `CONFIG_BASE_DIR`. The image's `ENV` block already points all `APPPREFIX_*` vars at those
  locations.
- The compose file
  ([`docker/docker-compose.yml`](../templates/fullstack-nuxt-app/docker/docker-compose.yml)) is
  the same shape as the backend's — it pulls the registry image with the volumes attached at
  absolute host paths, and takes the secrets from a `.env` next to it (see the backend above).
  (Relative `./data`/`./config` would resolve next to the compose file, i.e.
  inside the repo's `docker/` folder, where the initial admin's reset link could be committed.)
- A full-stack app needs a reverse proxy that appends `X-Forwarded-For`, and
  `APPPREFIX_API_TRUST_PROXY=true`: Nitro's Bun preset gives the app no socket address, so that
  header is the only source of the client IP ([10](10-auth.md#client-address)). Without them every
  visitor is the same unknown client: the per-client limits (login, codes, reset links, sign-ups,
  passkey and provider sign-ins) are off, and a flood of passkey or provider sign-ins ends everyone
  else's that are in progress. Those fail as expired, and nothing in the log says why. Publishing
  the port without a proxy doesn't work with either setting: with it off there is no address to
  read, with it on every client picks its own. The compose file binds loopback and turns it on, like
  the backend's.

### Dual-target (Bun + Cloudflare Pages)

An optional **project pattern** (Status-Page), not a template feature. When the same full-stack app
ships to both Bun and Cloudflare Pages/D1, provide two build scripts and let the pipeline pick one:

```json
{
	"build:bun": "nuxt build --preset bun",
	"build:cf": "nuxt build --preset cloudflare_pages"
}
```

Keep `nitro.rollupConfig.external: ["bun:sqlite", "cloudflare:sockets"]`, branch `DB.init` on
`Runtime.isBun` ([`shared/backend/src/utils/runtime.ts`](../shared/backend/src/utils/runtime.ts),
unused by the templates), and maintain one drizzle-kit config per runtime — see
[08 — Dual-target runtime](08-database.md#dual-target-runtime-bun--cloudflared1).

## Static sites

Both static templates set the static Nitro preset and prerender:

```ts
export default defineNuxtConfig({
	nitro: {
		preset: "static",
		prerender: { routes: ["/projects/example"] }, // static-site-with-docs: crawlLinks: true
	},
});
```

`bun run generate` (`nuxt generate`) writes the site to `.output/public/`. GitLab's
[`build.static.yml`](../shared/config/gitlab-ci/build.static.yml) builds and deploys in one job on
the default branch:

```yaml
build_and_deploy_pages:
  stage: build
  rules:
    - if: '$CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH'
      when: always
      allow_failure: false
    - when: never
  before_script:
    - apt update && apt upgrade -y
    - apt install -y rsync sshpass openssh-client
    - bun install --frozen-lockfile
  script:
    - bun run generate
    - bash .gitlab/ci/deploy.sh
```

[`.gitlab/ci/deploy.sh`](../shared/config/gitlab-ci/deploy.sh) checks `DEPLOY_REMOTE_USER`,
`DEPLOY_REMOTE_PASSWORD`, `DEPLOY_REMOTE_HOST` and `DEPLOY_REMOTE_DIR` (set them as masked CI
variables), then mirrors the output:

```bash
sshpass -p "$DEPLOY_REMOTE_PASSWORD" rsync -avz \
	--delete \
	-e "ssh -o StrictHostKeyChecking=no" \
	"$LOCAL_DIR" \
	"$DEPLOY_REMOTE_USER@$DEPLOY_REMOTE_HOST:$DEPLOY_REMOTE_DIR"
```

`--delete` removes remote files that are no longer generated. rsync exit code 23 (partial transfer,
e.g. no permission on the remote root dir) is tolerated; any other non-zero code fails the job.
The job runs the script via `bash`, so it needs no executable bit.

GitHub-hosted static sites deploy the same way with the opt-in
[`ci.static.yml`](../shared/config/github-actions/ci.static.yml), copied to
`.github/workflows/ci.yml` (the templates don't ship it). It runs the test job and, on pushes to
`main`, a `deploy` job that installs `rsync` + `sshpass`, runs `bun run generate` and
the same `bash .gitlab/ci/deploy.sh`. The four `DEPLOY_REMOTE_*` values are repository secrets
(Settings → Secrets and variables → Actions). See [13](13-git-and-ci.md#ci--github).

The target is an Apache host: [`public/.htaccess`](../templates/static-site/public/.htaccess) is
copied into the output and

- lets `/.well-known/` (ACME) through untouched;
- 301-redirects trailing slashes (`/about/` → `/about`) and `…/index.html` to the clean URL;
- serves `/folder/index.html` for `/folder` and `/about.html` for `/about` (clean URLs, with
  `DirectorySlash Off` and no directory listings);
- uses `/404.html` as the 404 page;
- sets `Cache-Control` (with `mod_headers`): `/_nuxt/*` build files, whose names carry a content
  hash, for a year (`public, max-age=31536000, immutable`); everything else, including
  `/_nuxt/builds/`, `no-cache`. `deploy.sh` deletes old files (`rsync --delete`), so a page a
  browser kept from before a deployment could point at build files that are gone; `no-cache` makes
  it ask, which costs a 304 when nothing changed.

Other hosts (S3, GitLab Pages, Nginx) work too — upload `.output/public/` and replicate the
clean-URL and cache rules.

## CLI tools

Distribute compiled binaries via GitHub Releases. The cli-tool template ships no release job;
copy [`shared/config/github-actions/release.yml`](../shared/config/github-actions/release.yml) to
`.github/workflows/release.yml` in the GitHub repo. It runs on a `v*` tag, compiles every
platform with `bun run compile all --no-version-tag` and attaches `build/bin/*` to the release.
The binaries report `package.json`'s `"version"` (templates ship `0.1.0`), not the tag — bump it
first:

```bash
# bump "version" in package.json to 1.2.3, commit, then:
git tag v1.2.3
git push origin v1.2.3
```

## Environment in production

- Pass config as environment variables (container env, systemd unit), never baked into the image.
  The backend and full-stack shapes require `APPPREFIX_APP_URL`; the rest have defaults
  ([09](09-config-and-logging.md)). The Docker images *do* bake in the deployment-safe defaults
  (ports, absolute `data/`/`config/` paths, `DB_MIGRATION_DIR`) — override per deployment.
- Booleans accept exactly `true` or `false` (case-sensitive); anything else, **including an empty
  value**, fails at startup. Unset means the default.
- Keep the SQLite database (and `CONFIG_BASE_DIR`) on a persistent volume — the images declare
  `VOLUME`s for both.
- **Auto-migration.** `DB_AUTO_MIGRATE` defaults to `true`. The backend's `scripts/entrypoint.ts`
  forces it to `true` for `bun run start` and the compiled binary, and the images set it too; the
  full-stack image runs `.output/` directly, so there the env var (default `true`) decides. That
  is right for the normal single-instance SQLite deployment. Turn it off when migrations must run as
  a separate step — e.g. several processes sharing one database, or a manual `bun run db:migrate`
  before a risky release: set `APPPREFIX_DB_AUTO_MIGRATE=false` and, for the backend binary,
  remove the override from `scripts/entrypoint.ts`.
- `DB_MIGRATION_DIR` is `./drizzle/migrations` by default and applies to non-compiled runs; the
  images set the absolute in-image path, so it never depends on the working directory. Compiled
  binaries embed their migrations (`--asset`) and ignore the variable.

## Health checks

The backend exposes `/health` with the standard envelope:

```json
{ "success": true, "code": 200, "message": "<ProjectName> API is running", "data": null }
```

In the full-stack app the same route is `/api/health` (bare `/api` is not routed — Nitro's
catch-all needs `/api/...`); while the API is still starting it answers `503` with
`"API is starting, please retry shortly"`. The standalone Nuxt app and static sites have no health
route — their `HEALTHCHECK` probes `/`.

All three templates define a Docker `HEALTHCHECK` (`--interval=30s --timeout=5s
--start-period=20s`, `curl` against the URLs above); compose stacks can also gate dependent
services on `condition: service_healthy`. Apps with an upstream dependency that a mere "process is
up" probe misses split it into **liveness** (`/healthy` — is the process alive) and **readiness**
(`/ready` — checks config, secrets and the upstream, answers `503` while not ready) routes and
probe liveness only — e.g. the login UI does.

## Checklist

- [ ] App uses its own 12xxx port everywhere (scripts, Dockerfile, compose, env).
- [ ] The reverse proxy compresses HTML, JSON, JS, CSS and SVG (nginx: `gzip_types`).
- [ ] Backend: `bun run compile linux-x64-baseline --no-version-tag` + `docker/Dockerfile`
      (binary name = `AppConstants.BINARY_NAME`); no `dist/` build.
- [ ] Backend image: binary (migrations embedded via `--asset`) + the `drizzle/migrations`
      fallback COPY under `app/`, `data/` + `config/` volumes, `HEALTHCHECK` on `/health`.
- [ ] Compose pulls the registry `:latest` image CI pushed; env sets `APPPREFIX_APP_URL` and keeps
      `data/` + `config/` on volumes.
- [ ] Images pushed as `:latest` from the default branch; version tags + cosign only if the
      project publishes images.
- [ ] Nuxt: `build` = `nuxt build --preset bun`, `start` = `PORT=<port> bun run
      .output/server/index.mjs`; image on `oven/bun:1-slim` with `NODE_ENV` / `NITRO_HOST` /
      `NITRO_PORT`.
- [ ] Full-stack: one image with `.output/` + `drizzle/migrations`; `bun:sqlite` external;
      `APPPREFIX_APP_URL` drives both the API side and the browser config (Nitro banner).
- [ ] `.dockerignore` is an allowlist (`*` + `!` for what the Dockerfile copies), so local state,
  `.env` files and `node_modules/` stay out of the build context.
- [ ] Compose binds the port to loopback for a same-host reverse proxy and sets
  `APPPREFIX_API_TRUST_PROXY: true`; volumes use absolute host paths.
- [ ] Full-stack apps run only behind a reverse proxy that appends `X-Forwarded-For`, with
  `APPPREFIX_API_TRUST_PROXY: true`: they get no socket address, and without the header every
  visitor is one client.
- [ ] One process per database: sign-ins in progress, passkey challenges, provider flows and the
  rate limits live in its memory ([10 › State in memory](10-auth.md#state-in-memory)); a restart
  ends the sign-ins in progress, and several instances would need a shared store.
- [ ] Static site: `nitro.preset: "static"`, `bun run generate` → `.output/public/`, `deploy.sh`
      with the `DEPLOY_REMOTE_*` variables (GitLab CI variables or GitHub secrets),
      `public/.htaccess` for Apache.
- [ ] CLI: `package.json` version bumped, then `v*` tag → GitHub Release (`release.yml` copied
      from `shared/config/github-actions/`).
- [ ] Config injected at runtime via env vars; booleans set to exactly `true`/`false` — empty
      values fail at startup; image ENV defaults only cover deployment-safe values.
- [ ] Auto-migration off (and migrations run separately) if more than one process shares a DB.
- [ ] `/health` (`/api/health` full-stack) monitored via the Docker `HEALTHCHECK`.
- [ ] The API on the app's domain at `/api/v1/` (path forwarded unchanged), with the API's body
      limit and timeouts on that location.
- [ ] Security headers from the apps (`SecurityHeaders`, `routeRules`); HSTS from the proxy.
- [ ] The proxy limits request bodies (nginx `client_max_body_size`, Caddy `request_body`) to
      what the app accepts.
- [ ] The API docs are off in production (`APPPREFIX_API_DISABLE_DOCS=true`) unless the API is
      meant to be public.
- [ ] `AUTH_SECRET_KEY` is set when authenticator apps are wanted, and kept with the other secrets,
      not next to the backups; `AUTH_REQUIRE_2FA` is at least `admins` on the internet.
- [ ] Nightly backups leave the server encrypted, and a restore has been tried
      ([08 › Backups](08-database.md#backups)).
