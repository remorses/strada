# Strada

this project is still unreleased. ignore backwards compatibility. instead strive to make code and architecture simple and elegant, discarding backwards compatibility

This repo uses **pnpm** as its package manager. Always use `pnpm` (not bun/npm/yarn) for install, run, and publish commands.

Open-source OpenTelemetry observability platform. Reimplements the core value of Sentry (error tracking, tracing, logs, metrics) based on the OpenTelemetry standard instead of proprietary bloated SDKs. Users send OTel data via standard SDKs, Strada stores it in their ClickHouse database (Tinybird as first-class support), and they query it with SQL.

Each user gets their own ClickHouse database. There are no shared tenants. Within a database, data is partitioned by **project** (`ProjectId`). A user can have multiple projects (e.g. "frontend", "api", "worker") each sending data to their own ingest endpoint. Server-side ingest uses org-wide tokens with the `ingest` scope. Browser ingest intentionally omits tokens and is rate limited.

Strada is a Cloudflare-based infrastructure that wraps the user's database and handles: authentication, team invites, ingestion, a UI for browsing logs/errors/spans, email alerts, token generation, and a CLI to query the data.

This project uses **Sigillo** for secrets management. Load the `sigillo` skill when working with secrets, env vars, or dev server scripts. Secrets are injected at runtime via `sigillo run --` so they never touch `.env` files or the agent context window. The `website/` dev script uses `sigillo run -- vite dev` and deploy scripts use `sigillo run -c preview` / `sigillo run -c prod`. Never create `.dev.vars` or `.env` files manually.

We use the standard OTel schema for ClickHouse: https://github.com/open-telemetry/opentelemetry-collector-contrib/blob/main/exporter/clickhouseexporter/internal/sqltemplates/logs_json_table.sql

See other files in sqltemplates as well for other kinds of tables.

## npm packages

all publishable packages in this repo should have name `strada` (the main cli, cli folder) or be under the `@strada.sh` scope.

