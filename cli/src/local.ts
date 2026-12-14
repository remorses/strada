// Local mode plumbing: chDB download, the local server state file, and the
// typed client the CLI uses for `local-*` projects.
//
//   strada query -p local-app ──► getLocalApiClient() ──► http://127.0.0.1:7872 (strada dev daemon)
//                                       │ not running?                     │
//                                       └──► spawn `strada dev` ──────────►├── chDB session per project
//                                                                          └── ~/.strada/local/chdb
//
// chDB (ClickHouse as a library) is not an npm dependency of the CLI: its
// native library is 119 to 187 MB, so `installChdb()` downloads the pinned
// version from the npm registry on first use, checks sha512, and caches it.

import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSpiceflowFetch } from "spiceflow/client";
import { LOCAL_SERVER_ORIGIN, LOCAL_SERVER_PORT } from "@strada.sh/ingest";
import type { LocalApp } from "./local-server.ts";
import { inProcessMcp } from "./mcp-request.ts";

export { LOCAL_SERVER_ORIGIN, LOCAL_SERVER_PORT };

// ── Paths ─────────────────────────────────────────────────────────

/** Data, server state and logs. STRADA_LOCAL_DIR overrides it (tests, a second instance). */
export function localDir(): string {
  return process.env.STRADA_LOCAL_DIR || path.join(os.homedir(), ".strada", "local");
}

export const localPaths = {
  data: () => path.join(localDir(), "chdb"),
  state: () => path.join(localDir(), "server.json"),
  log: () => path.join(localDir(), "server.log"),
};

// ── chDB just in time ─────────────────────────────────────────────

const CHDB_VERSION = "3.6.0";

const CHDB_PLATFORM_PACKAGES: Record<string, string> = {
  "darwin-arm64": "@chdb/lib-darwin-arm64",
  "darwin-x64": "@chdb/lib-darwin-x64",
  "linux-x64": "@chdb/lib-linux-x64-gnu",
  "linux-arm64": "@chdb/lib-linux-arm64-gnu",
};

const NPM_REGISTRY = "https://registry.npmjs.org";

/** The subset of the chdb npm API the local server uses. */
export interface ChdbResult {
  text(): string;
}

export interface ChdbSession {
  query(sql: string, format?: string): string;
  queryAsync(sql: string, options?: { format?: string }): Promise<ChdbResult>;
  insert(params: { table: string; values: string; format: "JSONEachRow" }): Promise<unknown>;
  close(): void;
}

export interface ChdbModule {
  Session: new (dataPath: string) => ChdbSession;
}

function chdbDir(): string {
  const cacheRoot = process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache");
  return path.join(cacheRoot, "strada", "chdb", CHDB_VERSION);
}

export function isChdbInstalled(): boolean {
  return fs.existsSync(path.join(chdbDir(), "ready"));
}

export function chdbPlatformPackage(): string | undefined {
  return CHDB_PLATFORM_PACKAGES[`${process.platform}-${process.arch}`];
}

async function downloadNpmPackage({
  name,
  version,
  into,
  onProgress,
}: {
  name: string;
  version: string;
  into: string;
  onProgress: (message: string) => void;
}): Promise<{ optionalDependencies?: Record<string, string> }> {
  const metaRes = await fetch(`${NPM_REGISTRY}/${name}/${version}`);
  if (!metaRes.ok) throw new Error(`npm registry returned ${metaRes.status} for ${name}@${version}`);
  const meta: {
    dist: { tarball: string; integrity: string };
    optionalDependencies?: Record<string, string>;
  } = await metaRes.json();

  const res = await fetch(meta.dist.tarball);
  if (!res.ok || !res.body) throw new Error(`download failed for ${name}@${version}: ${res.status}`);
  const total = Number(res.headers.get("content-length")) || 0;
  const [algorithm, expected] = meta.dist.integrity.split("-") as [string, string];
  const hash = createHash(algorithm);
  const tarball = path.join(path.dirname(into), `${name.replace("/", "-")}.tgz`);
  fs.mkdirSync(path.dirname(tarball), { recursive: true });
  const file = fs.createWriteStream(tarball);
  let received = 0;
  let lastReport = 0;
  const reader = res.body.getReader();
  while (true) {
    const { done, value: chunk } = await reader.read();
    if (done) break;
    hash.update(chunk);
    file.write(chunk);
    received += chunk.length;
    if (total > 1e6 && received - lastReport > 2e6) {
      lastReport = received;
      onProgress(`Downloading ${name} ${(received / 1e6).toFixed(0)}/${(total / 1e6).toFixed(0)} MB`);
    }
  }
  await new Promise<void>((resolve, reject) => file.end((error?: Error | null) => (error ? reject(error) : resolve())));
  if (hash.digest("base64") !== expected) throw new Error(`integrity check failed for ${name}@${version}`);

  fs.mkdirSync(into, { recursive: true });
  await new Promise<void>((resolve, reject) =>
    execFile("tar", ["-xzf", tarball, "-C", into, "--strip-components=1"], (error) => (error ? reject(error) : resolve())),
  );
  fs.rmSync(tarball, { force: true });
  return meta;
}

