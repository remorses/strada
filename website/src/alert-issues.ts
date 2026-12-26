// Issue alerts of one org:
//
//   issue stats (ClickHouse) ─┐
//   triage state (ClickHouse) ├─► decideIssue() ─► limitIssueAlerts() ─► alert_event (D1)
//   past alerts (D1) ─────────┘
//
// Past alerts decide what is new, so running this twice raises nothing twice.

import * as orm from 'drizzle-orm'
import dedent from 'string-dedent'
import * as schema from 'db/src/schema.ts'
import { getLogger } from '@strada.sh/sdk'
import {
  BASELINE_HOURS,
  HOUR_MS,
  decideIssue,
  limitIssueAlerts,
  ruleWindow,
  usualPerHour,
  type IssueAlert,
  type IssueAlertHistory,
  type IssueStats,
} from './alert-core.ts'
import { getDb } from './db.ts'
import { NEW_ISSUE_STATE, queryDeployments, readIssueStates, sqlList, writeIssueState } from './issue-state.ts'
import { executeBackendQuery, type DbConfig } from './query-backend.ts'

const logger = getLogger('alert-issues')

/** Only issues with an error this recent are checked. Covers ingest delay and one missed run. */
const ACTIVE_MINUTES = 15
/** An issue without errors for this long alerts as new again. */
const FIRST_SEEN_DAYS = 90
const MAX_ISSUES_PER_RUN = 100

type AlertRule = typeof schema.alertRule.$inferSelect

interface ProjectContext {
  project: typeof schema.project.$inferSelect
  dbConfig: DbConfig
}

export async function raiseIssueAlerts({ orgId, tick }: { orgId: string; tick: number }): Promise<void> {
  const db = getDb()
  const [dbConfig, projects, rules] = await Promise.all([
    db.query.database.findFirst({ where: { orgId } }),
    db.query.project.findMany({ where: { orgId } }),
    db.query.alertRule.findMany({ where: { orgId, type: 'error_threshold', enabled: true } }),
  ])
  if (!dbConfig) return
  const results = await Promise.allSettled(
    projects.map((project) => checkProject({ project, dbConfig, rules: rulesForProject({ rules, projectId: project.id }), tick })),
  )
  const failed = results.flatMap((result, i) => (result.status === 'rejected' ? [`${projects[i]!.slug}: ${result.reason}`] : []))
  if (failed.length > 0) throw new Error(`issue alerts failed for ${failed.join('; ')}`)
}

/** A project with its own rules ignores the org-wide ones. */
export function rulesForProject<T extends { projectId: string | null }>({ rules, projectId }: { rules: T[]; projectId: string }): T[] {
  const own = rules.filter((rule) => rule.projectId === projectId)
  return own.length > 0 ? own : rules.filter((rule) => rule.projectId === null)
}

async function checkProject({ rules, tick, ...ctx }: ProjectContext & { rules: AlertRule[]; tick: number }): Promise<void> {
  if (rules.length === 0) return
  const { project, dbConfig } = ctx
  const issues = await queryActiveIssues({ ...ctx, windows: [...new Set(rules.map(ruleWindow))] })
  if (issues.length === 0) return

  const fingerprints = issues.map((issue) => issue.fingerprintHash)
  const [states, deployments, histories] = await Promise.all([
    readIssueStates({ ...ctx, fingerprints }),
    queryDeployments({ ...ctx, fingerprints, hours: 1 }),
    loadAlertHistories({ projectId: project.id, fingerprints }),
  ])
  const decisions = issues.map((stats) => {
    const { fingerprintHash } = stats
    const state = states.get(fingerprintHash)
    return {
      fingerprintHash,
      state,
      ...decideIssue({ stats, state, deployments: deployments.get(fingerprintHash) ?? [], rules, history: histories.get(fingerprintHash) ?? {}, now: tick }),
    }
  })

  await storeAlerts({ ...ctx, alerts: decisions.flatMap(({ alert }) => alert ?? []), tick })
  // After the alert, so a failure here never hides it. The next run tries again.
  await Promise.all(decisions.filter(({ reopen }) => reopen).map(({ fingerprintHash, state }) =>
    writeIssueState({ dbConfig, projectId: project.id, fingerprintHash, state: { ...NEW_ISSUE_STATE, assigneeMemberId: state?.assigneeMemberId ?? '' } })))
}

