# Profile a Rust program with Strada

Find where a Rust program spends its time, which steps run one after the other, and which
steps could run in parallel. Add `tracing` spans around the steps, export them with the
vendored [`src/otlp_json.rs`](./src/otlp_json.rs) to a **local** Strada project, and read
them with `strada traces view`, `strada traces stats` and SQL. Nothing leaves your machine.

```bash
strada dev                                         # local Strada server, once per machine
cargo run --example compiler_profile -- --profile  # a toy compiler, see examples/compiler_profile.rs
strada traces view <trace id it prints> -p local-toy-compiler
```

```
compile 903.1ms
├─ load 259.8ms
│  ├─ parse 40.0ms     file=main.toy
│  ├─ parse 130.0ms    file=tax.toy
│  └─ ...
├─ typecheck 113.8ms
└─ check 529.3ms
   ├─ encode 99.8ms             6 × encode.unit, one after the other on thread 1
   └─ solve 429.4ms             3 worker threads
      ├─ query 429.2ms          query=tax.conflicts
      │  └─ solver.run 403.2ms  child process, joined through TRACEPARENT
      │     ├─ solver.startup 19.2ms
      │     └─ solver.search 384.0ms
      └─ ...
```

This fits compilers, build tools, CLIs and batch jobs: programs that run, do a few phases,
and exit. For hot functions inside one phase, add a sampling profiler (see
[Hot functions](#hot-functions-samply)).

## 1. Setup

**Dependencies:** only `tracing` and `tracing-subscriber`. Copy `src/otlp_json.rs` into your
crate.

```toml
[dependencies]
tracing = "0.1"
tracing-subscriber = { version = "0.3", default-features = false, features = ["registry", "std"] }
```

**A `--profile` flag** turns it on. Without the flag no subscriber is installed, so every
span macro is a cheap disabled check and nothing is exported.

```rust
mod otlp_json;
use tracing_subscriber::prelude::*;

const PROJECT_ID: &str = "local-mytool";

fn init_profiling() -> otlp_json::FlushGuard {
    // Own env var, not OTEL_EXPORTER_OTLP_ENDPOINT: a shell often exports that one for another app.
    let endpoint = std::env::var("MYTOOL_PROFILE_ENDPOINT")
        .unwrap_or_else(|_| format!("http://127.0.0.1:7872/{PROJECT_ID}"));
    let config = otlp_json::Config::from_env().endpoint(endpoint).service_name("mytool");
    let (layer, guard) = otlp_json::layer(config);
    tracing_subscriber::registry().with(layer).init();
    guard
}

fn main() -> std::process::ExitCode {
    let profile = std::env::args().any(|a| a == "--profile");
    let guard = profile.then(init_profiling);
    let (code, trace_id) = run(); // the root span lives inside run()
    drop(guard); // flush: the trace is queryable once this returns
    if let Some(id) = trace_id {
        eprintln!("profile: strada traces view {id} -p {PROJECT_ID}");
    }
    code
}
```

> [!IMPORTANT]
> Drop the guard before the process ends. `std::process::exit()` skips destructors, so
> spans still queued are lost. Return an `ExitCode` from `main` instead.

Create the project once with `strada projects create mytool --local`. Data sent to a
missing local project also creates it.

## 2. Where to put spans

**One root span per run**, so one run is one trace. Then one span per phase, and one span
per item inside a phase when items differ in cost (files, modules, functions, queries).

```rust
#[instrument(name = "compile", skip_all, fields(files = files.len()))]
fn compile(files: &[PathBuf]) -> Option<String> {
    let trace_id = otlp_json::current_trace_id(); // print it at the end
    let modules = load(files);
    let program = typecheck(&modules);
    check(&program);
    trace_id
}

fn load(files: &[PathBuf]) -> Vec<Module> {
    let _span = info_span!("load").entered();
    files.iter().map(|file| {
        let _span = info_span!("parse", file = %file.display()).entered();
        parse(file)
    }).collect()
}
```

| Rule | Why |
| --- | --- |
| Spans for work that takes at least tens of microseconds | Each span is timed, encoded to JSON and exported. Never one span per token or AST node |
| `skip_all` on `#[instrument]` | Otherwise every argument is formatted with `Debug` |
| Put the item in an attribute: `file`, `module`, `query`, `unit` | `traces stats` and SQL group by span name, attributes tell items apart |
| Record results: `cache = "hit"`, `rows`, `bytes`, `work` | Explains why the same step is fast one time and slow the next |
| Same span name for the same kind of work | `parse` × 120 files compares well; `parse main.rs` does not |

Late values go in with `Span::current().record("cache", "hit")`; declare the field first
with `fields(cache)`.

## 3. Threads

A new thread does not inherit the current span. Capture it and pass it as `parent:`,
otherwise the worker spans become separate traces.

```rust
let solve = info_span!("solve", workers);
let _enter = solve.enter();
std::thread::scope(|scope| {
    for _ in 0..workers {
        let parent = Span::current();
        scope.spawn(move || {
            while let Some(query) = next_query() {
                let _span = info_span!(parent: &parent, "query", query = %query.name).entered();
                solve_one(query);
            }
        });
    }
});
```

Every span gets `thread.id` and `thread.name`, so SQL can count how many threads a phase
really used.

## 4. Child processes

Pass the current span as the `TRACEPARENT` env var. `otlp_json` in the child reads it, so the
child's root spans nest under the parent span, in the same trace.

```rust
let mut command = Command::new(std::env::current_exe()?);
command.arg("__solve");
if profiling {
    command.env("MYTOOL_PROFILE", "1"); // the child turns profiling on from this
    if let Some(traceparent) = otlp_json::current_traceparent() {
        command.env("TRACEPARENT", traceparent);
    }
}
```

The resource attribute `process.pid` tells parent and child spans apart. The gap between a
parent span and the child's root span is process start and IPC cost.

> [!IMPORTANT]
> `otlp_json` reads `TRACEPARENT` in every process, also the top one. If your shell or CI
> exports it, the root span gets a parent that is not in the project, and SQL with
> `ParentSpanId = ''` or `traces stats --root compile` finds nothing. Run with
> `env -u TRACEPARENT mytool --profile`, or remove it before `init_profiling()` in the parent.

## 5. Read the profile

**One run as a tree:**

```bash
strada traces view <trace id> -p local-mytool
```

**Where time goes over many runs** (p50, p95, total per span name):

```bash
strada traces stats -p local-mytool --since 1h
strada traces stats -p local-mytool --root compile --since 1d
```

**SQL** for the questions the tree does not answer. Replace `X` with a trace id.

### Phases in order, with start offsets

```sql
SELECT SpanName,
       round((toUnixTimestamp64Nano(Timestamp) - (SELECT min(toUnixTimestamp64Nano(Timestamp)) FROM otel_traces WHERE TraceId = 'X')) / 1e6, 1) AS start_ms,
       round(Duration / 1e6, 1) AS ms
FROM otel_traces
WHERE TraceId = 'X'
  AND ParentSpanId IN (SELECT SpanId FROM otel_traces WHERE TraceId = 'X' AND ParentSpanId = '')
ORDER BY Timestamp
LIMIT 50
```

```
SPANNAME   START_MS  MS
load       0         280.3
typecheck  280.4     118.6
check      399.1     526.3
```

### Self time: time in a span minus its children

The spans with the most self time are where the work is.

```sql
SELECT s.SpanName AS span, count() AS n,
       round(sum(s.Duration) / 1e6, 1) AS total_ms,
       round(sum(greatest(toInt64(s.Duration) - toInt64(c.children), 0)) / 1e6, 1) AS self_ms
FROM otel_traces AS s
LEFT JOIN (
  SELECT ParentSpanId, sum(Duration) AS children
  FROM otel_traces WHERE TraceId = 'X' GROUP BY ParentSpanId
) AS c ON c.ParentSpanId = s.SpanId
WHERE s.TraceId = 'X'
GROUP BY span
ORDER BY self_ms DESC
LIMIT 20
```

```
SPAN            N  TOTAL_MS  SELF_MS
solver.search   6  799.3     799.3
parse           4  280.2     280.2
query           6  1059.6    147.6     <- process spawn and pipes, outside the child
typecheck       1  118.6     118.6
solver.startup  6  112.3     112.3
encode.unit     6  97.5      97.5
```

### Parallelism per phase

`parallelism` is busy time of the children divided by the wall time of the phase. 1 means
sequential. The number of threads is the ceiling.

```sql
SELECT p.SpanName AS phase,
       round(p.Duration / 1e6, 1) AS wall_ms,
       round(sum(c.Duration) / 1e6, 1) AS busy_ms,
       round(sum(c.Duration) / p.Duration, 2) AS parallelism,
       uniqExact(c.SpanAttributes['thread.id']) AS threads
FROM otel_traces AS p
INNER JOIN otel_traces AS c ON c.ParentSpanId = p.SpanId
WHERE p.TraceId = 'X' AND c.TraceId = 'X'
GROUP BY p.SpanId, p.SpanName, p.Duration
HAVING count() > 1
ORDER BY wall_ms DESC
LIMIT 20
```

```
PHASE       WALL_MS  BUSY_MS  PARALLELISM  THREADS
compile     914.7    914.6    1            1
check       526.4    526.3    1            1
solve       425.9    1115.7   2.62         3
solver.run  402.6    402.5    1            1        <- one row per child process (startup + search)
load        272.5    272.3    1            1
encode      100.4    100.1    1            1
...
```

### Runs over time

Set `service.version` (or `OTEL_RESOURCE_ATTRIBUTES=vcs.ref.head.revision=$(git rev-parse HEAD)`)
to compare commits.

```sql
SELECT Timestamp, TraceId, round(Duration / 1e6) AS ms, ResourceAttributes['vcs.ref.head.revision'] AS commit
FROM otel_traces
WHERE SpanName = 'compile'
ORDER BY Timestamp DESC
LIMIT 20
```

## 6. What to look for

| Signal in the data | Idea |
| --- | --- |
| A phase with many children and `parallelism` 1 (`load`, `encode` above) | Items are independent? Run them on a thread pool (`std::thread::scope`, rayon) |
| `parallelism` well below the thread count | One long item at the end (the 384 ms `tax.conflicts` query): start the longest items first |
| Big self time on a span that only spawns or waits (`query` above) | Process start, pipes, serialization: reuse workers, or batch |
| Same step slow on some runs only | Compare attributes: cache hit or miss, input size |
| A phase that waits for the previous one but uses only part of it | Pipeline: start the next phase per item, not after all items |

Check every idea with numbers: run the same command 5 times before and after, compare
`strada traces stats --root compile`, or use [hyperfine](https://github.com/sharkdp/hyperfine)
for end-to-end wall time.

## Hot functions (samply)

Spans answer "which phase, which item". For "which function inside this phase" use a
sampling profiler. No code changes:

```bash
cargo install samply
# Cargo.toml: [profile.profiling] inherits = "release", debug = true
cargo build --profile profiling
samply record ./target/profiling/mytool check laws/
```

It opens the Firefox Profiler with a flame graph per thread. Use spans first to pick the
phase, then samply to find the function.

## Why these libraries

| Tool | Gives | Notes |
| --- | --- | --- |
| `tracing` spans + `otlp_json.rs` → Strada | Phases, items, threads, child processes, SQL over many runs | The standard Rust instrumentation API; libraries like tokio and hyper emit it too |
| [`samply`](https://github.com/mstange/samply) | Hot functions, call stacks | Sampling, no code changes, macOS and Linux |
| [`tracing-chrome`](https://crates.io/crates/tracing-chrome) | A Perfetto timeline file from the same spans | Good single-run picture; no SQL, no history |
| [`hyperfine`](https://github.com/sharkdp/hyperfine) | End-to-end wall time with statistics | Before/after checks |
| `opentelemetry-otlp` + `tracing-opentelemetry` | Same spans, official crates | Protobuf by default, `prost` even with `http-json`; heavier than one file |
