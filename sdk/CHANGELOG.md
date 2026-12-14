# Changelog

## 0.12.0

1. **Local projects** — a `projectId` that starts with `local-` sends telemetry to `strada dev` on your machine instead of strada.sh. No endpoint and no token needed, and export stays on in dev mode (`import.meta.hot`), because the data never leaves the machine:

   ```ts
   import { initStrada } from "@strada.sh/sdk"

   initStrada({ projectId: "local-my-app", service: "api" })
   // sends to http://127.0.0.1:7872/local-my-app/v1/batch
   ```

   Start the server with `strada dev` and query with the same commands as cloud projects, e.g. `strada issues list -p local-my-app`.

## 0.11.0

1. **`userId` option for `track()` and `captureException()`** — set `user.id` on an event or error without wrapping the call in a baggage context:

   ```ts
   import { captureException, track } from "@strada.sh/sdk"

   track("task_started", { org_id: org.id }, { userId: session.userId })
   captureException(error, { userId: job.userId, tags: { handler: "export" } })
   ```

   It lands in the same `user.id` attribute that baggage and the browser cookie set, so the record joins `otel_users`. Use it where the user is known but there is no request context: Durable Object alarms, queue consumers, cron jobs. An explicit `userId` wins over the user from baggage or the browser cookie.

## 0.10.0

1. **Fewer ingest requests** — every flush is now **one request** to `/v1/batch` with spans, logs, and metrics together, instead of one request per signal to `/v1/traces`, `/v1/logs`, and `/v1/metrics`.

2. **Debounced flush on Cloudflare Workers and Vercel** — the `waitUntil` flush now waits until no record arrived for 100ms (at most 1s). Before, every span that ended after an `await` sent its own request, so a request with 6 spans cost 6 ingest requests. Now it costs one, and concurrent requests in the same isolate share it too. Workers bill CPU time, not wall time, so the wait is free.

   ```
   before: span ─► POST /v1/traces   span ─► POST /v1/traces   log ─► POST /v1/logs
   after:  span, span, log ──(100ms idle)──► POST /v1/batch
   ```

   No code changes needed. Requires the Strada collector with `/v1/batch` (live on strada.sh). Self-hosted collectors must be updated first.

3. **A slow observable metric callback no longer delays logs and spans** — metric collection stops at `telemetry.metrics.exportTimeoutMillis`, and the batch is sent without metrics.

## 0.9.1

1. **Fixed Cloudflare Workers crash on every request** — in 0.8.0 and 0.9.0, a Worker whose runtime exports `tracing.enterSpan` threw `TypeError: Illegal invocation` from `startActiveSpan()` / `startSpan()`, so every traced request failed with error 1101. The native Cloudflare span bridge now works.

## 0.9.0

1. **Automatic spans with `node:diagnostics_channel`** — opt-in integrations from `@strada.sh/sdk/instrument`. No module patching, no preload, no extra packages. Works with any import order and in bundled apps (Vite, Next):

   ```ts
   import { initStrada } from '@strada.sh/sdk'
   import { fetchSpans, httpClientSpans, httpServerSpans, mysql2Spans, redisSpans } from '@strada.sh/sdk/instrument'

   initStrada({
     projectId: '01JTHG5M7XPQR8KNCZ0W4D',
     service: 'api',
     integrations: [fetchSpans(), httpClientSpans(), httpServerSpans(), mysql2Spans(), redisSpans()],
   })
   ```

   | Integration | What it records |
   | --- | --- |
   | `fetchSpans()`, `httpClientSpans()` | client spans for outgoing requests, with `traceparent` and `baggage` headers added. `httpClientSpans()` needs Node 22.12+ |
   | `httpServerSpans()` | a server span per incoming request, active for the whole handler, parented to the incoming `traceparent` |
   | `mysql2Spans()`, `redisSpans()`, `mongooseSpans()` | database client spans with `db.*` attributes (mysql2 3.20+, redis 5.12+, ioredis 5.11+, mongoose 9.7+) |
   | `graphqlSpans()`, `aiSpans()`, `h3Spans()` | graphql 17+, AI SDK 7+ GenAI spans with token usage, h3 v2 with `tracingPlugin()` |
   | `pinoLogs()` | every pino 9.10+ log line becomes an OTel log record, correlated to the active span |

   Spans from these integrations are active inside the traced call, so nested spans, logs, and errors attach to them. Nothing is enabled by default. Write your own integration for any library that publishes a `TracingChannel`: an integration is `{ name, setup() }`, where `setup()` returns the teardown that `shutdown()` runs. See https://strada.sh/docs/instrumentation.

