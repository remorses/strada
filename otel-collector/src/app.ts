// Collector app factory shared by the Cloudflare worker entry and Vitest integration tests.

import { Spiceflow } from "spiceflow";
import { cors } from "spiceflow/cors";
import { trace } from "@strada.sh/sdk";
import { buildTableWrites, readOtlpJson, type ExportBatchServiceRequest } from "@strada.sh/ingest";
import { getProjectId } from "./get-project-id.ts";
import { resolveProjectConfig } from "./resolve-config.ts";
import { createBackend } from "./backend.ts";

interface OtlpRequest {
  url: string;
  headers: Headers;
  body: ReadableStream | null;
  json(): Promise<unknown>;
}

interface IngestRateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

async function hashToken(token: string): Promise<string> {
  const data = new TextEncoder().encode(token);
  const hash = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hash)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function getBearerToken(request: OtlpRequest): string | null {
  const header = request.headers.get("authorization");
  const match = /^Bearer\s+(.+)$/i.exec(header ?? "");
  return match?.[1]?.trim() || null;
}

async function validateIngestToken({
  db,
  orgId,
  token,
}: {
  db: D1Database;
  orgId: string;
  token: string;
}): Promise<boolean> {
  const hashed = await hashToken(token);
  const row = await db.prepare(`
    SELECT id
    FROM org_token
    WHERE org_id = ? AND hashed_key = ? AND scope = 'ingest'
    LIMIT 1
  `).bind(orgId, hashed).first<{ id: string }>();

  return Boolean(row);
}

async function requireIngestAccess({
  db,
  request,
  projectId,
  orgId,
  anonymousRateLimiter,
}: {
  db: D1Database;
  request: OtlpRequest;
  projectId: string;
  orgId: string;
  anonymousRateLimiter?: IngestRateLimiter;
}): Promise<boolean> {
  const token = getBearerToken(request);
  if (token) {
    const valid = await validateIngestToken({ db, orgId, token });
    if (!valid) {
      throw new Response(JSON.stringify({ error: "invalid ingest token" }), {
        status: 401,
        headers: { "content-type": "application/json" },
      });
    }
    return true;
  }

  if (!anonymousRateLimiter) return false;

  const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
  const { success } = await anonymousRateLimiter.limit({ key: `anonymous-ingest:${projectId}:${ip}` });
  if (!success) {
    throw new Response(JSON.stringify({ error: "anonymous ingest rate limit exceeded" }), {
      status: 429,
      headers: { "content-type": "application/json" },
    });
  }

  return false;
}

async function resolveOrFail({
  db,
  projectId,
}: {
  db: D1Database;
  projectId: string;
}) {
  if (!projectId) {
    throw new Response(JSON.stringify({ error: "missing project id in hostname" }), {
      status: 400, headers: { "content-type": "application/json" },
    });
  }

  const config = await resolveProjectConfig(db, projectId);
  if (!config) {
    throw new Response(JSON.stringify({ error: `unknown project: ${projectId}` }), {
      status: 404, headers: { "content-type": "application/json" },
    });
  }

  return config;
}

/**
 * Transform one OTLP body and write every table it touches. The standard
 * `/v1/*` routes read only their own signal (`only`); `/v1/batch` reads all three.
 */
async function ingest({
  db,
  request,
  anonymousRateLimiter,
  only,
}: {
  db: D1Database;
  request: OtlpRequest;
  anonymousRateLimiter?: IngestRateLimiter;
  only?: keyof ExportBatchServiceRequest;
}): Promise<Record<string, never>> {
  const projectId = getProjectId(request);
  const config = await resolveOrFail({ db, projectId });
  const authenticated = await requireIngestAccess({ db, request, projectId, orgId: config.orgId, anonymousRateLimiter });

  const writes = buildTableWrites({
    payload: await readOtlpJson<ExportBatchServiceRequest>(request),
    projectId,
    only,
    country: request.headers.get("cf-ipcountry") ?? undefined,
    userAgent: request.headers.get("user-agent") ?? undefined,
    includeUsers: authenticated,
  });
  const backend = createBackend(config);

  // Await all writes so data is queryable when the SDK reports "export
  // succeeded." Using waitUntil() here would return 200 before data reaches
  // Tinybird/ClickHouse, causing noticeable lag (especially for traces which
  // trigger 2 materialized views on INSERT). Parallel sends keep total
  // latency = max(individual writes), not sum.
  await Promise.all(writes.map((write) => backend.send(write.table, write.signal, write.ndjson)));

  return {};
}

export function createCollectorApp({ db, anonymousRateLimiter }: { db: D1Database; anonymousRateLimiter?: IngestRateLimiter }) {
  const tracer = trace.getTracer("strada-otel-collector");

  return new Spiceflow({ tracer })
    .use(
      cors({
        origin: "*",
        allowMethods: ["POST"],
        allowHeaders: ["content-type", "authorization"],
        maxAge: 86400,
      }),
    )
    .post("/v1/traces", ({ request }) => ingest({ db, request, anonymousRateLimiter, only: "resourceSpans" }))
    .post("/v1/logs", ({ request }) => ingest({ db, request, anonymousRateLimiter, only: "resourceLogs" }))
    .post("/v1/metrics", ({ request }) => ingest({ db, request, anonymousRateLimiter, only: "resourceMetrics" }))
    // Strada SDK route: traces, logs, and metrics of one flush in one request,
    // because Cloudflare bills this Worker per inbound request.
    .post("/v1/batch", ({ request }) => ingest({ db, request, anonymousRateLimiter }));
}
