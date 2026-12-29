# 13 — Git, commits, and CI

## Branching

Default branch is `main`. Do not use `master` for new repos. Feature work happens on short-lived
branches; merge via MR/PR with at least one passing CI pipeline. The GitLab build/deploy jobs run
only on the default branch (`$CI_DEFAULT_BRANCH`), so merging to `main` is what ships.

## Conventional Commits

Use Conventional Commits:

```
feat: add domain transfer endpoint
fix: handle missing Authorization header
docs: update API envelope examples
chore: bump dependencies via renovate
refactor: extract isPublicAuthPath helper
test: add login route tests
```

- Use lowercase type.
- Short imperative summary.
- Reference issue/MR numbers in the body, not the summary.

## Commit signing

Sign commits with SSH or GPG where possible. Do not bypass hooks with `--no-verify` unless fixing a
broken hook.

## `.gitignore`

Copy [`shared/config/gitignore`](../shared/config/gitignore) as `.gitignore` in every project — it
is the file the backend, Nuxt, full-stack and static templates ship. Abridged:

```gitignore
node_modules
.output
.data
.nuxt
.nitro
.cache
build/
out/
dist/
*.tgz
.drizzle
*.tsbuildinfo
coverage
junit.xml
logs
*.log
.DS_Store
.idea
.env
.env.*
!.env.example
tmp-data-*
data/
!app/data/
config/*
!config/*.example.json
```

`tmp-data-*` are the test temp dirs (`tests/helpers/preload.ts`); `data/` is runtime data (SQLite
DB, logs) while `!app/data/` keeps the static sites' `app/data/*.ts` modules; `config/*` is
`CONFIG_BASE_DIR` (it receives the initial admin reset link). `example.env` is committed; `.env` is
not. `drizzle/migrations/` is **not** ignored — commit the
generated migrations (the compiled service embeds them with `--asset`; the Docker images also copy
them). The cli-tool template still ships an older, shorter `.gitignore`; use the shared one.

## Renovate

Templates ship a deliberately minimal `.gitlab/renovate.json` — only the schema. Schedules, labels
and lockfile maintenance come from the organisation-level Renovate config, so projects don't
duplicate (and drift from) it:

```json
{
	"$schema": "https://docs.renovatebot.com/renovate-schema.json"
}
```