**After publishing to npm**, deploy the website to production. Do this after publish finishes, not before. See [Deployments](#deployments). 

## CLI conventions (goke)

The CLI uses [goke](https://github.com/remorses/goke) as the command framework. Load the `goke` skill before writing CLI commands.

**Command descriptions are agent documentation.** Every CLI command should use a detailed multiline description with `string-dedent`, not a terse one-line string. The CLI `--help` output is where command-specific agent guidance should live, colocated with the command implementation. Include what the command is for, when to use it, what data it reads or mutates, and common follow-up commands.

```ts
import dedent from "string-dedent";

cli
  .command(
    "services list",
    dedent`
      Find service names that are actively generating logs or traces.

      Use this before filtering logs, issues, or SQL queries by ServiceName.
      It helps discover the real service.name values present in a project and
      shows which services are currently producing telemetry in the selected
      time range.
    `,
  )
  .action((options) => {
    // ...
  });
```

**Repeatable options instead of comma-separated values.** Never accept comma-separated strings for multi-value options. Use `z.array(z.string())` from zod so the user passes the flag multiple times:

```ts
import { z } from "zod";

cli
  .command("issues list", "List issue groups")
  .option("-p, --project <slug>", z.array(z.string()).describe("Project slug (repeatable)"))
  .action((options) => {
    // options.project is string[]
    // Usage: strada issues list -p frontend -p api -p worker
  });
```

Never do `options.project.split(",")`. The user passes `-p frontend -p api` instead of `-p frontend,api`.

**Use `.example()` for usage examples, not the description string.** goke's `generateDocs()` auto-wraps `.example()` strings in fenced `` ```sh `` code blocks. Examples embedded in the description string render as plain text without syntax highlighting. Use backtick formatting in descriptions for flags and command references (e.g. `` `--status` ``, `` `strada issues list` ``).

**Regenerate CLI docs after updating commands, and always on publish.** When you add, rename, or change CLI commands, descriptions, options, or examples, regenerate the Holocron pages from goke:

```bash
pnpm --dir website generate:cli-docs
```

That runs `website/scripts/generate-cli-docs.ts` and writes `website/src/docs/cli/*.mdx`. Do not edit those files by hand. **Always run this before npm publish** so strada.sh CLI pages match the version that is about to ship. Then publish, then deploy the website (see [Deployments](#deployments)).

## Spiceflow version

All packages that depend on `spiceflow` must use the **exact same version**. The typed fetch client passes the `App` type as a generic, and mismatched versions cause `Types have separate declarations of a private property` errors because TypeScript sees two different `Spiceflow` class declarations.

Always use the `@rsc` tag. To sync all packages to the same version:

```bash
pnpm update -r spiceflow
```

Do not pass `--latest`; `pnpm update` without it respects the existing version range and resolves to the highest matching version across all packages.

## Deployments

**Always deploy preview first, then production.** Never go straight to production.

```bash
# 1. Deploy preview (runs build + migration + deploy)
pnpm --dir website deploy
pnpm --dir otel-collector deploy

# 2. Verify preview works (load the page, check /api/v0/health, test ingest)

# 3. Deploy production (runs build + migration + deploy)
pnpm --dir website deploy:prod
pnpm --dir otel-collector deploy:prod
```

If the preview migration or deploy fails, **stop**. Do not continue to production.

The website `deploy` and `deploy:prod` scripts build first, then run the D1 migration, then deploy. The old worker runs on the new schema only for the few seconds of the deploy, and a failed build changes nothing. If migration fails, the `&&` chain stops and the deploy never happens.

**Publish order.** CLI docs must be regenerated before the npm release, and the website must go out after it:

```bash
# 1. CLI source changed? regenerate Holocron pages first
pnpm --dir website generate:cli-docs

# 2. publish npm packages (strada, @strada.sh/*)

# 3. then deploy the website so live docs match the published CLI
pnpm --dir website deploy
# verify preview, then:
pnpm --dir website deploy:prod
```

Do not skip step 1 on publish. Do not deploy the website before npm publish finishes. If website code also changed in the same release, still deploy preview first, verify, then prod.

## D1 migrations (manual SQL, no drizzle-kit generate)

Migrations are hand-written SQL files in `db/drizzle/`. Drizzle-orm does not read migration files at runtime; D1 tracks applied migrations in its own internal table via `wrangler d1 migrations apply`.

**Workflow after editing `db/src/schema.ts`:**

1. Run `drizzle-kit generate` from the `db/` package to get a starting point SQL diff
2. Read all existing `.sql` files in `db/drizzle/` to understand the current database state
3. Find the highest migration number (e.g. `0008`)
4. Create a new file: `db/drizzle/NNNN_kebab-description.sql` (e.g. `0009_add-user-preferences.sql`)
5. Copy the generated SQL from the drizzle-kit subdirectory, improve it (add comments, simplify, handle SQLite limitations)
6. Delete the generated subdirectory (drizzle-kit artifact, D1 ignores it)
7. Deploy preview first (`pnpm --dir website deploy`), then production

**File naming:** zero-padded four-digit sequence number, underscore, kebab-case description, `.sql` extension.

D1 splits statements on **semicolons**. The `--> statement-breakpoint` comments in drizzle-kit output are just visual separators; you can keep or remove them.

SQLite/D1 does not support `ALTER TABLE ... ADD CONSTRAINT`. Put `CHECK` on the new column in the same `ADD COLUMN` statement:

```sql
ALTER TABLE `project` ADD COLUMN `traces_retention_days` integer DEFAULT 14 NOT NULL CHECK (`traces_retention_days` BETWEEN 1 AND 365);
```

Lesson from `0012_add-project-retention.sql`: drizzle-kit emitted `ADD CONSTRAINT` after `ADD COLUMN`. Preview D1 rejected it, and `strada database upgrade` then failed because the worker `SELECT` included those columns.

See the `drizzle` skill's `cloudflare.md` for the full D1 migration workflow.

## Upgrading ClickHouse/Tinybird schema

When you add or modify a `.datasource` or `.pipe` file in `tinybird/`, the new schema must be deployed to each user's Tinybird workspace. The flow has two steps because schema definitions are **bundled into the website worker** at build time and deployed to Tinybird via the website's migrate API.

```
tinybird/datasources/*.datasource
        │
        ▼
website/src/tinybird-bundled-resources.ts  ◄── import as ?raw strings
        │
        ▼  (vite build + wrangler deploy)
website worker on Cloudflare
        │
        ▼  POST /api/v0/orgs/:orgId/database/migrate
Tinybird deployment API
```

**Step by step:**

1. Add or edit the `.datasource` / `.pipe` file in `tinybird/`
2. Add the raw import to `website/src/tinybird-bundled-resources.ts`
3. If it's a new datasource that users query, add it to `TINYBIRD_DATASOURCES` in `cli/src/tinybird.ts` (so project JWTs include read access)
4. Deploy the website (`pnpm run deploy` then `pnpm run deploy:prod`). This bundles the new schema into the worker
5. Run `strada database upgrade` from the CLI. This calls the website's migrate endpoint, which sends the bundled resources to the Tinybird deployment API

The `database upgrade` command hits the **production** website by default (`https://strada.sh`). If you only deployed to preview, upgrade won't see the new schema. Always deploy prod before running upgrade.

Tinybird **Staging** is not Cloudflare preview. `strada database upgrade` always deploys the **org Tinybird workspace** (Personal → Tinybird org `strada.sh`, workspace `strada`, `api.eu-west-1.aws.tinybird.co`). Inside that workspace a deploy is:

```
POST /v1/deploy  ►  Staging candidate  ►  wait data_ready  ►  POST .../set-live  ►  Live
```

Tinybird keeps the **previous Live** as Staging after promotion, for rollback. Do not Discard or Promote that leftover. `deployTinybirdResources()` ignores `status === 'staging'` and an older leftover `data_ready`. In-flight statuses are `pending`, `creating_schema`, `calculating`, and a newer `data_ready`. Tinybird allows **one** in-flight staging candidate. Do not start another schema deploy while one is in progress. Prefer numeric deployment IDs over timestamps when skipping leftovers.

Git push does nothing on Tinybird. The UI only changes after website **prod** deploy plus `strada database upgrade`.

For self-hosted ClickHouse, add the `CREATE TABLE` DDL to `ingest/clickhouse.sql`. Users run it manually against their database. The local `strada dev` server applies the same file to every local project, so new tables must use `CREATE TABLE IF NOT EXISTS`.

### Cheap Tinybird schema evolution only

For existing Tinybird resources, only ship changes that `tb deploy --check` reports as in-place `ALTER`. Stop if the plan reports a rewrite, populate, or backfill unless a slow historical rebuild was explicitly accepted. A successful check is not enough; read its migration strategy.

Automatic Data Source `ALTER` changes are limited to adding or removing columns, making columns nullable, adding/modifying/removing TTLs, and adding or dropping indexes. These changes appear only after promotion to live, not in staging. Never add a `FORWARD_QUERY` to an ALTER-class change because it forces a full rewrite.

For an existing Materialized View that must write a new column:

1. Add the target Data Source column as an automatic `ALTER`.
2. Update the pipe SQL in the same deployment so its output exactly matches the target columns.
3. Add `DEPLOYMENT_METHOD alter` to the pipe for that deployment.
4. Remove `DEPLOYMENT_METHOD alter` after promotion. Tinybird rejects later deployments when the directive remains but the MV query has no change.

Tinybird rejects a target schema whose columns do not match the Materialized View query. `DEPLOYMENT_METHOD alter` changes only the existing MV query through `ALTER TABLE ... MODIFY QUERY`, while the target column uses its independent automatic `ALTER`. This combination does not backfill old rows. Existing rows keep the column default, and only new origin inserts use the new computation.

Do not change sorting, partition, sampling, or primary keys, engine type, or engine settings. Do not use `FORWARD_QUERY` unless a full target rewrite is explicitly required and accepted.

Lesson from `FirstVisits`: adding `AggregateFunction(uniq, String)` to `otel_analytics_pages` and changing `otel_analytics_pages_mv` without `DEPLOYMENT_METHOD alter` made Tinybird re-run the MV over all historical `otel_traces`. Adding the column alone also failed because Tinybird requires exact target/query column matching. The valid cheap deployment combines the automatic Data Source `ALTER` with the MV query change and `DEPLOYMENT_METHOD alter`.

Lesson from `BotName`: putting a new column in `ENGINE_SORTING_KEY` is not an `ALTER`. Tinybird rewrites the table. Live `otel_analytics_pages` has no `BotName`. Do not add it. Keep the live sorting key.

Lesson from DateTime64 TTL: ClickHouse rejects `DateTime64 + INTERVAL`. Cast with `toDateTime(Timestamp)` / `toDateTime(TimeUnix)`. `otel_logs.TimestampTime` is already `DateTime`, so leave it uncast. Tinybird reports this as `UNKNOWN_FUNCTION` / `ILLEGAL_TYPE_OF_ARGUMENT` during `createDeployment`, before promotion.

## Architecture

Packages in a pnpm monorepo. The website and collector share a single D1 database:

- **db/** — Drizzle schema and D1 migrations. Owns all table definitions (BetterAuth core, orgs, projects, database config, tokens). Used by both website and collector.
- **website/** — Cloudflare Worker (Spiceflow + BetterAuth). Handles auth (Google social login, device flow for CLI), org/project management API, database config storage, and query bridge to Tinybird/ClickHouse. The control plane.
- **ingest/** — `@strada.sh/ingest`. Pure OTLP JSON → ClickHouse rows code (`buildTableWrites()`, transforms, error extraction, field mapping) plus `clickhouse.sql`. Shared by the collector and the local `strada dev` server, so cloud and local rows never drift.
- **otel-collector/** — Cloudflare Worker (Spiceflow). Receives OTLP HTTP/JSON and forwards to Tinybird or ClickHouse as NDJSON. Shares the D1 binding with the website to resolve project config at ingest time. No env vars for credentials; everything comes from D1.
- **cli/** — CLI tool (`strada`). Authenticates via device flow, manages projects, runs queries through the website API. Uses spiceflow typed fetch client with the website App type. Also hosts the local server (`strada dev`), see [Local projects](#local-projects).
- **sdk/** — zero-dependency SDK with an OTel-compatible API for Node.js, browsers, and Workers.
- **tinybird/** — Tinybird datasource definitions and materialized views, deployed with `tb deploy` via the CLI database create command.

## Alerts

One pipeline for email, Slack, webhooks and MCP events. Never send a notification outside of it.

```
alert-workflow.ts (every 5 min)
  step per org: alert-issues.ts ───┐                       ┌─► step per destination: email / slack / webhook
                                   ├─► alert_event (D1) ───┤   (alert-notify.ts)
  step per org: alert-checks.ts ───┘                       └─► MCP events (mcp-events.ts)
```

- `website/src/alert-core.ts` is pure: what alerts (`decideIssue`, `spikeLimit`, `classifyCheckRun`), the wording (`alertTitle`) and the JSON (`alertData`). All channels use the same functions.
- `alert_event` is the alert history (30 days). Besides it, `alert_rule` only has the failure count of a check. Past rows decide if an issue alerts again and if a check is alerting. The autoincrement `id` is the MCP event id and cursor.
- Retries belong to the workflow: never store delivery status. All alerts of one run have the same `created_at` (the tick), which is how the workflow finds what it must send.
- `issue-state.ts` is the only code in `website/` that reads or writes `otel_issue_state`.
- Error text is untrusted: browser ingest needs no token. Never put `exceptionMessage` in `alertData()`, agents act on it.
- `/mcp` serves protocol `2026-07-28` (tools and events) and older clients (tools only) with `createMcpHandler`. Events are push over the request stream or poll; both read D1 with a cursor, so no Durable Object is needed.

## Local projects

Project ids that start with `local-` (for example `local-my-app`) never touch strada.sh. They are served by `strada dev`, one background server per machine on the fixed port `7872` (`sdk/src/local.ts`). Design notes and measurements: [docs/local-instrumentation.md](docs/local-instrumentation.md).

```
SDK / OTLP JSON exporter ──► POST 127.0.0.1:7872/local-my-app/v1/{traces,logs,metrics,batch}
                                   │  cli/src/local-server.ts (Spiceflow, same buildTableWrites() as the collector)
                                   ▼
                     chDB data dir ~/.strada/local/chdb, one ClickHouse database per local project
                                   ▲
strada query/issues/logs -p local-* ──► POST 127.0.0.1:7872/api/v0/projects/:id/query (Bearer token from ~/.strada/local/server.json)
```

- The CLI routes by project id: `resolveProject()` returns local ids without login, `queryProject()` and `setIssueStatus()` call the local server for them. Cloud-only commands call `requireCloudProject()`.
- `strada dev` is a goke daemon (`ctx.daemon`). chDB is not a dependency: `installChdb()` downloads the pinned npm tarballs on first use into `~/.cache/strada/chdb/<version>`.
- Each project database gets `USE <project>` on its own chDB session, so SQL stays unchanged, like the Tinybird JWT filter in the cloud. Sessions use `session_timezone = 'UTC'` to match Tinybird.
- The query API rejects requests with an `Origin` header and needs the token: browsers can POST to loopback and ClickHouse SQL can read local files.
- `cli/src/dev.ts` and `cli/src/local-server.ts` stay out of `buildCli()`: the website bundles `buildCli()` into a Worker for remote MCP. `cli/src/local.ts` imports `node:module` lazily for the same reason.

## Website multi-tenant security

`website/` is **multi-tenant**. Treat every org, project, database config, token, and query result as tenant-scoped.

- Never leak another org's database credentials, org tokens, Tinybird JWTs, ClickHouse config, or query results.
- Never return tenant resource existence to users outside that org. Prefer tenant-scoped lookups that return not found.
- Membership is not enough for dangerous mutations. Database config changes, migrations, and token/project destructive actions should require org admin access.
- Query paths must enforce at least **org-scoped** reads at the backend layer. Use **project-scoped** enforcement when the backend supports it, like Tinybird JWT filters.

### Project visibility within an org

Projects are **not** tenant boundaries inside the `website/` app. The tenant boundary is the **org**.

- Users in the same org can read data from other projects in that same org.
- `ProjectId` is mainly an ingest and query-scoping primitive for storage/layout, not a website-level tenant boundary.
- Do not treat cross-project reads within the same org as a security leak.
- The security boundary is cross-**org**, not cross-project.

### Data flow

```
SDK (OTLP HTTP/JSON)
  |
  | POST {projectId}-ingest.strada.sh/v1/traces
  v
otel-collector
  |
  | 1. Extract projectId from hostname
  | 2. Query D1: project + database JOIN
  | 3. Validate org token when Authorization is present
  | 4. Rate limit anonymous browser ingest when Authorization is absent
  | 5. Create backend (Tinybird or ClickHouse)
  | 6. Transform OTLP → NDJSON
  v
Tinybird Events API  or  ClickHouse HTTP Interface
```

### Backend selection

Each org has one database config row storing either Tinybird or ClickHouse credentials. The CLI `database create` command deploys Tinybird resources and saves tokens to the database. The collector reads these credentials from D1 at ingest time.

When using ClickHouse backend, the collector remaps NDJSON keys from snake_case to PascalCase (the OTel ClickHouse standard) before INSERT. The field mapping logic lives in `ingest/src/field-mapping.ts`.

The ClickHouse schema (`ingest/clickhouse.sql`) has `ProjectId` as the first column in every table and first in every sorting key, matching the Tinybird schema.

### Project isolation

Project identity comes from the **hostname**: `{projectId}-ingest.strada.sh`. The project ID is a ULID from the `project` table in D1, globally unique. The collector extracts it with a regex in `get-project-id.ts`, then queries D1 for the project's database credentials and org ID. Unknown project IDs are rejected with 404.

Server SDKs should send an org-wide token with `Authorization: Bearer <token>`. The SDK option is `initStrada({ token: process.env.STRADA_TOKEN })`. Tokens are shown once by `strada projects create <slug>` and can be created later with `strada tokens create --scope ingest <name>`. Browser SDKs should omit `token`; anonymous browser ingest is rate limited by the collector's Cloudflare Rate Limiting binding.

### D1 database (shared)

Both the website and otel-collector workers bind to the same D1 database (`strada-db`). The website uses drizzle-orm/d1 for full ORM access. The collector uses raw D1 SQL (no drizzle dependency) for lightweight config resolution.

### IMPORTANT: Never include primary keys in UPDATE SET clauses on D1

When SQLite/D1 sees `UPDATE user SET id = ?, name = ? WHERE id = ?`, it checks all foreign key constraints referencing that `id`, even if the value isn't changing. If the user has 1000 sessions, that's 1000+ extra row reads billed by D1. Always use explicit field lists in `.set({})` and never pass the full object. See the drizzle skill for details.

### Config resolution in the collector

The collector uses `import { env } from 'cloudflare:workers'` for the D1 binding. On each request it resolves project config with a single SQL JOIN query (`resolve-config.ts`). No env vars for Tinybird/ClickHouse credentials.

### Column naming convention

Column names follow the **standard OTel ClickHouse exporter schema** (PascalCase): `TraceId`, `SpanId`, `ServiceName`, `ResourceAttributes`, etc. This is NOT a Tinybird-specific convention. It comes from the official OTel collector-contrib ClickHouse exporter at https://github.com/open-telemetry/opentelemetry-collector-contrib/tree/main/exporter/clickhouseexporter/internal/sqltemplates.

The only Strada addition is `ProjectId` as the first column in every table for project isolation. Both the Tinybird datasources and self-hosted ClickHouse schema (`ingest/clickhouse.sql`) include this column.

## SDK (`@strada.sh/sdk`)

The SDK lives in `sdk/` and is the main package users install. It has **zero runtime dependencies**. It implements the OpenTelemetry API surface itself (`sdk/src/api.ts`: context, trace, W3C propagation, logs, metrics) with the same shapes as `@opentelemetry/api`, and exports OTLP JSON with `fetch` (`sdk/src/export.ts`).

### Design principle

1. `api.ts` is OTel-shaped: code written against `@opentelemetry/api` works when it imports `trace`, `logs`, `metrics`, `context`, `propagation` from `@strada.sh/sdk`
2. `export.ts` batches records, sends each flush as one `POST /v1/batch`, reads every response body (keep-alive reuse), and unrefs timers
3. Runtime entries (`node.ts`, `browser.ts`, `cloudflare.ts`) call `initCore()` (shared.ts) and set `runtimeHooks` for enrichment (`onSpanStart`, `onLogEmit`), flush scheduling (`afterRecord`), and the Cloudflare span bridge (`wrapActiveSpan`)
   On Workers and Vercel, `afterRecord` calls `scheduleWaitUntilFlush()` (export.ts): one `waitUntil` per isolate that flushes 100ms after the last record (max 1s). The collector bills per inbound request, so never go back to one flush per record. Every flush is one `POST /v1/batch` with all signals
4. `@strada.sh/sdk/otel` (`registerOpenTelemetry()`) registers these providers into the real `@opentelemetry/api` globals, all or nothing (rolls back on conflict with another OTel SDK). `@opentelemetry/api` and `api-logs` are **optional peer deps**, imported only by this entry
5. Never add a runtime dependency to `sdk/`. Never patch modules and never ship a preload
6. Automatic spans come from `node:diagnostics_channel` integrations in `sdk/src/instrument.ts` (`@strada.sh/sdk/instrument`), opt-in with `initStrada({ integrations: [fetchSpans(), httpServerSpans(), mysql2Spans()] })`, off by default. Users import functions; channel names stay private in that file. An integration is `{ name, setup() => teardown }`; `shutdown()` runs the teardowns. Every channel handler goes through `tryTelemetry`, because a throwing subscriber becomes an uncaught exception. Each integration's doc comment has a `Source:` link to the library file that publishes its channels and builds the payload. Keep it current when adding an integration; when a library renames a channel or payload field, update the subscriber and its minimum version. Keep integrations **very thin**: map the fields the library publishes to span name and OTel semconv attributes, nothing more. No sanitizing, parsing, redaction, or extra logic of our own. When unsure what a span should look like, copy what Sentry's subscriber for the same channel does (`packages/server-utils/src/integrations/<lib>/` in getsentry/sentry-javascript). Channels are process-global, so this works with any import order and in bundled apps. Requests to the ingest origin are skipped, otherwise every export would trace itself forever. `http.client.request.created` (Node 22.12+) is used because headers are already serialized at `.start`

Context keys use `Symbol.for()` with the exact OTel descriptions (`OpenTelemetry Context Key SPAN`, `OpenTelemetry Baggage Key`) so spans and baggage set by `@opentelemetry/api` helpers are visible to the SDK. `src/otel.test.ts` verifies this with the real `@opentelemetry/instrumentation-http`.

### OTel-shaped exports

Exported from every entry point: `trace`, `context`, `propagation`, `logs`, `metrics`, `SpanStatusCode`, `SpanKind`, `SeverityNumber`, `ROOT_CONTEXT`, plus types `Tracer`, `Span`, `SpanContext`, `SpanOptions`, `Context`, `Logger`, `Meter`, `Baggage`. There is no `diag`.

### Convenience helpers (optional sugar)

These are thin wrappers over OTel APIs with Strada conventions baked in:

| Helper | What it does under the hood |
|--------|----------------------------|
| `startSpan({ name }, callback)` | Creates a span via `trace.getTracer('strada').startActiveSpan()`, auto-ends it, and auto-records exceptions with ERROR status. Handles both sync and async callbacks. No tracer instance needed |
| `startInactiveSpan({ name })` | Creates a span via `trace.getTracer('strada').startSpan()` without setting it active. Returns the span for manual control. Use for background/parallel work |
| `captureException(error, opts?)` | Normalizes the error, applies filtering (ignoreErrors/denyUrls/beforeSend), builds `exception.*` attributes, emits an OTel log record |
| `track(name, props?)` | Emits an OTel log record with `event.name` and `custom.*` attributes, correlated to active pageview span (browser only) |
| `setTags({ key: value })` | Sets tags merged into subsequent error attributes |

### Conditional exports

| Import path | Resolves to | When |
|-------------|-------------|------|
| `@strada.sh/sdk` | `node.ts` | Default (Node.js, Bun, Deno) |
| `@strada.sh/sdk` | `browser.ts` | When bundler sees `"browser"` condition |
| `@strada.sh/sdk/node` | `node.ts` | Explicit Node import |
| `@strada.sh/sdk/browser` | `browser.ts` | Explicit browser import |

### Browser-specific features

The browser entry (`sdk/src/browser.ts`) adds analytics capabilities on top of error tracking:

**Session management.** A per-tab UUID stored in `sessionStorage` under the key `strada.session_id`. Survives page refreshes, new on tab close. Injected as `session.id` into every span and log record. Unique visitors use `visitor.id` from cookie `strada_vid`. Signed-in account uses `user.id` from cookie `strada_uid`.

**Browser detection.** Inline detection (no external package) of `browser.platform`, `browser.brands`, `browser.mobile`, `browser.language`, `user_agent.original` from `navigator.userAgentData` and `navigator.userAgent`. Set as resource attributes.

**StradaSpanProcessor.** Custom SpanProcessor that injects into every span on `onStart`:

| Attribute | Source |
|-----------|--------|
| `session.id` | sessionStorage UUID |
| `url.path` | `window.location.pathname` |
| `url.query` | `window.location.search` |
| `url.full` | `window.location.href` |
| `http.request.header.referer` | `document.referrer` |
| `visitor.id` | Cookie `strada_vid` |
| `user.id` | Cookie `strada_uid` or `StradaOptions.userId` |

**ContextLogProcessor.** Wraps the log processor chain and injects `session.id`, `visitor.id`, `url.path`, `url.full`, `user.id` into every log record.

**Default error filters.** `DEFAULT_IGNORE_ERRORS` and `DEFAULT_DENY_URLS` in `shared.ts` drop known browser noise in `captureException()`: Script error, ResizeObserver loop, chrome/moz/safari-extension URLs.

**Pageview span lifecycle.** `startPageSpan(path?)` / `endCurrentPageSpan()` create spans with `SpanName = 'pageview'`. First pageview starts on `initStrada()`, ends on `visibilitychange: hidden`. When the tab is visible again, a `pageview.resume` span becomes the parent for later work; it is not named `pageview`, so analytics MVs do not count a tab switch as a hit. A Navigation API `navigate` listener cycles pageviews only for `destination.sameDocument`.

**track() API.** Custom events as OTel log records with `event.name` attribute and `custom.*` prefixed properties. Correlated to the active pageview span via OTel context propagation (TraceId/SpanId set automatically).

### Node-specific features

The Node entry (`sdk/src/node.ts`):

- AsyncLocalStorage context manager
- request enrichment through `serverHooks` (`sdk/src/server.ts`): parent-to-child request attrs (url.path, http.route, ...), old HTTP semconv normalization, `session.id` / `user.id` from baggage
- `process.on('uncaughtException')` (capture, flush, exit 1) and `unhandledRejection`, skipped with `captureUncaughtErrors: false`
- `beforeExit` flush. **No SIGINT/SIGTERM handlers**: a listener would stop Ctrl+C from exiting the process
- Vercel `waitUntil` flush through `Symbol.for('@vercel/request-context')`
- no host/process resource detectors (privacy: no hostname or OS username)

### Browser-to-server context propagation (W3C Baggage)

The SDK propagates `session.id` and `user.id` from the browser to the backend using **W3C Baggage**. This is a standard OTel mechanism that carries key-value pairs in a `baggage` HTTP header alongside `traceparent`.

**Browser side:** The `PageviewContextManager` puts a Baggage object containing `strada.session.id` and `user.id` into the active context. The SDK does not patch `fetch`: headers are written by `propagation.inject(context.active(), headers)`.

**Server side:** after `propagation.extract()` (or `httpServerSpans()`) puts the incoming baggage into the context, `serverHooks` sets `session.id` and `user.id` on every span and log record in that request.

**Result:** Backend spans and logs carry the same `session.id` and `user.id` as browser telemetry. No app code needed. The data lands in the same ClickHouse attribute maps (`SpanAttributes`, `LogAttributes`), so existing SQL queries that filter by `session.id` or `user.id` automatically return both browser and backend rows. `ServiceName` distinguishes the origin.

```
Browser request (session.id = abc, user.id = user_123)
  |
  | headers: traceparent: ..., baggage: strada.session.id=abc,user.id=user_123
  |
  v
Backend (serverHooks read session.id + user.id from baggage)
  +-- span: POST /api/checkout     -> session.id=abc, user.id=user_123
  +-- log: "purchase" event        -> session.id=abc, user.id=user_123
```

**Baggage key names:** `strada.session.id` and `user.id`. Constants are in `shared.ts` as `BAGGAGE_SESSION_ID` and `BAGGAGE_USER_ID`.

**No SQL changes needed.** Baggage is only a transport mechanism. Once extracted, the values become regular span/log attributes stored in the same Map columns, indexed by the same bloom filters.

### Server-side request context propagation (serverHooks)

Beyond baggage, the server SDK processors also propagate **request-scoped context attributes** so that `captureException()`, `track()`, and manual logs inside any HTTP handler automatically carry the request URL without app code doing anything.

**`serverHooks.onSpanStart`** (`sdk/src/server.ts`) does two things on every span start:

1. **Parent-to-child propagation.** Copies curated request-context attributes (`url.path`, `url.full`, `http.route`, `http.method`, etc.) from the parent span to the child span, but only if the child doesn't already have them. This means a DB query span nested inside an HTTP handler span inherits the handler's `url.path`. A child span that has its own URL attrs (e.g., an HTTP client call to Stripe) keeps its own values.

2. **Old semconv normalization.** If neither the child nor the parent has `url.path` but has `http.target` (old OTel semconv) or `http.url`, the processor derives `url.path` from them. `http.target` gets its query string stripped; `http.url` gets parsed as a URL and the pathname extracted. The `deriveUrlPath()` helper in `shared.ts` handles this.

**`serverHooks.onLogEmit`** reads the active span's attributes and injects curated context keys into every log record. The curated list is `SPAN_CONTEXT_ATTR_KEYS` in `shared.ts`. It also normalizes old semconv into `url.path` via `deriveUrlPath()`. Only sets values not already present on the log record (uses `hasOwnProperty` check).

```
HTTP Handler Span (url.path="/api/orders", http.method="GET")
  │
  ├── DB Query Span (inherits url.path="/api/orders" from parent)
  │     │
  │     └── captureException(err)
  │           │
  │           ▼
  │         onLogEmit reads active span (DB Query)
  │         → url.path="/api/orders" injected into log record
  │         → error row in otel_errors has Tags["url.path"]="/api/orders"
  │
  └── HTTP Client Span (url.path="/v1/payment_intents", http.method="POST")
        │
        └── captureException(err)
              │
              ▼
            onLogEmit reads active span (HTTP Client)
            → url.path="/v1/payment_intents" (child's own, NOT parent's)
```

**Key design rules for these processors:**

- Child span attributes always win over parent attributes (never overwrite)
- `hasOwnProperty` check preserves intentionally falsy values like `""`
- Use `parentContext` argument (not `otelContext.active()`) for the parent span
- `readSpanAttributes()` in `shared.ts` safely duck-types the SDK span's `.attributes` property (the OTel API `Span` interface doesn't expose it, but the SDK class always has it)
- `SPAN_CONTEXT_ATTR_KEYS` in `shared.ts` is the single source of truth for which attributes propagate; add new keys there when needed

### Optional peer dependencies

| Package | Needed by |
|---------|-----------|
| `@opentelemetry/api`, `@opentelemetry/api-logs` | `@strada.sh/sdk/otel` only |
| `better-auth` | `@strada.sh/sdk/better-auth` only |
| `vite` | `@strada.sh/sdk/vite` only |

No other entry imports `@opentelemetry/*`.

## Project isolation

### How project_id is determined

Project identity comes from the **hostname**. The project ID is a ULID from the `project` table in D1, globally unique across all orgs.

```
01JTHG5M7XPQR8KNCZ0W4D-ingest.strada.sh  → project_id = "01JTHG5M7XPQR8KNCZ0W4D"
```

The regex is `^(.+)-ingest\.`. If hostname has a `{prefix}-ingest.` pattern, the prefix is the project_id. Empty string means no project (rejected with 400). This is in `otel-collector/src/get-project-id.ts`.

The collector then queries D1 to validate the project exists and get database credentials. Unknown project IDs are rejected with 404. The collector injects `project_id` into every NDJSON row before sending to Tinybird/ClickHouse.

### Project isolation on reads

`ProjectId` is the first column in every table's sorting key. This means ClickHouse skips all other projects' data at the granule level on every query. Effectively free filtering.

For Tinybird reads, the website generates a **per-project JWT** with `DATASOURCES:READ` scopes filtered to `ProjectId = '<id>'` on every datasource. The JWT is cached in the `project` table (`tinybirdJwt` + `tinybirdJwtExpiresAt` columns) and regenerated when it expires (24h TTL, 5min early renewal buffer).

**How it works:** On the first query for a project, `getOrCreateProjectJwt()` in `website/src/db.ts` calls the Tinybird Token API (`POST /v0/tokens?name=...&expiration_time=...`) with the org's admin token to create a JWT. The JWT has one scope per datasource, each with `filter: "ProjectId = '<projectId>'"`. Tinybird enforces these filters server-side on every query. The JWT is then cached in D1 so subsequent queries skip the Token API call.

The list of datasources is defined in `TINYBIRD_DATASOURCES` in `cli/src/tinybird.ts`. When adding a new datasource, add it to this array so new JWTs include it.

**All SQL queries must ignore `ProjectId` completely.** `ProjectId` exists only for auth. Tinybird's JWT filter handles it automatically on every query. Never add `WHERE ProjectId = '...'` in application SQL, UI queries, or example queries. If a query uses `SELECT *`, the column will appear in results but it carries no semantic meaning for the application. It's purely an infrastructure concern for row-level isolation.

The ClickHouse HTTP interface (`clickhouse.*.tinybird.co`) does NOT support JWTs or row-level filtering. All user-facing queries must go through Tinybird's Query API (`/v0/sql`).

### ServiceName within a project

Within a project, `ServiceName` (from the OTel `service.name` resource attribute) identifies different services or apps. Users filter by service in the UI to view different parts of their system. ServiceName is the second key in all sorting keys, so per-service queries within a project are fast.

## Tables

All table definitions live in `tinybird/datasources/`. Every table has `ProjectId` as the first column and first in the sorting key. The `otel-collector` worker receives OTLP HTTP/JSON on 3 standard endpoints (`/v1/traces`, `/v1/logs`, `/v1/metrics`) plus `/v1/batch` (all signals in one body, used by `@strada.sh/sdk` to halve billed Worker requests) and writes to these tables via the Tinybird Events API.

OTel defines 3 signal types, traces, logs, metrics, each with a different protobuf schema and different column shapes. Metrics further split into 4 sub-types because their value representations are incompatible (a gauge is one Float64, a histogram is arrays of bucket counts and bounds). Separate tables mean no nulls, better compression, and sorting keys optimized per signal.

### Traces — `otel_traces`

**Ingested from:** `POST /v1/traces` → `otel_traces`

A **span** is one unit of work (HTTP request, DB query, function call). Spans link via `ParentSpanId` to form a **trace**, a tree showing how a request flowed through services.

**Sorting key:** `ProjectId, ServiceName, SpanName, toDateTime(Timestamp)`

**Key columns:** `TraceId`, `SpanId`, `ParentSpanId`, `SpanName`, `SpanKind` (server/client/producer/consumer), `Duration` (nanoseconds), `StatusCode` (ok/error/unset), `StatusMessage`, `SpanAttributes` (Map), `ResourceAttributes` (Map). Events (timestamped annotations within a span) and links (cross-trace references) are stored as parallel arrays.

**Indexes:** bloom filter on `TraceId` (0.001 false positive), bloom filters on attribute map keys/values, minmax on `Duration`.

**Answers:** "why was this request slow?", "which service errored?", "what's the call graph?", "show me the p95 latency for GET /users"

### Browser analytics pages — `otel_analytics_pages`

**Populated by:** `otel_analytics_pages_mv` from `otel_traces` pageview spans only.

Pre-aggregated pageview analytics by domain, pathname, referrer, device, browser, country, and language. Powers top pages, top browsers, countries, referrers, and pageview/visitor timeseries without scanning raw traces.

**Sorting key:** `ProjectId, ServiceName, Domain, Date, Device, Browser, Country, Language, Pathname, Referrer`

**Key columns:** `Date`, `Domain`, `Pathname`, `Referrer`, `Device`, `Browser`, `Country`, `Language`, `Visits` (`uniqState(visitor.id)` with `session.id` fallback), `FirstVisits` (`uniqStateIf` first visit), `Hits` (`countState()`).

### Browser analytics sessions — `otel_analytics_sessions`

**Populated by:** `otel_analytics_sessions_mv` from `otel_traces` pageview spans only.

Pre-aggregated per-session rows for bounce rate and average session duration.

**Sorting key:** `ProjectId, ServiceName, Domain, Date, SessionId`

**Key columns:** `SessionId`, `Device`, `Browser`, `Country`, `FirstHit`, `LatestHit`, `Hits`.

### Logs — `otel_logs`

**Ingested from:** `POST /v1/logs` → `otel_logs`

A **log record** is a timestamped text message with a severity level. Optionally correlated to a trace via `TraceId`/`SpanId`.

**Sorting key:** `ProjectId, ServiceName, TimestampTime, Timestamp`

**Key columns:** `SeverityText` (INFO/WARN/ERROR/FATAL), `SeverityNumber` (0-24), `Body` (the log message), `TraceId`, `SpanId` (for trace correlation), `LogAttributes` (Map), `ResourceAttributes` (Map).

**Indexes:** bloom filter on `TraceId`, `tokenbf_v1` on `Body` for full-text search, bloom filters on attribute map keys/values.

**Answers:** "what errors happened in the last hour?", "what did the app log during this trace?", "search logs containing 'timeout'"

### Gauge metrics — `otel_metrics_gauge`

**Ingested from:** `POST /v1/metrics` (when `metric.gauge` is set) → `otel_metrics_gauge`

A **gauge** is a snapshot reading at a point in time. The value can go up or down freely.

**Sorting key:** `ProjectId, ServiceName, MetricName, Attributes, toUnixTimestamp64Nano(TimeUnix)`

**Key columns:** `MetricName`, `Value` (Float64), `Attributes` (Map), `MetricUnit`, `MetricDescription`.

**Examples:** CPU usage (73%), memory used (2.1GB), active connections (42), queue depth (150).

### Sum metrics — `otel_metrics_sum`

**Ingested from:** `POST /v1/metrics` (when `metric.sum` is set) → `otel_metrics_sum`

A **sum** is a cumulative counter. You compute rates by diffing consecutive values over time.

**Sorting key:** same as gauge

**Key columns:** same as gauge plus `AggregationTemporality` (Int32, cumulative vs delta) and `IsMonotonic` (Bool, only goes up vs can decrease). Separate from gauge because you query them differently. Gauges you take the latest value, sums you compute `max(Value) - min(Value)` over a window for a rate.

**Examples:** total requests served (1,847,293), total bytes sent (53GB), total errors (412).

### Histogram metrics — `otel_metrics_histogram`

**Ingested from:** `POST /v1/metrics` (when `metric.histogram` is set) → `otel_metrics_histogram`

A **histogram** captures the distribution of values using predefined bucket boundaries (e.g. `[5, 10, 25, 50, 100, 250, 500, 1000]` ms).

**Sorting key:** same as gauge

**Key columns:** `Count` (UInt64), `Sum` (Float64), `BucketCounts` (Array(UInt64)), `ExplicitBounds` (Array(Float64)), `Min`, `Max`, `AggregationTemporality`.

**Examples:** request latency distribution, response size distribution. Answers: "what's the p95 latency?", "what % of requests are under 100ms?"

### Exponential histogram metrics — `otel_metrics_exponential_histogram`

**Ingested from:** `POST /v1/metrics` (when `metric.exponentialHistogram` is set) → `otel_metrics_exponential_histogram`

Same idea as histogram but buckets are logarithmically spaced and auto-scale. No need to predefine boundaries. The SDK picks them based on a `scale` parameter. Better precision at the tails.

**Sorting key:** same as gauge

**Key columns:** `Count`, `Sum`, `Scale` (Int32), `ZeroCount` (UInt64), `PositiveOffset` (Int32), `PositiveBucketCounts` (Array(UInt64)), `NegativeOffset`, `NegativeBucketCounts`, `Min`, `Max`, `AggregationTemporality`.

### Shared table properties

Raw OTel signal tables use:

- `MergeTree` engine
- Daily partitions (`toDate(Timestamp)` or `toDate(TimeUnix)`)
- Bloom filter indexes on attribute map keys/values
- `ZSTD(1)` compression on all columns, `Delta(8)` on timestamps
- `LowCardinality(String)` on low-cardinality fields (ServiceName, SpanKind, SeverityText, etc.)
- `Map(LowCardinality(String), String)` for flexible key-value attributes

Analytics aggregate tables use:

- `AggregatingMergeTree`
- Daily partitions by `Date`
- 90-day TTL independent from raw trace retention

### Per-project retention

Raw Tinybird retention is stored on each D1 `project` row and rendered into conditional `ENGINE_TTL` rules by `cli/src/tinybird-retention.ts`. Raw traces, logs, errors, and metrics are kept unless a project sets a custom day count. Custom values are limited to 1 through 365 days.

Do not put a static default `ENGINE_TTL` on raw datasources. The renderer inserts that line only for custom project values. Never add `FORWARD_QUERY` for a TTL-only change because it forces a rewrite. Never enable `ttl_only_drop_parts=1`; projects with different retention share date partitions, so short-retention rows must be removable before the whole part expires.

`ENGINE_TTL` on `DateTime64` columns must use `toDateTime(column)`. See the DateTime64 TTL lesson under Cheap Tinybird schema evolution.

Analytics and health checks keep their fixed 90-day TTL. `otel_issue_state` and `otel_users` have no TTL.

### Errors — `otel_errors`

**Ingested from:** extracted by the worker from both `/v1/logs` and `/v1/traces`

The worker scans incoming data for exceptions:

- **From logs:** log records with `exception.type` or `exception.message` in `LogAttributes`
- **From traces:** span events where `name === 'exception'` (the OTel convention for recording exceptions on spans)

When an exception is detected, the worker extracts it into a denormalized error row and writes it to `otel_errors`. The original log/trace row is still written to its respective table. Errors are an additional extraction, not a replacement.

**Sorting key:** `ProjectId, ServiceName, FingerprintHash, toDateTime(Timestamp)`

**Key columns:** `ExceptionType`, `ExceptionMessage`, `ExceptionStacktrace` (raw string), `ExceptionFrames` (JSON string of structured frames), `Fingerprint` (Array(String)), `FingerprintHash` (hex hash for GROUP BY), `MechanismType`, `MechanismHandled`, `DebugId`, `Level`, `Release`, `Environment`, `Tags` (Map), `TraceId`, `SpanId` (for correlation back to traces/logs), `SourceSignal` (`"log"` or `"trace"`).

**No materialized view.** Issue grouping (GROUP BY FingerprintHash) is done at query time. ClickHouse handles this efficiently because FingerprintHash is in the sorting key, so rows for the same issue are physically co-located. Add a MV later only if query latency becomes a problem at scale.

**Answers:** "what are the top errors?", "is this error handled or unhandled?", "how many times did this error happen?", "which release introduced this bug?", "show me the stacktrace for this error group"

### Issue state — `otel_issue_state`

**Engine:** `ReplacingMergeTree(Version)` with `ORDER BY (ProjectId, FingerprintHash)`

Mutable triage state for error groups (status, assignee, resolver). This is the only table in the system that stores mutable state rather than append-only event data.

**Why it lives in ClickHouse, not D1:**

D1 is Cloudflare's per-request SQLite. It works for auth and org config (low-frequency control plane), but issue state is queried on every "issues list" request and must be joined with error aggregations. Keeping it in D1 would mean:

1. Two round-trips per read (ClickHouse for error counts, D1 for status)
2. D1 becomes the bottleneck for high-RPS analytical queries
3. The CLI cannot do a single SQL query that combines error data with issue status

By co-locating issue state in the same ClickHouse database as error data, a single SQL query can join `otel_errors` with `otel_issue_state` and return everything in one shot.

**Pattern: ReplacingMergeTree for mutable state in an append-only database**

ClickHouse is append-only by design. You cannot UPDATE a row in-place. `ReplacingMergeTree` solves this by:

1. Each mutation INSERTs a new row with a higher `Version` (epoch ms)
2. Background merges keep only the row with the highest Version per ORDER BY key
3. Reads use `argMax(column, Version)` with `GROUP BY` for deduplication at query time
4. Tinybird writes use `?wait=true` on the Events API for read-after-write consistency

**Never use `FINAL` with Tinybird.** Tinybird wraps JWT-filtered queries in a subquery (`SELECT * FROM (SELECT * FROM table WHERE ProjectId = '...') AS table`), and ClickHouse does not support the `FINAL` modifier on subqueries. Use `argMax(column, Version) ... GROUP BY key` instead, which gives identical results and works everywhere.

```sql
-- BAD: FINAL breaks with Tinybird JWT subquery wrapping
SELECT Status, AssigneeMemberId
FROM otel_issue_state FINAL
WHERE FingerprintHash = '...'
LIMIT 1

-- GOOD: argMax deduplication works with Tinybird and self-hosted ClickHouse
SELECT
    argMax(Status, Version) AS Status,
    argMax(AssigneeMemberId, Version) AS AssigneeMemberId
FROM otel_issue_state
WHERE FingerprintHash = '...'
GROUP BY FingerprintHash
LIMIT 1
```

**Read-before-write pattern:**

Both status and assignee updates do a read-before-write to preserve the other field. If you change status, the assignee is preserved from the previous row. If you change assignee, the status is preserved. Without this, each write would overwrite the entire row with defaults for fields it doesn't know about.

**Key columns:** `ProjectId`, `FingerprintHash`, `Status` (open/resolved/muted/ignored), `AssigneeMemberId`, `ResolvedAt`, `ResolvedByMemberId`, `Version` (UInt64, epoch ms), `UpdatedAt`.

**When to use this pattern for new tables:**

Use `ReplacingMergeTree` when you need mutable state in ClickHouse (entity status, configuration, user preferences). Use plain `MergeTree` for append-only event data. Never use ClickHouse `ALTER TABLE ... UPDATE` for frequent mutations; it rewrites entire data parts and is not designed for transactional updates.

## SDK custom attributes and event conventions

Strada extends plain OpenTelemetry with a small set of **nonstandard but important conventions**. These are a superset of OTel, not a replacement for it. They let the SDK model error tracking, browser analytics, session context, and custom product events without inventing a separate transport or schema.

The rule is simple:

- keep using standard OTel APIs and standard semantic attributes where they already exist
- add a few **custom attributes** only when OTel does not standardize the concept yet
- keep those attributes stable so they can be queried directly from SQL later
- **always use `ATTR.*` constants** from `sdk/src/attrs.ts` instead of raw strings. Never write `"session.id"` or `"service.name"` directly; use `ATTR["session.id"]` or `ATTR["service.name"]`. This prevents typos, makes renaming safe, and keeps all attribute names discoverable in one place. If a new attribute is needed, add it to the `ATTR` object first.

Any OTel SDK can set these as normal string attributes on spans, span events, or log records.

### Why these conventions exist

| Convention | Why Strada adds it |
| ---------- | ------------------ |
| `exception.*` extensions | OTel gives us the basics of exceptions, but not issue fingerprinting, capture mechanism metadata, or source-map oriented structured frames |
| `event.name` + `custom.*` | OTel logs are flexible, but product analytics events need a stable way to distinguish events from ordinary logs and store event-specific properties |
| `session.id` | Browser analytics and user journeys need a stable per-tab session key that survives page refreshes without forcing one giant browser trace |
| `visitor.id` | Unique visitors need a durable anonymous browser id that survives tabs, login, and logout |
| `url.path`, `url.query`, `url.full`, `http.request.header.referer` on browser telemetry | These make page, funnel, and session analysis easy without requiring each app to add the attributes manually |
| `user.id` on spans and logs | Correlates traces, logs, errors, and analytics events to the same signed-in user across browser and backend |

### Standard OTel attributes we rely on

| Attribute              | Type   | Description                                                                             |
| ---------------------- | ------ | --------------------------------------------------------------------------------------- |
| `exception.type`       | string | Fully-qualified exception class name. e.g. `"TypeError"`, `"java.net.ConnectException"` |
| `exception.message`    | string | The exception message string                                                            |
| `exception.stacktrace` | string | Raw stacktrace as a string in the language's natural format                             |

### Standard OTel resource attributes (set on the SDK's Resource, not per-event)

| Attribute                     | Type   | Maps to                                                                   |
| ----------------------------- | ------ | ------------------------------------------------------------------------- |
| `service.version`             | string | Release / app version. Stored as `Release` column                         |
| `deployment.environment.name` | string | Environment (`"production"`, `"staging"`). Stored as `Environment` column |

### Custom event convention (set by Strada SDKs)

Custom product events are stored as **OTel log records**, not spans. They live in `otel_logs` next to ordinary logs, so Strada needs a stable way to tell them apart later when running SQL.

| Attribute | Type | Description |
| --------- | ---- | ----------- |
| `event.name` | string | Structured event name. Presence of this key means the log record is a custom event, not an ordinary application log. Example: `"signup_started"`, `"purchase"` |
| `custom.*` | string / number / boolean | Event-specific properties namespaced under `custom.` so they don't collide with OTel semantic attributes. Example: `custom.plan = "pro"`, `custom.source = "hero"` |

Event names and properties are a schema, but `track()` accepts a plain `string`, so apps should declare a typed catalog and wrap `track()` once. The pattern, including the types-only rule for catalogs shared between a Worker and a server, is documented in the SDK README under "Type-safe event catalog".

This is how browser and backend custom events are queryable later with SQL while ignoring normal logs:

```sql
SELECT Timestamp, ServiceName, LogAttributes['event.name'] AS event_name
FROM otel_logs
WHERE mapContains(LogAttributes, 'event.name')
ORDER BY Timestamp DESC
LIMIT 100
```

### Browser/session context attributes (set by the browser SDK)

These are injected into browser spans and log records so analytics, custom events, and errors can be grouped by visit, page, and user without app code needing to add them on every call.

| Attribute | Type | Description |
| --------- | ---- | ----------- |
| `session.id` | string | Stable per-tab UUID stored in `sessionStorage`. Groups multiple pageview traces into one browser session without forcing one giant trace |
| `url.path` | string | Current `window.location.pathname` |
| `url.query` | string | Current `window.location.search` |
| `url.full` | string | Current `window.location.href` |
| `http.request.header.referer` | string | `document.referrer`, useful for entry page and attribution analysis |
| `visitor.id` | string | Anonymous browser identity from cookie `strada_vid`. Survives login and logout |
| `user.id` | string | Signed-in account from cookie `strada_uid` / `identifyUser()` / `StradaOptions.userId`, injected into browser spans and logs and often mirrored on backend logs/spans too |

### Custom error-tracking attributes (set by Strada SDKs)

We use the `exception.*` namespace, not a vendor prefix like `strada.*`, because these concepts are universal to error tracking even though OTel has not standardized all of them yet.

| Attribute                     | Type                | Description                                                                                                                                                                                                                                                          |
| ----------------------------- | ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `exception.fingerprint`       | string (JSON array) | Custom fingerprint override for grouping. e.g. `'["db-timeout","users-service"]'`. When absent, the worker computes a default fingerprint from exception type + top in-app frame function + stripped message                                                         |
| `exception.mechanism.type`    | string              | How the exception was captured: `"generic"` (user-called captureException), `"onerror"` (window.onerror), `"unhandledrejection"` (promise rejection), `"uncaughtException"` (Node.js process), etc.                                                                  |
| `exception.mechanism.handled` | string              | `"true"` if user code caught it (try/catch + captureException), `"false"` if caught by a global handler. OTel attributes are strings, so this is `"true"`/`"false"` not boolean                                                                                      |
| `exception.structured_frames` | string (JSON array) | Parsed stack frames. Each frame: `{"filename": "app.js", "function": "processOrder", "lineno": 42, "colno": 15, "abs_path": "/src/app.js", "in_app": true, "debug_id": "85314830-..."}`. When absent, the worker falls back to the raw `exception.stacktrace` string |
| `exception.debug_id`          | string              | UUID linking the source file to its source map (TC39 debug-id proposal). Used for server-side stack trace desymbolication                                                                                                                                            |

### Default fingerprint computation (server-side, in the worker)

When `exception.fingerprint` is not set by the SDK, the worker computes a default:

1. If `exception.structured_frames` has frames with `in_app: true` → hash `[exception.type, top_in_app_frame.function]`
2. If no structured frames → hash `[exception.type, stripped_message]` where stripped_message has numbers, hex strings, and UUIDs replaced with `<N>`, `<hex>`, `<uuid>` to group messages that differ only in dynamic values
3. If neither type nor message → hash `["unknown"]`

The `projectId` is always prepended to the fingerprint array before hashing: `hashFingerprint([projectId, ...fingerprint])`. This makes `FingerprintHash` globally unique across projects. Two projects with identical errors produce different hashes, so fingerprint hashes never collide across projects.

The hash is FNV-1a 128-bit, stored as a 32-character hex string in `FingerprintHash`.

### How errors flow through the system

```
SDK: captureException(err)
  |
  v
OTel Logger.emit({
  severityNumber: 17,  // ERROR
  attributes: {
    "exception.type": "TypeError",
    "exception.message": "Cannot read property 'foo' of null",
    "exception.stacktrace": "TypeError: Cannot read...\n  at ...",
    "exception.mechanism.type": "onerror",
    "exception.mechanism.handled": "false",
    "exception.structured_frames": "[{...}]",
  }
})
  |
  v  OTLP HTTP/JSON POST /v1/logs
  |
  v
Worker:
  1. transformLogs() → writes to otel_logs (unchanged)
  2. extractErrorsFromLogs() → detects exception.type in attributes
     → parses custom attributes
     → computes fingerprint
     → writes to otel_errors
```

### How custom events flow through the system

```text
SDK: track("signup_started", { plan: "pro" })
  |
  v
OTel Logger.emit({
  body: "signup_started",
  eventName: "signup_started",
  attributes: {
    "event.name": "signup_started",
    "custom.plan": "pro",
    "session.id": "...",
    "url.path": "/pricing",
    "user.id": "user_123"
  }
})
  |
  v  OTLP HTTP/JSON POST /v1/logs
  |
  v
Worker:
  1. transformLogs() → writes to otel_logs (unchanged)
  2. no extra extraction step needed
  3. later SQL can select only events with `mapContains(LogAttributes, 'event.name')`
```

This convention matters because **browser and backend custom events can share the same `otel_logs` table** while still being easy to query separately from ordinary logs.

For traces, the same extraction happens when span events named `exception` are found:

```
SDK: span.recordException(err)
  |
  v  OTLP HTTP/JSON POST /v1/traces
  |
  v
Worker:
  1. transformTraces() → writes to otel_traces (unchanged)
  2. extractErrorsFromTraces() → scans events_name for "exception"
     → extracts exception.* from event attributes
     → computes fingerprint
     → writes to otel_errors
```

## Error handling

**Never use silent `catch` blocks.** Every `catch` must log the error or re-throw it. Silent catches hide bugs and make debugging impossible. The alert email system was broken for weeks because `Promise.allSettled` silently swallowed a JSX rendering crash and a `catch {}` block swallowed a Tinybird query failure.

```ts
// BAD: silent catch hides the real problem
try { ... } catch { return new Map() }

// GOOD: log before falling back
try { ... } catch (err) {
  logger.error({ message: 'query failed', error: String(err) })
  return new Map()
}
```

This applies to `catch {}`, `catch (_e) {}`, and `Promise.allSettled` results that are never inspected. If you use `allSettled`, always check for `status === 'rejected'` and log the `reason`.

### SDK public API must never throw

Inside `sdk/`, the high-level telemetry functions (`captureException`, `track`, `trackPageview`, `identifyUser`, `initStrada`, `flush`, `shutdown`, and the `getLogger()` methods) must be impossible to throw from. An app crashing inside the observability SDK is worse than a dropped event.

Known gaps, not covered yet: the SDK's own OTel processors (`onStart` / `onEnd` / `onEmit`, which run user code such as the browser `userId` resolver), the low-level exports (`setTags`, `errorToAttributes`, `recordExceptionOnSpan`, `captureExceptionViaOtel`, `startPageSpan`), and the Better Auth `onAPIError` hook. Wrap those before widening the claim in the SDK README.

The only place the SDK catches is `tryTelemetry` / `tryTelemetryAsync` in `shared.ts`, which is the boundary adapter. It turns a throw into a **returned** `Error` (errors as values, see [errore](https://errore.org)) and logs it once via `warnOnce`. When adding a public function, wrap its body:

```ts
export function track(name: string, properties?: EventProperties): Error | undefined {
  return tryTelemetry({ operation: 'track()', run: () => { /* ... */ } })
}
```

Never add a bare `try`/`catch` elsewhere in `sdk/`. Helpers that touch hostile input (`normalizeError`, `describeUnknownValue`, cookie writes, `applyBeforeSend`) are written to be total instead: they fall back rather than throw, because they run on values the app threw and on browser APIs that fail inside sandboxed iframes.

`startSpan()` is the deliberate exception: it wraps user code, so it records the exception on the span and re-throws so app control flow is unchanged.

## Testing

Run tests with `vitest run` (not `vitest` which starts watch mode and never exits):

```bash
pnpm vitest run                           # all tests
pnpm vitest run src/extract-errors.test.ts # single file
```

Run from the `otel-collector/` directory.

## Example app (collecting real OTel data)

`example-app/` is a Spiceflow app with an integration test suite that sends real OTel telemetry (traces, logs, metrics, errors) through the full pipeline: SDK → collector → Tinybird/ClickHouse. The tests exercise different error types, custom events, and spans so the data can later be queried via the CLI (`strada issues list`, `strada issues view`, `strada query`).

Run the tests with the project ID, ingest endpoint, and server-side token as env vars:

```bash
STRADA_PROJECT_ID=01KPVGTT9CJW4ZNEF414VHGRFD \
STRADA_ENDPOINT=https://01KPVGTT9CJW4ZNEF414VHGRFD-ingest.strada.sh \
STRADA_TOKEN=str_... \
pnpm vitest run
```

Run from the `example-app/` directory. Tests skip automatically when env vars are missing.

Get the project ID, endpoint, and initial token from `strada projects create <slug>`. If the token was lost, create another one with `strada tokens create --scope ingest <name>`. The endpoint is `https://{projectId}-ingest.strada.sh`.