async function storeAlerts({ alerts, tick, ...ctx }: ProjectContext & { alerts: IssueAlert<AlertRule>[]; tick: number }): Promise<void> {
  if (alerts.length === 0) return
  const db = getDb()
  const { project } = ctx
  const lastHour = await db.query.alertEvent.findMany({
    columns: { reason: true, fingerprintHash: true },
    where: { projectId: project.id, createdAt: { gt: tick - HOUR_MS }, suppressed: false },
  })
  const { send, suppress } = limitIssueAlerts({ alerts, sentLastHour: lastHour.filter((alert) => alert.fingerprintHash).length })
  logger.info({ message: 'issue alerts', projectSlug: project.slug, send: send.length, suppress: suppress.length })
  // Suppressed alerts have no error text. Nobody reads them, and an app with many new issues would fill D1.
  const errors = send.length > 0 ? await queryLatestErrors({ ...ctx, fingerprints: send.map(({ stats }) => stats.fingerprintHash) }) : null

  const base = { orgId: project.orgId, projectId: project.id, createdAt: tick }
  const toRow = ({ rule, reason, stats, count, windowMinutes }: IssueAlert<AlertRule>): typeof schema.alertEvent.$inferInsert => ({
    ...base,
    ruleId: rule.id,
    reason,
    fingerprintHash: stats.fingerprintHash,
    details: {
      type: 'issue',
      ...(errors?.get(stats.fingerprintHash) ?? { service: '', exceptionType: '', exceptionMessage: '', exceptionStacktrace: '', usersImpacted: 0 }),
      count,
      windowMinutes,
      usualPerHour: usualPerHour({ stats, now: tick }),
      firstSeenAt: stats.firstSeenAt,
    },
  })
  const rows = [...send.map(toRow), ...suppress.map((alert) => ({ ...toRow(alert), suppressed: true }))]
  if (suppress[0] && !lastHour.some((alert) => alert.reason === 'many_issues')) {
    rows.push({ ...base, ruleId: suppress[0].rule.id, reason: 'many_issues', details: { type: 'many_issues', issueCount: suppress.length } })
  }
  // One insert per row: D1 allows 100 bound values per statement.
  const [first, ...rest] = rows.map((row) => db.insert(schema.alertEvent).values(row))
  await db.batch([first!, ...rest])
}

// ── Past alerts (D1) ───────────────────────────────────────────────

async function loadAlertHistories({ projectId, fingerprints }: { projectId: string; fingerprints: string[] }): Promise<Map<string, IssueAlertHistory>> {
  const { alertEvent } = schema
  const rows = await getDb()
    .select({
      fingerprintHash: alertEvent.fingerprintHash,
      reason: alertEvent.reason,
      at: orm.sql<number>`max(${alertEvent.createdAt})`,
      // SQLite takes this from the row with the max created_at.
      count: orm.sql<number>`json_extract(${alertEvent.details}, '$.count')`,
    })
    .from(alertEvent)
    .where(orm.and(
      orm.eq(alertEvent.projectId, projectId),
      // One JSON value instead of a list: D1 allows 100 bound values per statement.
      orm.sql`${alertEvent.fingerprintHash} IN (SELECT value FROM json_each(${JSON.stringify(fingerprints)}))`,
    ))
    .groupBy(alertEvent.fingerprintHash, alertEvent.reason)

  const histories = new Map<string, IssueAlertHistory>()
  for (const { fingerprintHash, reason, at, count } of rows) {
    if (!fingerprintHash) continue
    const history = histories.get(fingerprintHash) ?? {}
    history[reason] = { at, count }
    histories.set(fingerprintHash, history)
  }
  return histories
}

// ── Issues (ClickHouse) ────────────────────────────────────────────

