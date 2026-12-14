// Typed API client for the Strada website. Uses spiceflow's typed fetch client
// with the website App type imported from source for compile-time route validation.
//
// The App type is imported from "strada-website/src/app.tsx" (source, not dist).
// This avoids build-order dependencies: the website doesn't need to be built for
// the CLI to typecheck. Ambient stubs in website-stubs.d.ts cover modules that
// don't resolve under the CLI's nodenext resolution (echarts, etc).
//
// Prefer getApiClient() which reads auth from config automatically.
// Use createApiClient() only when you have explicit credentials (e.g. database create).
//
// The safeFetch client accepts `body` as a plain object (auto-serialized to JSON)
// and is fully type-safe on path params, query, body, and response. No need for
// JSON.stringify() or Content-Type headers. Auth header is set globally on the client.

import { createSpiceflowFetch } from "spiceflow/client";
import { isLocalProjectId } from "@strada.sh/ingest";
import type { App } from "strada-website/src/app.tsx";
import { requireAuth, type AuthCtx } from "./config.ts";
import { getLocalApiClient } from "./local.ts";
import { inProcessMcp } from "./mcp-request.ts";

export function createApiClient(opts: {
  baseUrl: string
  sessionToken?: string
  fetch?: typeof fetch
}) {
  const headers: Record<string, string> = {}
  if (opts.sessionToken) headers.Authorization = `Bearer ${opts.sessionToken}`
  const safeFetch = createSpiceflowFetch<App>(opts.baseUrl, {
    headers,
    fetch: opts.fetch,
  });
  return { safeFetch };
}

/** Create an API client from the stored auth config. Throws if not logged in. */
export function getApiClient(ctx?: AuthCtx) {
  const mcp = inProcessMcp.getStore();
  if (mcp) return createApiClient({ baseUrl: mcp.baseUrl, fetch: mcp.fetch });
  const auth = requireAuth(ctx);
  return createApiClient({ baseUrl: auth.baseUrl, sessionToken: auth.sessionToken });
}

// ── Query execution ───────────────────────────────────────────────

export interface QueryResult {
  data?: Array<Record<string, unknown>>;
  meta?: Array<{ name: string; type?: string }>;
  rows?: number;
  statistics?: { elapsed: number; rows_read?: number; bytes_read?: number };
  raw?: string;
}

/** Run a SQL query against a project: strada.sh for cloud projects, the `strada dev` server for `local-*` ones. */
export async function queryProject(projectId: string, sql: string): Promise<QueryResult> {
  if (isLocalProjectId(projectId)) {
    const { safeFetch } = await getLocalApiClient();
    const res = await safeFetch("/api/v0/projects/:projectId/query", {
      method: "POST",
      params: { projectId },
      body: { sql },
    });
    if (res instanceof Error) throw res;
    return res;
  }
  const { safeFetch } = getApiClient();
  const res = await safeFetch("/api/v0/projects/:projectId/query", {
    method: "POST",
    params: { projectId },
    body: { sql },
  });
  if (res instanceof Error) throw res;
  return res as QueryResult;
}

export type IssueStatus = "open" | "resolved" | "muted" | "ignored";

/** Set the triage status of an issue on strada.sh or on the local server. */
export async function setIssueStatus({
  projectId,
  fingerprintHash,
  status,
}: {
  projectId: string;
  fingerprintHash: string;
  status: IssueStatus;
}): Promise<void> {
  const res = isLocalProjectId(projectId)
    ? await (await getLocalApiClient()).safeFetch("/api/v0/projects/:projectId/issues/:fingerprintHash/status", {
      method: "PUT",
      params: { projectId, fingerprintHash },
      body: { status },
    })
    : await getApiClient().safeFetch("/api/v0/projects/:projectId/issues/:fingerprintHash/status", {
      method: "PUT",
      params: { projectId, fingerprintHash },
      body: { status },
    });
  if (res instanceof Error) throw res;
}
