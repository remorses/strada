// The local Strada server run by `strada dev`. Same shape as the Cloudflare
// collector (otel-collector/src/app.ts) plus the strada.sh query routes the CLI
// needs, backed by chDB instead of Tinybird:
//
//   POST /:projectId/v1/{traces,logs,metrics,batch}   OTLP JSON, open with CORS like the collector
//   POST /api/v0/projects/:projectId/query            same contract as strada.sh
//   PUT  /api/v0/projects/:projectId/issues/:fp/status
//   GET|POST|DELETE /api/v0/local/projects
//
// Storage: one chDB data dir, one ClickHouse database per local project
// (`local-my-app`), each with the tables of clickhouse.sql. A chDB session per
// project runs `USE <project>` once, so user SQL like `FROM otel_traces` is
// scoped to the project without any rewriting, like the Tinybird JWT filter.

import { Spiceflow, json } from "spiceflow";
import { cors } from "spiceflow/cors";
import { z } from "zod";
import {
  buildTableWrites,
  detectFormat,
  isValidLocalProjectId,
  readOtlpJson,
  remapNdjson,
  splitSqlStatements,
  stripSemicolons,
  TABLES,
  type ExportBatchServiceRequest,
} from "@strada.sh/ingest";
import type { ChdbModule, ChdbSession } from "./local.ts";

/** Rows become queryable at most this long after the exporter gets its 200. */
const BATCH_DELAY_MS = 100;

const ISSUE_STATUSES = ["open", "resolved", "muted", "ignored"] as const;

export type LocalStore = ReturnType<typeof createLocalStore>;

export function createLocalStore({
  chdb,
  dataDir,
  schemaSql,
  log,
}: {
  chdb: ChdbModule;
  dataDir: string;
  schemaSql: string;
  log: (message: string) => void;
}) {
  const admin = new chdb.Session(dataDir);
  const statements = splitSqlStatements(schemaSql);
  // Long-lived session per project for inserts only. User SQL never runs on it: a
  // `USE other_db` there would send later inserts to another project.
  const writers = new Map<string, ChdbSession>();
  // One write at a time per project (and drop waits for queued writes).
  const queues = new Map<string, Promise<unknown>>();

  function serialize<T>(projectId: string, run: () => Promise<T>): Promise<T> {
    const previous = queues.get(projectId) ?? Promise.resolve();
    const next = previous.then(run, run);
    queues.set(projectId, next.catch(() => undefined));
    return next;
  }

  function listProjects(): string[] {
    return admin
      .query("SELECT name FROM system.databases WHERE startsWith(name, 'local-') ORDER BY name", "TSV")
      .split("\n")
      .filter(Boolean);
  }

  function hasProject(projectId: string): boolean {
    return listProjects().includes(projectId);
  }

  function projectSession(projectId: string): ChdbSession {
    const session = new chdb.Session(dataDir);
    session.query(`USE \`${projectId}\``);
    // Tinybird returns UTC; chDB defaults to the machine time zone.
    session.query("SET session_timezone = 'UTC'");
    return session;
  }

  /** The project's writer session. Creates the database and tables on first use. */
  function openProject(projectId: string): ChdbSession {
    const existing = writers.get(projectId);
    if (existing) return existing;
    const isNew = !hasProject(projectId);
    admin.query(`CREATE DATABASE IF NOT EXISTS \`${projectId}\``);
    const session = projectSession(projectId);
    // CREATE ... IF NOT EXISTS: also adds tables that a newer CLI version introduced.
    for (const statement of statements) session.query(statement);
    // Raw telemetry is kept: no TTL, like strada.sh projects without custom retention.
    if (isNew) log(`created local project ${projectId}`);
    writers.set(projectId, session);
    return session;
  }

  function dropProject(projectId: string): Promise<void> {
    return serialize(projectId, async () => {
      writers.get(projectId)?.close();
      writers.delete(projectId);
      admin.query(`DROP DATABASE IF EXISTS \`${projectId}\``);
      log(`deleted local project ${projectId}`);
    });
  }

  /** Insert now. Used for issue state, which the caller reads right after. */
  function insert({ projectId, table, ndjson }: { projectId: string; table: string; ndjson: string }) {
    return serialize(projectId, () => openProject(projectId).insert({ table, values: ndjson, format: "JSONEachRow" }));
  }

  // Telemetry is buffered and inserted per table every BATCH_DELAY_MS. One insert into
  // otel_traces costs about 10 ms (two materialized views), so a CLI whose 168 child
  // processes each export at exit waited on 168 serialized inserts (`stone check --profile`).
  const pending = new Map<string, Map<string, string[]>>();
  let flushTimer: ReturnType<typeof setTimeout> | undefined;

  function enqueue({ projectId, table, ndjson }: { projectId: string; table: string; ndjson: string }): void {
    openProject(projectId);
    const tables = pending.get(projectId) ?? new Map<string, string[]>();
    pending.set(projectId, tables);
    tables.set(table, [...(tables.get(table) ?? []), ndjson]);
    flushTimer ??= setTimeout(() => void flushPending(), BATCH_DELAY_MS);
  }

  async function flushPending(): Promise<void> {
    flushTimer = undefined;
    const batches = [...pending].flatMap(([projectId, tables]) =>
      [...tables].map(([table, chunks]) => ({ projectId, table, ndjson: chunks.join("") })),
    );
    pending.clear();
    const results = await Promise.allSettled(batches.map((batch) => insert(batch)));
    results.forEach((result, i) => {
      const batch = batches[i]!;
      if (result.status === "rejected") log(`insert failed ${batch.projectId}.${batch.table}: ${String(result.reason)}`);
    });
  }

  /** Any SQL, on its own short-lived session, so it cannot change the writer's state. */
  async function query({ projectId, sql, format }: { projectId: string; sql: string; format: string }): Promise<string> {
    const session = projectSession(projectId);
    try {
      return (await session.queryAsync(sql, { format })).text();
    } finally {
      session.close();
    }
  }

  function close(): void {
    for (const session of writers.values()) session.close();
    admin.close();
  }

  return { listProjects, hasProject, openProject, dropProject, insert, enqueue, query, close };
}

