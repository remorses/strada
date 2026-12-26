// Alert decisions and wording. Pure functions only: no database, network or clock.
// alert-issues.ts and alert-checks.ts decide with this file, and emails,
// webhooks and MCP events all describe an alert with it.

import type {
  AlertDetails,
  AlertReason,
  CheckAlertReason,
  IssueAlertReason,
  IssueTrigger,
} from 'db/src/schema.ts'

export const MINUTE_MS = 60_000
export const HOUR_MS = 60 * MINUTE_MS
export const DAY_MS = 24 * HOUR_MS

/** Hours of history a spike is compared with. */
export const BASELINE_HOURS = 7 * 24
/** Below this many errors in an hour nothing is a spike. */
const MIN_SPIKE_ERRORS = 20
/** Issues younger than BASELINE_HOURS have little history, so they must beat their busiest hour by this factor. */
const YOUNG_ISSUE_FACTOR = 10
const SPIKE_COOLDOWN_MS = DAY_MS
/** An issue counts as new for this long, so a late or failed cron run does not miss it. */
const NEW_ISSUE_MS = HOUR_MS
/** Single issue alerts per project per hour. The rest become one many_issues alert. */
export const MAX_ISSUE_ALERTS_PER_HOUR = 10

// ── Issues ─────────────────────────────────────────────────────────

export interface IssueStats {
  fingerprintHash: string
  firstSeenAt: number
  lastSeenAt: number
  /** Errors per hour, newest first. Index 0 is the last 60 minutes. */
  hourly: number[]
  /** Errors per rule window, keyed by window minutes. */
  windowCounts: Record<number, number>
}

export interface IssueRule {
  triggers: IssueTrigger[]
  errorThreshold: number | null
  errorWindowMinutes: number | null
  cooldownMinutes: number
}

/** Last alert of each kind for one issue. */
export type IssueAlertHistory = Partial<Record<AlertReason, { at: number; count: number }>>

/** Errors per hour when the issue was new. It was minutes old then, so its count is scaled up to a full hour. */
function newIssueRate({ stats, firstSeen }: { stats: IssueStats; firstSeen: IssueAlertHistory['first_seen'] }): number {
  if (!firstSeen) return 0
  return (firstSeen.count * HOUR_MS) / clamp(firstSeen.at - stats.firstSeenAt, MINUTE_MS, HOUR_MS)
}

/** The hourly error count above which an issue is spiking. Same formula as Sentry's escalating issues. */
export function spikeLimit({ stats, newRate, now }: { stats: IssueStats; newRate: number; now: number }): number {
  const past = Array.from({ length: BASELINE_HOURS }, (_, i) => stats.hourly[i + 1] ?? 0)
  const busiest = Math.max(...past)
  if (now - stats.firstSeenAt < BASELINE_HOURS * HOUR_MS) {
    return Math.max(MIN_SPIKE_ERRORS, YOUNG_ISSUE_FACTOR * Math.max(busiest, newRate))
  }
  const average = past.reduce((sum, count) => sum + count, 0) / past.length
  if (average === 0) return MIN_SPIKE_ERRORS
  const deviation = Math.sqrt(past.reduce((sum, count) => sum + (count - average) ** 2, 0) / past.length)
  // Steady issues: far above the average.
  const steady = average + average * clamp((average + 5 * deviation) / average, 5, 8)
  // Bursty issues: far above the busiest hour. The burstier the issue, the closer the limit is to that hour.
  const bursty = busiest * clamp(5 * Math.exp((-0.65 * deviation) / average), 2, 5)
  return Math.max(MIN_SPIKE_ERRORS, steady, bursty)
}

export function usualPerHour({ stats, now }: { stats: IssueStats; now: number }): number {
  const hours = clamp(Math.floor((now - stats.firstSeenAt) / HOUR_MS), 1, BASELINE_HOURS)
  const total = stats.hourly.slice(1, hours + 1).reduce((sum, count) => sum + count, 0)
  return Math.round((total / hours) * 10) / 10
}

/** Alerts about one issue. */
export type SingleIssueReason = Exclude<IssueAlertReason, 'many_issues'>

/** Why a rule alerts on an issue now, or null. */
export function classifyIssue({ stats, rule, history, regressed, now }: {
  stats: IssueStats
  rule: IssueRule
  history: IssueAlertHistory
  /** The issue was resolved and came back. */
  regressed: boolean
  now: number
}): SingleIssueReason | null {
  if (regressed) return rule.triggers.includes('regression') ? 'regression' : null

  const isNew = now - stats.firstSeenAt < NEW_ISSUE_MS
  if (isNew && !history.first_seen && !history.regression && rule.triggers.includes('first_seen')) return 'first_seen'

  if (rule.triggers.includes('spike') && now - (history.spike?.at ?? 0) >= SPIKE_COOLDOWN_MS) {
    const limit = spikeLimit({ stats, newRate: newIssueRate({ stats, firstSeen: history.first_seen }), now })
    if ((stats.hourly[0] ?? 0) >= limit) return 'spike'
  }

  if (rule.errorThreshold != null) {
    const count = stats.windowCounts[ruleWindow(rule)] ?? 0
    const lastAlertAt = Math.max(0, ...Object.values(history).map((alert) => alert.at))
    if (count >= rule.errorThreshold && now - lastAlertAt >= rule.cooldownMinutes * MINUTE_MS) return 'threshold'
  }
  return null
}

