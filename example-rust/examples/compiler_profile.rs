//! Profile a compiler-shaped program with `tracing` spans and read the profile in Strada.
//!
//! A toy compiler with the same shape as a real one: parse files one by one, type check,
//! encode units one by one, then solve queries on a thread pool where each query runs in a
//! child process (like `stone __solve`). Work is simulated with sleeps so the numbers are
//! stable. Profiling is off unless `--profile` is passed; then spans go to the local project
//! `local-toy-compiler` on `strada dev`.
//!
//!   strada dev
//!   cargo run --example compiler_profile -- --profile
//!   strada traces view <trace id printed at the end> -p local-toy-compiler

#[path = "../src/otlp_json.rs"]
mod otlp_json;

use std::process::{Command, ExitCode};
use std::sync::Mutex;
use std::time::Duration;

use tracing::{info, info_span, instrument, Span};
use tracing_subscriber::prelude::*;

const PROJECT_ID: &str = "local-toy-compiler";
/// Set for child processes, so they export spans only when the parent profiles.
const PROFILE_ENV: &str = "TOY_PROFILE";

const FILES: &[(&str, u64)] = &[
    ("main.toy", 40),
    ("tax.toy", 120),
    ("lease.toy", 60),
    ("std/dates.toy", 20),
];
const QUERIES: &[(&str, u64)] = &[
    ("tax.conflicts", 380),
    ("tax.gaps", 90),
    ("lease.conflicts", 60),
    ("lease.dead_rules", 40),
    ("main.checks", 150),
    ("dates.checks", 30),
];

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    // Child process mode: one solver query, then exit.
    if args.first().map(String::as_str) == Some("__solve") {
        let millis = args.get(2).and_then(|v| v.parse().ok()).unwrap_or(0);
        let _guard = std::env::var_os(PROFILE_ENV).map(|_| init_profiling());
        // Joins the parent's trace through TRACEPARENT (read by otlp_json).
        info_span!("solver.run", query = %args.get(1).cloned().unwrap_or_default()).in_scope(
            || {
                info_span!("solver.startup")
                    .in_scope(|| std::thread::sleep(Duration::from_millis(15)));
                info_span!("solver.search")
                    .in_scope(|| std::thread::sleep(Duration::from_millis(millis)));
            },
        );
        return ExitCode::SUCCESS; // `_guard` drops here and flushes the child's spans
    }

    let profile = args.iter().any(|a| a == "--profile");
    let guard = profile.then(init_profiling);
    let trace_id = compile(profile);
    // Flush before printing, so the trace is queryable when the hint appears.
    drop(guard);
    if let Some(id) = trace_id {
        eprintln!("profile: strada traces view {id} -p {PROJECT_ID}");
    }
    ExitCode::SUCCESS
}

fn init_profiling() -> otlp_json::FlushGuard {
    // Own env var instead of OTEL_EXPORTER_OTLP_ENDPOINT: a shell can export that one for
    // another app, and a profiling flag should not send compiler spans there.
    let endpoint = std::env::var("TOY_PROFILE_ENDPOINT")
        .unwrap_or_else(|_| format!("http://127.0.0.1:7872/{PROJECT_ID}"));
    let config = otlp_json::Config::from_env()
        .endpoint(endpoint)
        .service_name("toy-compiler");
    let (layer, guard) = otlp_json::layer(config);
    tracing_subscriber::registry().with(layer).init();
    guard
}

/// The root span: one trace per compile. Returns the trace id when profiling.
#[instrument(name = "compile", skip_all, fields(files = FILES.len(), queries = QUERIES.len()))]
fn compile(profile: bool) -> Option<String> {
    let trace_id = otlp_json::current_trace_id();
    let modules = load();
    typecheck(&modules);
    check(profile);
    info!(modules = modules.len(), "compile finished");
    trace_id
}

/// Sequential: one span per file, with the file as an attribute.
#[instrument(skip_all)]
fn load() -> Vec<String> {
    FILES
        .iter()
        .map(|(file, millis)| {
            let _span = info_span!("parse", file = %file).entered();
            std::thread::sleep(Duration::from_millis(*millis));
            file.to_string()
        })
        .collect()
}

#[instrument(skip_all, fields(modules = modules.len()))]
fn typecheck(modules: &[String]) {
    std::thread::sleep(Duration::from_millis(110));
}

#[instrument(skip_all)]
fn check(profile: bool) {
    // Sequential encoding: a candidate for parallelism, visible as back-to-back spans.
    info_span!("encode").in_scope(|| {
        for (query, _) in QUERIES {
            let _span = info_span!("encode.unit", query = %query).entered();
            std::thread::sleep(Duration::from_millis(12));
        }
    });

    // Parallel solving: threads do not inherit the current span, so pass it as `parent:`.
    let solve = info_span!("solve", workers = 3);
    let _enter = solve.enter();
    let next = Mutex::new(QUERIES.iter());
    std::thread::scope(|scope| {
        for _ in 0..3 {
            let (next, parent) = (&next, Span::current());
            scope.spawn(move || loop {
                let Some((query, millis)) = next.lock().unwrap().next() else {
                    break;
                };
                let span = info_span!(parent: &parent, "query", query = %query, cache = "miss");
                let _enter = span.enter();
                run_solver(query, *millis, profile);
            });
        }
    });
}

/// One child process per query, like `stone __solve`. TRACEPARENT puts its spans under this one.
fn run_solver(query: &str, millis: u64, profile: bool) {
    let mut command = Command::new(std::env::current_exe().expect("current exe"));
    command.arg("__solve").arg(query).arg(millis.to_string());
    if profile {
        command.env(PROFILE_ENV, "1");
        if let Some(traceparent) = otlp_json::current_traceparent() {
            command.env("TRACEPARENT", traceparent);
        }
    }
    let status = command.status().expect("solver child");
    if !status.success() {
        tracing::error!(query, "solver failed");
    }
}
