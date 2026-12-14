// Example: instrument a Rust program with the standard `tracing` crate and export spans and
// logs as OTLP/HTTP JSON with the vendored `otlp_json.rs`.
//
//   strada dev && strada projects create my-app --local
//   OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:7872/local-my-app cargo run

mod otlp_json;

use std::fmt;

use tracing::{error, info, info_span, instrument, warn};
use tracing_subscriber::prelude::*;

#[derive(Debug)]
struct DbError {
    code: u32,
}

impl fmt::Display for DbError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "connection refused (code {})", self.code)
    }
}

impl std::error::Error for DbError {}

fn main() {
    let (otlp, _guard) =
        otlp_json::layer(otlp_json::Config::from_env().service_name("example-rust"));
    tracing_subscriber::registry().with(otlp).init();

    handle_request(42);
    handle_request(7);

    let _job = info_span!("nightly_job", otel.kind = "consumer", job.items = 3).entered();
    info!(event.name = "job_started", custom.items = 3, "job started");
    // `_guard` drops at the end of main and flushes everything.
}

#[instrument(fields(otel.kind = "server", http.route = "/users/:id", http.response.status_code))]
fn handle_request(user_id: u64) {
    info!(user.id = user_id, "loading user");
    match load_user(user_id) {
        Ok(name) => {
            tracing::Span::current().record("http.response.status_code", 200);
            info!(user.name = %name, "user loaded");
        }
        Err(err) => {
            tracing::Span::current().record("http.response.status_code", 500);
            error!(error = &err as &dyn std::error::Error, exception.type = "DbError", "load_user failed");
        }
    }
}

#[instrument(fields(otel.kind = "client", db.system.name = "postgresql"))]
fn load_user(user_id: u64) -> Result<String, DbError> {
    std::thread::sleep(std::time::Duration::from_millis(20));
    if user_id == 7 {
        warn!(retry = false, "user 7 always fails");
        return Err(DbError { code: 111 });
    }
    Ok(format!("user-{user_id}"))
}
