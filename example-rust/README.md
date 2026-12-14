# example-rust

Send traces and logs from Rust to Strada (or any OTLP receiver) as **OTLP/HTTP JSON**. No
protobuf, no `opentelemetry` crates. You instrument with the standard
[`tracing`](https://docs.rs/tracing) crate and **vendor one file**:
[`src/otlp_json.rs`](./src/otlp_json.rs).

```rust
mod otlp_json;

use tracing_subscriber::prelude::*;

fn main() {
    let (otlp, _guard) = otlp_json::layer(otlp_json::Config::from_env().service_name("my-api"));
    tracing_subscriber::registry().with(otlp).init();

    let _span = tracing::info_span!("handle_request", otel.kind = "server").entered();
    tracing::info!(user.id = 42, "loading user");
    // `_guard` flushes on drop
}
```

Run it against a **local project**, so data stays on your machine:

```bash
strada dev                                 # local server, once per machine
strada projects create my-app --local      # creates local-my-app
OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:7872/local-my-app cargo run

strada issues list                         # the DbError from src/main.rs shows up as an issue
strada query "SELECT SpanName, SpanKind, Duration FROM otel_traces ORDER BY Timestamp DESC LIMIT 10"
```

Any OTLP/HTTP JSON receiver works too: `OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318`.

**Profiling a compiler, CLI or batch job?** Read [profiling.md](./profiling.md): a
`--profile` flag, spans per phase, threads, child processes, and SQL that shows sequential
steps and parallelism. Runnable example: `cargo run --example compiler_profile -- --profile`.

## Dependencies

Only what most Rust apps already have:

```toml
[dependencies]
tracing = "0.1"
tracing-subscriber = { version = "0.3", default-features = false, features = ["registry", "std"] }
```

The built-in transport sends plain `http://` with `std::net`, which is enough for a local
receiver. IDs come from std's `RandomState`, so there is no `rand` either.

## What gets exported

| `tracing` | OTLP | Strada table |
| --- | --- | --- |
| span (`#[instrument]`, `info_span!`) | span, `POST /v1/traces` | `otel_traces` |
| event (`info!`, `warn!`, `error!`) | log record with the current `traceId` / `spanId`, `POST /v1/logs` | `otel_logs` |
| event with `exception.message` or an `&dyn Error` field | log record with `exception.*` attributes | also `otel_errors` |
| event with `event.name` and `custom.*` fields | log record | custom event in `otel_logs` |

Special span fields use the same names as `tracing-opentelemetry`:

| Field | Effect |
| --- | --- |
| `otel.name` | Overrides the span name |
| `otel.kind` | `server`, `client`, `producer`, `consumer`, `internal` (default) |
| `otel.status_code` | `ok` or `error` |
| `otel.status_message` | Status message |

An `error!` event inside a span also marks that span as error. Every span gets `thread.id`
and `thread.name`; the resource gets `process.pid`.

| Helper | Use |
| --- | --- |
| `otlp_json::current_trace_id()` | Print `strada traces view <id>` at the end of a run |
| `otlp_json::current_traceparent()` | Pass as `TRACEPARENT` to a child process; its spans join this trace |

```rust
#[instrument(fields(otel.kind = "server", http.route = "/users/:id"))]
fn handle_request(user_id: u64) {
    if let Err(err) = load_user(user_id) {
        // lands in otel_errors, grouped as an issue
        error!(error = &err as &dyn std::error::Error, exception.type = "DbError", "load_user failed");
    }
}
```

## Configuration

Standard OTel env vars:

| Env var | Default |
| --- | --- |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | `http://localhost:4318` |
| `OTEL_EXPORTER_OTLP_HEADERS` | none. Format `k=v,k2=v2`, values percent-encoded |
| `OTEL_SERVICE_NAME` | `Config::service_name`, else `unknown_service` |
| `OTEL_RESOURCE_ATTRIBUTES` | none |

Or in code: `.endpoint(..)`, `.header(..)`, `.resource_attribute(..)`, `.flush_interval(..)`.

### HTTPS (hosted Strada)

Bring any HTTP client with `Config::transport`. Example with
[`ureq`](https://docs.rs/ureq) and the OS TLS stack:

```toml
ureq = { version = "3", default-features = false, features = ["native-tls"] }
```

```rust
let tls = ureq::tls::TlsConfig::builder().provider(ureq::tls::TlsProvider::NativeTls).build();
let agent: ureq::Agent = ureq::Agent::config_builder().tls_config(tls).build().into();

let config = otlp_json::Config::from_env()
    .endpoint("https://<project-id>-ingest.strada.sh")
    .header("Authorization", format!("Bearer {}", std::env::var("STRADA_TOKEN").unwrap()))
    .transport(move |url, headers, body| {
        let mut request = agent.post(url);
        for (key, value) in headers {
            request = request.header(key, value);
        }
        request.send(body).map(|_| ()).map_err(|e| e.to_string())
    });
```

## How it works

- Spans and log records are encoded to JSON on the calling thread and queued.
- One background thread flushes every second, or at 512 queued items, and on guard drop.
- Each flush is at most two requests: `/v1/traces` and `/v1/logs`.
- The queue is capped at 20,000 items. Extra items are dropped with a warning on stderr.
- Export errors print once per failure streak on stderr. They never panic the app.
- Telemetry produced on the export thread itself is ignored, so an HTTP client that uses
  `tracing` does not export its own requests forever.

## Tested

- The official OpenTelemetry Collector (`otelcol` 0.167, OTLP HTTP receiver, `debug`
  exporter) parsed all spans and logs, with parent ids, kinds, status and attribute types.
- The Strada collector transforms turned the same payloads into `otel_traces`, `otel_logs`
  and `otel_errors` rows. Strada SQL ran on them with `clickhouse local`.
- The `ureq` transport above reached the hosted ingest over HTTPS (it returned 404 for a
  fake project id, as expected) and `httpbin.org` (200).

<details>
<summary>Not supported</summary>

- Metrics. Use span attributes or log records, or add a `/v1/metrics` encoder.
- `traceparent` HTTP headers. Use the `TRACEPARENT` env var and `current_traceparent()`
  across processes; for HTTP, add the header yourself.
- Span events and links. Events become log records instead, which Strada correlates by span id.

</details>
