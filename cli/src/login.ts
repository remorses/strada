// Login command — authenticates with the Strada website via BetterAuth device flow.
// Opens the browser for the user to approve, polls until approved, saves the token.

import * as clack from "@clack/prompts";
import dedent from "string-dedent";
import { goke, openInBrowser } from "goke";
import type { GokeExecutionContext } from "goke";
import { bold, cyan } from "./colors.ts";
import { getResolvedConfig, saveConfig, getBaseUrl, setScope } from "./config.ts";

export const loginCli = goke();

export const CLI_CLIENT_ID = "strada-cli";
const DEFAULT_POLL_INTERVAL_SEC = 5;
const DEFAULT_EXPIRES_IN_SEC = 300;
const SLOW_DOWN_INCREMENT_MS = 5_000;
const MS_PER_SECOND = 1_000;

async function readJson<T>(response: Response): Promise<T> {
  return JSON.parse(await response.text()) as T;
}

async function readJsonOrNull<T>(response: Response): Promise<T | null> {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

function sleepMs({ ms, signal }: { ms: number; signal: AbortSignal }): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export type DevicePollResult =
  | { status: "approved"; accessToken: string }
  | { status: "expired" }
  | { status: "denied" }
  | { status: "timeout" }
  | { status: "failed"; message: string };

export async function pollDeviceToken({
  baseUrl,
  deviceCode,
  clientId = CLI_CLIENT_ID,
  initialIntervalMs,
  deadlineMs,
  signal,
  fetchFn = fetch,
  sleepFn = sleepMs,
  nowFn = Date.now,
}: {
  baseUrl: string;
  deviceCode: string;
  clientId?: string;
  initialIntervalMs: number;
  deadlineMs: number;
  signal: AbortSignal;
  fetchFn?: typeof fetch;
  sleepFn?: (opts: { ms: number; signal: AbortSignal }) => Promise<void>;
  nowFn?: () => number;
}): Promise<DevicePollResult> {
  let pollIntervalMs = initialIntervalMs;
  const tokenUrl = new URL("/api/auth/device/token", baseUrl);

  if (signal.aborted) {
    return { status: "failed", message: "Login cancelled." };
  }

  while (true) {
    const remainingBeforeSleepMs = deadlineMs - nowFn();
    if (remainingBeforeSleepMs <= 0) {
      return { status: "timeout" };
    }

    await sleepFn({ ms: Math.min(pollIntervalMs, remainingBeforeSleepMs), signal });
    if (signal.aborted) {
      return { status: "failed", message: "Login cancelled." };
    }

    const remainingBeforeFetchMs = deadlineMs - nowFn();
    if (remainingBeforeFetchMs <= 0) {
      return { status: "timeout" };
    }

    const deadlineSignal = AbortSignal.timeout(remainingBeforeFetchMs);
    const requestSignal = AbortSignal.any([signal, deadlineSignal]);

    let pollRes: Response;
    let pollBody: {
      access_token?: string;
      error?: string;
      error_description?: string;
    } | null;
    try {
      pollRes = await fetchFn(tokenUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          device_code: deviceCode,
          client_id: clientId,
        }),
        signal: requestSignal,
      });

      // Read the body exactly once inside the abort handler — Response.body can only be consumed once.
      pollBody = await readJsonOrNull<{
        access_token?: string;
        error?: string;
        error_description?: string;
      }>(pollRes);
    } catch (error) {
      if (signal.aborted) {
        return { status: "failed", message: "Login cancelled." };
      }
      if (deadlineSignal.aborted || nowFn() >= deadlineMs) {
        return { status: "timeout" };
      }
      throw error;
    }

    if (pollRes.ok && pollBody?.access_token) {
      return { status: "approved", accessToken: pollBody.access_token };
    }

    if (pollBody?.error === "authorization_pending") {
      continue;
    }
    if (pollBody?.error === "slow_down") {
      // RFC 8628 Section 3.5: increase polling interval by 5 seconds for all subsequent polls.
      pollIntervalMs += SLOW_DOWN_INCREMENT_MS;
      continue;
    }
    if (pollBody?.error === "expired_token") {
      return { status: "expired" };
    }
    if (pollBody?.error === "access_denied") {
      return { status: "denied" };
    }

    const message = pollBody?.error_description || pollBody?.error || `HTTP ${pollRes.status}`;
    return { status: "failed", message };
  }

  return { status: "timeout" };
}

function getLoginInteractivityError() {
  return dedent`
    strada login needs an interactive terminal and must stay alive while you approve the browser login.

    Refusing to start because stdout is not attached to a TTY.

    Run it in a background terminal session like tuistory or tmux, then wait for the URL/code:

      bunx tuistory launch "strada login" -s strada-login
      bunx tuistory -s strada-login wait "/Your code:|https?:\\/\\//i" --timeout 15000

    The login command exits by itself after successful browser approval.
  `;
}

loginCli
  .command(
    "login",
    dedent`
      Authenticate with Strada via browser-based device flow.

      Opens a browser window for Google OAuth approval. The CLI polls until
      approved, then saves the session token to \`~/.strada/config.json\`.

      Requires an interactive TTY. In non-interactive environments (agents, CI),
      run inside a tuistory or tmux session.
    `,
  )
  .example('bunx tuistory launch "strada login" -s strada-login')
  .example('bunx tuistory -s strada-login wait "/Your code:|https?:\\/\\//i" --timeout 15000')
  .option("-u, --url [url]", "Strada website URL (default: https://strada.sh)")
  .action((options, ctx) => loginAction(options, ctx));

