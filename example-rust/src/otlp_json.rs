//! Minimal OTLP/HTTP JSON exporter for the `tracing` crate. Vendor this file: copy it into
//! your crate as `otlp_json.rs` and add `mod otlp_json;`.
//!
//! - Spans (`#[instrument]`, `info_span!`) become OTLP spans, sent to `{endpoint}/v1/traces`.
//! - Events (`info!`, `error!`) become OTLP log records, sent to `{endpoint}/v1/logs`,
//!   correlated to the current span with `traceId` / `spanId`.
//! - JSON only, no protobuf. Dependencies: `tracing` and `tracing-subscriber` (`registry`).
//! - The built-in transport speaks plain `http://` with `std::net`. For `https://`, pass
//!   your own HTTP client with `Config::transport`.
//!
//! Reads the standard env vars `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS`,
//! `OTEL_SERVICE_NAME` and `OTEL_RESOURCE_ATTRIBUTES`.
//!
//! Special span fields, same names as `tracing-opentelemetry`: `otel.name`, `otel.kind`
//! (`server`, `client`, `producer`, `consumer`, `internal`), `otel.status_code` (`ok`,
//! `error`), `otel.status_message`. An `error!` event inside a span marks the span as error.
//!
//! Every span gets `thread.id` and `thread.name`. Child processes join the parent's trace:
//! pass `current_traceparent()` as the `TRACEPARENT` env var; the child's root spans read it.
//!
//! Source: https://github.com/remorses/strada/tree/main/example-rust

// Vendored file: not every builder method is used by every app.
#![allow(dead_code)]

use std::cell::Cell;
use std::fmt::{Debug, Write as _};
use std::hash::{BuildHasher, RandomState};
use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tracing::field::{Field, Visit};
use tracing::span::{Attributes, Id, Record};
use tracing::{Event, Level, Subscriber};
use tracing_subscriber::layer::{Context, Layer};
use tracing_subscriber::registry::LookupSpan;

const DEFAULT_ENDPOINT: &str = "http://localhost:4318";
const DEFAULT_FLUSH_INTERVAL: Duration = Duration::from_secs(1);
const FLUSH_AT_ITEMS: usize = 512;
const MAX_QUEUED_ITEMS: usize = 20_000;
const HTTP_TIMEOUT: Duration = Duration::from_secs(10);
const SCOPE_NAME: &str = "otlp_json";

/// Sends one JSON body. Arguments: full URL, headers (content-type included), body.
pub type Transport = dyn Fn(&str, &[(String, String)], &[u8]) -> Result<(), String> + Send + Sync;

pub struct Config {
    endpoint: String,
    headers: Vec<(String, String)>,
    resource: Vec<(String, String)>,
    flush_interval: Duration,
    transport: Box<Transport>,
}

impl Config {
    /// Config from the standard `OTEL_*` env vars, falling back to `http://localhost:4318`.
    pub fn from_env() -> Self {
        let var = |name: &str| std::env::var(name).ok().filter(|v| !v.trim().is_empty());
        let mut resource = var("OTEL_RESOURCE_ATTRIBUTES")
            .map(|v| parse_key_values(&v))
            .unwrap_or_default();
        if let Some(name) = var("OTEL_SERVICE_NAME") {
            resource.retain(|(k, _)| k != "service.name");
            resource.push(("service.name".into(), name));
        }
        Config {
            endpoint: var("OTEL_EXPORTER_OTLP_ENDPOINT").unwrap_or_else(|| DEFAULT_ENDPOINT.into()),
            headers: var("OTEL_EXPORTER_OTLP_HEADERS")
                .map(|v| parse_key_values(&v))
                .unwrap_or_default(),
            resource,
            flush_interval: DEFAULT_FLUSH_INTERVAL,
            transport: Box::new(http_post),
        }
    }

    pub fn endpoint(mut self, endpoint: impl Into<String>) -> Self {
        self.endpoint = endpoint.into();
        self
    }

    pub fn header(mut self, key: impl Into<String>, value: impl Into<String>) -> Self {
        self.headers.push((key.into(), value.into()));
        self
    }

    /// Sets `service.name` unless `OTEL_SERVICE_NAME` already did.
    pub fn service_name(mut self, name: impl Into<String>) -> Self {
        if !self.resource.iter().any(|(k, _)| k == "service.name") {
            self.resource.push(("service.name".into(), name.into()));
        }
        self
    }