function requireLocalToken(request: Request, token: string): void {
  // Any website can POST to 127.0.0.1, and ClickHouse SQL can read local
  // files with file(). Browsers always send Origin, CLI requests never do.
  if (request.headers.get("origin")) {
    throw json({ message: "The local query API does not accept browser requests." }, { status: 403 });
  }
  if (request.headers.get("authorization") !== `Bearer ${token}`) {
    throw json(
      { message: "Missing or wrong local server token. Use the strada CLI, for example `strada query -p local-my-app \"SELECT 1\"`." },
      { status: 401 },
    );
  }
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Browser apps on a local dev server may send telemetry, other web pages may not:
 * ingest reads JSON with any content type (no CORS preflight) and creates projects.
 */
function requireLoopbackOrigin(request: Request): void {
  const origin = request.headers.get("origin");
  if (!origin) return;
  const hostname = URL.canParse(origin) ? new URL(origin).hostname : "";
  if (LOOPBACK_HOSTS.has(hostname)) return;
  throw json({ message: "The local server only accepts browser telemetry from localhost pages." }, { status: 403 });
}

function requireValidProjectId(projectId: string): void {
  if (isValidLocalProjectId(projectId)) return;
  throw json(
    {
      message: `"${projectId}" is not a local project id. Local ids look like local-my-app. Send to http://127.0.0.1:7872/local-my-app or create one with \`strada projects create my-app --local\`.`,
    },
    { status: 404 },
  );
}

function requireExistingProject(store: LocalStore, projectId: string): void {
  requireValidProjectId(projectId);
  if (store.hasProject(projectId)) return;
  throw json(
    {
      message: `Local project ${projectId} does not exist yet. It is created when telemetry first arrives, or run \`strada projects create ${projectId} --local\`.`,
    },
    { status: 404 },
  );
}

export function createLocalServerApp({
  store,
  token,
  version,
  log,
}: {
  store: LocalStore;
  token: string;
  version: string;
  log: (message: string) => void;
}) {
  async function ingest({
    request,
    projectId,
    only,
  }: {
    request: Request;
    projectId: string;
    only?: keyof ExportBatchServiceRequest;
  }): Promise<Record<string, never>> {
    requireValidProjectId(projectId);
    requireLoopbackOrigin(request);
    const writes = buildTableWrites({
      payload: await readOtlpJson<ExportBatchServiceRequest>(request),
      projectId,
      only,
      userAgent: request.headers.get("user-agent") ?? undefined,
      // Local senders are trusted: there is no anonymous browser traffic to rate limit.
      includeUsers: true,
    });
    for (const write of writes) store.enqueue({ projectId, table: write.table, ndjson: remapNdjson(write.ndjson, write.signal) });
    log(`ingest ${projectId} ${writes.map((write) => `${write.table}:${write.ndjson.split("\n").length - 1}`).join(" ")}`);
    return {};
  }

  return new Spiceflow()
    .use(
      cors({
        origin: "*",
        allowMethods: ["GET", "POST", "PUT", "DELETE"],
        allowHeaders: ["content-type", "authorization"],
        maxAge: 86400,
      }),
    )
    .get("/api/v0/health", () => ({ name: "strada-local" as const, pid: process.pid, version }))
    .post("/:projectId/v1/traces", ({ request, params }) => ingest({ request, projectId: params.projectId, only: "resourceSpans" }))
    .post("/:projectId/v1/logs", ({ request, params }) => ingest({ request, projectId: params.projectId, only: "resourceLogs" }))
    .post("/:projectId/v1/metrics", ({ request, params }) => ingest({ request, projectId: params.projectId, only: "resourceMetrics" }))
    .post("/:projectId/v1/batch", ({ request, params }) => ingest({ request, projectId: params.projectId }))
    .route({
      method: "GET",
      path: "/api/v0/local/projects",
      handler({ request }) {
        requireLocalToken(request, token);
        return { projects: store.listProjects().map((id) => ({ id })) };
      },
    })
    .route({
      method: "POST",
      path: "/api/v0/local/projects",
      request: z.object({ id: z.string() }),
      async handler({ request }) {
        requireLocalToken(request, token);
        const { id } = await request.json();
        requireValidProjectId(id);
        const created = !store.hasProject(id);
        store.openProject(id);
        return { id, created };
      },
    })
    .route({
      method: "DELETE",
      path: "/api/v0/local/projects/:projectId",
      async handler({ request, params }) {
        requireLocalToken(request, token);
        requireExistingProject(store, params.projectId);
        await store.dropProject(params.projectId);
        return { ok: true as const };
      },
    })
    .route({
      method: "POST",
      path: "/api/v0/projects/:projectId/query",
      request: z.object({ sql: z.string().min(1) }),
      async handler({ request, params }) {
        requireLocalToken(request, token);
        requireExistingProject(store, params.projectId);
        const { sql } = await request.json();
        const normalized = stripSemicolons(sql);
        const format = detectFormat(normalized);
        try {
          const text = await store.query({ projectId: params.projectId, sql: normalized, format: format ?? "JSON" });
          if (format) return { raw: text, contentType: "text/plain" };
          // Statements without a result set (CREATE, INSERT, several statements) print nothing.
          if (!text.trim()) return { data: [], meta: [], rows: 0, statistics: { elapsed: 0, rows_read: 0, bytes_read: 0 } };
          return JSON.parse(text) as {
            data: Array<Record<string, unknown>>;
            meta: Array<{ name: string; type: string }>;
            rows: number;
            statistics: { elapsed: number; rows_read: number; bytes_read: number };
          };
        } catch (error) {
          throw json({ message: error instanceof Error ? error.message : String(error) }, { status: 400 });
        }
      },
    })
    .route({
      method: "PUT",
      path: "/api/v0/projects/:projectId/issues/:fingerprintHash/status",
      request: z.object({ status: z.enum(ISSUE_STATUSES) }),
      async handler({ request, params }) {
        requireLocalToken(request, token);
        requireExistingProject(store, params.projectId);
        const { status } = await request.json();
        const fingerprint = params.fingerprintHash.replace(/[^a-f0-9]/gi, "");
        // Read before write keeps the assignee, like the strada.sh route.
        const current = await store.query({
          projectId: params.projectId,
          sql: `SELECT argMax(AssigneeMemberId, Version) AS AssigneeMemberId FROM ${TABLES.issueState} WHERE FingerprintHash = '${fingerprint}' GROUP BY FingerprintHash LIMIT 1`,
          format: "JSONEachRow",
        });
        const assignee = current ? (JSON.parse(current) as { AssigneeMemberId?: string }).AssigneeMemberId ?? "" : "";
        const now = Date.now();
        // DateTime64 columns take ISO strings; a number would be read as seconds.
        const nowIso = new Date(now).toISOString();
        const row = {
          ProjectId: params.projectId,
          FingerprintHash: fingerprint,
          Status: status,
          AssigneeMemberId: assignee,
          ResolvedAt: status === "resolved" ? nowIso : null,
          ResolvedByMemberId: "",
          LastAlertedAt: null,
          ResolvedInDeploymentIds: "",
          Version: now,
          UpdatedAt: nowIso,
        };
        await store.insert({ projectId: params.projectId, table: TABLES.issueState, ndjson: `${JSON.stringify(row)}\n` });
        return { ok: true as const, status };
      },
    })
    .onError(({ error, path }) => {
      log(`error ${path}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    });
}

export type LocalApp = ReturnType<typeof createLocalServerApp>;