/** Issues with a recent error, and their error count per hour for the last 7 days. */
async function queryActiveIssues({ dbConfig, project, windows }: ProjectContext & { windows: number[] }): Promise<IssueStats[]> {
  // TODO: remove use_skip_indexes = 0 once Tinybird repairs the fingerprint index of the 2026-10-26 part.
  // Reading it fails with CANNOT_READ_ALL_DATA, and the sorting key already filters by fingerprint.
  const sql = dedent`
    SELECT
      FingerprintHash,
      groupArray((hours_ago, events)) AS hours,
      toUnixTimestamp64Milli(min(first_at)) AS first_seen,
      toUnixTimestamp64Milli(max(last_at)) AS last_seen,
      ${windows.map((minutes) => `sum(window_${minutes}) AS total_${minutes}`).join(', ')}
    FROM (
      SELECT
        FingerprintHash,
        least(greatest(intDiv(toInt64(toUnixTimestamp(now())) - toInt64(toUnixTimestamp(Timestamp)), 3600), 0), ${BASELINE_HOURS + 1}) AS hours_ago,
        count() AS events,
        min(Timestamp) AS first_at,
        max(Timestamp) AS last_at,
        ${windows.map((minutes) => `countIf(Timestamp >= now() - INTERVAL ${minutes} MINUTE) AS window_${minutes}`).join(', ')}
      FROM otel_errors
      WHERE Timestamp >= now() - INTERVAL ${FIRST_SEEN_DAYS} DAY
        AND FingerprintHash IN (
          SELECT FingerprintHash
          FROM otel_errors
          WHERE Timestamp >= now() - INTERVAL ${ACTIVE_MINUTES} MINUTE
          GROUP BY FingerprintHash
          ORDER BY count() DESC
          LIMIT ${MAX_ISSUES_PER_RUN}
        )
      GROUP BY FingerprintHash, hours_ago
    )
    GROUP BY FingerprintHash
    LIMIT ${MAX_ISSUES_PER_RUN}
    SETTINGS use_skip_indexes = 0
    FORMAT JSON
  `
  const { data = [] } = await executeBackendQuery({ dbConfig, project, sql })
  if (data.length === MAX_ISSUES_PER_RUN) {
    logger.warn({ message: 'more active issues than one alert run checks', projectSlug: project.slug, limit: MAX_ISSUES_PER_RUN })
  }
  return data.map((row) => {
    const hourly: number[] = Array(BASELINE_HOURS + 1).fill(0)
    for (const [hoursAgo, events] of row.hours as Array<[number | string, number | string]>) {
      // The bucket after the baseline holds everything older. It only counts for first_seen.
      if (Number(hoursAgo) <= BASELINE_HOURS) hourly[Number(hoursAgo)] = Number(events)
    }
    return {
      fingerprintHash: String(row.FingerprintHash),
      firstSeenAt: Number(row.first_seen),
      lastSeenAt: Number(row.last_seen),
      hourly,
      windowCounts: Object.fromEntries(windows.map((minutes) => [minutes, Number(row[`total_${minutes}`])])),
    }
  })
}

async function queryLatestErrors({ dbConfig, project, fingerprints }: ProjectContext & { fingerprints: string[] }) {
  const sql = dedent`
    SELECT
      FingerprintHash,
      argMax(ServiceName, Timestamp) AS service,
      argMax(ExceptionType, Timestamp) AS type,
      substring(argMax(ExceptionMessage, Timestamp), 1, 2000) AS message,
      substring(argMax(ExceptionStacktrace, Timestamp), 1, 8000) AS stacktrace,
      uniqExactIf(Tags['user.id'], Tags['user.id'] != '') AS users
    FROM otel_errors
    WHERE Timestamp >= now() - INTERVAL 1 HOUR
      AND FingerprintHash IN (${sqlList(fingerprints)})
    GROUP BY FingerprintHash
    LIMIT ${fingerprints.length}
    FORMAT JSON
  `
  const { data = [] } = await executeBackendQuery({ dbConfig, project, sql })
  return new Map(data.map((row) => [String(row.FingerprintHash), {
    service: String(row.service),
    exceptionType: String(row.type),
    exceptionMessage: String(row.message),
    exceptionStacktrace: String(row.stacktrace),
    usersImpacted: Number(row.users),
  }]))
}
