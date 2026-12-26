// Turns stored alerts into messages: email, webhook and Slack. MCP events read the same rows (mcp-events.ts).

import { env } from 'cloudflare:workers'
import type * as schema from 'db/src/schema.ts'
import { getLogger } from '@strada.sh/sdk'
import { alertData, alertTitle, investigateCommand, type Alert } from './alert-core.ts'
import { buildAlertEmailHtml, buildTestAlertEmailHtml } from './alert-email.tsx'
import { getDb } from './db.ts'

const logger = getLogger('alert-notify')

const WEBHOOK_TIMEOUT_MS = 10_000

export interface Destination {
  channel: 'email' | 'webhook' | 'slack'
  destination: string
}

/** One alert in the format of every channel. */
interface AlertMessage {
  subject: string
  html: () => Promise<string>
  text: string
  json: Record<string, unknown>
}

/** One alert for one destination. */
export interface Delivery {
  alertId: number
  destinationId: string
}

/** Who must receive the alerts that rules of this type raised in this tick. */
export async function listDeliveries({ orgId, type, tick }: { orgId: string; type: typeof schema.alertRule.$inferSelect['type']; tick: number }): Promise<Delivery[]> {
  const alerts = await getDb().query.alertEvent.findMany({
    columns: { id: true },
    where: { orgId, createdAt: tick, suppressed: false, rule: { type } },
    with: { rule: { with: { destinations: true } } },
    orderBy: { id: 'asc' },
  })
  return alerts.flatMap(({ id, rule }) => (rule?.destinations ?? []).map((destination) => ({ alertId: id, destinationId: destination.id })))
}

/** Throws when the destination did not accept the alert. */
export async function deliverAlert({ alertId, destinationId }: Delivery): Promise<void> {
  const db = getDb()
  const [alert, destination] = await Promise.all([
    db.query.alertEvent.findFirst({
      where: { id: alertId },
      with: { org: true, project: true, rule: { with: { alerts: { columns: { id: true }, orderBy: { id: 'desc' }, limit: 1 } } } },
    }),
    db.query.alertDestination.findFirst({ where: { id: destinationId } }),
  ])
  // Deleted while waiting for a retry.
  if (!alert || !destination) return
  // A retried "down" must not arrive after "recovered".
  if (alert.details.type === 'health_check' && alert.rule?.alerts[0]?.id !== alert.id) return
  await sendMessage(destination, buildMessage(toAlert(alert)))
}

export function toAlert(row: typeof schema.alertEvent.$inferSelect & { org: { name: string }; project: { slug: string } }): Alert {
  return {
    id: row.id,
    orgId: row.orgId,
    orgName: row.org.name,
    projectSlug: row.project.slug,
    reason: row.reason,
    fingerprintHash: row.fingerprintHash,
    details: row.details,
    createdAt: row.createdAt,
  }
}

function buildMessage(alert: Alert): AlertMessage {
  const { details } = alert
  const errorMessage = details.type === 'issue' ? details.exceptionMessage : ''
  const title = `[${alert.orgName}/${alert.projectSlug}] ${alertTitle(alert)}`
  return {
    subject: [title, errorMessage.replace(/\s+/g, ' ').slice(0, 60)].filter(Boolean).join(' · '),
    html: () => buildAlertEmailHtml(alert),
    text: [`*${title}*`, errorMessage.slice(0, 500), `\`${investigateCommand(alert)}\``].filter(Boolean).join('\n'),
    json: {
      id: String(alert.id),
      type: details.type === 'health_check' ? 'health_check.changed' : 'issue.alert',
      timestamp: new Date(alert.createdAt).toISOString(),
      data: { ...alertData(alert), ...(details.type === 'issue' && { exceptionMessage: errorMessage }) },
    },
  }
}

export async function sendTestAlert({ destination, orgName }: { destination: Destination; orgName: string }): Promise<boolean> {
  try {
    await sendMessage(destination, {
      subject: '[Strada] Test alert',
      html: () => buildTestAlertEmailHtml(orgName),
      text: `Test alert from Strada for ${orgName}`,
      json: { type: 'test', timestamp: new Date().toISOString(), data: { org: orgName } },
    })
    return true
  } catch (err) {
    logger.error({ message: 'test alert failed', channel: destination.channel, error: String(err) })
    return false
  }
}

/** Error text is untrusted: unescaped, `<!channel>` pings everyone and `<url|text>` hides a link. */
function escapeSlack(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

async function sendMessage({ channel, destination }: Destination, message: AlertMessage): Promise<void> {
  if (channel === 'email') {
    await env.EMAIL.send({
      from: { email: 'alerts@updates.strada.sh', name: 'Strada' },
      to: destination,
      subject: message.subject,
      html: await message.html(),
    })
  } else {
    const res = await fetch(destination, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(channel === 'slack' ? { text: escapeSlack(message.text) } : message.json),
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    })
    if (!res.ok) throw new Error(`status ${res.status}: ${(await res.text()).slice(0, 500)}`)
  }
  logger.info({ message: 'alert sent', channel, subject: message.subject })
}
