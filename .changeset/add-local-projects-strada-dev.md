---
'strada': minor
'@strada.sh/sdk': minor
'@strada.sh/ingest': minor
'otel-collector': patch
'strada-website': patch
---

<!-- depends-on: @strada.sh/sdk (new ./local and ./attrs exports). Publish it first, then @strada.sh/ingest, then strada. -->

Add **local projects**: telemetry that never leaves your machine, queried with the same SQL and commands as strada.sh.

```bash
strada dev                                  # background server on http://127.0.0.1:7872, once per machine
strada projects create my-app --local       # creates local-my-app, default project for this folder
strada issues list                          # same commands as cloud projects
strada query "SELECT SpanName, count() AS c FROM otel_traces GROUP BY 1 ORDER BY c DESC LIMIT 10"
```

```ts
// any project id that starts with local- sends to strada dev, also in dev mode
initStrada({ projectId: 'local-my-app', service: 'api' })
```

```bash
# any OTLP JSON exporter, for example Rust (see example-rust/)
OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:7872/local-my-app cargo run
```

- `strada dev` forks a background daemon and returns. Running it again prints the running server; `--force` replaces it. `strada dev stop` and `strada dev logs` manage it. Commands that need it start it automatically.
- Storage is chDB (embedded ClickHouse), downloaded from npm on first use (about 120 MB, sha512 checked). Each local project is its own ClickHouse database with the tables of `clickhouse.sql`. Data is kept until you run `strada projects delete local-my-app`.
- `query`, `issues list/view/resolve/mute/unresolve`, `logs`, `traces`, `services` and `analytics` work with `-p local-*` without login.
- The SDK sends `local-*` projects to `http://127.0.0.1:7872/<project-id>` and exports them in dev mode too.
- New package `@strada.sh/ingest`: the OTLP JSON to ClickHouse rows transforms and `clickhouse.sql`, shared by the strada.sh collector and the local server.
- The collector answers `415` with a hint for protobuf bodies (Strada accepts OTLP JSON only).
- strada.sh rejects project slugs that start with `local-`.