    pub fn resource_attribute(mut self, key: impl Into<String>, value: impl Into<String>) -> Self {
        self.resource.push((key.into(), value.into()));
        self
    }

    pub fn flush_interval(mut self, interval: Duration) -> Self {
        self.flush_interval = interval;
        self
    }

    pub fn transport(
        mut self,
        transport: impl Fn(&str, &[(String, String)], &[u8]) -> Result<(), String>
            + Send
            + Sync
            + 'static,
    ) -> Self {
        self.transport = Box::new(transport);
        self
    }
}

/// Builds the layer and a guard. Keep the guard alive in `main`: dropping it flushes.
pub fn layer(config: Config) -> (OtlpLayer, FlushGuard) {
    let shared = Arc::new(Shared {
        queue: Mutex::new(Queue::default()),
        wake: Condvar::new(),
    });
    let thread_shared = shared.clone();
    let thread = std::thread::Builder::new()
        .name("otlp-json-export".into())
        .spawn(move || export_loop(&thread_shared, &config))
        .ok();
    let remote_parent = std::env::var("TRACEPARENT")
        .ok()
        .and_then(|v| parse_traceparent(&v));
    (
        OtlpLayer {
            shared: shared.clone(),
            remote_parent,
        },
        FlushGuard { shared, thread },
    )
}

/// W3C `traceparent` of the current span, e.g. to pass to a child process as `TRACEPARENT`.
/// The child's root spans then nest under this span in the same trace.
pub fn current_traceparent() -> Option<String> {
    with_current_span(|data| format!("00-{}-{}-01", data.trace_id, data.span_id))
}

/// Trace id of the current span, e.g. to print `strada traces view <id>` at the end of a run.
pub fn current_trace_id() -> Option<String> {
    with_current_span(|data| data.trace_id.clone())
}

fn with_current_span<T>(read: impl Fn(&SpanData) -> T) -> Option<T> {
    let id = tracing::Span::current().id()?;
    tracing::dispatcher::get_default(|dispatch| {
        let registry = dispatch.downcast_ref::<tracing_subscriber::Registry>()?;
        let span = registry.span(&id)?;
        let extensions = span.extensions();
        extensions.get::<SpanData>().map(&read)
    })
}

/// `00-<32 hex trace id>-<16 hex span id>-<flags>` into (trace id, span id).
fn parse_traceparent(value: &str) -> Option<(String, String)> {
    let mut parts = value.trim().split('-');
    let (version, trace_id, span_id) = (parts.next()?, parts.next()?, parts.next()?);
    let is_hex = |s: &str, len: usize| s.len() == len && s.bytes().all(|b| b.is_ascii_hexdigit());
    if version != "00" || !is_hex(trace_id, 32) || !is_hex(span_id, 16) {
        return None;
    }
    Some((trace_id.to_ascii_lowercase(), span_id.to_ascii_lowercase()))
}

// `ThreadId` has no stable numeric accessor; its Debug output is `ThreadId(7)`.
fn thread_number(id: std::thread::ThreadId) -> Option<i64> {
    format!("{id:?}")
        .trim_start_matches("ThreadId(")
        .trim_end_matches(')')
        .parse()
        .ok()
}

pub struct FlushGuard {
    shared: Arc<Shared>,
    thread: Option<JoinHandle<()>>,
}