2. **W3C `tracestate` support** — the header is read, sent to downstream requests, and stored on spans. New exports `createTraceState()` and the `TraceState` type, the same as in `@opentelemetry/api`. Spans also export their trace `flags`, so `TraceFlags` in `otel_traces` is no longer always `0`.

3. **Cloudflare Workers export per invocation** — each invocation exports its own records, and the SDK starts no timers in Workers. A flush no longer waits for another request's export. Metrics export with the invocation that recorded them, and only series that changed are sent. Before, a shared export chain could delay or lose telemetry, and every flush sent all metrics again.

4. **`registerOpenTelemetry()` is all or nothing and never throws** — if another OTel SDK already owns one global, or a registration step throws, it rolls back every global it set and returns the error.

5. **Browser: tab switches rejoin a page trace** — when a hidden tab is visible again, the SDK starts a `pageview.resume` span. Events and errors after a tab switch get a parent trace again. It is not a `pageview`, so page analytics do not count a tab switch as a hit.

6. **Fixed lost batches on page close** — the 64 KiB `keepalive` limit is now checked in bytes, not characters. Batches with many non-ASCII characters are no longer dropped.

7. **Fixed re-init after `shutdown()`** — metrics no longer export old cumulative values again, and instruments stop collecting while the SDK is not exporting. On Node, `shutdown()` removes the `uncaughtException`, `unhandledRejection`, and `beforeExit` handlers, so a later `initStrada()` can change `captureUncaughtErrors`.

8. **Stricter `traceparent` parsing** — a version `00` header with extra fields after the flags is rejected, as the W3C spec requires.

## 0.8.0

1. **Zero dependencies** — the SDK implements the OpenTelemetry API itself and exports OTLP JSON with `fetch`. The install drops about 25 MB of OpenTelemetry and protobuf packages. The API stays OpenTelemetry-shaped: `trace`, `context`, `propagation`, `logs`, `metrics`, `SpanStatusCode`, `SpanKind`, and `SeverityNumber` work like `@opentelemetry/api`. Metrics now also work on Cloudflare Workers.

2. **`@strada.sh/sdk/otel` bridge** — register Strada as the global provider for OTel instrumentations and libraries that import `@opentelemetry/api`:

   ```ts
   import { initStrada } from '@strada.sh/sdk'
   import { registerOpenTelemetry } from '@strada.sh/sdk/otel'

   initStrada({ projectId: '01JTHG5M7XPQR8KNCZ0W4D', service: 'api' })
   registerOpenTelemetry()
   ```

3. **New `captureUncaughtErrors: false` option** — skips the uncaught error handlers, for CLIs that own their crash handling.

4. **No `SIGINT` / `SIGTERM` handlers** — Ctrl+C exits normally. Call `await flush()` in your own shutdown handler. `beforeExit` still flushes.

5. **Errors from a `KnownError` class are ignored** — they are not captured as issues.

6. **Privacy and transport** — no `host.*` / `process.*` resource detection, so hostname and OS username are never sent. Keep-alive connections are reused between flushes.

7. **Removed** — `diag`, the `debug` option, and OTel SDK config types. `telemetry.*` now takes `scheduledDelayMillis`, `maxExportBatchSize`, `maxQueueSize`, `exportTimeoutMillis`, and `exportIntervalMillis`. `@strada.sh/light` is deprecated; use `@strada.sh/sdk`.

## 0.7.0

1. **Unique visitors** — the browser SDK writes cookie `strada_vid` (`visitor.id`) on first pageview. `strada_uid` stays the signed-in account (`user.id`). Login and logout do not touch `strada_vid`. No localStorage.

   Tab focus no longer starts an extra pageview. SPA navigations use the Navigation API only, and only `sameDocument` navigations, so a full page load is not counted twice. `identifyUser()` updates `strada_uid` without restarting the active pageview.

