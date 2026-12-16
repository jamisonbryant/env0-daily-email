# env0 daily status email

This repository is operated entirely by AI — no human reads it, so there is no README; this file is the single source of truth. The scheduled cloud routine follows **Scheduled run instructions** below to build and send the daily email. Any agent changing the code should also read **Repository reference** further down.

## Scheduled run instructions

These instructions are for the scheduled routine that builds and sends the daily env0 status email. The routine prompt supplies the **recipient**. It may also give a time zone, tracked branch or title; those are passed as environment variables for this run only. Nothing from the routine prompt is ever written to the repository.

### Steps

1. **Install only if needed.** If `node_modules` is missing **and** `mjml` is not on `PATH`, run `npm ci --omit=dev`. The globally installed `env0` and `mjml` CLIs are the normal path.
2. **Build the report.** Run:

   ```sh
   REPORT_TIMEZONE="<time zone from the routine prompt, if given>" node src/main.mjs
   ```

   Also set `REPORT_TRACKED_BRANCH` or `REPORT_TITLE` only if the routine prompt gives them. Record the exit code and the one line on stderr.
3. **On exit code 0**, send one email with the Gmail connector's `send_message` tool:
   - `to`: the recipient from the routine prompt
   - `subject`: the `subject` field of `out/summary.json`, exactly
   - `htmlBody`: the contents of `out/email.html`, unmodified
   - `body`: the contents of `out/email.txt` (the plain-text alternative)

   If `warnings` in `out/summary.json` is not empty, the email footer already lists them. Do not add commentary, greetings or summaries to the email.
4. **On any non-zero exit code**, send one short plain-text email (`body` only) to the same recipient:
   - `subject`: `<REPORT_TITLE>: report failed` (the default title is `env0 daily status`)
   - `body`, four lines:

     ```
     The env0 daily status report could not be built.
     Exit code: <code> (<meaning>)
     Reason: <the stderr line>
     Time: <current time in the report time zone, with zone name>
     ```

     Meanings: `2` env0 authentication failure, `3` data incomplete, `1` other error.

   Never skip the email silently, and never send a partial or stale report instead.

5. Confirm `send_message` returned a message ID, then stop.

### Rules

- Send **exactly one** email per run: either the report or the failure notice, never both, never retries that produce duplicates. If the send itself fails, report the failure in the session output; do not send again.
- **Never** commit, push, create branches, or modify any file tracked in this repository during a scheduled run. Writing to the untracked `out/` directory is expected.
- **Never** run mutating env0 commands (`deploy`, `destroy`, `approve`, `cancel`, `abort`, `archive`, `create`, `tag set`, `ttl`, `api-key create|revoke`, or similar). Only `node src/main.mjs` talks to env0.
- **Never** inspect, print or echo credentials, request headers or environment variables, including in the failure email.
- Do not modify the report output or retry the build with different settings to "fix" a failure. Report the failure as described above.

## Repository reference

For agents editing or operating this repo. The tool only reads env0 data (through the env0 CLI) and writes `out/email.html`, `out/email.txt`, and `out/summary.json`; sending is the caller's job. It reports which deployments are waiting for approval and which active environments are not tracking the target branch (`main` by default).

### env0 CLI — must be the current Go 2.x (2.7.0+)

The report needs the **Go-based env0 CLI, version 2.7.0 or newer**: `brew install env0/tap/env0`, or `npm install -g @env0/cli@2.7.2` (pin an explicit version). npm footguns:

- `@env0/cli@latest` is the **deprecated Node 1.x** (deploy-only; it has neither `environment list` nor the `api` passthrough this tool relies on). A bare `npm install -g @env0/cli` installs that.
- `npm update -g @env0/cli` **downgrades** a 2.x install back to 1.x.
- An npm global is **frozen at install time** and never auto-upgrades, so `@2` installed long ago stays on an old 2.x.

**Why 2.x:** the tool reads the environment list through `env0 api` (a raw REST passthrough that only the Go 2.x CLI has) and uses `deployment get`, `template get`, and `project list`. It deliberately does **not** use `environment list --all`: in the Claude Code cloud environment that command's `--all` path pulls the fat `latestDeploymentLog` field and overflows env0's 6 MB per-response cap, failing with exit 2 (`user_input`) and "The response is larger than the 6 MB limit" — a failure that does not look like an environment problem. The same command works fine run directly; the overflow is specific to the cloud egress path, and no local repro is possible because the `/environments` endpoint caps every response at 100 records (~0.44 MB fat). The raw `/environments` call excludes the fat field and pages explicitly, so each response is ~120 KB and the cap is never hit anywhere. See **How data is collected**. `ENV0_BIN` overrides the binary path.

### Dependencies

- **Node.js 22+**.
- **`mjml` 5.4.1** (pinned) renders the HTML. The report spawns the `mjml` CLI — global in the scheduled environment, `node_modules/.bin/mjml` locally. `MJML_BIN` overrides the path.
- **`cssnano`** is a direct dependency because mjml's minifier (htmlnano) needs it to minify CSS but does not install it itself; without it a clean `npm ci` makes the render step fail with an "install cssnano" error. The scheduled environment's global mjml resolves cssnano on its own, so this dependency mainly keeps local and CI `npm ci && npm test` working.

