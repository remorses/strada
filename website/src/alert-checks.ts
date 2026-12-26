// Health checks: fetch the URL, store the result, and decide with classifyCheckRun() if it alerts.
// Results go to ClickHouse and are only for people to read. Alerts need D1 alone, so
// downtime alerts work while the telemetry database is down.

import * as orm from 'drizzle-orm'
import * as schema from 'db/src/schema.ts'
import { getLogger } from '@strada.sh/sdk'
import { classifyCheckRun } from './alert-core.ts'
import { cronMatches } from './cron.ts'
import { getDb } from './db.ts'
import { insertBackendRow, type DbConfig } from './query-backend.ts'

const logger = getLogger('alert-checks')

const EXCLUDED_HEADERS = new Set(['set-cookie', 'set-cookie2'])
const MAX_RESPONSE_BODY = 16_384

interface CheckResult {
  statusCode: number
  latencyMs: number
  success: boolean
  errorMessage: string
  responseBody: string
  responseHeaders: Record<string, string>
}

/** Runs the checks of an org that are due and stores their alerts. */
export async function raiseCheckAlerts({ orgId, tick }: { orgId: string; tick: number }): Promise<void> {
  const db = getDb()
  const [dbConfig, checks] = await Promise.all([db.query.database.findFirst({ where: { orgId } }), loadChecks(orgId)])
  const due = checks.filter((check) => check.checkLastCheckedAt !== tick && cronMatches(check.checkSchedule ?? '*/5 * * * *', new Date(tick)))
  const results = await Promise.allSettled(due.map(async (check) => {
    const result = await fetchCheck(check)
    await Promise.all([dbConfig && storeResult({ dbConfig, check, result }), updateCheck({ check, result, tick })])
  }))
  // The step runs again, only for the checks that were not saved.
  const failed = results.flatMap((result, i) => (result.status === 'rejected' ? [`${due[i]!.id}: ${result.reason}`] : []))
  if (failed.length > 0) throw new Error(`health checks failed for ${failed.join('; ')}`)
}

type CheckRule = Awaited<ReturnType<typeof loadChecks>>[number]

function loadChecks(orgId: string) {
  return getDb().query.alertRule.findMany({
    where: { orgId, type: 'health_check', enabled: true, projectId: { isNotNull: true }, checkUrl: { isNotNull: true } },
    with: { alerts: { orderBy: { id: 'desc' }, limit: 1 } },
  })
}

/** Saves the new failure count and the alert together. */
async function updateCheck({ check, result, tick }: { check: CheckRule; result: CheckResult; tick: number }): Promise<void> {
  const db = getDb()
  const { reason, update } = classifyCheckRun({ rule: check, lastAlert: check.alerts[0], success: result.success, now: tick })
  const save = db.update(schema.alertRule).set({ ...update, checkLastCheckedAt: tick }).where(orm.eq(schema.alertRule.id, check.id))
  if (!reason) {
    await save
    return
  }
  logger.info({ message: 'health check alert', checkId: check.id, reason })
  await db.batch([save, db.insert(schema.alertEvent).values({
    orgId: check.orgId,
    projectId: check.projectId!,
    ruleId: check.id,
    reason,
    details: {
      type: 'health_check',
      checkId: check.id,
      checkName: check.name,
      url: check.checkUrl!,
      method: check.checkMethod ?? 'GET',
      statusCode: result.statusCode,
      latencyMs: result.latencyMs,
      errorMessage: result.errorMessage,
      downSince: update.checkFirstFailedAt ?? check.checkFirstFailedAt,
    },
    createdAt: tick,
  })])
}

async function storeResult({ dbConfig, check, result }: { dbConfig: DbConfig; check: CheckRule; result: CheckResult }): Promise<void> {
  try {
    await insertBackendRow({
      dbConfig,
      table: 'otel_health_checks',
      row: {
        ProjectId: check.projectId,
        CheckId: check.id,
        Url: check.checkUrl,
        Method: check.checkMethod ?? 'GET',
        StatusCode: result.statusCode,
        LatencyMs: result.latencyMs,
        Success: result.success ? 1 : 0,
        ErrorMessage: result.errorMessage,
        ResponseBody: result.responseBody,
        ResponseHeaders: result.responseHeaders,
        Timestamp: new Date().toISOString(),
      },
    })
  } catch (err) {
    logger.error({ message: 'failed to store check result', checkId: check.id, error: String(err) })
  }
}

async function fetchCheck(rule: CheckRule): Promise<CheckResult> {
  const url = rule.checkUrl!
  const method = rule.checkMethod ?? 'GET'
  const timeoutMs = rule.checkTimeoutMs ?? 10000
  const expectedMin = rule.checkExpectedStatusMin ?? 200
  const expectedMax = rule.checkExpectedStatusMax ?? 299

  const start = Date.now()
  let statusCode = 0
  let responseBody = ''
  let responseHeaders: Record<string, string> = {}
  let errorMessage = ''
  let success = false

  try {
    const res = await fetch(url, {
      method,
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'follow',
      headers: { 'User-Agent': 'Strada-Health-Check/1.0' },
    })

    statusCode = res.status
    success = statusCode >= expectedMin && statusCode <= expectedMax

    if (!success) {
      try {
        const body = await res.text()
        responseBody = body.slice(0, MAX_RESPONSE_BODY)
      } catch {
        responseBody = '(failed to read response body)'
      }
      for (const [key, value] of res.headers.entries()) {
        if (!EXCLUDED_HEADERS.has(key.toLowerCase())) {
          responseHeaders[key] = value
        }
      }
    }
  } catch (err: unknown) {
    const error = err as Error
    if (error.name === 'AbortError' || error.name === 'TimeoutError') {
      errorMessage = `Timeout after ${timeoutMs}ms`
    } else {
      errorMessage = String(error.message || error)
    }
  }

  return {
    statusCode, latencyMs: Date.now() - start, success,
    errorMessage, responseBody, responseHeaders,
  }
}