2. **Telemetry never throws into application code** — high-level SDK calls catch internally and return the failure instead of throwing it:

   ```ts
   const error = captureException(err)
   if (error) {
     // optional. The SDK already logged it once.
   }
   ```

   | Function | Returns |
   | --- | --- |
   | `captureException()`, `track()`, `trackPageview()`, `identifyUser()`, `initStrada()` | `Error \| undefined` |
   | `flush()`, `shutdown()` | `Promise<Error \| undefined>` |

   Almost every call site can ignore the return value. Failures are also logged once with `console.warn`, deduplicated by message. `startSpan()` still re-throws: it wraps your callback, records the exception on the span, and leaves app control flow unchanged.

3. **A blank `projectId` disables export** — missing env vars or secrets no longer post to `https://-ingest.strada.sh`. Call `initStrada()` unconditionally:

   ```ts
   initStrada({
     projectId: env.STRADA_PROJECT_ID, // "" while the secret is missing
     token: env.STRADA_TOKEN,
     service: "my-worker",
   })

   track("thing_happened", { ok: true }) // no guard, no request
   ```

   An explicit `endpoint` (a local collector) still exports without a projectId.

## 0.6.0

1. **`trackPageview()` for server-side pageviews** — emit a zero-duration `pageview` span from Node or Cloudflare Workers. It lands in the same analytics materialized views as browser pageviews, so bots, AI crawlers, JS-blocked visitors, and SSR-only pages show up in analytics:

   ```ts
   import { initStrada, trackPageview } from "@strada.sh/sdk"

   app.use((req, res, next) => {
     trackPageview({
       path: req.path,
       url: req.url,
       referrer: req.headers.referer,
     })
     next()
   })
   ```

   Cloudflare Workers:

   ```ts
   export default {
     fetch(request, env) {
       initStrada({ projectId: "...", service: "docs", token: env.STRADA_TOKEN })
       const url = new URL(request.url)
       trackPageview({ path: url.pathname, url: url.href })
     },
   }
   ```

   `session.id` and `user.id` come from W3C Baggage when not passed. Relative URLs are parsed safely; only absolute URLs set `url.full`.

2. **Cloudflare native tracing bridge** — when `tracing.enterSpan` is available (workerd 2026-06-16+), every `startActiveSpan()` also creates a Cloudflare native span. Custom OTel spans then appear in the Cloudflare trace waterfall next to auto-instrumented KV, D1, and fetch spans.

   Auto-enabled at runtime. Disable with `cloudflareTracing: false`:

   ```ts
   initStrada({
     projectId: "...",
     token: env.STRADA_TOKEN,
     cloudflareTracing: false,
   })
   ```

3. **Better Auth plugin reports API errors** — `strataBetterAuth()` now calls `captureException` on Better Auth `onAPIError` failures, tagged `source: better-auth`.

## 0.5.0

1. **Automatic request context propagation into errors and logs** -- `captureException()` and manual log records inside HTTP handlers now automatically carry `url.path`, `http.route`, `http.method`, and other request-scoped attributes without any app code. `BaggageLogProcessor` reads curated attributes from the active span and injects them into every log record:

   ```ts
   app.get('/api/orders', async (req, res) => {
     // The HTTP handler span has url.path="/api/orders"
     // Any error captured here automatically includes it
     captureException(new Error('out of stock'))
     // → error row in otel_errors has Tags["url.path"] = "/api/orders"
   })
   ```

   This works for all server runtimes (Node, Cloudflare Workers). Nested child spans (DB queries, HTTP client calls) inherit parent request context unless they have their own URL attributes.

2. **Child span attributes no longer overwritten by parent** -- `BaggageSpanProcessor` was unconditionally copying parent attributes to child spans, overwriting the child's own values. For example, a client span `POST /v1/payment_intents` inside a server handler `GET /checkout` would incorrectly show the parent's `url.path`. Fixed by checking `hasOwnProperty` on the child span before setting parent values.

3. **Old HTTP semconv normalization** -- spans using old OpenTelemetry semantic conventions (`http.target`, `http.url`) now get `url.path` derived automatically. `http.target` gets its query string stripped; `http.url` gets parsed and the pathname extracted. Both `BaggageSpanProcessor` and `BaggageLogProcessor` apply this normalization as a fallback.

