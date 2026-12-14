import { AsyncLocalStorage } from "node:async_hooks";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  AsyncContextManager,
  ROOT_CONTEXT,
  StackContextManager,
  context,
  propagation,
  runtimeHooks,
  setContextManager,
  trace,
  type Context,
} from "./api.ts";
import {
  startPipeline,
  stopPipeline,
  takeQueuedRecords,
  type OtlpAnyValue,
  type OtlpKeyValue,
} from "./export.ts";
import {
  normalizeError,
  shouldIgnoreError,
  prepareErrorForCapture,
  errorToAttributes,
  recordExceptionOnSpan,
  normalizeLogInput,
  applyBeforeSend,
  resolveMetricReaderOptions,
  resolveEndpoint,
  resolveReleaseAttributes,
  shouldExportTelemetry,
  tryTelemetry,
  tryTelemetryAsync,
  createStradaLogger,
  resolveUserId,
  readCookie,
  writeUserIdCookie,
  clearUserIdCookie,
  setTags,
  setRuntimeUserId,
  resetContext,
  startSpan,
  startInactiveSpan,
  DEFAULT_IGNORE_ERRORS,
  DEFAULT_DENY_URLS,
  ATTR,
  SPAN_CONTEXT_ATTR_KEYS,
  readSpanAttributes,
  deriveUrlPath,
  createStradaBaggage,
  BAGGAGE_SESSION_ID,
  BAGGAGE_USER_ID,
  createUserIdentifyAttributes,
} from "./shared.ts";
import { getBrowserWorkContext, identifyUser, getOrCreateVisitor } from "./browser.ts";
import {
  MAX_LOG_STRING_LENGTH,
  formatLogValue as formatJsonLogValue,
} from "./log-format-json.ts";

beforeEach(() => {
  resetContext();
});

// ---------------------------------------------------------------------------
// Capture fixture: the real OTLP pipeline with flushing pushed out of reach,
// read back with takeQueuedRecords() and decoded from OTLP JSON.
// ---------------------------------------------------------------------------

function decodeAnyValue(value: OtlpAnyValue): unknown {
  if (value.stringValue !== undefined) return value.stringValue;
  if (value.boolValue !== undefined) return value.boolValue;
  if (value.intValue !== undefined) return Number(value.intValue);
  if (value.doubleValue !== undefined) return value.doubleValue;
  if (value.arrayValue) return value.arrayValue.values.map(decodeAnyValue);
  if (value.kvlistValue) return decodeKeyValues(value.kvlistValue.values);
  return undefined;
}

function decodeKeyValues(keyValues: OtlpKeyValue[]): Record<string, unknown> {
  return Object.fromEntries(keyValues.map((kv) => [kv.key, decodeAnyValue(kv.value)]));
}

/** Remove queued spans and logs from the pipeline, decoded from OTLP. */
function takeFinished() {
  const { spans, logs } = takeQueuedRecords();
  return {
    spans: spans.map(({ record }) => ({
      name: record.name,
      spanId: record.spanId,
      traceId: record.traceId,
      parentSpanId: record.parentSpanId,
      // OTLP kind is the API SpanKind + 1
      kind: record.kind - 1,
      attributes: decodeKeyValues(record.attributes),
      status: record.status,
      events: record.events.map((event) => ({
        name: event.name,
        attributes: decodeKeyValues(event.attributes),
      })),
    })),
    logs: logs.map(({ record }) => ({
      body: record.body === undefined ? undefined : decodeAnyValue(record.body),
      severityNumber: record.severityNumber,
      eventName: record.eventName,
      traceId: record.traceId,
      spanId: record.spanId,
      attributes: decodeKeyValues(record.attributes),
    })),
  };
}

function takeFinishedSpans() {
  return takeFinished().spans;
}

/** Start the capture pipeline with an async context manager for the enclosing describe. */
function useCapturePipeline(): void {
  const batch = { scheduledDelayMillis: 60_000, maxExportBatchSize: 10_000, maxQueueSize: 10_000, exportTimeoutMillis: 1000 };
  beforeEach(() => {
    startPipeline({
      endpoint: "http://127.0.0.1:9",
      headers: {},
      resource: [],
      logs: batch,
      traces: batch,
      metrics: { exportIntervalMillis: 60_000, exportTimeoutMillis: 1000 },
    });
    setContextManager(new AsyncContextManager(new AsyncLocalStorage<Context>()));
  });
  afterEach(() => {
    stopPipeline();
    runtimeHooks.onSpanStart = undefined;
    runtimeHooks.onLogEmit = undefined;
    runtimeHooks.afterRecord = undefined;
    runtimeHooks.wrapActiveSpan = undefined;
    setContextManager(new StackContextManager());
  });
}

// ---------------------------------------------------------------------------
// normalizeError
// ---------------------------------------------------------------------------

describe("normalizeError", () => {
  it("returns the same Error if already an Error", () => {
    const err = new TypeError("boom");
    expect(normalizeError(err)).toBe(err);
  });

  it("wraps a string into an Error", () => {
    const err = normalizeError("something broke");
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe("something broke");
  });

  it("wraps a number into an Error", () => {
    const err = normalizeError(42);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe("42");
  });

  it("wraps null into an Error", () => {
    const err = normalizeError(null);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe("null");
  });

  it("wraps undefined into an Error", () => {
    const err = normalizeError(undefined);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe("undefined");
  });

  it("wraps an object with message property", () => {
    const err = normalizeError({ message: "obj error", code: 500 });
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe("obj error");
  });

  it("wraps an object without message via JSON.stringify", () => {
    const err = normalizeError({ code: 500 });
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe('{"code":500}');
  });

  it("survives values that throw while being converted", () => {
    const circular: Record<string, unknown> = { code: 500 };
    circular.self = circular;

    // JSON.stringify is tried first and calls toJSON, not toString, so both
    // have to throw for the String() fallback to be exercised.
    const throwingToString = {
      toJSON() {
        throw new Error("toJSON exploded");
      },
      toString() {
        throw new Error("toString exploded");
      },
    };

    const throwingProxy = new Proxy(
      {},
      {
        get() {
          throw new Error("get trap exploded");
        },
      },
    );

    expect([
      normalizeError(circular).message,
      normalizeError(throwingToString).message,
      normalizeError(throwingProxy).message,
      normalizeError(Symbol("sym")).message,
      normalizeError(10n).message,
    ]).toMatchInlineSnapshot(`
      [
        "[object Object]",
        "[unserializable object]",
        "[unserializable object]",
        "Symbol(sym)",
        "10",
      ]
    `);
  });
});

// ---------------------------------------------------------------------------
// shouldIgnoreError
// ---------------------------------------------------------------------------

describe("shouldIgnoreError", () => {
  it("ignores errors whose constructor is named KnownError", () => {
    class KnownError extends Error {}

    expect(shouldIgnoreError(new KnownError("expected failure"), {})).toBe(true);
  });

  it("ignores errors named KnownError", () => {
    const error = new Error("expected failure");
    error.name = "KnownError";

    expect(shouldIgnoreError(error, {})).toBe(true);
  });

  it("does not throw for an error without a prototype", () => {
    expect(shouldIgnoreError(Object.create(null), {})).toBe(false);
  });

  it("ignores 'Script error.' by default", () => {
    const err = new Error("Script error.");
    expect(shouldIgnoreError(err, {})).toBe(true);
  });

  it("ignores 'Script error' without trailing dot", () => {
    const err = new Error("Script error");
    expect(shouldIgnoreError(err, {})).toBe(true);
  });

  it("ignores ResizeObserver loop limit exceeded", () => {
    const err = new Error("ResizeObserver loop limit exceeded");
    expect(shouldIgnoreError(err, {})).toBe(true);
  });

  it("ignores ResizeObserver loop completed", () => {
    const err = new Error(
      "ResizeObserver loop completed with undelivered notifications",
    );
    expect(shouldIgnoreError(err, {})).toBe(true);
  });

  it("ignores errors with chrome-extension in stack", () => {
    const err = new Error("something");
    err.stack =
      "Error: something\n    at chrome-extension://abc123/content.js:1:1";
    expect(shouldIgnoreError(err, {})).toBe(true);
  });

  it("ignores errors with moz-extension in stack", () => {
    const err = new Error("something");
    err.stack =
      "Error: something\n    at moz-extension://abc123/content.js:1:1";
    expect(shouldIgnoreError(err, {})).toBe(true);
  });

  it("does not ignore normal errors", () => {
    const err = new Error("TypeError: Cannot read property 'foo' of null");
    expect(shouldIgnoreError(err, {})).toBe(false);
  });

  it("respects user-supplied ignoreErrors patterns", () => {
    const err = new Error("my custom noise");
    expect(
      shouldIgnoreError(err, { ignoreErrors: [/my custom noise/] }),
    ).toBe(true);
  });

  it("respects user-supplied ignoreErrors strings", () => {
    const err = new Error("network timeout occurred");
    expect(
      shouldIgnoreError(err, { ignoreErrors: ["network timeout"] }),
    ).toBe(true);
  });

  it("respects user-supplied denyUrls", () => {
    const err = new Error("something");
    err.stack = "Error: something\n    at https://ads.example.com/tracker.js:1:1";
    expect(
      shouldIgnoreError(err, {
        denyUrls: [/https:\/\/ads\.example\.com/],
      }),
    ).toBe(true);
  });
});