/**
 * Download chDB into the cache. Two CLIs racing are safe: each extracts into
 * its own temp dir and renames it into place.
 */
export async function installChdb({ onProgress }: { onProgress: (message: string) => void }): Promise<void> {
  const libPackage = chdbPlatformPackage();
  if (!libPackage) {
    throw new Error(
      `Local mode needs chDB, which has no build for ${process.platform}-${process.arch}. Supported: macOS and Linux (glibc), x64 and arm64. On Windows use WSL2.`,
    );
  }
  const dir = chdbDir();
  const tmp = `${dir}.tmp-${process.pid}`;
  fs.rmSync(tmp, { recursive: true, force: true });
  const meta = await downloadNpmPackage({ name: "chdb", version: CHDB_VERSION, into: path.join(tmp, "node_modules", "chdb"), onProgress });
  const libVersion = meta.optionalDependencies?.[libPackage];
  if (!libVersion) throw new Error(`chdb@${CHDB_VERSION} does not list ${libPackage}`);
  await downloadNpmPackage({ name: libPackage, version: libVersion, into: path.join(tmp, "node_modules", libPackage), onProgress });
  fs.writeFileSync(path.join(tmp, "ready"), `${CHDB_VERSION}\n`);
  if (isChdbInstalled()) {
    fs.rmSync(tmp, { recursive: true, force: true });
    return;
  }
  fs.rmSync(dir, { recursive: true, force: true });
  fs.renameSync(tmp, dir);
  // Older versions are dead weight (hundreds of MB each). `.tmp-*` may be another CLI installing.
  for (const entry of fs.readdirSync(path.dirname(dir))) {
    if (entry !== CHDB_VERSION && !entry.includes(".tmp-")) {
      fs.rmSync(path.join(path.dirname(dir), entry), { recursive: true, force: true });
    }
  }
}

/** Load the cached chdb module. The chdb loader finds `@chdb/lib-*` in the sibling node_modules. */
export async function loadChdb(): Promise<ChdbModule> {
  // Lazy: strada.sh remote MCP bundles this file into a Cloudflare Worker.
  const { createRequire } = await import("node:module");
  return createRequire(path.join(chdbDir(), "index.js"))("chdb") as ChdbModule;
}

// ── Server state ──────────────────────────────────────────────────

export interface LocalServerState {
  pid: number;
  port: number;
  /** Bearer token for the query API. Browsers can POST to loopback, so queries need a secret only local processes can read. */
  token: string;
  version: string;
  startedAt: string;
}

export function readLocalServerState(): LocalServerState | undefined {
  try {
    return JSON.parse(fs.readFileSync(localPaths.state(), "utf-8")) as LocalServerState;
  } catch {
    return undefined;
  }
}