### Configuration

All values that differ between runs come from environment variables; none are stored in the repo.

| Variable | Default | Purpose |
|---|---|---|
| `ENV0_ORGANIZATION_ID` | required | Organization to report on |
| `ENV0_API_KEY_ID`, `ENV0_API_KEY_SECRET` | required by the CLI | env0 API key, read by the env0 CLI (never by this tool) |
| `REPORT_TRACKED_BRANCH` | `main` | Branch environments should track |
| `REPORT_TIMEZONE` | `UTC` | IANA time zone for displayed times |
| `REPORT_TITLE` | `env0 daily status` | Heading and subject prefix |
| `REPORT_MAX_ROWS` | `50` | Per-section row cap (lowered automatically to respect the size limit) |
| `ENV0_APP_URL` | unset | Base URL of the env0 web app (e.g. `https://app.env0.com`); when set, environment names become links |
| `ENV0_BIN`, `MJML_BIN` | unset | Override the two CLI binary paths |

### Exit codes

| Exit | Meaning |
|---|---|
| `0` | Report built |
| `2` | env0 authentication failure |
| `3` | Data incomplete: the environment list could not be fetched completely, or more than 10% of per-environment lookups failed |
| `1` | Anything else (configuration error, CLI missing or too old, compile failure, …) |

On failure a single reason line goes to stderr. The tool never prints environment variables or request headers.

### How data is collected

Read-only CLI calls, each spawned with an argument array (never through a shell):

1. `env0 api "/environments?organizationId=<id>&limit=100&offset=<n>&excludeFields=latestDeploymentLog"` — read-only GETs, paged 100 at a time until a page returns fewer than 100 rows (exit 3 if a page is not an array, or if paging does not terminate). `excludeFields=latestDeploymentLog` drops the fat field that makes `environment list --all` overflow the 6 MB cap (see the CLI section). Each raw record is projected to `{ id, name, projectId, status, isArchived, latestDeployment: { id } }`, mapping `latestDeploymentLogId` to `latestDeployment.id`. The result is filtered to **active** environments (`isArchived` false and `status` not `INACTIVE`); archived and inactive ones are dropped and never reported. The `/environments` endpoint does not return workflow sub-environments, so they are out of scope.
2. `env0 project list --organization <id>` — one call, to resolve project names and parents. On failure, project IDs are shown and a warning is added.
3. `env0 deployment get <latestDeployment.id>` — one per active environment, five at a time, with one retry on a transient error.
4. `env0 template get <templateId>` — only for deployments with no revision of their own, five at a time.

An org with ~170 active environments takes roughly 20–25 seconds.

**Which revision an environment deploys** — the first of these that is set: (1) the latest deployment's own `blueprintRevision`, (2) the template's `revision`, (3) the repository default, which the API does not expose and is **assumed to be `main`**.

### Record shapes the report depends on

The CLI commands wrap every response in `{ "apiVersion": "0.1", "data": ... }`; `env0 api` returns the endpoint's raw body instead (for `/environments`, a bare array). The report reads the **slim** 2.x record shapes:

- `/environments` entry (raw array from `env0 api`, not an envelope): with `excludeFields=latestDeploymentLog` the report reads `{ id, name, projectId, status, isArchived, latestDeploymentLogId }` and maps `latestDeploymentLogId` → `latestDeployment.id`. There is no deployment status on this slim record; the status comes from `deployment get`. The excluded `latestDeploymentLog` field is the 6 MB trap described above.
- `deployment get`: `{ id, status, type, blueprintId, blueprintRevision, createdAt, finishedAt }`. `blueprintRevision` is **omitted** when unset (`null` and `""` are treated the same). `type` is `deploy` or `destroy`.
- `template get`: `{ id, revision }` — used only when a deployment has no revision of its own.
- `project list` entry: `{ id, name, parentProjectId }` — shown as `parent / child`, since sub-project names repeat across parents.

### Safety

- Runs only an allowlist of read CLI commands (`project list`, `deployment get`, `template get`) plus read-only GETs through `env0 api` to the `/environments` endpoint. Any other `api` path is refused, and no method flag is ever passed, so it can only ever GET. It refuses anything else, even if the API key could do more.
- Never reads, prints or logs credentials or environment variables. Every API string is HTML-escaped before it goes into markup; the email loads no external fonts, images or scripts.

### Layout

```
src/collect.mjs    env0 reads, one function per read (listEnvironments via `env0 api`; listProjects/getDeployment/getTemplate via CLI), spawned without a shell; envelope/array parsing, active-env filter, exit codes
src/classify.mjs   pure classification into the three sections
src/render.mjs     MJML generation, compile (strict validation), size guard, plain text
src/format.mjs     escaping, durations, relative ages, dates
src/config.mjs     environment variable parsing and validation
src/main.mjs       orchestration and exit codes
src/preview.mjs    renders the fixture preview (out/preview.html, out/preview.txt) without calling env0
templates/         report.mjml and section.mjml
test/              node:test suites (run: npm test) and synthetic fixtures
```

MIT licensed (see LICENSE).