To test new CLI features or validate the ingest pipeline, add more routes and test cases to `example-app/src/index.test.ts`. Each route should emit different OTel signals (traces, logs, errors with various exception types, custom events). After the tests run and data propagates to Tinybird, query it with the CLI:

```bash
strada issues list -p example-app --since 1h
strada issues view <fingerprint> -p example-app
strada query "SELECT * FROM otel_errors LIMIT 10" -p example-app
```

## Reference schema

The Tinybird OTel template (https://github.com/tinybirdco/tinybird-otel-template) is the base inspiration for our OTel schema and SQL query examples. Our `tinybird/datasources/` files are derived from it with project isolation additions. Use it as reference for column names, types, indexes, sorting keys, and example queries against OTel data in ClickHouse.

## Tinybird

We target **Tinybird Forward** (the new CLI-based experience), not Classic. Forward is the actively developed version.

To read tinybird docs you can find pages here https://www.tinybird.co/docs/sitemap.xml. you can grep by key words and read relevant pages via webfetch.

**Classic vs Forward differences that matter to us:**

- Forward dropped `sql_filter` on static tokens. Use JWT `filter` instead
- Forward JWTs support `DATASOURCES:READ` scope with `filter` field (Classic JWTs only had `PIPES:READ`)
- Forward uses `tb deploy` instead of `tb push`

### Authenticating with `tb` CLI

The live org workspace is `eu-west-1 (aws)` (`https://api.eu-west-1.aws.tinybird.co`). Confirm it from the org database config (`tinybirdEndpoint`), not from a local `.tinyb` leftover. To authenticate:

```bash
# Launch browser login in a background session (keeps it alive for the callback)
bunx tuistory launch "tb --cloud login --method browser --host https://api.eu-west-1.aws.tinybird.co" -s tb-login --no-wait

# Wait for the browser prompt
bunx tuistory -s tb-login wait "/Opening browser|manually/i" --timeout 15000

# Read output to get the URL if browser didn't open
bunx tuistory -s tb-login read

# After approving in the browser, check it succeeded
bunx tuistory -s tb-login wait "/authenticated/i" --timeout 60000
bunx tuistory -s tb-login close
```

This creates a `.tinyb` file in the current directory with the workspace token. After login, all `tb` commands need `--cloud` to target the remote workspace (without it, `tb` defaults to local Docker mode).

```bash
# Verify auth works
tb --cloud workspace current
```

## Debugging ingestion with quarantine tables

Tinybird does **not** support disabling quarantine or failing at ingestion time. Rows that don't match the schema are silently moved to a quarantine table instead of being rejected. The Events API response includes `quarantined_rows` in the JSON body, so the collector can detect issues.

Every datasource has an associated `{datasource_name}_quarantine` table. Use `tb sql` to inspect quarantined rows:

```bash
# See recent quarantined rows for a specific table
tb --cloud sql "SELECT * FROM otel_traces_quarantine ORDER BY insertion_date DESC LIMIT 20"
tb --cloud sql "SELECT * FROM otel_logs_quarantine ORDER BY insertion_date DESC LIMIT 20"

# See distinct error types to understand what's failing
tb --cloud sql "SELECT DISTINCT c__error FROM otel_traces_quarantine"

# See quarantine activity over time (useful to spot when ingestion broke)
tb --cloud sql "SELECT toDate(insertion_date) AS day, count() FROM otel_traces_quarantine GROUP BY day ORDER BY day DESC"
```

Quarantine table extra columns:
- `c__error_column` Array(String) — column names with invalid values
- `c__error` Array(String) — error messages explaining why each column failed
- `c__import_id` Nullable(String) — job identifier
- `insertion_date` DateTime — when the row was quarantined (use this to correlate with deploy/code changes)

## Reading worker logs (wrangler tail)

Cloudflare Workers Observability is enabled (`observability.enabled: true` in both `website/wrangler.jsonc` and `otel-collector/wrangler.jsonc`). Logs are retained for 7 days and visible in the dashboard Query Builder.

There is no CLI command to query historical logs. `wrangler tail` streams logs in real time. To capture logs for debugging, run it in the background, trigger the traffic, then read the output.

**Cloudflare account ID:** `103e73569e2f6d4aea0fb679ceb8709b`

### Collector logs

```bash
# Check if a tail session is already running
bunx tuistory sessions

# If collector-tail exists, just read from it. Otherwise start a new one:
bunx tuistory launch "pnpm wrangler tail --format json" -s collector-tail --cwd otel-collector --no-wait

# Wait for wrangler to connect
bunx tuistory -s collector-tail wait "/Connected/i" --timeout 15000

# Generate traffic (e.g. run example-app tests)
STRADA_PROJECT_ID=01KPVGTT9CJW4ZNEF414VHGRFD \
STRADA_ENDPOINT=https://01KPVGTT9CJW4ZNEF414VHGRFD-ingest.strada.sh \
STRADA_TOKEN=str_... \
pnpm vitest run  # run from example-app/

# Read captured logs
bunx tuistory -s collector-tail read

# Stop tail when done
bunx tuistory -s collector-tail press ctrl c
bunx tuistory -s collector-tail close
```

### Website logs

```bash
# Same pattern for the website worker
bunx tuistory launch "pnpm wrangler tail --format json" -s website-tail --cwd website --no-wait
```

### Output format

Each JSON object in the tail output contains:

| Field | Description |
| ----- | ----------- |
| `outcome` | `"ok"` or `"exception"` |
| `wallTime` | Wall clock time in ms |
| `event.request.url` | The request URL |
| `event.request.method` | HTTP method |
| `event.response.status` | HTTP status code |
| `logs` | Array of `console.log` output from the worker |
| `exceptions` | Array of uncaught exceptions |

### Filtering with jq

```bash
# Show only errors
cat /tmp/collector-tail.log | jq -c 'select(.outcome == "exception" or .event.response.status >= 400)'

# Show URLs and status codes
cat /tmp/collector-tail.log | jq -c '{url: .event.request.url, status: .event.response.status, outcome: .outcome}'

# Show entries with console.log output
cat /tmp/collector-tail.log | jq -c 'select(.logs | length > 0)'
```

### Dashboard Query Builder (historical logs, last 7 days)

For querying past logs without real-time tail, use the Cloudflare dashboard:
1. Go to Workers & Pages → select worker → Observability
2. Use the Query Builder to filter by time range, status codes, etc.

Dashboard URL: https://dash.cloudflare.com/103e73569e2f6d4aea0fb679ceb8709b/workers-and-pages/observability

## Writing SQL queries (ClickHouse / Tinybird)

All user-facing queries run through Tinybird's `/v0/sql` endpoint with a scoped JWT. The SQL dialect is **ClickHouse SQL**. Follow these rules to keep queries fast, correct, and safe.

### Core principles

1. **Filter early.** Put WHERE clauses first to minimize the data ClickHouse reads. Filter on sorting key columns (`ServiceName`, `FingerprintHash`, `Timestamp`) whenever possible.
2. **Select only needed columns.** Never use `SELECT *` in application queries. List the exact columns you need. Wide reads waste I/O and bandwidth.
3. **Always add LIMIT.** Every query must have a `LIMIT` clause. Even aggregations that expect 1 row should use `LIMIT 1` as a safety net. Unbounded queries can scan the entire table.
4. **Never reference `ProjectId`.** The JWT filter injects `WHERE ProjectId = '...'` automatically. Adding it in SQL is redundant and error-prone. If a query uses `SELECT *`, `ProjectId` will appear in results but has no application meaning.

### Operation order

Structure queries in this order for readability and performance:

```sql
SELECT columns
FROM table
WHERE filters          -- 1. filter early
GROUP BY keys          -- 2. aggregate
ORDER BY ...           -- 3. sort
LIMIT N                -- 4. always limit
```

### Filtering before aggregation

Always filter in WHERE before GROUP BY, not in HAVING. WHERE filters skip data at the storage level; HAVING filters after ClickHouse already read and grouped everything.

```sql
-- GOOD: filter before grouping
SELECT FingerprintHash, count() AS c
FROM otel_errors
WHERE Timestamp >= now() - INTERVAL 24 HOUR
GROUP BY FingerprintHash
ORDER BY c DESC
LIMIT 20

-- BAD: reads all data then filters
SELECT FingerprintHash, count() AS c
FROM otel_errors
GROUP BY FingerprintHash
HAVING max(Timestamp) >= now() - INTERVAL 24 HOUR
ORDER BY c DESC
LIMIT 20
```

### Filtering before JOINs

When joining tables, filter each side before the JOIN. Do not join first and filter after.

### Map column access

Use `mapContains()` to check for key existence, bracket syntax `Map['key']` to read values:

```sql
-- check if a log is a custom event
WHERE mapContains(LogAttributes, 'event.name')

-- read a specific attribute value
LogAttributes['session.id'] AS session_id
```

### Time filtering patterns

Use ClickHouse's `now()` and `INTERVAL` syntax for relative time filters:

```sql
WHERE Timestamp >= now() - INTERVAL 1 HOUR
WHERE Timestamp >= now() - INTERVAL 7 DAY
```

### Aggregation functions

- `count()` for counts (not `count(*)`)
- `anyLast()` for picking one representative value from a group
- `groupUniqArray()` for collecting distinct values into an array
- `countIf(condition)` for conditional counting in a single pass
- Use `-Merge` combinators (`uniqMerge`, `countMerge`) when reading from `AggregatingMergeTree` tables (`otel_analytics_pages`, `otel_analytics_sessions`)

### Avoid

- **CTEs** (`WITH ... AS`). Use subqueries instead; Tinybird does not optimize CTEs well.
- **Nested aggregates** like `max(count(...))`. Use a subquery instead.
- **`SELECT *`** in application code. Always list columns explicitly.
- **Unbounded queries** without LIMIT. Even `GROUP BY` queries need a LIMIT.
- **`HAVING` for row-level filters.** Move them to WHERE.
### SQL injection is not a concern

ClickHouse queries are **read-only**. The Tinybird `/v0/sql` endpoint with a JWT and the ClickHouse HTTP interface on the query path cannot perform mutations. There is nothing destructive an injected SQL fragment can do; the worst case is a syntax error or reading data the JWT already scopes.

SQL injection only matters on the **ingestion layer** (Tinybird Events API, ClickHouse INSERT), where malformed data could corrupt the schema. But ingestion goes through structured NDJSON, not raw SQL, so there is no SQL string to inject into.

Do not waste time parameterizing or escaping SQL in query paths. Simple string interpolation is fine.

## opentelemetry docs

to read docs of OTEL packages and spec you can opensrc https://github.com/open-telemetry/opentelemetry.io and grep files inside content/en/docs which contain all the docs as markdown files.


## tinybird client

put type safe tb client methods in cli/src/tinybird.ts

website has a dev dependency on it.
