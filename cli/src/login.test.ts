import { describe, expect, test } from "vitest";
import { CLI_CLIENT_ID, pollDeviceToken } from "./login.ts";

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("pollDeviceToken", () => {
  test("adds 5s to all subsequent polls on every slow_down and sends CLI_CLIENT_ID", async () => {
    const delays: number[] = [];
    const seenClientIds: string[] = [];
    const responses = [
      jsonResponse({ error: "authorization_pending" }, 400),
      jsonResponse({ error: "slow_down" }, 400),
      jsonResponse({ error: "authorization_pending" }, 400),
      jsonResponse({ error: "slow_down" }, 400),
      jsonResponse({ access_token: "session-tok-123" }, 200),
    ];

    let now = 1_000;
    let callIndex = 0;

    const result = await pollDeviceToken({
      baseUrl: "https://strada.sh",
      deviceCode: "dev-code-1",
      initialIntervalMs: 5_000,
      deadlineMs: 600_000,
      signal: new AbortController().signal,
      nowFn: () => now,
      sleepFn: async ({ ms }) => {
        delays.push(ms);
        now += ms;
      },
      fetchFn: (async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { client_id: string };
        seenClientIds.push(body.client_id);
        return responses[callIndex++]!;
      }) as typeof fetch,
    });

    expect(result).toEqual({ status: "approved", accessToken: "session-tok-123" });
    expect(delays).toEqual([5_000, 5_000, 10_000, 10_000, 15_000]);
    expect(seenClientIds).toEqual([
      CLI_CLIENT_ID,
      CLI_CLIENT_ID,
      CLI_CLIENT_ID,
      CLI_CLIENT_ID,
      CLI_CLIENT_ID,
    ]);
  });

  test("stops immediately on invalid_client instead of polling until timeout", async () => {
    let calls = 0;
    const result = await pollDeviceToken({
      baseUrl: "https://strada.sh",
      deviceCode: "dev-code-2",
      initialIntervalMs: 5_000,
      deadlineMs: 600_000,
      signal: new AbortController().signal,
      nowFn: () => 1_000,
      sleepFn: async () => {},
      fetchFn: (async () => {
        calls++;
        return jsonResponse({ error: "invalid_client", error_description: "Invalid client ID" }, 400);
      }) as typeof fetch,
    });

    expect(calls).toBe(1);
    expect(result).toEqual({ status: "failed", message: "Invalid client ID" });
  });

  test("handles expired_token and access_denied", async () => {
    const expired = await pollDeviceToken({
      baseUrl: "https://strada.sh",
      deviceCode: "dev-code-3",
      initialIntervalMs: 5_000,
      deadlineMs: 600_000,
      signal: new AbortController().signal,
      nowFn: () => 1_000,
      sleepFn: async () => {},
      fetchFn: (async () => jsonResponse({ error: "expired_token" }, 400)) as typeof fetch,
    });
    expect(expired).toEqual({ status: "expired" });

    const denied = await pollDeviceToken({
      baseUrl: "https://strada.sh",
      deviceCode: "dev-code-4",
      initialIntervalMs: 5_000,
      deadlineMs: 600_000,
      signal: new AbortController().signal,
      nowFn: () => 1_000,
      sleepFn: async () => {},
      fetchFn: (async () => jsonResponse({ error: "access_denied" }, 400)) as typeof fetch,
    });
    expect(denied).toEqual({ status: "denied" });
  });

  test("returns cancelled failure when signal is already aborted or aborts during fetch", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const res1 = await pollDeviceToken({
      baseUrl: "https://strada.sh",
      deviceCode: "dev-code-5",
      initialIntervalMs: 5_000,
      deadlineMs: 600_000,
      signal: preAborted.signal,
      nowFn: () => 1_000,
      sleepFn: async () => {},
      fetchFn: (async () => jsonResponse({ error: "authorization_pending" }, 400)) as typeof fetch,
    });
    expect(res1).toEqual({ status: "failed", message: "Login cancelled." });

    const duringFetch = new AbortController();
    const res2 = await pollDeviceToken({
      baseUrl: "https://strada.sh",
      deviceCode: "dev-code-6",
      initialIntervalMs: 5_000,
      deadlineMs: 600_000,
      signal: duringFetch.signal,
      nowFn: () => 1_000,
      sleepFn: async () => {},
      fetchFn: (async () => {
        duringFetch.abort();
        throw new DOMException("Aborted", "AbortError");
      }) as typeof fetch,
    });
    expect(res2).toEqual({ status: "failed", message: "Login cancelled." });

    const duringBodyRead = new AbortController();
    const res3 = await pollDeviceToken({
      baseUrl: "https://strada.sh",
      deviceCode: "dev-code-7",
      initialIntervalMs: 5_000,
      deadlineMs: 600_000,
      signal: duringBodyRead.signal,
      nowFn: () => 1_000,
      sleepFn: async () => {},
      fetchFn: (async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              duringBodyRead.abort();
              controller.error(new DOMException("Aborted", "AbortError"));
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        )) as typeof fetch,
    });
    expect(res3).toEqual({ status: "failed", message: "Login cancelled." });
  });

  test("caps sleep to remaining deadline and never polls after deadline even after slow_down", async () => {
    const delays: number[] = [];
    let now = 0;
    let calls = 0;

    const result = await pollDeviceToken({
      baseUrl: "https://strada.sh",
      deviceCode: "dev-code-8",
      initialIntervalMs: 5_000,
      deadlineMs: 7_000,
      signal: new AbortController().signal,
      nowFn: () => now,
      sleepFn: async ({ ms }) => {
        delays.push(ms);
        now += ms;
      },
      fetchFn: (async () => {
        calls++;
        return jsonResponse({ error: "slow_down" }, 400);
      }) as typeof fetch,
    });

    expect(result).toEqual({ status: "timeout" });
    expect(calls).toBe(1);
    expect(delays).toEqual([5_000, 2_000]);
  });
});