export function ruleWindow(rule: Pick<IssueRule, 'errorWindowMinutes'>): number {
  return rule.errorWindowMinutes ?? 5
}

export interface IssueState {
  status: 'open' | 'resolved' | 'muted' | 'ignored'
  assigneeMemberId: string
  resolvedAt: number | null
  resolvedByMemberId: string
  /** Deployments that sent the error when it was resolved. */
  resolvedInDeploymentIds: string[]
}

export interface Deployment {
  id: string
  lastSeenAt: number
}

/**
 * A resolved issue regressed when an error arrived after it was resolved, except from the
 * deployments that were live at that time: that is old code still running.
 */
export function isRegression({ stats, state, deployments }: {
  stats: Pick<IssueStats, 'lastSeenAt'>
  state: Pick<IssueState, 'status' | 'resolvedAt' | 'resolvedInDeploymentIds'>
  deployments: Deployment[]
}): boolean {
  const resolvedAt = state.resolvedAt ?? 0
  if (state.status !== 'resolved' || stats.lastSeenAt <= resolvedAt) return false
  const current = deployments.filter((deployment) => deployment.lastSeenAt > resolvedAt)
  if (state.resolvedInDeploymentIds.length === 0 || current.length === 0) return true
  return current.some(({ id }) => !state.resolvedInDeploymentIds.includes(id))
}

export interface IssueAlert<Rule extends IssueRule = IssueRule> {
  rule: Rule
  reason: SingleIssueReason
  stats: IssueStats
  count: number
  windowMinutes: number
}

/** What to do about one issue. The first rule that matches wins, so an issue raises one alert per run. */
export function decideIssue<Rule extends IssueRule>({ stats, state, deployments, rules, history, now }: {
  stats: IssueStats
  /** Undefined when nobody touched the issue yet. */
  state: IssueState | undefined
  deployments: Deployment[]
  rules: Rule[]
  history: IssueAlertHistory
  now: number
}): { reopen: boolean; alert: IssueAlert<Rule> | null } {
  const regressed = state !== undefined && isRegression({ stats, state, deployments })
  if (state && state.status !== 'open' && !regressed) return { reopen: false, alert: null }
  // Already alerted, but reopening failed or is not readable yet.
  if (regressed && (history.regression?.at ?? 0) > (state.resolvedAt ?? 0)) return { reopen: true, alert: null }

  // A retried workflow step: this run already alerted on the issue.
  if (Object.values(history).some((alert) => alert.at === now)) return { reopen: regressed, alert: null }

  for (const rule of rules) {
    const reason = classifyIssue({ stats, rule, history, regressed, now })
    if (!reason) continue
    const windowMinutes = reason === 'threshold' ? ruleWindow(rule) : 60
    const count = (reason === 'threshold' ? stats.windowCounts[windowMinutes] : stats.hourly[0]) ?? 0
    return { reopen: regressed, alert: { rule, reason, stats, count, windowMinutes } }
  }
  return { reopen: regressed, alert: null }
}

const ISSUE_PRIORITY: IssueAlertReason[] = ['regression', 'spike', 'first_seen', 'threshold']

/** Splits alerts into those to send and those over the hourly limit. */
export function limitIssueAlerts<T extends { reason: IssueAlertReason; count: number }>({ alerts, sentLastHour }: {
  alerts: T[]
  sentLastHour: number
}): { send: T[]; suppress: T[] } {
  const sorted = alerts.toSorted(
    (a, b) => ISSUE_PRIORITY.indexOf(a.reason) - ISSUE_PRIORITY.indexOf(b.reason) || b.count - a.count,
  )
  const room = Math.max(0, MAX_ISSUE_ALERTS_PER_HOUR - sentLastHour)
  return { send: sorted.slice(0, room), suppress: sorted.slice(room) }
}

// ── Health checks ──────────────────────────────────────────────────

export interface CheckRule {
  checkFailureCount: number
  checkFirstFailedAt: number | null
  checkFailureThreshold: number | null
  checkAutoDisableAfterHours: number | null
  cooldownMinutes: number
}

interface PastAlert {
  reason: AlertReason
  createdAt: number
}