4. **Telemetry export disabled by default in dev mode** -- when `import.meta.hot` is truthy (Vite, Webpack HMR, RSC dev servers), telemetry is no longer sent to the ingest endpoint. Local OTel providers still work so `trace.getTracer()` and `logs.getLogger()` function during development; only the network export is suppressed. Override with `enabled: true` to force export in dev, or `enabled: false` to disable everywhere:

   ```ts
   initStrada({
     projectId: '...',
     enabled: true, // force export even in dev
   })
   ```

## 0.4.0

1. **Better Auth integration plugin** -- new `@strada.sh/sdk/better-auth` export provides a type-only Better Auth plugin that tracks auth lifecycle events (signup, login, logout) and sets the `strada_uid` cookie for browser SDK user correlation:

   ```ts
   import { strataBetterAuth } from '@strada.sh/sdk/better-auth'

   const auth = betterAuth({
     plugins: [
       strataBetterAuth({
         includeUserDetails: true, // track email and name in events
       }),
     ],
   })
   ```

   The plugin emits structured OTel log events for each auth action with user details, auth method, and provider. Cookie setting uses the `{ headers }` return mechanism from after hooks, not `ctx.setCookie()`.

2. **`identifyUser()` for server-side user profiles** -- emit user profile telemetry from trusted server runtimes. Profile fields (email, name, image, organization) are sent as a reserved `strada.user.identify` OTLP log event and stored in the `otel_users` table:

   ```ts
   import { identifyUser } from '@strada.sh/sdk'

   identifyUser({
     id: 'user_123',
     email: 'alice@example.com',
     name: 'Alice',
     organizationId: 'org_456',
   })
   ```

   Available in Node, Cloudflare Workers, and browser runtimes. Browser calls only update the local cookie; profile writes require server-side calls.

3. **Fixed cookie setting in Better Auth after hooks** -- the plugin was calling `ctx.setCookie()` which is undefined at runtime in Better Auth's `HookEndpointContext`. Now correctly returns `{ headers }` with serialized Set-Cookie headers.

## 0.3.0

1. **`startSpan` convenience helper** -- Sentry-style ergonomic span creation without tracer ceremony. Auto-ends the span, auto-records exceptions with ERROR status, and auto-parents child spans via context propagation:

   ```ts
   const result = await startSpan({ name: 'checkout' }, async (span) => {
     span.setAttribute('order.id', 'ord_123')
     return await processOrder()
   })
   ```

   Handles both sync and async callbacks. Errors are recorded on the span and re-thrown. All standard OTel `SpanOptions` (links, startTime, root, kind, attributes) are passed through.

2. **`startInactiveSpan` for background work** -- creates a span without setting it active in context, so it does not parent subsequent child spans. Returns a `DisposableSpan` that supports the `using` keyword for automatic cleanup:

   ```ts
   {
     using span = startInactiveSpan({ name: 'bg-task' })
     span.setAttribute('queue', 'jobs')
   } // span.end() called automatically via Symbol.dispose
   ```

   Also works with manual `span.end()` calls. Calling `end()` twice is silently ignored.

3. **Dev mode auto-detection for faster flush** -- when `import.meta.hot` is truthy (Vite, Webpack HMR, RSC dev servers), batch processors use 500ms flush intervals for traces and logs (down from 5s default) and 2s for metrics (down from 10s). Logs, errors, and spans appear almost instantly during development. No config change needed; production behavior is unchanged.

## 0.2.0

1. **Vite release metadata plugin** -- new `@strada.sh/sdk/vite` export injects commit, branch, and deployment info into browser builds automatically. No manual `initStrada({ release })` needed:

   ```ts
   // vite.config.ts
   import { stradaVitePlugin } from '@strada.sh/sdk/vite'

   export default {
     plugins: [stradaVitePlugin()],
   }
   ```

   Reads platform-provided variables (Vercel, Cloudflare Pages, GitHub Actions, Netlify) at build time, falls back to local git. Injects `service.version`, `vcs.ref.head.revision`, `vcs.ref.head.name`, and `deployment.id` as OTel resource attributes.

