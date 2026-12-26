# Changelog

## 0.5.0

1. **AI agents can subscribe to alerts** — the MCP server at `https://strada.sh/mcp` has two event types, `issue.alert` and `health_check.changed`. A client with MCP Events support starts an agent when an error is new, spikes, or comes back, or when a URL goes down. See [MCP events](https://strada.sh/docs/mcp/events).

2. **One alert per reason** — error rules alert on new issues, spikes, and regressions instead of once per cooldown. Muted and ignored issues no longer alert, a failed destination is retried for about 1 hour, and one project sends at most 10 issue alerts per hour. Downtime alerts still arrive when the telemetry database is down.

3. **Slack destinations receive alerts**, as a readable message.

4. **Webhook payloads changed** — every alert is now `{ id, type, timestamp, data }`, with type `issue.alert` or `health_check.changed`.

5. **Existing rules** keep their threshold if it was above 1. Rules with threshold 1 now alert on new issues, spikes, and regressions.

## 0.4.1

1. **`local-` slugs are reserved** — creating a project with a slug that starts with `local-` fails with a hint to use `strada projects create <slug> --local`, because the CLI routes `-p local-*` to the local server.
2. **CLI docs for `strada dev`, `strada dev stop`, `strada dev logs` and `strada traces stats`.**

## 0.4.0

1. **Health check fixes and status API** — alerts fire on the configured consecutive failure count instead of one run late, checks use the cron tick time so queued runs are not skipped, and workflow logs reach Strada. `GET /api/v0/orgs/:orgId/checks` returns each check's latest result, 24h uptime, and alert state. New `GET /api/v0/orgs/:orgId/checks/:checkId/results` returns recent runs. Docs list the check states.

2. **Remote HTTP MCP at `/mcp`** — Better Auth OAuth with MCP, CIMD, and JWT plugins. Same-origin CIMD returns the Worker metadata document; third-party CIMD resolves DNS once, rejects RFC 6890 special-use addresses, pins the IP, and keeps TLS SNI. Consent uses `auth.api.oauth2Consent`.

## 0.3.0

1. **Raw telemetry is kept by default** — traces, logs, errors, and metrics no longer expire at 14 / 30 / 90 days. Set a custom TTL from the CLI or the project retention API. Pass `-1` (CLI) or `null` (API) to keep a signal forever. Analytics and health checks stay at 90 days. After this website deploy, run `strada database upgrade` so Tinybird drops the old default TTLs.

2. **SDK docs live at `/docs/sdk`** — `/sdk/README` redirects to the new slug. GitHub and in-site links now point at `website/src/docs/sdk.mdx`.

## 0.2.0

1. **Unique visitors and first-visit analytics** — browser traffic uses cookie `strada_vid` (`visitor.id`). Login and logout do not touch it. Docs and CLI cover `strada analytics overview`, `timeseries`, and `visitors`. First visits come from the pages MV `FirstVisits` column. Existing analytics rows are not backfilled.

2. **MCP docs** — the same `strada` binary is a stdio MCP server. Docs cover `strada mcp`, install-mcp one-liners for Cursor, Claude Desktop, and VS Code, and a manual Cursor `mcp.json`.

3. **Per-project Tinybird retention** — set traces, logs, errors, and metrics retention from the CLI and the project API. Defaults are 14 / 30 / 90 / 90 days. Analytics and health checks stay at 90 days.

4. **`strada database upgrade` waits for an in-progress Tinybird deploy** — a 400 that means "already a deployment in progress" is no longer treated as a hard failure.

## 0.1.0

1. **Landing hero and docs refresh** — homepage uses **Syne** for heading and body type. The hero CTA is **Sign up with Google**. `/signup` redirects to `/login`. `/pricing` redirects to Tinybird pricing.

2. **Health checks and rewritten alerts** — URL health checks run as a Cloudflare Workflow. Error alerts support multiple named rules per org with project-scoped overrides. Destinations are org-scoped and shared with health checks.

3. **CLI docs tab** — generated pages for every `strada` command, plus alerts and health-checks guides.

4. **AI bot detection in analytics** — `BotName` on the analytics materialized views (`ChatGPT`, `Claude`, `Perplexity`, `Gemini`, `Copilot`, `Meta`, `other-bot`, or empty for humans).

5. **CLI sessions last one year** — Better Auth device-flow sessions expire after 365 days and refresh at most once per day.

6. **Device flow and query reliability** — device-flow poll reads the response body once. Drizzle D1 batch `findFirst` no longer crashes. Tinybird schema upgrades can wait for slow data migrations and apply destructive datasource cleanup.
