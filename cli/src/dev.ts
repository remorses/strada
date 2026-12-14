// `strada dev`: one background server for all local projects on this machine.
//
// The command forks itself into a goke daemon (ctx.daemon), so it returns at
// once and keeps running after the terminal closes. Running it again prints
// the running server; `--force` replaces it.

import fs from "node:fs";
import { fileURLToPath } from "node:url";
import * as clack from "@clack/prompts";
import { goke, UserError } from "goke";
import dedent from "string-dedent";
import { z } from "zod";
import { isLocalProjectId, localIngestEndpoint } from "@strada.sh/ingest";
import packageJson from "../package.json" with { type: "json" };
import { bold, cyan, dim, green, yellow } from "./colors.ts";
import { getResolvedConfig } from "./config.ts";
import {
  LOCAL_SERVER_ORIGIN,
  LOCAL_SERVER_PORT,
  START_LOCK_STALE_MS,
  acquireStartLock,
  checkLocalServer,
  createLocalToken,
  installChdb,
  isChdbInstalled,
  loadChdb,
  localDir,
  localPaths,
  readLocalServerState,
  readLogTail,
  releaseStartLock,
  writeLocalServerState,
} from "./local.ts";
import { createLocalServerApp, createLocalStore } from "./local-server.ts";

export const devCli = goke();

// TODO: goke daemons always auto-exit after timeoutMs. Pass "no timeout" once goke supports it.
// Node timers overflow above 2^31-1 ms (about 24.8 days); the next CLI command restarts the server.
const DAEMON_MAX_TIMEOUT_MS = 2 ** 31 - 1;
const STARTUP_TIMEOUT_MS = 60_000;
const STOP_WAIT_MS = 5_000;
const LOG_MAX_BYTES = 10 * 1024 * 1024;

function createFileLogger(): (message: string) => void {
  fs.mkdirSync(localDir(), { recursive: true });
  const file = localPaths.log();
  return (message) => {
    // Keep the log small: start over when it grows past LOG_MAX_BYTES.
    if ((fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) > LOG_MAX_BYTES) fs.rmSync(file, { force: true });
    fs.appendFileSync(file, `${new Date().toISOString()} ${message}\n`);
  };
}

