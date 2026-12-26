// The alert pipeline. The cron starts one instance every 5 minutes (`scheduled` in app.tsx).
//
//   for each org and rule type           alert_event (D1)          for each destination
//   ┌──────────────────────┐             ┌─────────────┐           ┌────────────────────┐
//   │ alert-issues.ts      ├───store────►│ one row per ├──────────►│ email/webhook/slack│
//   │ alert-checks.ts      │             │ alert       ├──► MCP    └────────────────────┘
//   └──────────────────────┘             └─────────────┘    events
//
// Every box is a workflow step, so Cloudflare retries it alone and a slow org or a broken
// webhook never blocks another one.

import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from 'cloudflare:workers'
import * as orm from 'drizzle-orm'
import * as schema from 'db/src/schema.ts'
import { flush, getLogger } from '@strada.sh/sdk'
import { raiseCheckAlerts } from './alert-checks.ts'
import { DAY_MS } from './alert-core.ts'
import { raiseIssueAlerts } from './alert-issues.ts'
import { deliverAlert, listDeliveries } from './alert-notify.ts'
import { getDb } from './db.ts'

const logger = getLogger('alert-workflow')

const KEEP_ALERTS_MS = 30 * DAY_MS

/** Both attempts end before the next instance starts, so two runs never decide about the same issue. */
const RAISE: WorkflowStepConfig = { retries: { limit: 1, delay: '10 seconds' }, timeout: '2 minutes' }
/** Waits 30 seconds, then twice as long each time: about 1 hour in total. */
const DELIVER: WorkflowStepConfig = { retries: { limit: 7, delay: '30 seconds', backoff: 'exponential' }, timeout: '1 minute' }

const raiseAlerts = { error_threshold: raiseIssueAlerts, health_check: raiseCheckAlerts }

export interface AlertWorkflowParams {
  /** Cron time in epoch ms. Late or retried steps still use the same time. */
  tick: number
}

export class AlertWorkflow extends WorkflowEntrypoint {
  override async run(event: WorkflowEvent<AlertWorkflowParams>, step: WorkflowStep) {
    const { tick } = event.payload
    const watches = await step.do('load rules', RAISE, () => logged(loadWatches))
    // Settled, not all: failures are logged by their step and must not stop the others.
    await Promise.allSettled(watches.map(async ({ orgId, type }) => {
      // One project can fail after another one stored its alerts, so what is stored is always sent.
      await Promise.allSettled([step.do(`raise ${type} ${orgId}`, RAISE, () => logged(() => raiseAlerts[type]({ orgId, tick })))])
      const deliveries = await step.do(`list ${type} ${orgId}`, RAISE, () => logged(() => listDeliveries({ orgId, type, tick })))
      await Promise.allSettled(deliveries.map((delivery) =>
        step.do(`deliver ${delivery.alertId} ${delivery.destinationId}`, DELIVER, () => logged(() => deliverAlert(delivery)))))
    }))
  }
}

async function loadWatches() {
  const db = getDb()
  const { alertEvent, alertRule } = schema
  await db.delete(alertEvent).where(orm.lt(alertEvent.createdAt, Date.now() - KEEP_ALERTS_MS))
  return db.selectDistinct({ orgId: alertRule.orgId, type: alertRule.type }).from(alertRule).where(orm.eq(alertRule.enabled, true))
}

/** Steps are separate invocations: without a flush their logs never reach Strada. */
async function logged<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (err) {
    logger.error({ message: 'alert step failed', error: String(err) })
    throw err
  } finally {
    const flushed = await flush()
    if (flushed instanceof Error) console.error('alert log flush failed', flushed)
  }
}