2. **Server-side ingest token support** -- `initStrada({ token })` sends an `Authorization: Bearer` header on every OTLP export request. Server SDKs (Node, Cloudflare Workers) use this for authenticated ingest. Browser builds intentionally ignore `token` to avoid leaking secrets:

   ```ts
   // Node / Workers
   initStrada({
     projectId: '...',
     token: process.env.STRADA_TOKEN,
   })
   ```

3. **`enabled` flag to disable telemetry export** -- initialize with `enabled: false` to keep OTel providers active without attaching OTLP exporters. Useful for dev servers where HMR traffic shouldn't pollute ingest:

   ```ts
   initStrada({
     projectId: '...',
     enabled: !import.meta.hot,
   })
   ```

4. **Unhandled errors now annotate the active span** -- `captureException()` still emits a log record (the primary path), but unhandled errors also set `ERROR` status and record an `exception` event on the active span. This keeps trace views honest when an operation fails. Browser falls back to the pageview span when no child span is active.

5. **GitHub Actions release metadata improvements** -- PR workflows now prefer `GITHUB_HEAD_REF` over `GITHUB_REF_NAME` for the branch name, and `GITHUB_RUN_ID` is used as `deployment.id` when available.

## 0.1.0

1. **Initial release** -- OTel-first SDK for error tracking, tracing, logs, metrics, and browser analytics. One `initStrada()` call configures all OTel providers; standard APIs (`trace.getTracer()`, `logs.getLogger()`, `metrics.getMeter()`) work immediately after.

2. **Three runtime entries** -- import from `@strada.sh/sdk` everywhere. Export conditions resolve to the right runtime automatically:

   | Import | Runtime |
   | ------ | ------- |
   | `@strada.sh/sdk` | Node (default), Browser (`"browser"` condition), Workers (`"workerd"` condition) |
   | `@strada.sh/sdk/node` | Explicit Node entry |
   | `@strada.sh/sdk/browser` | Explicit browser entry |

3. **Cloudflare Workers runtime** -- uses `BasicTracerProvider` from sdk-trace-base (no Node or browser deps), `AsyncLocalStorage` for context propagation (requires `nodejs_compat`), and auto-flushes via `waitUntil` from `cloudflare:workers`. Zero HTTP requests unless user code explicitly calls SDK methods.

4. **`captureException(error, opts?)`** -- normalizes errors, applies filtering (`ignoreErrors`, `denyUrls`, `beforeSend`), builds `exception.*` attributes, and emits an OTel log record. Works across all three runtimes.

5. **`track(name, props?)`** -- custom product events as OTel log records with `event.name` and `custom.*` prefixed attributes. Browser builds auto-correlate events to the active pageview span.

6. **Browser session management** -- per-tab UUID in `sessionStorage` (`strada.session_id`), injected as `session.id` into every span and log. Survives page refreshes, resets on tab close.

7. **Browser pageview spans** -- `startPageSpan()` / `endCurrentPageSpan()` create `pageview` spans. First pageview starts on `initStrada()`, ends on `visibilitychange: hidden`. SPA router plugins call these on navigation.

8. **Browser-to-server context propagation** -- `session.id` and `user.id` travel from browser to backend via W3C Baggage headers. `BaggageSpanProcessor` and `BaggageLogProcessor` on the Node side extract them automatically. Backend spans carry the same session and user identity as browser telemetry.

9. **Vercel auto-flush** -- when `VERCEL=1` is set, the SDK switches from timer-based batch flushing to per-span/log `waitUntil` flushing so data isn't lost on scale-to-zero.

10. **Structured SDK logger** -- `createStradaLogger()` returns a typed logger with `debug`, `info`, `warn`, `error` methods. Node uses `node:util.inspect` formatting; browser and Workers use JSON.

11. **Node custom event tracking** -- `track()` works in the Node runtime too, emitting log records with `event.name` and `custom.*` attributes.

12. **Re-exported OTel APIs** -- `trace`, `context`, `metrics`, `propagation`, `diag`, `logs`, `SpanStatusCode`, `SpanKind`, `SeverityNumber` plus key types. Users don't need to install `@opentelemetry/api` separately.