export function writeLocalServerState(state: LocalServerState): void {
  fs.mkdirSync(localDir(), { recursive: true });
  fs.writeFileSync(localPaths.state(), JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
}

export function createLocalToken(): string {
  return randomBytes(24).toString("hex");
}

const HEALTH_TIMEOUT_MS = 1000;

/** Health of the server on the fixed port. `foreign` means another program holds the port. */
export async function checkLocalServer(): Promise<
  | { status: "running"; pid: number; version: string }
  | { status: "stopped" }
  | { status: "foreign" }
> {
  const res = await fetch(`${LOCAL_SERVER_ORIGIN}/api/v0/health`, {
    signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
  }).catch(() => undefined);
  if (!res) return { status: "stopped" };
  const body = (await res.json().catch(() => undefined)) as { name?: string; pid?: number; version?: string } | undefined;
  if (body?.name !== "strada-local" || !body.pid) return { status: "foreign" };
  return { status: "running", pid: body.pid, version: body.version ?? "" };
}

export function readLogTail(lines: number): string {
  try {
    return fs.readFileSync(localPaths.log(), "utf-8").trimEnd().split("\n").slice(-lines).join("\n");
  } catch {
    return "";
  }
}

/**
 * Make sure `strada dev` is running. Starts it by spawning the same CLI with
 * `dev`, which downloads chDB if needed and forks the daemon. Child output goes
 * to stderr so stdout stays clean for `strada query ... FORMAT CSV > file`.
 * Callers in one process share one start (`logs -p a -p b` queries in parallel).
 */
let starting: Promise<LocalServerState> | undefined;

export function ensureLocalServer(): Promise<LocalServerState> {
  starting ??= startLocalServer().finally(() => {
    starting = undefined;
  });
  return starting;
}

async function startLocalServer(): Promise<LocalServerState> {
  let health = await checkLocalServer();
  if (health.status === "stopped") {
    process.stderr.write("Starting the local Strada server (strada dev)...\n");
    const entry = process.argv[1];
    if (!entry) throw new Error("Cannot find the strada CLI entry to start `strada dev`. Run `strada dev` yourself.");
    const child = spawn(process.execPath, [entry, "dev"], { stdio: ["ignore", process.stderr, process.stderr] });
    const code = await new Promise<number | null>((resolve) => child.once("exit", resolve));
    if (code !== 0) throw new Error("Could not start the local server. Run `strada dev` to see why.");
    health = await checkLocalServer();
  }
  if (health.status === "foreign") {
    throw new Error(`Port ${LOCAL_SERVER_PORT} is used by another program. Find it with \`lsof -i :${LOCAL_SERVER_PORT}\`, stop it, then run \`strada dev\`.`);
  }
  const state = readLocalServerState();
  if (health.status !== "running" || !state || state.pid !== health.pid) {
    throw new Error("The local server is not responding as expected. Restart it with `strada dev --force`.");
  }
  return state;
}

// ── Start lock ────────────────────────────────────────────────────
// Two `strada dev` at once would both fork a daemon; the second cannot open the
// chDB data dir. The first takes this lock, the others wait for its server.

// Long enough for the first chDB download on a slow connection.
export const START_LOCK_STALE_MS = 10 * 60_000;

/** True when this process may start the server; false when another one is starting it. */
export function acquireStartLock(): boolean {
  const file = path.join(localDir(), "start.lock");
  fs.mkdirSync(localDir(), { recursive: true });
  try {
    fs.writeFileSync(file, String(process.pid), { flag: "wx" });
    return true;
  } catch {
    const age = Date.now() - (fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0);
    // Ctrl+C skips `finally`, so a lock whose process is gone is stale right away.
    if (age < START_LOCK_STALE_MS && isProcessAlive(Number(fs.readFileSync(file, "utf-8")))) return false;
    fs.rmSync(file, { force: true });
    return acquireStartLock();
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to another user.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function releaseStartLock(): void {
  fs.rmSync(path.join(localDir(), "start.lock"), { force: true });
}

/** Typed client for the local server, same paths as the strada.sh API where they overlap. */
export async function getLocalApiClient() {
  if (inProcessMcp.getStore()) {
    throw new Error("Local projects (local-*) live on your machine. Use the local `strada mcp` (stdio), not the strada.sh MCP server.");
  }
  const state = await ensureLocalServer();
  const safeFetch = createSpiceflowFetch<LocalApp>(LOCAL_SERVER_ORIGIN, {
    headers: { Authorization: `Bearer ${state.token}` },
  });
  return { safeFetch };
}