impl Drop for FlushGuard {
    fn drop(&mut self) {
        if let Ok(mut queue) = self.shared.queue.lock() {
            queue.closed = true;
        }
        self.shared.wake.notify_all();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

// ─── Layer ───

pub struct OtlpLayer {
    shared: Arc<Shared>,
    /// (trace id, span id) from the `TRACEPARENT` env var, set by a parent process.
    remote_parent: Option<(String, String)>,
}

#[derive(Default)]
struct Queue {
    spans: Vec<String>,
    logs: Vec<String>,
    dropped: u64,
    closed: bool,
}

struct Shared {
    queue: Mutex<Queue>,
    wake: Condvar,
}

impl Shared {
    fn push(&self, is_span: bool, json: String) {
        let Ok(mut queue) = self.queue.lock() else {
            return;
        };
        if queue.closed || queue.spans.len() + queue.logs.len() >= MAX_QUEUED_ITEMS {
            queue.dropped += 1;
            return;
        }
        if is_span {
            queue.spans.push(json)
        } else {
            queue.logs.push(json)
        }
        if queue.spans.len() + queue.logs.len() >= FLUSH_AT_ITEMS {
            self.wake.notify_one();
        }
    }
}

thread_local! {
    // Telemetry produced by the export thread itself (an HTTP client that uses tracing) is
    // ignored, otherwise every export would create more data to export.
    static IN_EXPORT: Cell<bool> = const { Cell::new(false) };
}

struct SpanData {
    trace_id: String,
    span_id: String,
    parent_span_id: String,
    name: String,
    kind: u8,
    start: u64,
    attrs: Vec<(String, Value)>,
    status_code: u8,
    status_message: String,
}

impl SpanData {
    // Moves `otel.*` fields out of the attributes into span properties.
    fn apply_special_fields(&mut self) {
        let attrs = std::mem::take(&mut self.attrs);
        for (key, value) in attrs {
            let text = value.as_text();
            match key.as_str() {
                "otel.name" => self.name = text,
                "otel.kind" => self.kind = span_kind(&text),
                "otel.status_code" => {
                    self.status_code = if text.eq_ignore_ascii_case("error") {
                        2
                    } else {
                        1
                    }
                }
                "otel.status_message" => self.status_message = text,
                _ => self.attrs.push((key, value)),
            }
        }
    }

    fn to_json(&self, end: u64) -> String {
        let mut out = String::with_capacity(256);
        out.push_str("{\"traceId\":\"");
        out.push_str(&self.trace_id);
        out.push_str("\",\"spanId\":\"");
        out.push_str(&self.span_id);
        out.push('"');
        if !self.parent_span_id.is_empty() {
            let _ = write!(out, ",\"parentSpanId\":\"{}\"", self.parent_span_id);
        }
        out.push_str(",\"name\":");
        push_json_str(&mut out, &self.name);
        let _ = write!(
            out,
            ",\"kind\":{},\"startTimeUnixNano\":\"{}\",\"endTimeUnixNano\":\"{}\"",
            self.kind,
            self.start,
            end.max(self.start)
        );
        out.push_str(",\"attributes\":");
        push_attributes(&mut out, &self.attrs);
        let _ = write!(out, ",\"status\":{{\"code\":{}", self.status_code);
        if !self.status_message.is_empty() {
            out.push_str(",\"message\":");
            push_json_str(&mut out, &self.status_message);
        }
        out.push_str("}}");
        out
    }
}

impl<S> Layer<S> for OtlpLayer
where
    S: Subscriber + for<'a> LookupSpan<'a>,
{
    fn on_new_span(&self, attrs: &Attributes<'_>, id: &Id, ctx: Context<'_, S>) {
        if IN_EXPORT.with(Cell::get) {
            return;
        }
        let Some(span) = ctx.span(id) else { return };
        let parent_ids = span.parent().and_then(|parent| {
            parent
                .extensions()
                .get::<SpanData>()
                .map(|data| (data.trace_id.clone(), data.span_id.clone()))
        });
        // Root spans of a child process continue the parent's trace from `TRACEPARENT`.
        let (trace_id, parent_span_id) = parent_ids
            .or_else(|| self.remote_parent.clone())
            .unwrap_or_else(|| (random_hex(2), String::new()));

        let mut fields = FieldVisitor::default();
        attrs.record(&mut fields);
        // Shows which spans ran in parallel, and on which thread.
        let thread = std::thread::current();
        if let Some(n) = thread_number(thread.id()) {
            fields.attrs.push(("thread.id".into(), Value::Int(n)));
        }
        if let Some(name) = thread.name() {
            fields
                .attrs
                .push(("thread.name".into(), Value::Str(name.into())));
        }
        let mut data = SpanData {
            trace_id,
            span_id: random_hex(1),
            parent_span_id,
            name: span.name().to_string(),
            kind: 1, // internal
            start: now_nanos(),
            attrs: fields.attrs,
            status_code: 0,
            status_message: String::new(),
        };
        data.apply_special_fields();
        span.extensions_mut().insert(data);
    }

    fn on_record(&self, id: &Id, values: &Record<'_>, ctx: Context<'_, S>) {
        let Some(span) = ctx.span(id) else { return };
        let mut extensions = span.extensions_mut();
        let Some(data) = extensions.get_mut::<SpanData>() else {
            return;
        };
        let mut fields = FieldVisitor::default();
        values.record(&mut fields);
        data.attrs
            .retain(|(key, _)| !fields.attrs.iter().any(|(new_key, _)| new_key == key));
        data.attrs.extend(fields.attrs);
        data.apply_special_fields();
    }

    fn on_event(&self, event: &Event<'_>, ctx: Context<'_, S>) {
        if IN_EXPORT.with(Cell::get) {
            return;
        }
        let mut fields = FieldVisitor::default();
        event.record(&mut fields);
        let meta = event.metadata();
        let level = *meta.level();

        // A field passed as `&dyn Error` becomes `exception.message`, so Strada groups it as an issue.
        if let Some(error) = fields.error.take() {
            if !fields.attrs.iter().any(|(k, _)| k == "exception.message") {
                fields
                    .attrs
                    .push(("exception.message".into(), Value::Str(error)));
            }
        }
        if let Some(file) = meta.file() {
            fields
                .attrs
                .push(("code.filepath".into(), Value::Str(file.into())));
        }
        if let Some(line) = meta.line() {
            fields
                .attrs
                .push(("code.lineno".into(), Value::Int(line.into())));
        }
        fields
            .attrs
            .push(("code.namespace".into(), Value::Str(meta.target().into())));

        let mut ids = None;
        if let Some(span) = ctx.event_span(event) {
            let mut extensions = span.extensions_mut();
            if let Some(data) = extensions.get_mut::<SpanData>() {
                if level == Level::ERROR && data.status_code == 0 {
                    data.status_code = 2;
                    data.status_message = fields.message.clone();
                }
                ids = Some((data.trace_id.clone(), data.span_id.clone()));
            }
        }

        let (severity_number, severity_text) = match level {
            Level::TRACE => (1, "TRACE"),
            Level::DEBUG => (5, "DEBUG"),
            Level::INFO => (9, "INFO"),
            Level::WARN => (13, "WARN"),
            Level::ERROR => (17, "ERROR"),
        };
        let now = now_nanos();
        let mut out = String::with_capacity(256);
        let _ = write!(
            out,
            "{{\"timeUnixNano\":\"{now}\",\"observedTimeUnixNano\":\"{now}\",\"severityNumber\":{severity_number},\"severityText\":\"{severity_text}\",\"body\":{{\"stringValue\":"
        );
        push_json_str(&mut out, &fields.message);
        out.push_str("},\"attributes\":");
        push_attributes(&mut out, &fields.attrs);
        if let Some((trace_id, span_id)) = ids {
            let _ = write!(out, ",\"traceId\":\"{trace_id}\",\"spanId\":\"{span_id}\"");
        }
        out.push('}');
        self.shared.push(false, out);
    }

    fn on_close(&self, id: Id, ctx: Context<'_, S>) {
        let Some(span) = ctx.span(&id) else { return };
        let Some(data) = span.extensions_mut().remove::<SpanData>() else {
            return;
        };
        self.shared.push(true, data.to_json(now_nanos()));
    }
}

// ─── Fields ───

enum Value {
    Str(String),
    Int(i64),
    Float(f64),
    Bool(bool),
}

impl Value {
    fn as_text(&self) -> String {
        match self {
            Value::Str(s) => s.clone(),
            Value::Int(i) => i.to_string(),
            Value::Float(f) => f.to_string(),
            Value::Bool(b) => b.to_string(),
        }
    }
}

#[derive(Default)]
struct FieldVisitor {
    message: String,
    error: Option<String>,
    attrs: Vec<(String, Value)>,
}

impl FieldVisitor {
    fn add(&mut self, field: &Field, value: Value) {
        if field.name() == "message" {
            self.message = value.as_text();
        } else {
            self.attrs.push((field.name().to_string(), value));
        }
    }
}

impl Visit for FieldVisitor {
    fn record_debug(&mut self, field: &Field, value: &dyn Debug) {
        self.add(field, Value::Str(format!("{value:?}")));
    }
    fn record_str(&mut self, field: &Field, value: &str) {
        self.add(field, Value::Str(value.to_string()));
    }
    fn record_i64(&mut self, field: &Field, value: i64) {
        self.add(field, Value::Int(value));
    }
    fn record_u64(&mut self, field: &Field, value: u64) {
        // OTLP intValue is int64, larger values are kept as text.
        self.add(
            field,
            i64::try_from(value)
                .map(Value::Int)
                .unwrap_or_else(|_| Value::Str(value.to_string())),
        );
    }
    fn record_f64(&mut self, field: &Field, value: f64) {
        self.add(field, Value::Float(value));
    }
    fn record_bool(&mut self, field: &Field, value: bool) {
        self.add(field, Value::Bool(value));
    }
    fn record_error(&mut self, field: &Field, value: &(dyn std::error::Error + 'static)) {
        let text = value.to_string();
        if self.error.is_none() {
            self.error = Some(text.clone());
        }
        self.add(field, Value::Str(text));
    }
}

// ─── JSON encoding ───

fn push_json_str(out: &mut String, s: &str) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

fn push_attributes(out: &mut String, attrs: &[(String, Value)]) {
    out.push('[');
    for (i, (key, value)) in attrs.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str("{\"key\":");
        push_json_str(out, key);
        out.push_str(",\"value\":{");
        match value {
            Value::Str(s) => {
                out.push_str("\"stringValue\":");
                push_json_str(out, s);
            }
            // OTLP JSON encodes int64 as a decimal string.
            Value::Int(n) => {
                let _ = write!(out, "\"intValue\":\"{n}\"");
            }
            Value::Float(f) if f.is_finite() => {
                let _ = write!(out, "\"doubleValue\":{f:?}");
            }
            Value::Float(f) => {
                let text = if f.is_nan() {
                    "NaN"
                } else if *f > 0.0 {
                    "Infinity"
                } else {
                    "-Infinity"
                };
                let _ = write!(out, "\"doubleValue\":\"{text}\"");
            }
            Value::Bool(b) => {
                let _ = write!(out, "\"boolValue\":{b}");
            }
        }
        out.push_str("}}");
    }
    out.push(']');
}

fn resource_json(resource: &[(String, String)]) -> String {
    let mut attrs: Vec<(String, Value)> = resource
        .iter()
        .map(|(k, v)| (k.clone(), Value::Str(v.clone())))
        .collect();
    if !attrs.iter().any(|(k, _)| k == "service.name") {
        attrs.push(("service.name".into(), Value::Str("unknown_service".into())));
    }
    // Tells apart the spans of a process and of its child processes in one trace.
    attrs.push(("process.pid".into(), Value::Int(std::process::id().into())));
    attrs.push(("telemetry.sdk.language".into(), Value::Str("rust".into())));
    attrs.push(("telemetry.sdk.name".into(), Value::Str(SCOPE_NAME.into())));
    let mut out = String::from("{\"attributes\":");
    push_attributes(&mut out, &attrs);
    out.push('}');
    out
}

// ─── Export ───

fn export_loop(shared: &Shared, config: &Config) {
    IN_EXPORT.with(|flag| flag.set(true));
    let endpoint = config.endpoint.trim_end_matches('/');
    let resource = resource_json(&config.resource);
    let mut headers = vec![("Content-Type".to_string(), "application/json".to_string())];
    headers.extend(config.headers.iter().cloned());
    let mut failing = false;

    loop {
        let (spans, logs, dropped, closed) = {
            let Ok(mut queue) = shared.queue.lock() else {
                return;
            };
            if !queue.closed && queue.spans.len() + queue.logs.len() < FLUSH_AT_ITEMS {
                queue = match shared.wake.wait_timeout(queue, config.flush_interval) {
                    Ok((queue, _)) => queue,
                    Err(_) => return,
                };
            }
            let dropped = std::mem::take(&mut queue.dropped);
            (
                std::mem::take(&mut queue.spans),
                std::mem::take(&mut queue.logs),
                dropped,
                queue.closed,
            )
        };
        if dropped > 0 {
            eprintln!("[otlp_json] queue full, dropped {dropped} spans/logs");
        }

        // A panicking custom transport must not kill the export thread.
        let send = |path: &str, body: String| {
            let url = format!("{endpoint}{path}");
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                (config.transport)(&url, &headers, body.as_bytes())
            }))
            .unwrap_or_else(|_| Err("transport panicked".into()))
        };
        let mut result = Ok(());
        if !spans.is_empty() {
            let body = format!(
                "{{\"resourceSpans\":[{{\"resource\":{resource},\"scopeSpans\":[{{\"scope\":{{\"name\":\"{SCOPE_NAME}\"}},\"spans\":[{}]}}]}}]}}",
                spans.join(",")
            );
            result = result.and(send("/v1/traces", body));
        }
        if !logs.is_empty() {
            let body = format!(
                "{{\"resourceLogs\":[{{\"resource\":{resource},\"scopeLogs\":[{{\"scope\":{{\"name\":\"{SCOPE_NAME}\"}},\"logRecords\":[{}]}}]}}]}}",
                logs.join(",")
            );
            result = result.and(send("/v1/logs", body));
        }
        // Warn once per failure streak, not on every flush.
        match result {
            Err(error) if !failing => {
                eprintln!("[otlp_json] export to {endpoint} failed: {error}");
                failing = true;
            }
            Ok(()) => failing = false,
            Err(_) => {}
        }
        if closed {
            return;
        }
    }
}