async function waitUntilStopped(): Promise<boolean> {
  const deadline = Date.now() + STOP_WAIT_MS;
  while (Date.now() < deadline) {
    if ((await checkLocalServer()).status !== "running") return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

/** Pid of the server once it answers, or undefined after `timeoutMs`. */
async function waitUntilRunning(timeoutMs: number): Promise<number | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const health = await checkLocalServer();
    if (health.status === "running") return health.pid;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return undefined;
}

/** Stop the server, also when it was started outside goke's PID file (older CLI, crashed PID file). */
async function stopLocalServer(stopDaemon: () => Promise<void>): Promise<boolean> {
  await stopDaemon();
  const health = await checkLocalServer();
  if (health.status !== "running") return true;
  try {
    process.kill(health.pid, "SIGTERM");
  } catch (error) {
    throw new UserError(`Could not stop the local server (pid ${health.pid}): ${(error as Error).message}`);
  }
  return waitUntilStopped();
}

function printServerInfo({ output, cwd, pid, alreadyRunning }: { output: { log: (message: string) => void }; cwd: string; pid: number; alreadyRunning: boolean }) {
  const scoped = getResolvedConfig(cwd);
  const projectId = isLocalProjectId(scoped.projectId) ? scoped.projectId! : undefined;
  const status = alreadyRunning ? "is already running" : "is running";
  output.log(`${green("✔")} Strada local server ${status} at ${cyan(LOCAL_SERVER_ORIGIN)} ${dim(`(pid ${pid})`)}`);
  output.log(dim("  Telemetry stays on this machine, in an embedded ClickHouse. Restart with `strada dev --force`."));
  output.log("");
  if (!projectId) {
    output.log(`  No local project for this folder. Create one:`);
    output.log(`    ${cyan("strada projects create my-app --local")}`);
    return;
  }
  output.log(`  Project for this folder: ${bold(projectId)}`);
  output.log("");
  output.log(`  ${bold("JS SDK")}    initStrada({ projectId: '${projectId}', service: 'my-app' })`);
  output.log(`  ${bold("OTLP")}      OTEL_EXPORTER_OTLP_ENDPOINT=${localIngestEndpoint(projectId)}`);
  output.log(`            OTEL_EXPORTER_OTLP_PROTOCOL=http/json`);
  output.log(`  ${bold("Query")}     strada query "SELECT SpanName, count() AS c FROM otel_traces GROUP BY 1 ORDER BY c DESC LIMIT 10"`);
  output.log(`            strada issues list   strada logs   strada traces list`);
}

devCli
  .command(
    "dev",
    dedent`
      Start the local Strada server: telemetry from your apps stays on this machine.

      One background server on \`${LOCAL_SERVER_ORIGIN}\` serves every local
      project. Local project ids start with \`local-\` (for example
      \`local-my-app\`). Apps send OTLP JSON to \`${LOCAL_SERVER_ORIGIN}/<project-id>\`;
      rows land in an embedded ClickHouse (chDB) with the same tables as
      strada.sh, so \`strada query\`, \`strada issues list\`, \`strada logs\` and
      \`strada traces list\` work the same with \`-p local-my-app\`.

      Starts a background daemon automatically and returns immediately. No
      tmux or process manager needed. If the server is already running, prints
      it and exits. Pass \`--force\` to replace it, for example after a CLI upgrade
      or when it misbehaves. The first run downloads chDB (about 120 MB, once).

      Create a project with \`strada projects create my-app --local\`. Stop the
      server with \`strada dev stop\`; read its log with \`strada dev logs\`.
    `,
  )
  .option("--force", "Restart the server even if one is already running")
  .example("strada dev")
  .example("strada dev --force")
  .action(async (options, ctx) => {
    if (ctx.daemon.isDaemon) {
      // ── DAEMON ─────────────────────────────────────────────────
      const log = createFileLogger();
      try {
        const schemaSql = fs.readFileSync(fileURLToPath(import.meta.resolve("@strada.sh/ingest/clickhouse.sql")), "utf-8");
        const store = createLocalStore({ chdb: await loadChdb(), dataDir: localPaths.data(), schemaSql, log });
        const token = createLocalToken();
        const app = createLocalServerApp({ store, token, version: packageJson.version, log });
        await app.listen(LOCAL_SERVER_PORT, "127.0.0.1");
        writeLocalServerState({
          pid: process.pid,
          port: LOCAL_SERVER_PORT,
          token,
          version: packageJson.version,
          startedAt: new Date().toISOString(),
        });
        process.on("exit", () => {
          if (readLocalServerState()?.pid === process.pid) fs.rmSync(localPaths.state(), { force: true });
        });
        log(`listening on ${LOCAL_SERVER_ORIGIN} pid=${process.pid} version=${packageJson.version}`);
      } catch (error) {
        log(`startup failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
        ctx.process.exit(1);
        return;
      }
      ctx.daemon.ready();
      return;
    }

    // ── CLIENT ───────────────────────────────────────────────────
    const health = await checkLocalServer();
    if (health.status === "running" && !options.force) {
      if (health.version !== packageJson.version) {
        ctx.console.log(yellow(`The running server is version ${health.version}, this CLI is ${packageJson.version}. Run \`strada dev --force\` to restart it.`));
      }
      printServerInfo({ output: ctx.console, cwd: ctx.process.cwd, pid: health.pid, alreadyRunning: true });
      return;
    }
    if (health.status === "foreign") {
      throw new UserError(`Port ${LOCAL_SERVER_PORT} is used by another program. Find it with \`lsof -i :${LOCAL_SERVER_PORT}\` and stop it.`);
    }
    if (!acquireStartLock()) {
      ctx.console.error("Another `strada dev` is starting the local server. Waiting for it...");
      const pid = await waitUntilRunning(START_LOCK_STALE_MS);
      if (!pid) throw new UserError("The local server did not come up. Run `strada dev logs`, then `strada dev --force`.");
      printServerInfo({ output: ctx.console, cwd: ctx.process.cwd, pid, alreadyRunning: true });
      return;
    }
    try {
      // Another `strada dev` may have finished between the health check and the lock.
      const current = await checkLocalServer();
      if (current.status === "running" && !options.force) {
        printServerInfo({ output: ctx.console, cwd: ctx.process.cwd, pid: current.pid, alreadyRunning: true });
        return;
      }
      if (current.status === "running" && !(await stopLocalServer(() => ctx.daemon.stop()))) {
        throw new UserError(`The old local server (pid ${current.pid}) did not stop. Kill it with \`kill ${current.pid}\` and run \`strada dev\` again.`);
      }
      if (!isChdbInstalled()) {
        const title = "Downloading chDB, the embedded ClickHouse (once, about 120 MB)";
        // Agents and pipes get plain lines instead of spinner frames.
        const spinner = process.stderr.isTTY ? clack.spinner({ output: process.stderr }) : undefined;
        if (spinner) spinner.start(title);
        else ctx.console.error(`${title}...`);
        try {
          await installChdb({ onProgress: (message) => spinner?.message(message) });
        } catch (error) {
          spinner?.stop("chDB download failed");
          throw new UserError(error instanceof Error ? error.message : String(error));
        }
        if (spinner) spinner.stop("chDB downloaded");
        else ctx.console.error("chDB downloaded.");
      }
      try {
        await ctx.daemon.start({ timeoutMs: DAEMON_MAX_TIMEOUT_MS, waitForStartup: true, startupTimeoutMs: STARTUP_TIMEOUT_MS });
      } catch {
        const tail = readLogTail(15);
        throw new UserError(`The local server did not start.${tail ? `\n\nServer log:\n${tail}` : ""}`);
      }
    } finally {
      releaseStartLock();
    }
    const started = await checkLocalServer();
    if (started.status !== "running") throw new UserError("The local server started but does not answer. Run `strada dev logs`.");
    printServerInfo({ output: ctx.console, cwd: ctx.process.cwd, pid: started.pid, alreadyRunning: false });
  });

devCli
  .command(
    "dev stop",
    dedent`
      Stop the local Strada server started by \`strada dev\`.

      Local data is kept. Start the server again with \`strada dev\`.
    `,
  )
  .action(async (_options, ctx) => {
    const health = await checkLocalServer();
    if (health.status !== "running") {
      await ctx.daemon.forCommand("dev").stop();
      ctx.console.log(dim("The local server is not running."));
      return;
    }
    if (!(await stopLocalServer(() => ctx.daemon.forCommand("dev").stop()))) {
      throw new UserError(`The local server (pid ${health.pid}) did not stop. Kill it with \`kill ${health.pid}\`.`);
    }
    ctx.console.log(`${green("✔")} Stopped the local server.`);
  });

devCli
  .command(
    "dev logs",
    dedent`
      Print the last lines of the local server log.

      The log records startup, created projects, every ingest request with
      row counts per table, and errors. Use it when data does not show up.
    `,
  )
  .option("-n, --lines [count]", z.number().int().positive().default(50).describe("Number of lines"))
  .action((options, ctx) => {
    const tail = readLogTail(options.lines);
    ctx.console.log(tail || dim("The local server log is empty. Start the server with `strada dev`."));
  });
