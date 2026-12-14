---
title: Local instrumentation
description: How local projects work. `strada dev` stores OTel data from any language in an embedded ClickHouse (chDB) on your machine, queried with the same SQL and CLI commands as strada.sh. Design, measurements, and the research behind it.
---

# Local instrumentation

**Local projects** keep telemetry on your machine. A project id that starts with `local-` is
served by `strada dev`, a background server on `127.0.0.1:7872`. Rows go through the same
transforms as the strada.sh collector into the same tables, stored in **chDB** (ClickHouse as
a library). So `strada query`, `strada issues list`, `strada logs` and `strada traces list`
work unchanged.

```bash
strada dev                                   # once per machine, returns at once
strada projects create my-app --local        # local-my-app, folder default if the folder has none

OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:7872/local-my-app cargo run   # Rust, any OTLP JSON source

strada issues list
strada query "SELECT SpanName, count() AS c FROM otel_traces GROUP BY 1 ORDER BY c DESC LIMIT 10"
```

```ts
initStrada({ projectId: 'local-my-app', service: 'api' }) // endpoint is derived, export is on in dev mode too
```

## Architecture

```
 @strada.sh/sdk (projectId: 'local-my-app') ──┐
 Rust: tracing + example-rust/src/otlp_json.rs ├──► POST /local-my-app/v1/{traces,logs,metrics,batch}
 any OTel SDK with http/json                  ─┘        OTLP JSON only, CORS open like the collector
                                                        │
   strada dev daemon (goke ctx.daemon), 127.0.0.1:7872  ▼
   cli/src/local-server.ts, Spiceflow
   ├── buildTableWrites() + remapNdjson()   ◄── @strada.sh/ingest, same code as otel-collector
   ├── chDB session per project: USE `local-my-app`, session_timezone UTC
   │        ▼
   │   ~/.strada/local/chdb   one ClickHouse database per local project, tables from clickhouse.sql
   └── /api/v0/projects/:id/query, /issues/:fp/status   same contract as strada.sh
             ▲  Bearer token from ~/.strada/local/server.json (0600), Origin header rejected
             │
   strada query / issues / logs / traces -p local-*     no login, routed by project id
             │  server down? the CLI spawns `strada dev` first
   chDB loaded from ~/.cache/strada/chdb/<version>/   ◄── npm tarballs, downloaded on first use
```

### Why one database per project

- User SQL stays unchanged. Each project has its own chDB session with `USE <project>`, which
  scopes `FROM otel_traces` like the Tinybird JWT `ProjectId` filter does in the cloud.
- `strada projects delete local-my-app` is a `DROP DATABASE`.
- One data dir and one process for all projects. chDB locks its data dir per process, so a
  single server must own it; per project folders would need one server per project.

### Why chDB

| | chDB (downloaded on first use) | `clickhouse` binary | DuckDB |
| --- | --- | --- | --- |
| Strada SQL works | yes, same engine | yes | no, other dialect and columns |
| Download | 119 MB macOS arm64, 187 MB Linux x64 | about 160 MB | small |
| On disk | 353 MB macOS arm64 | 620 MB | small |
| Runs | inside the server process | a process per query | in process |
| Windows | no (WSL2) | no | yes |

The CLI does not depend on `chdb`. `installChdb()` reads the pinned `chdb` version from the
npm registry, downloads it and the `@chdb/lib-<platform>` package, checks sha512, extracts
with `tar`, and renames the folder into place (safe when two CLIs race). The `chdb` loader
finds the native library in the sibling `node_modules`.

chDB cannot start ClickHouse's own HTTP server (`SYSTEM START LISTEN HTTP` fails with
`start_servers_callback is not set`), so `/api/v0/projects/:id/query` is our own route.

### Security

The query route runs any SQL, and ClickHouse SQL can read local files (`file()`) and call
URLs (`url()`). Any website can POST to `127.0.0.1` without a CORS preflight. So the route
needs a random token that only local processes can read, and rejects every request with an
`Origin` header. The OTLP routes stay open like the strada.sh collector; they only insert rows.

## Measurements

macOS arm64, Node 24, chDB 3.6.0 (engine 26.11).

