// OTLP JSON → Strada ClickHouse rows. Pure code shared by the Cloudflare
// collector (otel-collector/) and the local `strada dev` server (cli/).
// Each caller only decides where rows go: Tinybird, ClickHouse or chDB.

import { extractErrorsFromLogs, extractErrorsFromTraces } from "./extract-errors.ts";
import { extractUsersFromLogs } from "./extract-users.ts";
import type { SignalKind } from "./field-mapping.ts";
import type { ExportBatchServiceRequest } from "./otlp-types.ts";
import { transformLogs } from "./transform-logs.ts";
import { transformMetrics } from "./transform-metrics.ts";
import { transformTraces } from "./transform-traces.ts";

export * from "./extract-errors.ts";
export * from "./extract-users.ts";
export * from "./field-mapping.ts";
export * from "./otel-row-types.ts";
export * from "./otlp-types.ts";
export * from "./parse-stacktrace.ts";
export * from "./transform-attributes.ts";
export * from "./transform-logs.ts";
export * from "./transform-metrics.ts";
export * from "./transform-traces.ts";
export {
  LOCAL_PROJECT_PREFIX,
  LOCAL_SERVER_ORIGIN,
  LOCAL_SERVER_PORT,
  isLocalProjectId,
  isValidLocalProjectId,
  localIngestEndpoint,
} from "@strada.sh/sdk/local";

/** Standard OTel table names. */
export const TABLES = {
  traces: "otel_traces",
  logs: "otel_logs",
  errors: "otel_errors",
  users: "otel_users",
  gauge: "otel_metrics_gauge",
  sum: "otel_metrics_sum",
  histogram: "otel_metrics_histogram",
  exponentialHistogram: "otel_metrics_exponential_histogram",
  issueState: "otel_issue_state",
} as const;

export interface TableWrite {
  table: string;
  signal: SignalKind;
  /** snake_case NDJSON rows, one per line. Use `remapNdjson()` for ClickHouse column names. */
  ndjson: string;
}

/**
 * Every table write for one OTLP body. `only` keeps one signal, used by the
 * standard `/v1/traces`, `/v1/logs`, `/v1/metrics` routes; `/v1/batch` reads all.
 * `otel_users` rows come only from authenticated (server side) senders.
 */
export function buildTableWrites({
  payload,
  projectId,
  only,
  country,
  userAgent,
  includeUsers,
}: {
  payload: ExportBatchServiceRequest;
  projectId: string;
  only?: keyof ExportBatchServiceRequest;
  country?: string;
  userAgent?: string;
  includeUsers: boolean;
}): TableWrite[] {
  const body: ExportBatchServiceRequest = only ? { [only]: payload[only] } : payload;
  const writes: TableWrite[] = [
    { table: TABLES.traces, signal: "traces", ndjson: transformTraces(body, projectId, { country, userAgent }) },
    { table: TABLES.logs, signal: "logs", ndjson: transformLogs(body, projectId) },
    // Both extractors end rows with "\n", so concatenation is valid NDJSON.
    {
      table: TABLES.errors,
      signal: "errors",
      ndjson: extractErrorsFromTraces(body, projectId) + extractErrorsFromLogs(body, projectId),
    },
    { table: TABLES.users, signal: "users", ndjson: includeUsers ? extractUsersFromLogs(body, projectId) : "" },
    ...transformMetrics(body, projectId, {
      gauge: TABLES.gauge,
      sum: TABLES.sum,
      histogram: TABLES.histogram,
      exponentialHistogram: TABLES.exponentialHistogram,
    }).map((metric) => ({ table: metric.datasource, signal: metric.signal, ndjson: metric.ndjson })),
  ];
  return writes.filter((write) => write.ndjson);
}

function jsonError(message: string, status: number): Response {
  return new Response(JSON.stringify({ message }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/**
 * Parse an OTLP/HTTP JSON body. Throws a `Response` (400, 415) for bodies
 * Strada cannot read, so Spiceflow handlers can let it propagate.
 */
export async function readOtlpJson<T>(request: {
  headers: Headers;
  body: ReadableStream | null;
  json(): Promise<unknown>;
}): Promise<T> {
  const contentType = request.headers.get("content-type") ?? "";
  if (contentType.includes("protobuf")) {
    throw jsonError(
      "Strada accepts OTLP JSON only. Set OTEL_EXPORTER_OTLP_PROTOCOL=http/json in the exporter.",
      415,
    );
  }

  const contentEncoding = request.headers.get("content-encoding");
  if (!contentEncoding || contentEncoding.toLowerCase() === "identity") {
    return (await request.json()) as T;
  }

  // Cloudflare Workers destinations send OTLP payloads with gzip compression.
  let stream = request.body;
  if (!stream) throw jsonError("missing request body", 400);

  const encodings = contentEncoding.split(",").map((part) => part.trim().toLowerCase()).filter(Boolean).reverse();
  for (const encoding of encodings) {
    if (encoding === "gzip" || encoding === "x-gzip") {
      stream = stream.pipeThrough(new DecompressionStream("gzip"));
      continue;
    }
    if (encoding === "deflate") {
      stream = stream.pipeThrough(new DecompressionStream("deflate"));
      continue;
    }
    throw jsonError(`unsupported content-encoding: ${encoding}`, 415);
  }

  const text = await new Response(stream).text();
  return JSON.parse(text) as T;
}

// ── Query helpers ─────────────────────────────────────────────────

export function stripSemicolons(sql: string): string {
  return sql.trim().replace(/;+\s*$/, "").trimEnd();
}

/** The FORMAT clause at the end of a query, e.g. `CSVWithNames`, or null. */
export function detectFormat(sql: string): string | null {
  const match = stripSemicolons(sql).match(/\bFORMAT\s+(\w+)\s*$/i);
  return match ? match[1]! : null;
}

/** Split `clickhouse.sql` into statements. Drops `--` comment lines; the schema has no `;` inside strings. */
export function splitSqlStatements(sql: string): string[] {
  return sql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n")
    .split(";")
    .map((statement) => statement.trim())
    .filter(Boolean);
}