/// Plain `http://` POST over `std::net`. Pass `Config::transport` for `https://`.
fn http_post(url: &str, headers: &[(String, String)], body: &[u8]) -> Result<(), String> {
    let rest = url.strip_prefix("http://").ok_or_else(|| {
        format!(
            "built-in transport only supports http://, got {url}. Use Config::transport for https"
        )
    })?;
    let (host, path) = rest
        .split_once('/')
        .map(|(h, p)| (h, format!("/{p}")))
        .unwrap_or((rest, "/".into()));
    let address = if host.contains(':') {
        host.to_string()
    } else {
        format!("{host}:80")
    };
    let socket = address
        .to_socket_addrs()
        .map_err(|e| e.to_string())?
        .next()
        .ok_or_else(|| format!("cannot resolve {address}"))?;
    let mut stream =
        TcpStream::connect_timeout(&socket, HTTP_TIMEOUT).map_err(|e| e.to_string())?;
    stream
        .set_read_timeout(Some(HTTP_TIMEOUT))
        .map_err(|e| e.to_string())?;
    stream
        .set_write_timeout(Some(HTTP_TIMEOUT))
        .map_err(|e| e.to_string())?;

    let mut request = format!(
        "POST {path} HTTP/1.1\r\nHost: {host}\r\nContent-Length: {}\r\nConnection: close\r\n",
        body.len()
    );
    for (key, value) in headers {
        let _ = write!(request, "{key}: {value}\r\n");
    }
    request.push_str("\r\n");
    stream
        .write_all(request.as_bytes())
        .map_err(|e| e.to_string())?;
    stream.write_all(body).map_err(|e| e.to_string())?;

    let mut response = Vec::new();
    stream
        .take(64 * 1024)
        .read_to_end(&mut response)
        .map_err(|e| e.to_string())?;
    let response = String::from_utf8_lossy(&response);
    let status = response.split(' ').nth(1).unwrap_or("");
    if status.starts_with('2') {
        return Ok(());
    }
    let first_line = response.lines().next().unwrap_or("empty response");
    let body = response
        .split_once("\r\n\r\n")
        .map(|(_, b)| b)
        .unwrap_or("");
    Err(format!(
        "{first_line} {}",
        body.chars().take(300).collect::<String>()
    ))
}