Copy [`shared/config/renovate.json`](../shared/config/renovate.json) to `.gitlab/renovate.json`.
Add project-specific rules there only when a project really needs them. A rule that holds a
dependency on an old version is only for the exception in
[02 › Dependency versions](02-tooling.md#dependency-versions): a major that a required tool can't
run yet, such as TypeScript 7 in the Nuxt apps.

## CI / GitLab

GitLab projects use `oven/bun` images. The root `.gitlab-ci.yml`
([`shared/config/gitlab-ci/gitlab-ci.yml`](../shared/config/gitlab-ci/gitlab-ci.yml)):

```yaml
stages:
  - test
  - build

variables:
  GIT_DEPTH: "20"

include:
  - local: ".gitlab/ci/testing.yml"
  - local: ".gitlab/ci/build.yml"
```

`.gitlab/ci/testing.yml`
([`shared/config/gitlab-ci/testing.yml`](../shared/config/gitlab-ci/testing.yml)) sets a `default:`
block for every job — image, bun.lock-keyed cache, `bun install` — and runs three parallel jobs:

```yaml
default:
  image: oven/bun:1
  interruptible: true
  cache:
    key:
      files:
        - bun.lock
    paths:
      - .bun/install/cache/
      - node_modules/
  before_script:
    - bun install --frozen-lockfile

variables:
  BUN_INSTALL_CACHE_DIR: .bun/install/cache
  NUXT_TELEMETRY_DISABLED: "1"

test:lint:
  stage: test
  script:
    - bun run check:ci

test:typecheck:
  stage: test
  script:
    - bun run typecheck

test:unit:
  stage: test
  script:
    - bun run test:ci
  # The "All files" row of bun's coverage table; the capture group picks the % Lines column.
  coverage: '/All files\s*\|\s*[\d.]+\s*\|\s*([\d.]+)/'
  artifacts:
    when: always
    reports:
      junit: junit.xml
```

The image is pinned to the Bun major the production images run (`oven/bun:1-slim`), so a new
major can't reach CI before the deployment uses it. The `build.yml` jobs inherit it from
`default:`; for backend services that also pins the runtime compiled into the binary. Bun reads
its install cache location from `BUN_INSTALL_CACHE_DIR`; there is no `BUN_INSTALL_CACHE`
variable.

`test:unit` runs `bun run test:ci` (`bun test --coverage --reporter=junit
--reporter-outfile=./junit.xml`, with `--timeout 30000` in the services, see
[12](12-testing.md#ci)) and feeds two GitLab features:

- **Unit test report:** `artifacts:reports:junit` uploads `junit.xml`. Every test then shows up in
  the merge request's test summary and the pipeline's **Tests** tab, failing ones with their
  assertion message. `when: always` uploads it when tests fail too — when it is needed most. The
  report doesn't change the job status; a failing test still fails the job through bun's exit code.
- **Coverage:** the `coverage:` regex reads the line coverage from the `All files` row of bun's
  coverage table (`File | % Funcs | % Lines | …`); the capture group picks `% Lines`, since GitLab
  would otherwise take the first number in the match (`% Funcs`). GitLab shows the value in merge
  requests and the pipeline. Bun writes coverage only as text or lcov, and GitLab's line-by-line
  coverage view needs Cobertura, so there is no coverage view in diffs.

`.gitlab/ci/build.yml` comes in three flavours — copy the one that matches the shape:

| Flavour | Used by | Script |
| --- | --- | --- |
| [`build.docker.yml`](../shared/config/gitlab-ci/build.docker.yml) | nuxt-app, fullstack-nuxt-app | `bun run build` → `docker build -f docker/Dockerfile` → push `:latest` |
| [`build.service.yml`](../shared/config/gitlab-ci/build.service.yml) | backend-service | `bun run compile linux-x64-baseline --no-version-tag` → `docker build` → push `:latest` |
| [`build.static.yml`](../shared/config/gitlab-ci/build.static.yml) + [`deploy.sh`](../shared/config/gitlab-ci/deploy.sh) | static-site, static-site-with-docs | `bun run generate` → `bash .gitlab/ci/deploy.sh` (rsync) |

All three run on the default branch only, via `rules:` (no `only:`):

```yaml
  script:
    - bun run compile linux-x64-baseline --no-version-tag
    - docker build -f docker/Dockerfile -t "$CI_REGISTRY_IMAGE:latest" .
    - docker push "$CI_REGISTRY_IMAGE:latest"

  rules:
    - if: $CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH
```

- The two Docker flavours install Docker CE inside the `oven/bun` job and start `dockerd`, so they
  need a **privileged** runner. They log in with the predefined `CI_REGISTRY*` variables and push
  only `$CI_REGISTRY_IMAGE:latest` — no version tags, no image signing.
- The static flavour installs `rsync sshpass openssh-client` and needs the CI variables
  `DEPLOY_REMOTE_USER`, `DEPLOY_REMOTE_PASSWORD`, `DEPLOY_REMOTE_HOST`, `DEPLOY_REMOTE_DIR`.
  The job runs it via `bash`, so the script needs no executable bit.
- The cli-tool template ships no GitLab build or release job (its `build.yml` include is commented
  out). A CLI hosted on GitHub releases its binaries with the opt-in `release.yml` (below).

What each build produces and how it is run: [14 — Deployment](14-deployment.md).

### The guide's own pipeline

This repo's [`.gitlab-ci.yml`](../.gitlab-ci.yml) runs on merge requests and on `main`:

- `test:guide` checks `shared/` and runs the root tests, so a copy that no longer matches its
  template fails the merge request ([12](12-testing.md#test-runner)).
- `test:template` runs each template's own `check:ci`, `typecheck` and `test:ci`, one job per
  template, when something in `templates/` changed.

The templates commit neither a lockfile nor migrations, so every run installs the newest versions
their `package.json` allows and generates the migrations, like a project created that day. A run can
therefore fail because of a new release of a dependency, without a change in the guide. Then raise
the version in the template and fix what it needs.

## CI / GitHub

The templates ship GitLab CI only — the self-hosted GitLab is the primary home (see
[17](17-decisions.md#18-gitlab-ci-ships-in-the-templates-github-actions-is-opt-in)). A repo hosted
on GitHub copies its workflows from
[`shared/config/github-actions/`](../shared/config/github-actions/) into `.github/workflows/`. If it
doesn't also run on GitLab, it can delete `.gitlab-ci.yml` and `.gitlab/ci/{testing,build}.yml` —
static sites keep `.gitlab/ci/deploy.sh`, which `ci.static.yml` runs.

`.github/workflows/ci.yml`
([`shared/config/github-actions/ci.yml`](../shared/config/github-actions/ci.yml)) runs on pushes to
`main`, every pull request, and manual runs:

```yaml
name: CI

on:
  push:
    branches: [main]
  pull_request:
  workflow_dispatch:

jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: oven-sh/setup-bun@v2
        with:
          bun-version: latest
      - run: bun install --frozen-lockfile
      - run: bun run check:ci
      - run: bun run typecheck
      - run: bun test --timeout 30000
```

GitHub has no built-in JUnit view, so `ci.yml` runs `bun test` without the report and coverage
options of `test:ci`.

Static sites use [`ci.static.yml`](../shared/config/github-actions/ci.static.yml) as
`.github/workflows/ci.yml` instead: the same `test` job plus a `deploy` job that runs only on
pushes to `main` (`needs: test`), generates the site and rsyncs it with `bash .gitlab/ci/deploy.sh`
— the script GitLab uses, so both CI systems deploy identically. The `DEPLOY_REMOTE_*` values are
repository secrets, and `concurrency: { group: deploy, cancel-in-progress: false }` keeps two
deploys from writing to the host at once. See [14](14-deployment.md#static-sites).

GitHub-hosted CLI tools add `.github/workflows/release.yml`
([`shared/config/github-actions/release.yml`](../shared/config/github-actions/release.yml)): on a
`v*` tag it runs `bun run compile all --no-version-tag` and attaches `build/bin/*` to a GitHub
Release via `softprops/action-gh-release@v2` (`permissions: contents: write`,
`generate_release_notes: true`). The binaries report `package.json`'s version, not the tag — see
[14](14-deployment.md#cli-tools) and [11 — CLI & infra](11-cli-and-infra.md).

Which CI each shape uses:

| Template | GitLab `build.yml` (shipped) | GitHub workflows (opt-in, from `shared/config/github-actions/`) |
| --- | --- | --- |
| backend-service | service | `ci.yml` |
| nuxt-app, fullstack-nuxt-app | docker | `ci.yml` |
| static-site, static-site-with-docs | static | `ci.static.yml` → `ci.yml` (test + deploy) |
| cli-tool | — | `ci.yml`, `release.yml` |

## CI rules

- Every pipeline runs `bun run check:ci` (`biome ci`), `bun run typecheck` and the tests —
  `bun run test:ci` on GitLab (JUnit report + coverage), `bun test` on GitHub. All
  templates pass `check:ci` as shipped; their `biome.json` excludes `**/api-client`, `**/*.gen.ts`
  and `**/drizzle/migrations` (generated code).
- `bun install --frozen-lockfile` in CI; local development can use `bun install`.
- Dependency and lockfile updates come from Renovate (organisation-level config).

## License

Default license is **AGPL-3.0**. Every template ships the full text in `LICENSE`, as does the guide
repo. Projects inherit this unless they explicitly choose a different license and document the
reason in [17 — Decisions](17-decisions.md).

## Checklist

- [ ] Default branch is `main`.
- [ ] Conventional Commits used.
- [ ] `.gitignore` from `shared/config/gitignore`; `drizzle/migrations/` committed.
- [ ] `.gitlab/renovate.json` from `shared/config/renovate.json` (minimal).
- [ ] GitLab: `.gitlab-ci.yml` from `shared/config/gitlab-ci/gitlab-ci.yml`,
      `.gitlab/ci/testing.yml` from `testing.yml`, `.gitlab/ci/build.yml` from the matching
      `build.{docker,service,static}.yml` (+ `deploy.sh` for static sites).
- [ ] Only when hosted on GitHub: `.github/workflows/ci.yml` from
      `shared/config/github-actions/ci.yml` (static sites: `ci.static.yml`, with the
      `DEPLOY_REMOTE_*` secrets set); CLI tools also `release.yml`. The templates don't ship them.
- [ ] CI runs `bun run check:ci`, `bun run typecheck` and the tests with `--frozen-lockfile` —
      on GitLab `bun run test:ci`, uploading `junit.xml` as `artifacts:reports:junit` with
      `when: always`; on GitHub `bun test`.
- [ ] GitLab CI uses `oven/bun:1`; GitHub uses `oven-sh/setup-bun`.
- [ ] `LICENSE` is AGPL-3.0 unless otherwise decided.