| Step | Result |
| --- | --- |
| First `strada dev`: download 119 MB, check, extract, start | 9.5 s, once |
| Open an existing data dir | 32 ms |
| Apply `clickhouse.sql` to a new project | 35 ms |
| Insert 328k spans | 358 ms |
| Group by with p95 on 328k spans | 6 ms |
| `strada query -p local-*` end to end | about 20 ms server side |

End to end checks: the Rust example and `@strada.sh/sdk` (span, `track()`,
`captureException()`) both land in `otel_traces`, `otel_logs` and `otel_errors`; `issues
list/view/resolve`, `logs`, `traces list`, `FORMAT CSVWithNames` passthrough, `--force`
restart (data kept), `dev stop`, auto start from `strada query`, `415` for protobuf, `401`
without token, `403` with `Origin`, `204` CORS preflight.

## Languages

| Source | Setup |
| --- | --- |
| `@strada.sh/sdk` | `projectId: 'local-my-app'`, nothing else |
| Rust | vendor [`example-rust/src/otlp_json.rs`](../example-rust/src/otlp_json.rs): a `tracing` layer that sends OTLP JSON, deps `tracing` + `tracing-subscriber` only. Profiling compilers and CLIs: [`example-rust/profiling.md`](../example-rust/profiling.md) |
| JS, Go, Java, .NET OTel SDKs | `OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:7872/local-my-app OTEL_EXPORTER_OTLP_PROTOCOL=http/json` |
| Python | its HTTP exporter only sends protobuf; needs a small JSON exporter like the Rust one |
| OpenCode | `OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:7872/local-my-app`, it already sends OTLP JSON |

Rust's official `opentelemetry-otlp` sends protobuf by default, and its `http-json` feature
still pulls `prost` and `opentelemetry-proto`. No small crate on crates.io exports `tracing`
data as OTLP JSON, so the example is a vendorable file.

## Limits

- Schema upgrades: the server re-runs `CREATE ... IF NOT EXISTS` for every project it opens,
  so new tables appear. New columns in existing tables do not. Delete the project to reset.
- Raw telemetry is kept until `strada projects delete local-my-app`. Analytics tables keep their own 90 days.
- Telemetry is inserted in batches every 100 ms, so rows show up up to 100 ms after the exporter gets its response, and stopping the server can drop the last 100 ms.
- No alerts, health checks, retention commands or assignees for local projects.
- The TUI lists cloud projects only.
- goke daemons stop after at most 24.8 days (Node timer limit); the next command restarts it.
- No Windows build of chDB.

## Research: existing local OTel tools

| Tool | Strada SQL works? | Note |
| --- | --- | --- |
| [duckdb-otlp](https://github.com/smithclay/duckdb-otlp) | No. snake_case columns, DuckDB dialect | Best standalone receiver. Parquet, DuckLake, Iceberg |
| [otel-desktop-viewer](https://github.com/CtrlSpice/otel-desktop-viewer) | No. DuckDB, own schema | Desktop UI and CLI |
| [ClickStack local](https://github.com/ClickHouse/ClickStack) (HyperDX) | Mostly. No `otel_errors`, no analytics MVs | Docker, real ClickHouse server |
| OTel Collector [`clickhouseexporter`](https://github.com/open-telemetry/opentelemetry-collector-contrib/tree/main/exporter/clickhouseexporter) | Close to the base schema | Needs a ClickHouse server, no error extraction |
| OTel Collector [`fileexporter`](https://github.com/open-telemetry/opentelemetry-collector-contrib/tree/main/exporter/fileexporter) | No. Raw nested OTLP JSON lines | Good import source |
| [otel-tui](https://github.com/ymtdzzz/otel-tui) | No SQL | Live terminal viewer |

**OpenCode** ([anomalyco/opencode](https://github.com/anomalyco/opencode)) has no local trace
store. It traces with Effect's `OtlpTracer` / `OtlpLogger` and exports OTLP JSON only when
`OTEL_EXPORTER_OTLP_ENDPOINT` is set
([observability/otlp.ts](https://github.com/anomalyco/opencode/blob/dev/packages/util/src/observability/otlp.ts)).
Locally it keeps a log file, `.cpuprofile` on `SIGPROF`, and `.heapsnapshot` on `SIGUSR1`.
The anomalyco org also has [strobe](https://github.com/anomalyco/strobe) for performance
benchmarks, not OTel storage.
