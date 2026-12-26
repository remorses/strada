// Schema for the Strada D1 database.
// Contains BetterAuth core tables, org/project hierarchy, database config,
// and org-wide ingest tokens for collector authentication.

import * as orm from "drizzle-orm";
import * as s from "drizzle-orm/sqlite-core";
import { ulid } from "ulid";

// Integer column that stores epoch milliseconds as a plain number for app APIs.
export const epochMs = s.customType<{ data: number; driverParam: number }>({
  dataType() {
    return "integer";
  },
  toDriver(value: unknown): number {
    if (value instanceof Date) return value.getTime();
    return value as number;
  },
  fromDriver(value: unknown): number {
    return value as number;
  },
});

// ── BetterAuth core tables ──────────────────────────────────────────

export const user = s.sqliteTable("user", {
  id: s
    .text("id")
    .primaryKey()
    .notNull()
    .$defaultFn(() => ulid()),
  name: s.text("name").notNull(),
  email: s.text("email").notNull().unique(),
  emailVerified: s
    .integer("email_verified", { mode: "boolean" })
    .notNull()
    .default(false),
  image: s.text("image"),
  createdAt: s
    .integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: s
    .integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const session = s.sqliteTable(
  "session",
  {
    id: s
      .text("id")
      .primaryKey()
      .notNull()
      .$defaultFn(() => ulid()),
    userId: s
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    token: s.text("token").notNull().unique(),
    expiresAt: s.integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    ipAddress: s.text("ip_address"),
    userAgent: s.text("user_agent"),
    createdAt: s
      .integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: s
      .integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [s.index("session_user_id_idx").on(table.userId)],
);

export const account = s.sqliteTable(
  "account",
  {
    id: s
      .text("id")
      .primaryKey()
      .notNull()
      .$defaultFn(() => ulid()),
    userId: s
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    accountId: s.text("account_id").notNull(),
    providerId: s.text("provider_id").notNull(),
    accessToken: s.text("access_token"),
    refreshToken: s.text("refresh_token"),
    accessTokenExpiresAt: s.integer("access_token_expires_at", { mode: "timestamp_ms" }),
    refreshTokenExpiresAt: s.integer("refresh_token_expires_at", { mode: "timestamp_ms" }),
    scope: s.text("scope"),
    idToken: s.text("id_token"),
    password: s.text("password"),
    createdAt: s
      .integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: s
      .integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [s.index("account_user_id_idx").on(table.userId)],
);

export const verification = s.sqliteTable("verification", {
  id: s
    .text("id")
    .primaryKey()
    .notNull()
    .$defaultFn(() => ulid()),
  identifier: s.text("identifier").notNull(),
  value: s.text("value").notNull(),
  expiresAt: s.integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  createdAt: s
    .integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: s
    .integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// ── Org tables ──────────────────────────────────────────────────────

export const org = s.sqliteTable("org", {
  id: s
    .text("id")
    .primaryKey()
    .notNull()
    .$defaultFn(() => ulid()),
  name: s.text("name").notNull(),
  createdAt: epochMs("created_at")
    .notNull()
    .$defaultFn(() => Date.now()),
  updatedAt: epochMs("updated_at")
    .notNull()
    .$defaultFn(() => Date.now()),
});

export const orgMember = s.sqliteTable(
  "org_member",
  {
    id: s
      .text("id")
      .primaryKey()
      .notNull()
      .$defaultFn(() => ulid()),
    orgId: s
      .text("org_id")
      .notNull()
      .references(() => org.id, { onDelete: "cascade" }),
    userId: s
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    role: s
      .text("role", { enum: ["admin", "member"] })
      .notNull()
      .default("member"),
    createdAt: epochMs("created_at")
      .notNull()
      .$defaultFn(() => Date.now()),
  },
  (table) => [
    s.index("org_member_org_id_idx").on(table.orgId),
    s.index("org_member_user_id_idx").on(table.userId),
    s
      .uniqueIndex("org_member_org_id_user_id_unique")
      .on(table.orgId, table.userId),
  ],
);

// ── Database config ─────────────────────────────────────────────────
// One database config per org. Stores either Tinybird or ClickHouse credentials.
// The collector reads this at ingest time to know where to forward data.

export const database = s.sqliteTable(
  "database",
  {
    id: s
      .text("id")
      .primaryKey()
      .notNull()
      .$defaultFn(() => ulid()),
    orgId: s
      .text("org_id")
      .notNull()
      .unique()
      .references(() => org.id, { onDelete: "cascade" }),
    backend: s.text("backend", { enum: ["tinybird", "clickhouse"] }).notNull(),

    // Tinybird fields (null when backend = clickhouse)
    tinybirdEndpoint: s.text("tinybird_endpoint"),
    tinybirdAdminToken: s.text("tinybird_admin_token"),
    tinybirdReadToken: s.text("tinybird_read_token"),

    // ClickHouse fields (null when backend = tinybird)
    clickhouseUrl: s.text("clickhouse_url"),
    clickhouseDatabase: s.text("clickhouse_database"),
    clickhouseUser: s.text("clickhouse_user"),
    clickhousePassword: s.text("clickhouse_password"),

    createdAt: epochMs("created_at")
      .notNull()
      .$defaultFn(() => Date.now()),
    updatedAt: epochMs("updated_at")
      .notNull()
      .$defaultFn(() => Date.now()),
  },
  (table) => [s.index("database_org_id_idx").on(table.orgId)],
);

// ── Projects ────────────────────────────────────────────────────────
// Each project maps to a ProjectId in the OTel tables. The project.id (ULID)
// IS the ProjectId used in ClickHouse/Tinybird. Globally unique.
// The ingest hostname is {projectId}-ingest.strada.sh.

export const project = s.sqliteTable(
  "project",
  {
    id: s
      .text("id")
      .primaryKey()
      .notNull()
      .$defaultFn(() => ulid()),
    slug: s.text("slug").notNull(),
    orgId: s
      .text("org_id")
      .notNull()
      .references(() => org.id, { onDelete: "cascade" }),
    databaseId: s
      .text("database_id")
      .notNull()
      .references(() => database.id, { onDelete: "cascade" }),
    // Tinybird JWT scoped to this project's ProjectId. Generated on first query,
    // cached here so subsequent queries reuse it. The JWT has DATASOURCES:READ
    // scopes with filter "ProjectId = '<id>'" on every datasource, so Tinybird
    // enforces row-level isolation server-side on every query.
    tinybirdJwt: s.text("tinybird_jwt"),
    // Comma-joined datasource names the JWT was created with. If TINYBIRD_DATASOURCES
    // changes (new table added), this won't match and the JWT gets regenerated.
    tinybirdJwtDatasources: s.text("tinybird_jwt_datasources"),
    tracesRetentionDays: s.integer("traces_retention_days", { mode: "number" }),
    logsRetentionDays: s.integer("logs_retention_days", { mode: "number" }),
    errorsRetentionDays: s.integer("errors_retention_days", { mode: "number" }),
    metricsRetentionDays: s.integer("metrics_retention_days", { mode: "number" }),
    createdAt: epochMs("created_at")
      .notNull()
      .$defaultFn(() => Date.now()),
    updatedAt: epochMs("updated_at")
      .notNull()
      .$defaultFn(() => Date.now()),
  },
  (table) => [
    s.index("project_org_id_idx").on(table.orgId),
    s.index("project_database_id_idx").on(table.databaseId),
    s.uniqueIndex("project_org_id_slug_unique").on(table.orgId, table.slug),
    s.check(
      "project_traces_retention_days_check",
      orm.sql`${table.tracesRetentionDays} IS NULL OR ${table.tracesRetentionDays} BETWEEN 1 AND 365`,
    ),
    s.check(
      "project_logs_retention_days_check",
      orm.sql`${table.logsRetentionDays} IS NULL OR ${table.logsRetentionDays} BETWEEN 1 AND 365`,
    ),
    s.check(
      "project_errors_retention_days_check",
      orm.sql`${table.errorsRetentionDays} IS NULL OR ${table.errorsRetentionDays} BETWEEN 1 AND 365`,
    ),
    s.check(
      "project_metrics_retention_days_check",
      orm.sql`${table.metricsRetentionDays} IS NULL OR ${table.metricsRetentionDays} BETWEEN 1 AND 365`,
    ),
  ],
);

// ── Org ingest tokens ────────────────────────────────────────────────
// Bearer tokens for server-side ingest. The collector validates the token
// hash against the project's org. The full key is shown once at creation;
// only the SHA-256 hash is stored. Browser ingest intentionally omits this
// token and is rate limited at the Cloudflare Worker layer instead.

export const orgToken = s.sqliteTable(
  "org_token",
  {
    id: s
      .text("id")
      .primaryKey()
      .notNull()
      .$defaultFn(() => ulid()),
    orgId: s
      .text("org_id")
      .notNull()
      .references(() => org.id, { onDelete: "cascade" }),
    name: s.text("name").notNull(),
    // First 12 chars after "str_" prefix, for display
    prefix: s.text("prefix").notNull(),
    // SHA-256 hex digest of the full key
    hashedKey: s.text("hashed_key").notNull().unique(),
    scope: s
      .text("scope", { enum: ["ingest"] })
      .notNull()
      .default("ingest"),
    createdBy: s
      .text("created_by")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    createdAt: epochMs("created_at")
      .notNull()
      .$defaultFn(() => Date.now()),
  },
  (table) => [
    s.index("org_token_org_id_idx").on(table.orgId),
    s.index("org_token_hashed_key_idx").on(table.hashedKey),
  ],
);

// ── Alerts ──────────────────────────────────────────────────────────
//
// Three tables form the alerting system: rules, destinations, and a
// junction table linking them many-to-many.
//
//   alert_rule  ◄──  alert_rule_destination  ──►  alert_destination
//   (what to watch)        (N:M link)           (where to send)
//
// RULES define what triggers an alert. Each rule has a `type`:
//   - error_threshold: fires on issue changes (see `triggers`) and optionally
//     on a fixed number of errors. Read from ClickHouse otel_errors.
//   - health_check: fires when a URL fails consecutive checks.
//     check_* fields define the URL, method, timeout, expected status range,
//     and failure threshold. Check results go to ClickHouse otel_health_checks.
//
// One Cloudflare Workflow (website/src/alert-workflow.ts) runs both every
// 5 minutes. What was already alerted is read from alert_event.
//
// DESTINATIONS define where alerts are sent. They are org-scoped so
// one destination (e.g. a Slack webhook for #incidents) can be reused
// across many rules. Supported channels:
//   - email: sends an HTML email via Cloudflare Email Workers.
//   - webhook: POSTs JSON to a URL.
//   - slack (future): posts to a Slack incoming webhook.
//
// Type-specific fields are prefixed with their type so they're easy to
// distinguish: error_threshold, error_window_minutes on rules.
// Shared fields like cooldown_minutes are unprefixed.

/** Issue changes an error rule can alert on. */
export const ISSUE_TRIGGERS = ["first_seen", "spike", "regression"] as const;
export type IssueTrigger = (typeof ISSUE_TRIGGERS)[number];

/** `many_issues` replaces single alerts when a project hits its hourly alert limit. */
export const ISSUE_ALERT_REASONS = [...ISSUE_TRIGGERS, "threshold", "many_issues"] as const;
export type IssueAlertReason = (typeof ISSUE_ALERT_REASONS)[number];
export const CHECK_ALERT_REASONS = ["down", "still_down", "auto_disabled", "recovered"] as const;
export type CheckAlertReason = (typeof CHECK_ALERT_REASONS)[number];
export type AlertReason = IssueAlertReason | CheckAlertReason;

/** What an alert says. Emails, webhooks and MCP events all render from this. Error text comes from telemetry, so it is untrusted. */
export type AlertDetails =
  | {
      type: "issue";
      service: string;
      exceptionType: string;
      exceptionMessage: string;
      exceptionStacktrace: string;
      /** Errors in the last `windowMinutes`. */
      count: number;
      windowMinutes: number;
      /** Average errors per hour over the last 7 days, without the last hour. */
      usualPerHour: number;
      usersImpacted: number;
      firstSeenAt: number;
    }
  | { type: "many_issues"; issueCount: number }
  | {
      type: "health_check";
      checkId: string;
      checkName: string;
      url: string;
      method: string;
      statusCode: number;
      latencyMs: number;
      errorMessage: string;
      downSince: number | null;
    };

export const alertRule = s.sqliteTable(
  "alert_rule",
  {
    id: s
      .text("id")
      .primaryKey()
      .notNull()
      .$defaultFn(() => ulid()),
    orgId: s
      .text("org_id")
      .notNull()
      .references(() => org.id, { onDelete: "cascade" }),
    // Nullable project scope. Null means the rule applies to all projects
    // in the org. When set, only errors from that project trigger the rule.
    projectId: s
      .text("project_id")
      .references(() => project.id, { onDelete: "cascade" }),
    type: s
      .text("type", { enum: ["error_threshold", "health_check"] })
      .notNull()
      .default("error_threshold"),
    name: s.text("name").notNull(),
    enabled: s.integer("enabled", { mode: "boolean" }).notNull().default(true),
    // Minutes to wait before re-alerting the same rule. Shared across all types.
    cooldownMinutes: s.integer("cooldown_minutes").notNull().default(60),

    // ── error_threshold fields (null when type != 'error_threshold') ──
    // Which issue changes alert. Decided by classifyIssue() in website/src/alert-core.ts.
    triggers: s
      .text("triggers", { mode: "json" })
      .$type<IssueTrigger[]>()
      .notNull()
      .default([...ISSUE_TRIGGERS]),
    // Optional extra alert: >= errorThreshold errors of the same fingerprint
    // within errorWindowMinutes, repeated every cooldownMinutes. Null = off.
    errorThreshold: s.integer("error_threshold"),
    errorWindowMinutes: s.integer("error_window_minutes"),

    // ── health_check runtime state (null when type != 'health_check') ──
    // Failures in a row, and when they started. In D1, so downtime alerts work
    // while the telemetry database is down. Whether the check is alerting comes
    // from its last alert_event.
    checkFailureCount: s.integer("check_failure_count").notNull().default(0),
    checkFirstFailedAt: epochMs("check_first_failed_at"),
    // Tick of the last run, so a retried workflow step does not count a failure twice.
    checkLastCheckedAt: epochMs("check_last_checked_at"),
    checkDisabledReason: s.text("check_disabled_reason", { enum: ["auto", "manual", ""] }).default(""),

    // ── health_check fields (null when type != 'health_check') ──
    checkUrl: s.text("check_url"),
    checkMethod: s.text("check_method").default("GET"),
    // Cron expression for scheduling (UTC). Default every 5 minutes.
    // Minimum granularity is 5 minutes (the website cron tick interval).
    checkSchedule: s.text("check_schedule").default("*/5 * * * *"),
    checkExpectedStatusMin: s.integer("check_expected_status_min").default(200),
    checkExpectedStatusMax: s.integer("check_expected_status_max").default(299),
    checkTimeoutMs: s.integer("check_timeout_ms").default(10000),
    checkFailureThreshold: s.integer("check_failure_threshold").default(2),
    checkAutoDisableAfterHours: s.integer("check_auto_disable_after_hours").default(24),

    createdAt: epochMs("created_at")
      .notNull()
      .$defaultFn(() => Date.now()),
    updatedAt: epochMs("updated_at")
      .notNull()
      .$defaultFn(() => Date.now()),
  },
  (table) => [
    s.index("alert_rule_org_id_idx").on(table.orgId),
    s
      .uniqueIndex("alert_rule_org_id_type_name_unique")
      .on(table.orgId, table.type, table.name),
  ],
);

export const alertDestination = s.sqliteTable(
  "alert_destination",
  {
    id: s
      .text("id")
      .primaryKey()
      .notNull()
      .$defaultFn(() => ulid()),
    orgId: s
      .text("org_id")
      .notNull()
      .references(() => org.id, { onDelete: "cascade" }),
    channel: s
      .text("channel", { enum: ["email", "webhook", "slack"] })
      .notNull(),
    // Email address, webhook URL, or Slack webhook URL
    destination: s.text("destination").notNull(),

    createdAt: epochMs("created_at")
      .notNull()
      .$defaultFn(() => Date.now()),
  },
  (table) => [
    s.index("alert_destination_org_id_idx").on(table.orgId),
    s
      .uniqueIndex("alert_destination_unique")
      .on(table.orgId, table.channel, table.destination),
  ],
);

// Junction table. One rule can fire to many destinations, and one destination
// (e.g. ops@company.com) can be attached to many rules.
export const alertRuleDestination = s.sqliteTable(
  "alert_rule_destination",
  {
    ruleId: s
      .text("rule_id")
      .notNull()
      .references(() => alertRule.id, { onDelete: "cascade" }),
    destinationId: s
      .text("destination_id")
      .notNull()
      .references(() => alertDestination.id, { onDelete: "cascade" }),
  },
  (table) => [
    s
      .uniqueIndex("alert_rule_destination_unique")
      .on(table.ruleId, table.destinationId),
    s.index("alert_rule_destination_rule_id_idx").on(table.ruleId),
    s
      .index("alert_rule_destination_destination_id_idx")
      .on(table.destinationId),
  ],
);

// Every alert Strada raised. Email, webhook and Slack messages are sent from
// these rows, and MCP events read them by id. Rows are deleted after 30 days.
export const alertEvent = s.sqliteTable(
  "alert_event",
  {
    // Autoincrement, not a ULID: ids follow commit order, so MCP cursors never skip a row.
    id: s.integer("id").primaryKey({ autoIncrement: true }),
    orgId: s
      .text("org_id")
      .notNull()
      .references(() => org.id, { onDelete: "cascade" }),
    projectId: s
      .text("project_id")
      .notNull()
      .references(() => project.id, { onDelete: "cascade" }),
    // Rule that raised the alert. Its destinations receive the message.
    ruleId: s
      .text("rule_id")
      .references(() => alertRule.id, { onDelete: "set null" }),
    reason: s.text("reason").$type<AlertReason>().notNull(),
    // Null for health checks and many_issues.
    fingerprintHash: s.text("fingerprint_hash"),
    details: s.text("details", { mode: "json" }).$type<AlertDetails>().notNull(),
    // Over the hourly limit: sent to nobody. Kept so the issue does not alert again as new.
    suppressed: s.integer("suppressed", { mode: "boolean" }).notNull().default(false),
    // Time of the workflow tick that raised it, the same for all alerts of a tick.
    createdAt: epochMs("created_at").notNull(),
  },
  (table) => [
    s.index("alert_event_org_id_idx").on(table.orgId),
    s
      .index("alert_event_project_id_fingerprint_hash_idx")
      .on(table.projectId, table.fingerprintHash),
    s.index("alert_event_created_at_idx").on(table.createdAt),
    s.index("alert_event_rule_id_idx").on(table.ruleId),
  ],
);

// ── Device flow (BetterAuth device authorization plugin) ────────────

export const jwks = s.sqliteTable("jwks", {
  id: s
    .text("id")
    .primaryKey()
    .notNull()
    .$defaultFn(() => ulid()),
  publicKey: s.text("public_key").notNull(),
  privateKey: s.text("private_key").notNull(),
  createdAt: s
    .integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  expiresAt: s.integer("expires_at", { mode: "timestamp_ms" }),
  alg: s.text("alg"),
  crv: s.text("crv"),
});

// Better Auth OAuth `string[]` / `json` fields must use `{ mode: "json" }`.
// Plain `s.text()` lets Drizzle bind arrays as extra SQL params and D1 rejects the insert.
export const oauthClient = s.sqliteTable(
  "oauth_client",
  {
    id: s
      .text("id")
      .primaryKey()
      .notNull()
      .$defaultFn(() => ulid()),
    clientId: s.text("client_id").notNull().unique(),
    clientSecret: s.text("client_secret"),
    clientDiscoveryId: s.text("client_discovery_id"),
    disabled: s.integer("disabled", { mode: "boolean" }).default(false),
    skipConsent: s.integer("skip_consent", { mode: "boolean" }),
    enableEndSession: s.integer("enable_end_session", { mode: "boolean" }),
    subjectType: s.text("subject_type"),
    scopes: s.text("scopes", { mode: "json" }).$type<string[]>(),
    clientCredentialsScopes: s.text("client_credentials_scopes", { mode: "json" }).$type<string[]>(),
    // Shared CIMD clients must never cascade-delete when a user is deleted.
    userId: s.text("user_id").references(() => user.id, { onDelete: "no action" }),
    createdAt: s.integer("created_at", { mode: "timestamp_ms" }).$defaultFn(() => new Date()),
    updatedAt: s.integer("updated_at", { mode: "timestamp_ms" }).$defaultFn(() => new Date()),
    name: s.text("name"),
    uri: s.text("uri"),
    icon: s.text("icon"),
    contacts: s.text("contacts", { mode: "json" }).$type<string[]>(),
    tos: s.text("tos"),
    policy: s.text("policy"),
    softwareId: s.text("software_id"),
    softwareVersion: s.text("software_version"),
    softwareStatement: s.text("software_statement"),
    redirectUris: s.text("redirect_uris", { mode: "json" }).$type<string[]>().notNull(),
    postLogoutRedirectUris: s.text("post_logout_redirect_uris", { mode: "json" }).$type<string[]>(),
    backchannelLogoutUri: s.text("backchannel_logout_uri"),
    backchannelLogoutSessionRequired: s.integer(
      "backchannel_logout_session_required",
      { mode: "boolean" },
    ),
    tokenEndpointAuthMethod: s.text("token_endpoint_auth_method"),
    applicationType: s.text("application_type"),
    jwks: s.text("jwks"),
    jwksUri: s.text("jwks_uri"),
    grantTypes: s.text("grant_types", { mode: "json" }).$type<string[]>(),
    responseTypes: s.text("response_types", { mode: "json" }).$type<string[]>(),
    requirePKCE: s.integer("require_pkce", { mode: "boolean" }),
    dpopBoundAccessTokens: s
      .integer("dpop_bound_access_tokens", { mode: "boolean" })
      .default(false),
    referenceId: s.text("reference_id"),
    metadata: s.text("metadata", { mode: "json" }),
  },
  (table) => [s.index("oauth_client_user_id_idx").on(table.userId)],
);

export const oauthResource = s.sqliteTable("oauth_resource", {
  id: s
    .text("id")
    .primaryKey()
    .notNull()
    .$defaultFn(() => ulid()),
  identifier: s.text("identifier").notNull().unique(),
  name: s.text("name").notNull(),
  accessTokenTtl: s.integer("access_token_ttl", { mode: "number" }),
  refreshTokenTtl: s.integer("refresh_token_ttl", { mode: "number" }),
  signingAlgorithm: s.text("signing_algorithm"),
  signingKeyId: s.text("signing_key_id"),
  allowedScopes: s.text("allowed_scopes", { mode: "json" }).$type<string[]>(),
  customClaims: s.text("custom_claims", { mode: "json" }),
  dpopBoundAccessTokensRequired: s
    .integer("dpop_bound_access_tokens_required", { mode: "boolean" })
    .default(false),
  disabled: s.integer("disabled", { mode: "boolean" }).default(false),
  createdAt: s.integer("created_at", { mode: "timestamp_ms" }).$defaultFn(() => new Date()),
  updatedAt: s.integer("updated_at", { mode: "timestamp_ms" }).$defaultFn(() => new Date()),
  policyVersion: s.integer("policy_version", { mode: "number" }).default(1),
  metadata: s.text("metadata", { mode: "json" }),
});

export const oauthClientResource = s.sqliteTable(
  "oauth_client_resource",
  {
    id: s
      .text("id")
      .primaryKey()
      .notNull()
      .$defaultFn(() => ulid()),
    clientId: s
      .text("client_id")
      .notNull()
      .references(() => oauthClient.clientId, { onDelete: "cascade" }),
    resourceId: s
      .text("resource_id")
      .notNull()
      .references(() => oauthResource.identifier, { onDelete: "cascade" }),
    metadata: s.text("metadata", { mode: "json" }),
    createdAt: s.integer("created_at", { mode: "timestamp_ms" }).$defaultFn(() => new Date()),
  },
  (table) => [
    s.index("oauth_client_resource_client_id_idx").on(table.clientId),
    s.index("oauth_client_resource_resource_id_idx").on(table.resourceId),
    s
      .uniqueIndex("oauth_client_resource_client_id_resource_id_unique")
      .on(table.clientId, table.resourceId),
  ],
);

export const oauthRefreshToken = s.sqliteTable(
  "oauth_refresh_token",
  {
    id: s
      .text("id")
      .primaryKey()
      .notNull()
      .$defaultFn(() => ulid()),
    token: s.text("token").notNull().unique(),
    // Shared CIMD client grants must not cascade across users.
    clientId: s
      .text("client_id")
      .notNull()
      .references(() => oauthClient.clientId, { onDelete: "no action" }),
    sessionId: s
      .text("session_id")
      .references(() => session.id, { onDelete: "set null" }),
    // Revoke grants explicitly in FK order before deleting a user.
    userId: s
      .text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "no action" }),
    referenceId: s.text("reference_id"),
    authorizationCodeId: s.text("authorization_code_id"),
    resources: s.text("resources", { mode: "json" }).$type<string[]>(),
    requestedUserInfoClaims: s.text("requested_user_info_claims", { mode: "json" }).$type<string[]>(),
    expiresAt: s.integer("expires_at", { mode: "timestamp_ms" }),
    createdAt: s.integer("created_at", { mode: "timestamp_ms" }).$defaultFn(() => new Date()),
    revoked: s.integer("revoked", { mode: "timestamp_ms" }),
    rotatedAt: s.integer("rotated_at", { mode: "timestamp_ms" }),
    rotationReplayResponse: s.text("rotation_replay_response"),
    rotationReplayExpiresAt: s.integer("rotation_replay_expires_at", { mode: "timestamp_ms" }),
    authTime: s.integer("auth_time", { mode: "timestamp_ms" }),
    confirmation: s.text("confirmation", { mode: "json" }),
    scopes: s.text("scopes", { mode: "json" }).$type<string[]>().notNull(),
  },
  (table) => [
    s.index("oauth_refresh_token_client_id_idx").on(table.clientId),
    s.index("oauth_refresh_token_session_id_idx").on(table.sessionId),
    s.index("oauth_refresh_token_user_id_idx").on(table.userId),
    s
      .index("oauth_refresh_token_authorization_code_id_idx")
      .on(table.authorizationCodeId),
  ],
);

export const oauthAccessToken = s.sqliteTable(
  "oauth_access_token",
  {
    id: s
      .text("id")
      .primaryKey()
      .notNull()
      .$defaultFn(() => ulid()),
    token: s.text("token").unique(),
    // Shared CIMD client grants must not cascade across users.
    clientId: s
      .text("client_id")
      .notNull()
      .references(() => oauthClient.clientId, { onDelete: "no action" }),
    sessionId: s
      .text("session_id")
      .references(() => session.id, { onDelete: "set null" }),
    // Revoke grants explicitly in FK order before deleting a user.
    userId: s.text("user_id").references(() => user.id, { onDelete: "no action" }),
    referenceId: s.text("reference_id"),
    authorizationCodeId: s.text("authorization_code_id"),
    resources: s.text("resources", { mode: "json" }).$type<string[]>(),
    requestedUserInfoClaims: s.text("requested_user_info_claims", { mode: "json" }).$type<string[]>(),
    // Preserve explicit deletion ordering between access and refresh tokens.
    refreshId: s
      .text("refresh_id")
      .references(() => oauthRefreshToken.id, { onDelete: "no action" }),
    expiresAt: s.integer("expires_at", { mode: "timestamp_ms" }),
    createdAt: s.integer("created_at", { mode: "timestamp_ms" }).$defaultFn(() => new Date()),
    revoked: s.integer("revoked", { mode: "timestamp_ms" }),
    confirmation: s.text("confirmation", { mode: "json" }),
    scopes: s.text("scopes", { mode: "json" }).$type<string[]>().notNull(),
  },
  (table) => [
    s.index("oauth_access_token_client_id_idx").on(table.clientId),
    s.index("oauth_access_token_session_id_idx").on(table.sessionId),
    s.index("oauth_access_token_user_id_idx").on(table.userId),
    s
      .index("oauth_access_token_authorization_code_id_idx")
      .on(table.authorizationCodeId),
    s.index("oauth_access_token_refresh_id_idx").on(table.refreshId),
  ],
);

export const oauthConsent = s.sqliteTable(
  "oauth_consent",
  {
    id: s
      .text("id")
      .primaryKey()
      .notNull()
      .$defaultFn(() => ulid()),
    // Shared CIMD client grants must not cascade across users.
    clientId: s
      .text("client_id")
      .notNull()
      .references(() => oauthClient.clientId, { onDelete: "no action" }),
    // Revoke consents explicitly in FK order before deleting a user.
    userId: s.text("user_id").references(() => user.id, { onDelete: "no action" }),
    referenceId: s.text("reference_id"),
    resources: s.text("resources", { mode: "json" }).$type<string[]>(),
    requestedUserInfoClaims: s.text("requested_user_info_claims", { mode: "json" }).$type<string[]>(),
    scopes: s.text("scopes", { mode: "json" }).$type<string[]>().notNull(),
    createdAt: s.integer("created_at", { mode: "timestamp_ms" }).$defaultFn(() => new Date()),
    updatedAt: s.integer("updated_at", { mode: "timestamp_ms" }).$defaultFn(() => new Date()),
  },
  (table) => [
    s.index("oauth_consent_client_id_idx").on(table.clientId),
    s.index("oauth_consent_user_id_idx").on(table.userId),
  ],
);

export const oauthClientAssertion = s.sqliteTable("oauth_client_assertion", {
  id: s
    .text("id")
    .primaryKey()
    .notNull()
    .$defaultFn(() => ulid()),
  expiresAt: s.integer("expires_at", { mode: "timestamp_ms" }).notNull(),
});

export const deviceCode = s.sqliteTable(
  "device_code",
  {
    id: s
      .text("id")
      .primaryKey()
      .notNull()
      .$defaultFn(() => ulid()),
    deviceCode: s.text("device_code").notNull().unique(),
    userCode: s.text("user_code").notNull().unique(),
    userId: s
      .text("user_id")
      .references(() => user.id, { onDelete: "cascade" }),
    expiresAt: s.integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    status: s
      .text("status", { enum: ["pending", "approved", "denied", "expired"] })
      .notNull()
      .default("pending"),
    lastPolledAt: s.integer("last_polled_at", { mode: "timestamp_ms" }),
    pollingInterval: s.integer("polling_interval", { mode: "number" }),
    clientId: s.text("client_id"),
    scope: s.text("scope"),
  },
  (table) => [s.index("device_code_user_id_idx").on(table.userId)],
);

// ── Relations (v2 API) ──────────────────────────────────────────────

export const relations = orm.defineRelations(
  {
    user,
    session,
    account,
    verification,
    org,
    orgMember,
    database,
    project,
    orgToken,
    deviceCode,
    jwks,
    oauthClient,
    oauthResource,
    oauthClientResource,
    oauthRefreshToken,
    oauthAccessToken,
    oauthConsent,
    oauthClientAssertion,
    alertRule,
    alertDestination,
    alertRuleDestination,
    alertEvent,
  },
  (r) => ({
    user: {
      sessions: r.many.session({ from: r.user.id, to: r.session.userId }),
      accounts: r.many.account({ from: r.user.id, to: r.account.userId }),
      orgMembers: r.many.orgMember({ from: r.user.id, to: r.orgMember.userId }),
      orgTokens: r.many.orgToken({ from: r.user.id, to: r.orgToken.createdBy }),
      deviceCodes: r.many.deviceCode({ from: r.user.id, to: r.deviceCode.userId }),
      oauthClients: r.many.oauthClient({ from: r.user.id, to: r.oauthClient.userId }),
      oauthRefreshTokens: r.many.oauthRefreshToken({ from: r.user.id, to: r.oauthRefreshToken.userId }),
      oauthAccessTokens: r.many.oauthAccessToken({ from: r.user.id, to: r.oauthAccessToken.userId }),
      oauthConsents: r.many.oauthConsent({ from: r.user.id, to: r.oauthConsent.userId }),
      orgs: r.many.org({
        from: r.user.id.through(r.orgMember.userId),
        to: r.org.id.through(r.orgMember.orgId),
      }),
    },
    session: {
      user: r.one.user({ from: r.session.userId, to: r.user.id }),
      oauthRefreshTokens: r.many.oauthRefreshToken({ from: r.session.id, to: r.oauthRefreshToken.sessionId }),
      oauthAccessTokens: r.many.oauthAccessToken({ from: r.session.id, to: r.oauthAccessToken.sessionId }),
    },
    account: {
      user: r.one.user({ from: r.account.userId, to: r.user.id }),
    },
    verification: {},
    org: {
      members: r.many.orgMember(),
      database: r.one.database(),
      projects: r.many.project(),
      tokens: r.many.orgToken(),
      alertRules: r.many.alertRule(),
      alertDestinations: r.many.alertDestination(),
      users: r.many.user({
        from: r.org.id.through(r.orgMember.orgId),
        to: r.user.id.through(r.orgMember.userId),
      }),
    },
    orgMember: {
      org: r.one.org({ from: r.orgMember.orgId, to: r.org.id }),
      user: r.one.user({ from: r.orgMember.userId, to: r.user.id }),
    },
    database: {
      org: r.one.org({ from: r.database.orgId, to: r.org.id }),
      projects: r.many.project(),
    },
    project: {
      org: r.one.org({ from: r.project.orgId, to: r.org.id }),
      database: r.one.database({
        from: r.project.databaseId,
        to: r.database.id,
      }),
      alertRules: r.many.alertRule({ from: r.project.id, to: r.alertRule.projectId }),
    },
    orgToken: {
      org: r.one.org({ from: r.orgToken.orgId, to: r.org.id }),
      creator: r.one.user({ from: r.orgToken.createdBy, to: r.user.id }),
    },
    deviceCode: {
      user: r.one.user({ from: r.deviceCode.userId, to: r.user.id }),
    },
    jwks: {},
    oauthClient: {
      user: r.one.user({ from: r.oauthClient.userId, to: r.user.id }),
      oauthClientResources: r.many.oauthClientResource({
        from: r.oauthClient.clientId,
        to: r.oauthClientResource.clientId,
      }),
      oauthRefreshTokens: r.many.oauthRefreshToken({
        from: r.oauthClient.clientId,
        to: r.oauthRefreshToken.clientId,
      }),
      oauthAccessTokens: r.many.oauthAccessToken({
        from: r.oauthClient.clientId,
        to: r.oauthAccessToken.clientId,
      }),
      oauthConsents: r.many.oauthConsent({
        from: r.oauthClient.clientId,
        to: r.oauthConsent.clientId,
      }),
    },
    oauthResource: {
      oauthClientResources: r.many.oauthClientResource({
        from: r.oauthResource.identifier,
        to: r.oauthClientResource.resourceId,
      }),
    },
    oauthClientResource: {
      oauthClient: r.one.oauthClient({
        from: r.oauthClientResource.clientId,
        to: r.oauthClient.clientId,
      }),
      oauthResource: r.one.oauthResource({
        from: r.oauthClientResource.resourceId,
        to: r.oauthResource.identifier,
      }),
    },
    oauthRefreshToken: {
      oauthClient: r.one.oauthClient({
        from: r.oauthRefreshToken.clientId,
        to: r.oauthClient.clientId,
      }),
      session: r.one.session({
        from: r.oauthRefreshToken.sessionId,
        to: r.session.id,
      }),
      user: r.one.user({ from: r.oauthRefreshToken.userId, to: r.user.id }),
      oauthAccessTokens: r.many.oauthAccessToken({
        from: r.oauthRefreshToken.id,
        to: r.oauthAccessToken.refreshId,
      }),
    },
    oauthAccessToken: {
      oauthClient: r.one.oauthClient({
        from: r.oauthAccessToken.clientId,
        to: r.oauthClient.clientId,
      }),
      session: r.one.session({
        from: r.oauthAccessToken.sessionId,
        to: r.session.id,
      }),
      user: r.one.user({ from: r.oauthAccessToken.userId, to: r.user.id }),
      oauthRefreshToken: r.one.oauthRefreshToken({
        from: r.oauthAccessToken.refreshId,
        to: r.oauthRefreshToken.id,
      }),
    },
    oauthConsent: {
      oauthClient: r.one.oauthClient({
        from: r.oauthConsent.clientId,
        to: r.oauthClient.clientId,
      }),
      user: r.one.user({ from: r.oauthConsent.userId, to: r.user.id }),
    },
    oauthClientAssertion: {},
    alertRule: {
      org: r.one.org({ from: r.alertRule.orgId, to: r.org.id }),
      project: r.one.project({ from: r.alertRule.projectId, to: r.project.id }),
      destinations: r.many.alertDestination({
        from: r.alertRule.id.through(r.alertRuleDestination.ruleId),
        to: r.alertDestination.id.through(r.alertRuleDestination.destinationId),
      }),
      alerts: r.many.alertEvent({ from: r.alertRule.id, to: r.alertEvent.ruleId }),
    },
    alertEvent: {
      org: r.one.org({ from: r.alertEvent.orgId, to: r.org.id, optional: false }),
      project: r.one.project({ from: r.alertEvent.projectId, to: r.project.id, optional: false }),
      rule: r.one.alertRule({ from: r.alertEvent.ruleId, to: r.alertRule.id }),
    },
    alertDestination: {
      org: r.one.org({ from: r.alertDestination.orgId, to: r.org.id }),
      rules: r.many.alertRule({
        from: r.alertDestination.id.through(
          r.alertRuleDestination.destinationId,
        ),
        to: r.alertRule.id.through(r.alertRuleDestination.ruleId),
      }),
    },
    alertRuleDestination: {
      rule: r.one.alertRule({
        from: r.alertRuleDestination.ruleId,
        to: r.alertRule.id,
      }),
      destination: r.one.alertDestination({
        from: r.alertRuleDestination.destinationId,
        to: r.alertDestination.id,
      }),
    },
  }),
);