loginCli
  .command(
    "logout",
    dedent`
      Remove stored authentication from ~/.strada/config.json.

      Clears the saved session token. Run \`strada login\` again to re-authenticate.
    `,
  )
  .action((_options, ctx) => logoutAction(ctx));

loginCli
  .command(
    "whoami",
    dedent`
      Show the currently authenticated user and server URL.

      Validates the stored session token by calling the Strada API. If the
      session is expired or invalid, run \`strada login\` again.
    `,
  )
  .action((_options, ctx) => whoamiAction(ctx));

async function loginAction(
  options: { url?: string },
  { console: output, process: proc }: GokeExecutionContext,
) {
  if (!process.stdout.isTTY) {
    output.error(getLoginInteractivityError());
    return proc.exit(1);
  }

  const baseUrl = options.url || getBaseUrl();
  clack.intro(bold("Strada — Login"));

  // Step 1: Request a device code from the website
  clack.log.info("Requesting device code...");
  const deviceRes = await fetch(new URL("/api/auth/device/code", baseUrl), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: CLI_CLIENT_ID }),
  });

  if (!deviceRes.ok) {
    const text = await deviceRes.text();
    clack.log.error(`Failed to request device code: ${deviceRes.status} ${text}`);
    return proc.exit(1);
  }

  const deviceData = await readJson<{
    device_code: string;
    user_code: string;
    verification_uri: string;
    verification_uri_complete: string;
    expires_in: number;
    interval: number;
  }>(deviceRes);

  const fallbackVerificationUrl = new URL(deviceData.verification_uri || "/device", baseUrl);
  fallbackVerificationUrl.searchParams.set("user_code", deviceData.user_code);
  const verificationUrl = deviceData.verification_uri_complete || fallbackVerificationUrl.href;

  clack.log.info(`Your code: ${bold(cyan(deviceData.user_code))}`);
  clack.log.info(`Opening browser to approve...`);
  await openInBrowser(verificationUrl);

  // Step 2: Poll until approved
  const spinner = clack.spinner();
  spinner.start("Waiting for approval...");

  const initialIntervalMs = (deviceData.interval || DEFAULT_POLL_INTERVAL_SEC) * MS_PER_SECOND;
  const deadlineMs = Date.now() + (deviceData.expires_in || DEFAULT_EXPIRES_IN_SEC) * MS_PER_SECOND;
  const controller = new AbortController();

  const pollResult = await pollDeviceToken({
    baseUrl,
    deviceCode: deviceData.device_code,
    clientId: CLI_CLIENT_ID,
    initialIntervalMs,
    deadlineMs,
    signal: controller.signal,
  });

  if (pollResult.status === "approved") {
    spinner.stop("Approved!");
    setScope("/", { sessionToken: pollResult.accessToken, baseUrl });
    clack.log.success(`Logged in to ${cyan(baseUrl)}`);
    clack.outro("Done");
    return;
  }

  if (pollResult.status === "expired") {
    spinner.stop("Code expired");
    clack.log.error("Device code expired. Run `strada login` again.");
    return proc.exit(1);
  }
  if (pollResult.status === "denied") {
    spinner.stop("Denied");
    clack.log.error("Login was denied.");
    return proc.exit(1);
  }
  if (pollResult.status === "timeout") {
    spinner.stop("Timed out");
    clack.log.error("Login timed out. Run `strada login` again.");
    return proc.exit(1);
  }

  spinner.stop("Failed");
  clack.log.error(`Device login failed: ${pollResult.message}`);
  return proc.exit(1);
}

async function logoutAction({ console: output }: GokeExecutionContext) {
  saveConfig({});
  output.log("Logged out.");
}

async function whoamiAction({ console: output, process: proc }: GokeExecutionContext) {
  const { inProcessMcp } = await import("./mcp-request.ts");
  const mcp = inProcessMcp.getStore();
  if (mcp) {
    output.log(`Logged in as ${mcp.user.name || "unknown"} (${mcp.user.email || "unknown"})`);
    output.log(`Server: ${mcp.baseUrl}`);
    return;
  }
  const config = getResolvedConfig(proc.cwd);
  const sessionToken = proc.env.STRADA_SESSION_TOKEN || config.sessionToken;
  if (!sessionToken) {
    output.log("Not logged in. Run `strada login` first.");
    return proc.exit(1);
  }
  const baseUrl = proc.env.STRADA_API_URL || config.baseUrl || "https://strada.sh";
  const res = await fetch(new URL("/api/auth/get-session", baseUrl), {
    headers: { Authorization: `Bearer ${sessionToken}` },
  });
  if (!res.ok) {
    output.log("Session expired or invalid. Run `strada login` again.");
    return proc.exit(1);
  }
  const session = await readJson<{ user?: { name?: string; email?: string } }>(res);
  output.log(`Logged in as ${session.user?.name || "unknown"} (${session.user?.email || "unknown"})`);
  output.log(`Server: ${baseUrl}`);
}