/** People were told about the current outage. An alert from before it started, or before the check was enabled again, does not count. */
export function isAlerting({ rule, lastAlert }: {
  rule: Pick<CheckRule, 'checkFirstFailedAt'>
  lastAlert: PastAlert | undefined
}): boolean {
  if (rule.checkFirstFailedAt === null || !lastAlert) return false
  return lastAlert.createdAt >= rule.checkFirstFailedAt && (lastAlert.reason === 'down' || lastAlert.reason === 'still_down')
}

/** What one run changes on the check, and the alert it raises. */
export function classifyCheckRun({ rule, lastAlert, success, now }: {
  rule: CheckRule
  lastAlert: PastAlert | undefined
  success: boolean
  now: number
}) {
  const alerting = isAlerting({ rule, lastAlert })
  if (success) {
    return { reason: alerting ? 'recovered' as const : null, update: { checkFailureCount: 0, checkFirstFailedAt: null } }
  }

  const downSince = rule.checkFirstFailedAt ?? now
  const update = { checkFailureCount: rule.checkFailureCount + 1, checkFirstFailedAt: downSince }
  if (!alerting) {
    return { reason: update.checkFailureCount >= (rule.checkFailureThreshold ?? 2) ? 'down' as const : null, update }
  }
  const disableAfterHours = rule.checkAutoDisableAfterHours ?? 24
  if (disableAfterHours > 0 && now - downSince >= disableAfterHours * HOUR_MS) {
    return { reason: 'auto_disabled' as const, update: { ...update, enabled: false, checkDisabledReason: 'auto' as const } }
  }
  const remind = now - (lastAlert?.createdAt ?? 0) >= rule.cooldownMinutes * MINUTE_MS
  return { reason: remind ? 'still_down' as const : null, update }
}

// ── Wording ────────────────────────────────────────────────────────

/** One alert with the names needed to describe it. */
export interface Alert {
  id: number
  orgId: string
  orgName: string
  projectSlug: string
  reason: AlertReason
  fingerprintHash: string | null
  details: AlertDetails
  createdAt: number
}

/** One line that says what happened. Never contains the error message, which is untrusted. */
export function alertTitle({ reason, details }: Pick<Alert, 'reason' | 'details'>): string {
  if (details.type === 'many_issues') {
    return `${details.issueCount} more ${details.issueCount === 1 ? 'issue' : 'issues'} over the hourly alert limit`
  }
  if (details.type === 'health_check') {
    if (reason === 'recovered') return `Recovered: ${details.checkName}`
    if (reason === 'auto_disabled') return `Check disabled, down for too long: ${details.checkName}`
    if (reason === 'still_down') return `Still down: ${details.checkName}`
    return `Down: ${details.checkName}`
  }
  const type = safeLabel(details.exceptionType) || 'Error'
  if (reason === 'first_seen') return `New issue: ${type}`
  if (reason === 'spike') return `Spike: ${type}, ${details.count} in the last hour (usually ${details.usualPerHour})`
  if (reason === 'regression') return `Regression: ${type} is back`
  return `${type}: ${details.count} in the last ${details.windowMinutes} minutes`
}

/** The CLI command that shows more. As an MCP tool it has the same name with underscores. */
export function investigateCommand({ orgId, fingerprintHash, projectSlug, details }: Pick<Alert, 'orgId' | 'fingerprintHash' | 'projectSlug' | 'details'>): string {
  if (details.type === 'health_check') return `strada checks view ${details.checkId} --org ${orgId}`
  if (details.type === 'many_issues') return `strada issues list -p ${projectSlug} --org ${orgId} --since 2h`
  return `strada issues view ${fingerprintHash} -p ${projectSlug} --org ${orgId}`
}

/** The alert as JSON. Webhooks and MCP events send this same object. */
export function alertData(alert: Alert) {
  const { reason, details } = alert
  const base = {
    title: alertTitle(alert),
    reason,
    org: alert.orgName,
    orgId: alert.orgId,
    project: alert.projectSlug,
    investigate: investigateCommand(alert),
  }
  if (details.type === 'many_issues') return { ...base, issueCount: details.issueCount }
  if (details.type === 'health_check') {
    return {
      ...base,
      checkId: details.checkId,
      checkName: details.checkName,
      url: details.url,
      method: details.method,
      statusCode: details.statusCode,
      latencyMs: details.latencyMs,
      errorMessage: details.errorMessage,
      downSince: details.downSince == null ? null : new Date(details.downSince).toISOString(),
    }
  }
  return {
    ...base,
    fingerprint: alert.fingerprintHash,
    service: safeLabel(details.service),
    exceptionType: safeLabel(details.exceptionType),
    count: details.count,
    windowMinutes: details.windowMinutes,
    usualPerHour: details.usualPerHour,
    usersImpacted: details.usersImpacted,
    firstSeenAt: new Date(details.firstSeenAt).toISOString(),
  }
}

/** Anyone can send browser errors, and agents read alerts. Only identifiers pass, not sentences. */
function safeLabel(value: string): string {
  return /^[\w.$:/@-]{1,80}$/.test(value) ? value : ''
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}