// ─── Helpers ───

fn now_nanos() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0)
}

// Random ids without a `rand` dependency: std's RandomState is seeded from the OS.
fn random_hex(u64_count: usize) -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let mut out = String::with_capacity(u64_count * 16);
    for _ in 0..u64_count {
        let n = RandomState::new()
            .hash_one(COUNTER.fetch_add(1, Ordering::Relaxed))
            .max(1);
        let _ = write!(out, "{n:016x}");
    }
    out
}

fn span_kind(kind: &str) -> u8 {
    match kind.to_ascii_lowercase().as_str() {
        "server" => 2,
        "client" => 3,
        "producer" => 4,
        "consumer" => 5,
        _ => 1,
    }
}

// Parses `k=v,k2=v2` with percent-encoded values (OTEL_EXPORTER_OTLP_HEADERS format).
fn parse_key_values(input: &str) -> Vec<(String, String)> {
    input
        .split(',')
        .filter_map(|pair| pair.split_once('='))
        .map(|(k, v)| (percent_decode(k.trim()), percent_decode(v.trim())))
        .filter(|(k, _)| !k.is_empty())
        .collect()
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let hex = bytes
            .get(i + 1..i + 3)
            .and_then(|h| std::str::from_utf8(h).ok())
            .and_then(|h| u8::from_str_radix(h, 16).ok());
        match (bytes[i], hex) {
            (b'%', Some(byte)) => {
                out.push(byte);
                i += 3;
            }
            (byte, _) => {
                out.push(byte);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}