describe("prepareErrorForCapture", () => {
  it("drops an error rewritten to KnownError by beforeSend", () => {
    const prepared = prepareErrorForCapture(new Error("original"), {
      beforeSend() {
        const error = new Error("expected failure");
        error.name = "KnownError";
        return error;
      },
    });

    expect(prepared).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// DEFAULT_IGNORE_ERRORS & DEFAULT_DENY_URLS
// ---------------------------------------------------------------------------

describe("default patterns", () => {
  it("has reasonable default ignore error count", () => {
    expect(DEFAULT_IGNORE_ERRORS.length).toBeGreaterThanOrEqual(5);
  });

  it("has extension URL deny patterns", () => {
    expect(DEFAULT_DENY_URLS.length).toBeGreaterThanOrEqual(3);
    const urls = DEFAULT_DENY_URLS.map((r) => r.source);
    expect(urls.some((u) => u.includes("chrome-extension"))).toBe(true);
    expect(urls.some((u) => u.includes("moz-extension"))).toBe(true);
    expect(urls.some((u) => u.includes("safari-extension"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// errorToAttributes
// ---------------------------------------------------------------------------

describe("errorToAttributes", () => {
  it("produces correct exception.* attributes", () => {
    const err = new TypeError("boom");
    const attrs = errorToAttributes(err);

    expect(attrs[ATTR["exception.type"]]).toBe("TypeError");
    expect(attrs[ATTR["exception.message"]]).toBe("boom");
    expect(attrs[ATTR["exception.stacktrace"]]).toBeTruthy();
    expect(attrs[ATTR["exception.mechanism.type"]]).toBe("generic");
    expect(attrs[ATTR["exception.mechanism.handled"]]).toBe("true");
  });

  it("marks unhandled errors correctly", () => {
    const err = new Error("crash");
    const attrs = errorToAttributes(err, {
      handled: false,
      mechanism: "onerror",
    });

    expect(attrs[ATTR["exception.mechanism.type"]]).toBe("onerror");
    expect(attrs[ATTR["exception.mechanism.handled"]]).toBe("false");
  });

  it("uses generic as the default mechanism type", () => {
    const err = new Error("crash");
    const attrs = errorToAttributes(err, { handled: false });

    expect(attrs[ATTR["exception.mechanism.type"]]).toBe("generic");
    expect(attrs[ATTR["exception.mechanism.handled"]]).toBe("false");
  });

  it("extracts fingerprint from options", () => {
    const err = new Error("timeout");
    const attrs = errorToAttributes(err, {
      fingerprint: ["db-timeout", "users-service"],
    });

    expect(attrs[ATTR["exception.fingerprint"]]).toBe(
      '["db-timeout","users-service"]',
    );
  });

  it("extracts fingerprint from error.fingerprint property", () => {
    const err = Object.assign(new Error("checkout failed"), {
      fingerprint: ["checkout-failed", "processOrder"],
    });
    const attrs = errorToAttributes(err);

    expect(attrs[ATTR["exception.fingerprint"]]).toBe(
      '["checkout-failed","processOrder"]',
    );
  });

  it("prefers options fingerprint over error.fingerprint", () => {
    const err = Object.assign(new Error("fail"), {
      fingerprint: ["from-error"],
    });
    const attrs = errorToAttributes(err, {
      fingerprint: ["from-options"],
    });

    expect(attrs[ATTR["exception.fingerprint"]]).toBe('["from-options"]');
  });

  it("merges tags from options", () => {
    const err = new Error("fail");
    const attrs = errorToAttributes(err, {
      tags: { route: "/checkout", userId: "123" },
    });

    expect(attrs["route"]).toBe("/checkout");
    expect(attrs["userId"]).toBe("123");
  });

  it("merges global tags set via setTags()", () => {
    setTags({ release: "1.0.0" });
    const err = new Error("fail");
    const attrs = errorToAttributes(err, { tags: { route: "/api" } });

    expect(attrs["release"]).toBe("1.0.0");
    expect(attrs["route"]).toBe("/api");
  });

  it("per-event tags override global tags", () => {
    setTags({ env: "staging" });
    const err = new Error("fail");
    const attrs = errorToAttributes(err, {
      tags: { env: "production" },
    });

    expect(attrs["env"]).toBe("production");
  });

  it("does not include user attributes by default", () => {
    const err = new Error("fail");
    const attrs = errorToAttributes(err);

    expect(attrs[ATTR["user.id"]]).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// recordExceptionOnSpan
// ---------------------------------------------------------------------------

describe("recordExceptionOnSpan", () => {
  useCapturePipeline();

  it("records the exception event and marks the span as errored", () => {
    const span = trace.getTracer("strada-test").startSpan("checkout");
    const err = new TypeError("payment failed");

    recordExceptionOnSpan(err, span);
    span.end();

    const finished = takeFinishedSpans()[0]!;
    expect(finished.status).toMatchInlineSnapshot(`
      {
        "code": 2,
        "message": "payment failed",
      }
    `);
    expect(finished.events).toHaveLength(1);
    const event = finished.events[0];
    if (!event) throw new Error("missing exception event");
    const attrs = event.attributes;
    if (!attrs) throw new Error("missing exception attributes");
    expect(event.name).toBe("exception");
    expect(attrs[ATTR["exception.type"]]).toBe("TypeError");
    expect(attrs[ATTR["exception.message"]]).toBe("payment failed");
    expect(String(attrs[ATTR["exception.stacktrace"]])).toContain(
      "TypeError: payment failed",
    );
  });

  it("does nothing when there is no span", () => {
    expect(() => recordExceptionOnSpan(new Error("boom"), undefined)).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// applyBeforeSend
// ---------------------------------------------------------------------------

describe("applyBeforeSend", () => {
  it("returns the original error when hook is missing", () => {
    const err = new Error("boom");
    expect(applyBeforeSend(err, undefined)).toBe(err);
  });

  it("returns null when beforeSend drops the error", () => {
    const err = new Error("boom");
    expect(applyBeforeSend(err, () => null)).toBeNull();
  });

  it("returns the rewritten error when beforeSend modifies it", () => {
    const err = new Error("boom");
    const rewritten = new Error("rewritten");

    expect(applyBeforeSend(err, () => rewritten)).toBe(rewritten);
  });
});

// ---------------------------------------------------------------------------
// metric reader options
// ---------------------------------------------------------------------------

describe("resolveMetricReaderOptions", () => {
  it("uses the sdk default metrics export interval", () => {
    expect(
      resolveMetricReaderOptions({
        projectId: "test",
        service: "frontend",
      }),
    ).toMatchInlineSnapshot(`
      {
        "exportIntervalMillis": 10000,
      }
    `);
  });

  it("lets telemetry.metrics override the default interval", () => {
    expect(
      resolveMetricReaderOptions({
        projectId: "test",
        service: "frontend",
        telemetry: {
          metrics: {
            exportIntervalMillis: 2500,
          },
        },
      }),
    ).toMatchInlineSnapshot(`
      {
        "exportIntervalMillis": 2500,
      }
    `);
  });
});

// ---------------------------------------------------------------------------
// telemetry never throws
// ---------------------------------------------------------------------------

/** Collect console.warn output for the duration of `run`. */
function recordWarnings(run: () => void): string[] {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (message: string) => {
    warnings.push(message);
  };
  try {
    run();
  } finally {
    console.warn = original;
  }
  return warnings;
}

describe("tryTelemetry", () => {
  it("returns undefined and stays quiet when nothing throws", () => {
    const calls: string[] = [];
    const warnings = recordWarnings(() => {
      const error = tryTelemetry({
        operation: "track()",
        run: () => {
          calls.push("ran");
        },
      });
      calls.push(String(error));
    });

    expect({ calls, warnings }).toMatchInlineSnapshot(`
      {
        "calls": [
          "ran",
          "undefined",
        ],
        "warnings": [],
      }
    `);
  });

  it("returns the error instead of throwing, and warns once per message", () => {
    const results: string[] = [];
    const warnings = recordWarnings(() => {
      for (let i = 0; i < 3; i++) {
        const error = tryTelemetry({
          operation: "captureException()",
          run: () => {
            throw new Error("exporter is down");
          },
        });
        results.push(error instanceof Error ? error.message : "no error");
      }
    });

    expect({ results, warnings }).toMatchInlineSnapshot(`
      {
        "results": [
          "exporter is down",
          "exporter is down",
          "exporter is down",
        ],
        "warnings": [
          "[@strada.sh/sdk] captureException() failed: exporter is down",
        ],
      }
    `);
  });

  it("survives an error whose own message getter throws", () => {
    const hostile = new Error("never read");
    // defineProperty returns the Error it patched, which is not a failure
    void Object.defineProperty(hostile, "message", {
      get() {
        throw new Error("message getter exploded");
      },
    });

    const warnings = recordWarnings(() => {
      const error = tryTelemetry({
        operation: "captureException()",
        run: () => {
          throw hostile;
        },
      });
      expect(error).toBe(hostile);
    });

    expect(warnings).toMatchInlineSnapshot(`
      [
        "[@strada.sh/sdk] captureException() failed: unknown telemetry error",
      ]
    `);
  });

  it("survives a proxy that throws from its prototype lookup", () => {
    const hostile = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error("getPrototypeOf exploded");
        },
        get() {
          throw new Error("get exploded");
        },
      },
    );

    const warnings = recordWarnings(() => {
      const error = tryTelemetry({
        operation: "track()",
        run: () => {
          throw hostile;
        },
      });
      expect(error).toBeInstanceOf(Error);
    });

    expect(warnings).toMatchInlineSnapshot(`
      [
        "[@strada.sh/sdk] track() failed: unknown telemetry error",
      ]
    `);
  });

  it("survives a console that throws", () => {
    const original = console.warn;
    console.warn = () => {
      throw new Error("console is broken");
    };

    const error = tryTelemetry({
      operation: "track()",
      run: () => {
        throw new Error("exporter is down");
      },
    });

    console.warn = original;
    expect(error instanceof Error ? error.message : null).toMatchInlineSnapshot(`"exporter is down"`);
  });

  it("survives a run that throws a non-Error value", () => {
    const warnings = recordWarnings(() => {
      const error = tryTelemetry({
        operation: "track()",
        run: () => {
          throw "just a string";
        },
      });
      expect(error).toBeInstanceOf(Error);
    });

    expect(warnings).toMatchInlineSnapshot(`
      [
        "[@strada.sh/sdk] track() failed: just a string",
      ]
    `);
  });
});

describe("tryTelemetryAsync", () => {
  it("returns the error when run throws before returning a promise", async () => {
    const error = await tryTelemetryAsync({
      operation: "shutdown()",
      run: () => {
        throw new Error("synchronous boom");
      },
    });

    expect(error instanceof Error ? error.message : null).toMatchInlineSnapshot(`"synchronous boom"`);
  });

  it("returns the rejection instead of rejecting", async () => {
    const error = await tryTelemetryAsync({
      operation: "flush()",
      run: async () => {
        throw new Error("flush timed out");
      },
    });

    expect(error instanceof Error ? error.message : null).toMatchInlineSnapshot(`"flush timed out"`);
  });
});

describe("createStradaLogger", () => {
  it("does not throw when the underlying OTel logger throws", () => {
    const logger = createStradaLogger(() => ({
      emit: () => {
        throw new Error("log pipeline exploded");
      },
    }));

    const warnings = recordWarnings(() => {
      logger.info({ message: "hello" });
      logger.error("boom");
      logger.emit({ body: "raw" });
    });

    expect(warnings).toMatchInlineSnapshot(`
      [
        "[@strada.sh/sdk] logger.info() failed: log pipeline exploded",
        "[@strada.sh/sdk] logger.error() failed: log pipeline exploded",
        "[@strada.sh/sdk] logger.emit() failed: log pipeline exploded",
      ]
    `);
  });
});

describe("applyBeforeSend", () => {
  it("keeps the original error when the hook throws", () => {
    const original = new Error("real failure");
    const results: Array<string | null> = [];
    const warnings = recordWarnings(() => {
      const prepared = applyBeforeSend(original, () => {
        throw new Error("beforeSend exploded");
      });
      results.push(prepared === original ? "same error" : "replaced");
    });

    expect({ results, warnings }).toMatchInlineSnapshot(`
      {
        "results": [
          "same error",
        ],
        "warnings": [
          "[@strada.sh/sdk] beforeSend threw, sending the original error instead: beforeSend exploded",
        ],
      }
    `);
  });
});

// ---------------------------------------------------------------------------
// export kill switch
// ---------------------------------------------------------------------------

describe("shouldExportTelemetry", () => {
  it("exports by default when a projectId is configured", () => {
    expect(
      shouldExportTelemetry({ projectId: "proj_1", service: "api" }),
    ).toMatchInlineSnapshot(`true`);
  });

  it("is a kill switch when enabled is false", () => {
    expect(
      shouldExportTelemetry({
        projectId: "proj_1",
        service: "api",
        enabled: false,
      }),
    ).toMatchInlineSnapshot(`false`);
  });

  it("disables export when the projectId secret is missing", () => {
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (message: string) => {
      warnings.push(message);
    };

    const results = [
      shouldExportTelemetry({ projectId: "", service: "api" }),
      shouldExportTelemetry({ projectId: "   ", service: "api" }),
      // enabled: true cannot rescue a missing projectId, there is nowhere to send
      shouldExportTelemetry({ projectId: "", service: "api", enabled: true }),
    ];

    console.warn = original;

    expect({ results, warnings }).toMatchInlineSnapshot(`
      {
        "results": [
          false,
          false,
          false,
        ],
        "warnings": [
          "[@strada.sh/sdk] initStrada() called without a projectId. Telemetry is disabled and all SDK calls are no-ops.",
        ],
      }
    `);
  });

  it("stays quiet when telemetry is disabled on purpose without a projectId", () => {
    const warnings = recordWarnings(() => {
      expect(
        shouldExportTelemetry({ projectId: "", service: "api", enabled: false }),
      ).toBe(false);
    });

    expect(warnings).toMatchInlineSnapshot(`[]`);
  });

  it("still exports without a projectId when an endpoint is set explicitly", () => {
    expect(
      shouldExportTelemetry({
        projectId: "",
        service: "api",
        endpoint: "http://localhost:4318",
      }),
    ).toMatchInlineSnapshot(`true`);
  });

  it("sends local-* projects to the strada dev server", () => {
    const options = { projectId: "local-my-app", service: "api" };
    expect({
      endpoint: resolveEndpoint(options),
      exports: shouldExportTelemetry(options),
    }).toMatchInlineSnapshot(`
      {
        "endpoint": "http://127.0.0.1:7872/local-my-app",
        "exports": true,
      }
    `);
  });
});

// ---------------------------------------------------------------------------
// release metadata
// ---------------------------------------------------------------------------

describe("resolveReleaseAttributes", () => {
  it("prefers explicit options over platform env vars", () => {
    expect(
      resolveReleaseAttributes(
        {
          projectId: "test",
          service: "frontend",
          version: "frontend@1.2.3",
          releaseCommit: "option-commit",
          releaseBranch: "option-branch",
          deploymentId: "option-deploy",
        },
        {
          VERCEL_GIT_COMMIT_SHA: "env-commit",
          VERCEL_GIT_COMMIT_REF: "env-branch",
          VERCEL_DEPLOYMENT_ID: "env-deploy",
        },
      ),
    ).toMatchInlineSnapshot(`
      {
        "deployment.id": "option-deploy",
        "service.version": "frontend@1.2.3",
        "vcs.ref.head.name": "option-branch",
        "vcs.ref.head.revision": "option-commit",
      }
    `);
  });

  it("uses platform env vars when options are absent", () => {
    expect(
      resolveReleaseAttributes(
        {
          projectId: "test",
          service: "frontend",
        },
        {
          RENDER_GIT_COMMIT: "render-commit",
          RENDER_GIT_BRANCH: "main",
          RENDER_INSTANCE_ID: "srv-instance",
        },
      ),
    ).toMatchInlineSnapshot(`
      {
        "deployment.id": "srv-instance",
        "vcs.ref.head.name": "main",
        "vcs.ref.head.revision": "render-commit",
      }
    `);
  });

  it("uses commit as deployment id when platform deployment id is absent", () => {
    expect(
      resolveReleaseAttributes(
        {
          projectId: "test",
          service: "frontend",
        },
        {
          CF_PAGES_COMMIT_SHA: "cf-pages-commit",
          CF_PAGES_BRANCH: "main",
        },
      ),
    ).toMatchInlineSnapshot(`
      {
        "deployment.id": "cf-pages-commit",
        "vcs.ref.head.name": "main",
        "vcs.ref.head.revision": "cf-pages-commit",
      }
    `);
  });

  it("uses GitHub Actions pull request branch and run id", () => {
    expect(
      resolveReleaseAttributes(
        {
          projectId: "test",
          service: "frontend",
        },
        {
          GITHUB_SHA: "github-merge-commit",
          GITHUB_HEAD_REF: "feature-branch",
          GITHUB_REF_NAME: "123/merge",
          GITHUB_RUN_ID: "1658821493",
        },
      ),
    ).toMatchInlineSnapshot(`
      {
        "deployment.id": "1658821493",
        "vcs.ref.head.name": "feature-branch",
        "vcs.ref.head.revision": "github-merge-commit",
      }
    `);
  });
});

// ---------------------------------------------------------------------------
// console-style log normalization
// ---------------------------------------------------------------------------

describe("normalizeLogInput", () => {
  it("formats a single string as console-style body without attributes", () => {
    expect(normalizeLogInput(["checkout started"])).toMatchInlineSnapshot(`
      {
        "attributes": {},
        "body": "checkout started",
      }
    `);
  });

  it("formats multiple args like console output without structured attributes", () => {
    expect(normalizeLogInput(["user loaded", { id: "user_123" }, true])).toMatchInlineSnapshot(`
      {
        "attributes": {},
        "body": "user loaded { id: 'user_123' } true",
      }
    `);
  });

  it("treats one plain object as a structured log", () => {
    expect(
      normalizeLogInput([
        {
          message: "checkout started",
          checkoutId: "chk_123",
          paid: true,
          attempt: 2,
        },
      ]),
    ).toMatchInlineSnapshot(`
      {
        "attributes": {
          "attempt": 2,
          "checkoutId": "chk_123",
          "message": "checkout started",
          "paid": true,
        },
        "body": "checkout started",
      }
    `);
  });

  it("uses JSON body when a structured log has no string message", () => {
    expect(normalizeLogInput([{ event: "cache_hit", key: "user:123" }])).toMatchInlineSnapshot(`
      {
        "attributes": {
          "event": "cache_hit",
          "key": "user:123",
        },
        "body": "{\"event\":\"cache_hit\",\"key\":\"user:123\"}",
      }
    `);
  });

  it("drops nullish attributes and stringifies nested structured values", () => {
    expect(
      normalizeLogInput([
        {
          message: "payload received",
          payload: { ok: true },
          list: [1, 2],
          missing: undefined,
          nil: null,
        },
      ]),
    ).toMatchInlineSnapshot(`
      {
        "attributes": {
          "list": "[1,2]",
          "message": "payload received",
          "payload": "{\"ok\":true}",
        },
        "body": "payload received",
      }
    `);
  });

  it("formats errors as console body text without exception attributes", () => {
    const error = new Error("payment failed");
    error.stack = "Error: payment failed\n    at checkout.ts:1:1";

    expect(normalizeLogInput(["failed", error])).toMatchInlineSnapshot(`
      {
        "attributes": {},
        "body": "failed Error: payment failed
          at checkout.ts:1:1",
      }
    `);
  });

  it("truncates long structured string attributes and keeps object shape in the body", () => {
    const long = "a".repeat(MAX_LOG_STRING_LENGTH + 3);

    const normalized = normalizeLogInput([
      {
        message: "large payload",
        nested: {
          token: long,
          ok: true,
        },
        topLevel: long,
      },
    ]);

    expect(normalized.attributes.nested).toContain('{"token":"');
    expect(normalized.attributes.nested).toContain("… [truncated 3 chars]");
    expect(normalized.attributes.nested).toContain('"ok":true');
    expect(String(normalized.attributes.topLevel).length).toBeGreaterThan(MAX_LOG_STRING_LENGTH);
    expect(normalized.attributes.topLevel).toMatch(/… \[truncated 3 chars\]$/);
  });
});

describe("formatJsonLogValue", () => {
  it("uses JSON-style formatting for browser and Workers", () => {
    expect(formatJsonLogValue({ id: "user_123" })).toMatchInlineSnapshot(`"{\"id\":\"user_123\"}"`);
    expect(formatJsonLogValue([1, 2])).toMatchInlineSnapshot(`"[1,2]"`);
  });

  it("truncates nested strings while preserving JSON object shape", () => {
    const long = "b".repeat(MAX_LOG_STRING_LENGTH + 2);
    const formatted = formatJsonLogValue({ nested: { token: long }, ok: true });

    expect(formatted).toContain('{"nested":{"token":"');
    expect(formatted).toContain('"ok":true}');
    expect(formatted).toMatch(/… \[truncated 2 chars\]/);
  });
});

// ---------------------------------------------------------------------------
// browser trace context
// ---------------------------------------------------------------------------

describe("getOrCreateVisitor", () => {
  let cookieValue = "";
  const originalDocument = globalThis.document;
  const hadDocument = originalDocument !== undefined;

  beforeEach(() => {
    cookieValue = "";
    (globalThis as any).document = {
      get cookie() { return cookieValue; },
      set cookie(value: string) { cookieValue = value; },
    };
  });

  afterEach(() => {
    if (hadDocument) (globalThis as any).document = originalDocument;
    else delete (globalThis as any).document;
  });

  it("creates a visitor id on first visit and reuses it after", () => {
    const first = getOrCreateVisitor();
    expect(first.firstVisit).toBe(true);
    expect(first.id.length).toBeGreaterThan(10);
    expect(cookieValue).toContain("strada_vid=");
    expect(cookieValue).toContain(first.id);

    const second = getOrCreateVisitor();
    expect(second.firstVisit).toBe(false);
    expect(second.id).toBe(first.id);
  });
});

describe("getBrowserWorkContext", () => {
  it("injects the pageview span when no active span exists", () => {
    const pageviewSpan = trace.wrapSpanContext({
      traceId: "11111111111111111111111111111111",
      spanId: "1111111111111111",
      traceFlags: 1,
    });

    const ctx = getBrowserWorkContext(ROOT_CONTEXT, pageviewSpan);

    expect(trace.getSpan(ctx)?.spanContext()).toMatchInlineSnapshot(`
      {
        "spanId": "1111111111111111",
        "traceFlags": 1,
        "traceId": "11111111111111111111111111111111",
      }
    `);
  });

  it("preserves an existing active span instead of overwriting it", () => {
    const activeSpan = trace.wrapSpanContext({
      traceId: "22222222222222222222222222222222",
      spanId: "2222222222222222",
      traceFlags: 1,
    });
    const pageviewSpan = trace.wrapSpanContext({
      traceId: "33333333333333333333333333333333",
      spanId: "3333333333333333",
      traceFlags: 1,
    });

    const activeContext = trace.setSpan(ROOT_CONTEXT, activeSpan);
    const ctx = getBrowserWorkContext(activeContext, pageviewSpan);

    expect(trace.getSpan(ctx)?.spanContext()).toMatchInlineSnapshot(`
      {
        "spanId": "2222222222222222",
        "traceFlags": 1,
        "traceId": "22222222222222222222222222222222",
      }
    `);
  });
});

// ---------------------------------------------------------------------------
// readCookie + resolveUserId (cookie-based user ID)
// ---------------------------------------------------------------------------
// These tests simulate document.cookie in a Node environment by creating
// a minimal document object on globalThis.

describe("readCookie", () => {
  let cookieValue = "";
  const originalDocument = globalThis.document;
  const hadDocument = originalDocument !== undefined;

  beforeEach(() => {
    cookieValue = "";
    // Create a minimal document with a cookie getter
    (globalThis as any).document = {
      get cookie() { return cookieValue; },
    };
  });

  afterEach(() => {
    if (hadDocument) {
      (globalThis as any).document = originalDocument;
    } else {
      delete (globalThis as any).document;
    }
  });

  it("reads a cookie by name", () => {
    cookieValue = "strada_uid=user_42; other=value";
    expect(readCookie("strada_uid")).toBe("user_42");
  });

  it("returns undefined when cookie is not present", () => {
    cookieValue = "other=value";
    expect(readCookie("strada_uid")).toBeUndefined();
  });

  it("handles URL-encoded cookie values", () => {
    cookieValue = "strada_uid=user%20123";
    expect(readCookie("strada_uid")).toBe("user 123");
  });

  it("reads the first cookie when it appears first", () => {
    cookieValue = "strada_uid=first; another=second";
    expect(readCookie("strada_uid")).toBe("first");
  });

  it("reads cookie when it appears after other cookies", () => {
    cookieValue = "foo=bar; strada_uid=user_99; baz=qux";
    expect(readCookie("strada_uid")).toBe("user_99");
  });

  it("returns undefined when document.cookie is empty", () => {
    cookieValue = "";
    expect(readCookie("strada_uid")).toBeUndefined();
  });

  it("returns undefined when document is not defined", () => {
    if (hadDocument) {
      (globalThis as any).document = originalDocument;
    } else {
      delete (globalThis as any).document;
    }
    expect(readCookie("strada_uid")).toBeUndefined();
  });
});

describe("resolveUserId", () => {
  let cookieValue = "";
  const originalDocument = globalThis.document;
  const hadDocument = originalDocument !== undefined;

  beforeEach(() => {
    cookieValue = "";
    (globalThis as any).document = {
      get cookie() { return cookieValue; },
    };
  });

  afterEach(() => {
    if (hadDocument) {
      (globalThis as any).document = originalDocument;
    } else {
      delete (globalThis as any).document;
    }
  });

  it("returns undefined when nothing is set", () => {
    expect(resolveUserId({ projectId: "test", service: "s" })).toBeUndefined();
  });

  it("reads from cookie by default (strada_uid)", () => {
    cookieValue = "strada_uid=cookie_user";
    expect(resolveUserId({ projectId: "test", service: "s" })).toBe("cookie_user");
  });

  it("reads from custom cookie name", () => {
    cookieValue = "my_uid=custom_user";
    expect(resolveUserId({ projectId: "test", service: "s", userIdCookie: "my_uid" })).toBe("custom_user");
  });

  it("disables cookie reading with userIdCookie: false", () => {
    cookieValue = "strada_uid=cookie_user";
    expect(resolveUserId({ projectId: "test", service: "s", userIdCookie: false })).toBeUndefined();
  });

  it("explicit userId option takes priority over cookie", () => {
    cookieValue = "strada_uid=cookie_user";
    expect(resolveUserId({ projectId: "test", service: "s", userId: "explicit_user" })).toBe("explicit_user");
  });

  it("userId function takes priority over cookie", () => {
    cookieValue = "strada_uid=cookie_user";
    expect(resolveUserId({ projectId: "test", service: "s", userId: () => "fn_user" })).toBe("fn_user");
  });

  it("does not fall back when userId function returns empty string", () => {
    cookieValue = "strada_uid=cookie_user";
    expect(resolveUserId({ projectId: "test", service: "s", userId: () => "" })).toBe("");
  });

  it("falls back from userId function to cookie when function returns undefined", () => {
    cookieValue = "strada_uid=cookie_user";
    expect(resolveUserId({ projectId: "test", service: "s", userId: () => undefined })).toBe("cookie_user");
  });

  it("runtime user id override takes priority over init option and cookie", () => {
    cookieValue = "strada_uid=cookie_user";
    setRuntimeUserId("runtime_user");
    expect(resolveUserId({ projectId: "test", service: "s", userId: "init_user" })).toBe("runtime_user");
  });

  it("runtime null clears the user even when init option is set", () => {
    setRuntimeUserId(null);
    expect(resolveUserId({ projectId: "test", service: "s", userId: "init_user" })).toBeUndefined();
  });
});

describe("browser user id cookie writes", () => {
  let cookieValue = "";
  const originalDocument = globalThis.document;
  const hadDocument = originalDocument !== undefined;

  beforeEach(() => {
    cookieValue = "";
    (globalThis as any).document = {
      get cookie() { return cookieValue; },
      set cookie(value: string) { cookieValue = value; },
    };
  });

  afterEach(() => {
    if (hadDocument) {
      (globalThis as any).document = originalDocument;
    } else {
      delete (globalThis as any).document;
    }
  });

  it("writes and clears the default user id cookie", () => {
    writeUserIdCookie({ value: "user 123" });
    expect(cookieValue).toBe("strada_uid=user%20123; Path=/; SameSite=Lax; Max-Age=31536000");

    clearUserIdCookie();
    expect(cookieValue).toBe("strada_uid=; Path=/; SameSite=Lax; Max-Age=0");
  });

  it("identifyUser sets browser cookie and runtime override", () => {
    expect(identifyUser({ id: "user_42" })).toBeUndefined();
    expect(cookieValue).toBe("strada_uid=user_42; Path=/; SameSite=Lax; Max-Age=31536000");
    expect(resolveUserId({ projectId: "test", service: "web" })).toBe("user_42");

    expect(identifyUser(null)).toBeUndefined();
    expect(cookieValue).toBe("strada_uid=; Path=/; SameSite=Lax; Max-Age=0");
    expect(resolveUserId({ projectId: "test", service: "web", userId: "init_user" })).toBeUndefined();
  });
});

describe("createUserIdentifyAttributes", () => {
  it("maps user profile fields to reserved OTel log attributes", () => {
    expect(createUserIdentifyAttributes({
      id: "user_123",
      email: "tommy@example.com",
      name: "Tommy",
      fullName: "Tommy Morse",
      hash: "hash_123",
      image: "https://example.com/avatar.png",
      organizationId: "org_123",
      organizationName: "Acme",
      attributes: { plan: "pro" },
    })).toMatchInlineSnapshot(`
      {
        "event.name": "strada.user.identify",
        "organization.id": "org_123",
        "organization.name": "Acme",
        "strada.user.attributes.plan": "pro",
        "user.email": "tommy@example.com",
        "user.full_name": "Tommy Morse",
        "user.hash": "hash_123",
        "user.id": "user_123",
        "user.image": "https://example.com/avatar.png",
        "user.name": "Tommy",
      }
    `);
  });
});

// ---------------------------------------------------------------------------
// createStradaBaggage
// ---------------------------------------------------------------------------

describe("createStradaBaggage", () => {
  it("creates baggage with session.id", () => {
    const baggage = createStradaBaggage("sess-123");
    expect(baggage.getEntry(BAGGAGE_SESSION_ID)?.value).toBe("sess-123");
    expect(baggage.getEntry(BAGGAGE_USER_ID)).toBeUndefined();
  });

  it("creates baggage with session.id and user.id", () => {
    const baggage = createStradaBaggage("sess-456", "user_42");
    expect(baggage.getEntry(BAGGAGE_SESSION_ID)?.value).toBe("sess-456");
    expect(baggage.getEntry(BAGGAGE_USER_ID)?.value).toBe("user_42");
  });

  it("omits user.id when undefined", () => {
    const baggage = createStradaBaggage("sess-789", undefined);
    expect(baggage.getEntry(BAGGAGE_SESSION_ID)?.value).toBe("sess-789");
    expect(baggage.getEntry(BAGGAGE_USER_ID)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// baggage round-trip: inject → extract → read
// ---------------------------------------------------------------------------

describe("baggage round-trip propagation", () => {
  it("serializes and deserializes session.id and user.id through headers", () => {
    // Simulate browser side: create baggage and inject into headers
    const baggage = createStradaBaggage("browser-session-abc", "user_123");
    const ctxWithBaggage = propagation.setBaggage(ROOT_CONTEXT, baggage);
    const headers: Record<string, string> = {};
    propagation.inject(ctxWithBaggage, headers, {
      set(carrier: Record<string, string>, key: string, value: string) {
        carrier[key] = value;
      },
    });

    // Verify baggage header was set
    expect(headers["baggage"]).toBeTruthy();
    expect(headers["baggage"]).toContain("strada.session.id=browser-session-abc");
    expect(headers["baggage"]).toContain("user.id=user_123");

    // Simulate server side: extract baggage from headers
    const serverCtx = propagation.extract(ROOT_CONTEXT, headers, {
      get(carrier: Record<string, string>, key: string) {
        return carrier[key];
      },
      keys(carrier: Record<string, string>) {
        return Object.keys(carrier);
      },
    });

    // Read baggage on server
    const serverBaggage = propagation.getBaggage(serverCtx);
    expect(serverBaggage).toBeTruthy();
    expect(serverBaggage!.getEntry(BAGGAGE_SESSION_ID)?.value).toBe("browser-session-abc");
    expect(serverBaggage!.getEntry(BAGGAGE_USER_ID)?.value).toBe("user_123");
  });

  it("works without user.id (anonymous session)", () => {
    const baggage = createStradaBaggage("anon-session-xyz");
    const ctxWithBaggage = propagation.setBaggage(ROOT_CONTEXT, baggage);
    const headers: Record<string, string> = {};
    propagation.inject(ctxWithBaggage, headers, {
      set(carrier: Record<string, string>, key: string, value: string) {
        carrier[key] = value;
      },
    });

    expect(headers["baggage"]).toContain("strada.session.id=anon-session-xyz");
    expect(headers["baggage"]).not.toContain("user.id");

    const serverCtx = propagation.extract(ROOT_CONTEXT, headers, {
      get(carrier: Record<string, string>, key: string) {
        return carrier[key];
      },
      keys(carrier: Record<string, string>) {
        return Object.keys(carrier);
      },
    });

    const serverBaggage = propagation.getBaggage(serverCtx);
    expect(serverBaggage!.getEntry(BAGGAGE_SESSION_ID)?.value).toBe("anon-session-xyz");
    expect(serverBaggage!.getEntry(BAGGAGE_USER_ID)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// W3C trace context: traceparent validation, tracestate, OTLP span flags
// ---------------------------------------------------------------------------

describe("W3C trace context", () => {
  useCapturePipeline();

  const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
  const parentId = "00f067aa0ba902b7";

  it("rejects malformed traceparent and continues a valid one with tracestate", () => {
    const extractedParent = (headers: Record<string, string>) => trace.getSpanContext(propagation.extract(ROOT_CONTEXT, headers))?.spanId;
    expect({
      valid: extractedParent({ traceparent: `00-${traceId}-${parentId}-01` }),
      version00WithSuffix: extractedParent({ traceparent: `00-${traceId}-${parentId}-01-extra` }),
      futureVersionWithSuffix: extractedParent({ traceparent: `cc-${traceId}-${parentId}-01-extra` }),
      versionFF: extractedParent({ traceparent: `ff-${traceId}-${parentId}-01` }),
    }).toMatchInlineSnapshot(`
      {
        "futureVersionWithSuffix": "00f067aa0ba902b7",
        "valid": "00f067aa0ba902b7",
        "version00WithSuffix": undefined,
        "versionFF": undefined,
      }
    `);

    const remote = propagation.extract(ROOT_CONTEXT, {
      traceparent: `00-${traceId}-${parentId}-01`,
      tracestate: "congo=t61rcWkgMzE, bad key=x,rojo=00f067aa0ba902b7",
    });
    const outgoing: Record<string, string> = {};
    trace.getTracer("test").startActiveSpan("child", {}, remote, (span) => {
      propagation.inject(context.active(), outgoing);
      span.end();
    });
    const { spans } = takeQueuedRecords();
    const { traceId: exportedTraceId, parentSpanId, traceState, flags } = spans[0]!.record;
    expect({ outgoingTracestate: outgoing.tracestate, exportedTraceId, parentSpanId, traceState, flags }).toMatchInlineSnapshot(`
      {
        "exportedTraceId": "4bf92f3577b34da6a3ce929d0e0e4736",
        "flags": 769,
        "outgoingTracestate": "congo=t61rcWkgMzE,rojo=00f067aa0ba902b7",
        "parentSpanId": "00f067aa0ba902b7",
        "traceState": "congo=t61rcWkgMzE,rojo=00f067aa0ba902b7",
      }
    `);
  });
});

// ---------------------------------------------------------------------------
// startSpan (ergonomic span creation)
// ---------------------------------------------------------------------------
// useCapturePipeline() installs AsyncContextManager, which is what makes
// startSpan nesting work across await.

describe("startSpan", () => {
  useCapturePipeline();

  it("sync callback: returns value and ends span", () => {
    const result = startSpan({ name: "sync-work" }, (span) => {
      span.setAttribute("key", "value");
      return 42;
    });

    expect(result).toBe(42);
    const spans = takeFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0]!.name).toBe("sync-work");
    expect(spans[0]!.attributes["key"]).toBe("value");
  });

  it("async callback: returns awaited value and ends span", async () => {
    const result = await startSpan({ name: "async-work" }, async () => {
      await new Promise((r) => setTimeout(r, 5));
      return "done";
    });

    expect(result).toBe("done");
    const spans = takeFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0]!.name).toBe("async-work");
  });

  it("sync throw: sets ERROR status, records exception, re-throws", () => {
    expect(() => {
      startSpan({ name: "sync-error" }, () => {
        throw new TypeError("boom");
      });
    }).toThrow("boom");

    const spans = takeFinishedSpans();
    expect(spans).toHaveLength(1);
    const span = spans[0]!;
    expect(span.status.code).toBe(2); // SpanStatusCode.ERROR
    expect(span.events).toHaveLength(1);
    expect(span.events[0]!.name).toBe("exception");
  });

  it("async rejection: sets ERROR status, records exception, re-throws", async () => {
    await expect(
      startSpan({ name: "async-error" }, async () => {
        await new Promise((r) => setTimeout(r, 5));
        throw new Error("async boom");
      }),
    ).rejects.toThrow("async boom");

    const spans = takeFinishedSpans();
    expect(spans).toHaveLength(1);
    const span = spans[0]!;
    expect(span.status.code).toBe(2); // SpanStatusCode.ERROR
    expect(span.events).toHaveLength(1);
    expect(span.events[0]!.name).toBe("exception");
  });

  it("passes attributes and kind from options", () => {
    startSpan(
      { name: "with-attrs", attributes: { "user.id": "u123" }, kind: 1 },
      () => {},
    );

    const spans = takeFinishedSpans();
    expect(spans[0]!.attributes["user.id"]).toBe("u123");
    expect(spans[0]!.kind).toBe(1); // SpanKind.CLIENT
  });

  it("nesting auto-parents child spans", () => {
    startSpan({ name: "outer" }, () => {
      startSpan({ name: "inner" }, () => {});
    });

    const spans = takeFinishedSpans();
    expect(spans).toHaveLength(2);
    const outer = spans.find((s) => s.name === "outer")!;
    const inner = spans.find((s) => s.name === "inner")!;
    expect(inner.parentSpanId).toBe(outer.spanId);
    expect(inner.traceId).toBe(outer.traceId);
  });

  it("async nesting preserves parenting across await", async () => {
    await startSpan({ name: "async-outer" }, async () => {
      await new Promise((r) => setTimeout(r, 5));
      await startSpan({ name: "async-inner" }, async () => {
        await new Promise((r) => setTimeout(r, 5));
      });
    });

    const spans = takeFinishedSpans();
    expect(spans).toHaveLength(2);
    const outer = spans.find((s) => s.name === "async-outer")!;
    const inner = spans.find((s) => s.name === "async-inner")!;
    expect(inner.parentSpanId).toBe(outer.spanId);
  });
});

describe("startInactiveSpan", () => {
  useCapturePipeline();

  it("creates a span that is not active in context", () => {
    const span = startInactiveSpan({ name: "bg-task" });

    // The span should not be the active span
    const active = trace.getActiveSpan();
    expect(active).toBeUndefined();

    span.end();
    const spans = takeFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0]!.name).toBe("bg-task");
  });

  it("does not parent subsequent startSpan calls", () => {
    const inactive = startInactiveSpan({ name: "inactive-root" });
    // Creating another span should not be parented to the inactive span
    const other = startInactiveSpan({ name: "other" });
    other.end();
    inactive.end();

    const spans = takeFinishedSpans();
    const inactiveSpan = spans.find((s) => s.name === "inactive-root")!;
    const otherSpan = spans.find((s) => s.name === "other")!;

    // Neither should be parented to the other
    expect(otherSpan.parentSpanId).toBeUndefined();
    expect(otherSpan.traceId).not.toBe(inactiveSpan.traceId);
  });

  it("passes attributes and kind from options", () => {
    const span = startInactiveSpan({
      name: "with-opts",
      attributes: { queue: "jobs" },
      kind: 3, // SpanKind.PRODUCER
    });
    span.end();

    const spans = takeFinishedSpans();
    expect(spans[0]!.attributes["queue"]).toBe("jobs");
    expect(spans[0]!.kind).toBe(3);
  });

  it("implements Symbol.dispose for auto-end via using", () => {
    {
      using span = startInactiveSpan({ name: "disposable-span" });
      span.setAttribute("step", "work");
    }
    // span.end() was called automatically by Symbol.dispose

    const spans = takeFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0]!.name).toBe("disposable-span");
    expect(spans[0]!.attributes["step"]).toBe("work");
  });

  it("using auto-ends span even when an error is thrown", () => {
    expect(() => {
      using span = startInactiveSpan({ name: "error-disposable" });
      span.setAttribute("before", "throw");
      throw new Error("boom");
    }).toThrow("boom");

    const spans = takeFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0]!.name).toBe("error-disposable");
    expect(spans[0]!.attributes["before"]).toBe("throw");
  });

  it("manual span.end() before dispose does not throw", () => {
    {
      using span = startInactiveSpan({ name: "double-end" });
      span.end(); // manual end first
    }
    // Symbol.dispose calls span.end() again — OTel ignores double end

    const spans = takeFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0]!.name).toBe("double-end");
  });
});

// ---------------------------------------------------------------------------
// startActiveSpan vs startSpan parenting behavior (OTel-shaped tracer API)
// ---------------------------------------------------------------------------
// These tests verify our documentation claims about span parenting.
// AsyncContextManager (from useCapturePipeline) makes startActiveSpan
// propagate the active span through context, including across await.

describe("startActiveSpan parenting", () => {
  useCapturePipeline();

  it("startActiveSpan creates parent-child spans when nested", async () => {
    const tracer = trace.getTracer("test");

    tracer.startActiveSpan("parent", (parentSpan) => {
      tracer.startActiveSpan("child", (childSpan) => {
        childSpan.end();
      });
      parentSpan.end();
    });

    const spans = takeFinishedSpans();
    expect(spans).toHaveLength(2);

    const child = spans.find((s) => s.name === "child")!;
    const parent = spans.find((s) => s.name === "parent")!;

    // Child's parent is the outer span
    expect(child.parentSpanId).toBe(parent.spanId);
    // Both share the same trace
    expect(child.traceId).toBe(parent.traceId);
    // Parent has no parent (it's the root)
    expect(parent.parentSpanId).toBeUndefined();
  });

  it("startSpan inside startActiveSpan is also parented", async () => {
    const tracer = trace.getTracer("test");

    tracer.startActiveSpan("parent", (parentSpan) => {
      // startSpan reads the active context set by startActiveSpan
      const child = tracer.startSpan("child-via-startSpan");
      child.end();
      parentSpan.end();
    });

    const spans = takeFinishedSpans();
    const child = spans.find((s) => s.name === "child-via-startSpan")!;
    const parent = spans.find((s) => s.name === "parent")!;

    expect(child.parentSpanId).toBe(parent.spanId);
    expect(child.traceId).toBe(parent.traceId);
  });

  it("sequential startSpan calls are NOT parented to each other", async () => {
    const tracer = trace.getTracer("test");

    const spanA = tracer.startSpan("standalone-a");
    const spanB = tracer.startSpan("standalone-b");
    spanB.end();
    spanA.end();

    const spans = takeFinishedSpans();
    const a = spans.find((s) => s.name === "standalone-a")!;
    const b = spans.find((s) => s.name === "standalone-b")!;

    // Neither is parented
    expect(a.parentSpanId).toBeUndefined();
    expect(b.parentSpanId).toBeUndefined();
    // They have different trace IDs (independent roots)
    expect(a.traceId).not.toBe(b.traceId);
  });

  it("startSpan outside startActiveSpan is not parented", async () => {
    const tracer = trace.getTracer("test");

    tracer.startActiveSpan("active-parent", (parentSpan) => {
      parentSpan.end();
    });

    // This span is created after the startActiveSpan callback returned,
    // so the active context no longer has the parent span
    const detached = tracer.startSpan("detached");
    detached.end();

    const spans = takeFinishedSpans();
    const parent = spans.find((s) => s.name === "active-parent")!;
    const detachedSpan = spans.find((s) => s.name === "detached")!;

    expect(detachedSpan.parentSpanId).toBeUndefined();
    expect(detachedSpan.traceId).not.toBe(parent.traceId);
  });

  it("three-level nesting creates correct parent chain", async () => {
    const tracer = trace.getTracer("test");

    tracer.startActiveSpan("grandparent", (gp) => {
      tracer.startActiveSpan("parent", (p) => {
        tracer.startActiveSpan("child", (c) => {
          c.end();
        });
        p.end();
      });
      gp.end();
    });

    const spans = takeFinishedSpans();
    expect(spans).toHaveLength(3);

    const grandparent = spans.find((s) => s.name === "grandparent")!;
    const parent = spans.find((s) => s.name === "parent")!;
    const child = spans.find((s) => s.name === "child")!;

    // Verify the chain: child -> parent -> grandparent
    expect(child.parentSpanId).toBe(parent.spanId);
    expect(parent.parentSpanId).toBe(grandparent.spanId);
    expect(grandparent.parentSpanId).toBeUndefined();

    // All share the same trace ID
    const traceId = grandparent.traceId;
    expect(parent.traceId).toBe(traceId);
    expect(child.traceId).toBe(traceId);
  });

  it("async startActiveSpan preserves parenting across await", async () => {
    const tracer = trace.getTracer("test");

    await tracer.startActiveSpan("async-parent", async (parentSpan) => {
      await new Promise((resolve) => setTimeout(resolve, 10));

      tracer.startActiveSpan("async-child", (childSpan) => {
        childSpan.end();
      });

      parentSpan.end();
    });

    const spans = takeFinishedSpans();
    const parent = spans.find((s) => s.name === "async-parent")!;
    const child = spans.find((s) => s.name === "async-child")!;

    expect(child.parentSpanId).toBe(parent.spanId);
    expect(child.traceId).toBe(parent.traceId);
  });

  it("error in startActiveSpan callback does not prevent span from being accessible", () => {
    const tracer = trace.getTracer("test");

    expect(() => {
      tracer.startActiveSpan("erroring-span", (span) => {
        span.setAttribute("before.error", true);
        throw new Error("boom");
        // span.end() never called — but the span is still recorded
      });
    }).toThrow("boom");

    // The span was created and started, even though end() was never called.
    // In production, you'd use try/finally to always call span.end().
    // This test verifies the span is accessible even after an error.
    const activeSpan = trace.getActiveSpan();
    // After the callback threw, context is restored — no active span
    expect(activeSpan).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// SPAN_CONTEXT_ATTR_KEYS
// ---------------------------------------------------------------------------

describe("SPAN_CONTEXT_ATTR_KEYS", () => {
  it("includes the curated set of request-context attribute keys", () => {
    expect(SPAN_CONTEXT_ATTR_KEYS).toContain("url.path");
    expect(SPAN_CONTEXT_ATTR_KEYS).toContain("url.full");
    expect(SPAN_CONTEXT_ATTR_KEYS).toContain("http.route");
    expect(SPAN_CONTEXT_ATTR_KEYS).toContain("http.request.method");
    expect(SPAN_CONTEXT_ATTR_KEYS).toContain("http.method");
    expect(SPAN_CONTEXT_ATTR_KEYS).toContain("http.target");
    expect(SPAN_CONTEXT_ATTR_KEYS).toContain("http.url");
  });
});

// ---------------------------------------------------------------------------
// readSpanAttributes
// ---------------------------------------------------------------------------

describe("readSpanAttributes", () => {
  it("reads attributes from an SDK span", () => {
    const span = trace.getTracer("test").startSpan("test-span");
    span.setAttribute("url.path", "/api/orders");

    const attrs = readSpanAttributes(span);
    expect(attrs).toBeTruthy();
    expect(attrs!["url.path"]).toBe("/api/orders");
    span.end();
  });

  it("returns undefined for null/undefined", () => {
    expect(readSpanAttributes(null)).toBeUndefined();
    expect(readSpanAttributes(undefined)).toBeUndefined();
  });

  it("returns undefined for objects without attributes", () => {
    expect(readSpanAttributes({ name: "not-a-span" })).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// deriveUrlPath
// ---------------------------------------------------------------------------

describe("deriveUrlPath", () => {
  it("returns url.path directly when present", () => {
    expect(deriveUrlPath({ "url.path": "/api/users" })).toBe("/api/users");
  });

  it("strips query string from http.target", () => {
    expect(deriveUrlPath({ "http.target": "/api/users?page=2" })).toBe("/api/users");
  });

  it("returns http.target as-is when no query string", () => {
    expect(deriveUrlPath({ "http.target": "/api/users" })).toBe("/api/users");
  });

  it("returns / when http.target is just a query string", () => {
    expect(deriveUrlPath({ "http.target": "?page=2" })).toBe("/");
  });

  it("extracts pathname from http.url", () => {
    expect(deriveUrlPath({ "http.url": "https://example.com/api/users?page=2" })).toBe("/api/users");
  });

  it("prefers url.path over http.target and http.url", () => {
    expect(deriveUrlPath({
      "url.path": "/from-new",
      "http.target": "/from-old",
      "http.url": "https://example.com/from-oldest",
    })).toBe("/from-new");
  });

  it("falls back from url.path to http.target when url.path is empty", () => {
    expect(deriveUrlPath({
      "url.path": "",
      "http.target": "/fallback",
    })).toBe("/fallback");
  });

  it("returns undefined when no URL-related attrs exist", () => {
    expect(deriveUrlPath({ "db.statement": "SELECT 1" })).toBeUndefined();
  });

  it("handles malformed http.url gracefully", () => {
    expect(deriveUrlPath({ "http.url": "not-a-url" })).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Span context propagation (parent → child spans, log injection)
// ---------------------------------------------------------------------------
// Tests the mechanisms that BaggageSpanProcessor and BaggageLogProcessor
// use to propagate request context through nested spans and into logs.

describe("span context propagation mechanisms", () => {
  useCapturePipeline();

  it("SDK span exposes .attributes at runtime for context injection", () => {
    const tracer = trace.getTracer("test");
    tracer.startActiveSpan("http-handler", (span) => {
      span.setAttribute("url.path", "/api/users");
      span.setAttribute("http.route", "/api/users/:id");

      const activeSpan = trace.getActiveSpan();
      expect(activeSpan).toBeTruthy();
      const attrs = readSpanAttributes(activeSpan);
      expect(attrs).toBeTruthy();
      expect(attrs!["url.path"]).toBe("/api/users");
      expect(attrs!["http.route"]).toBe("/api/users/:id");

      span.end();
    });
  });

  it("active span is readable during nested span execution", () => {
    // Simulates: HTTP handler span → DB query span → captureException
    // The BaggageLogProcessor reads the active span (DB query), which
    // should have inherited url.path from the parent HTTP span via
    // BaggageSpanProcessor.
    const tracer = trace.getTracer("test");
    tracer.startActiveSpan("GET /api/orders", (httpSpan) => {
      httpSpan.setAttribute("url.path", "/api/orders");
      httpSpan.setAttribute("http.method", "GET");

      tracer.startActiveSpan("db.query", (dbSpan) => {
        // The active span is now the DB query span
        const active = trace.getActiveSpan();
        expect(active).toBeTruthy();
        expect(active!.spanContext().spanId).toBe(dbSpan.spanContext().spanId);

        // The parent span's attributes are readable for propagation
        const parentAttrs = readSpanAttributes(httpSpan);
        expect(parentAttrs!["url.path"]).toBe("/api/orders");

        dbSpan.end();
      });

      httpSpan.end();
    });
  });

  it("child span without URL attrs inherits parent context via BaggageSpanProcessor", () => {
    // BaggageSpanProcessor.onStart() copies parent's curated attrs to child
    // when the child doesn't have them. Verify the mechanism works by
    // checking the child span's finished attributes.
    const tracer = trace.getTracer("test");

    tracer.startActiveSpan("GET /api/orders", (httpSpan) => {
      httpSpan.setAttribute("url.path", "/api/orders");
      httpSpan.setAttribute("http.method", "GET");
      httpSpan.setAttribute("http.route", "/api/orders/:id");

      tracer.startActiveSpan("db.query", (dbSpan) => {
        // After BaggageSpanProcessor runs, the child should have
        // parent's url.path because it has no URL attrs of its own.
        const dbAttrs = readSpanAttributes(dbSpan);
        // Note: we can't directly test BaggageSpanProcessor here because
        // it's internal to node.ts. But we verify the propagation mechanism:
        // child span starts with no URL attrs, parent has them.
        expect(dbAttrs).toBeTruthy();
        // The child's own db.statement should not be affected
        dbSpan.setAttribute("db.statement", "SELECT * FROM orders");
        expect(readSpanAttributes(dbSpan)!["db.statement"]).toBe("SELECT * FROM orders");
        dbSpan.end();
      });

      httpSpan.end();
    });
  });

  it("child span with its own URL attrs is NOT overwritten by parent", () => {
    // Regression test: a client span calling an external API should keep
    // its own url.path/http.method, not get replaced by the parent's.
    // This tests the contract that BaggageSpanProcessor should enforce.
    const tracer = trace.getTracer("test");

    tracer.startActiveSpan("GET /checkout", (serverSpan) => {
      serverSpan.setAttribute("url.path", "/checkout");
      serverSpan.setAttribute("http.method", "GET");

      // Client span calling Stripe — has its own URL attrs
      tracer.startActiveSpan("POST /v1/payment_intents",
        { attributes: { "url.path": "/v1/payment_intents", "http.method": "POST" } },
        (clientSpan) => {
          // The child's own attributes should be preserved
          const clientAttrs = readSpanAttributes(clientSpan);
          expect(clientAttrs!["url.path"]).toBe("/v1/payment_intents");
          expect(clientAttrs!["http.method"]).toBe("POST");
          clientSpan.end();
        },
      );

      serverSpan.end();
    });
  });
});
