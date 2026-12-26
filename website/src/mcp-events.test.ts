import { env } from 'cloudflare:workers'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { EventsClientExtension } from '@modelcontextprotocol/client/ext/events'
import { beforeEach, expect, test } from 'vitest'
import * as schema from 'db/src/schema.ts'
import { getDb } from './db.ts'
import { handleAuthenticatedMcp } from './mcp.ts'

const now = Date.now()

beforeEach(async () => {
  const insertProject = (id: string) => [
    env.DB.prepare('INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES (?1, ?1, ?1, 1, ?2, ?2)').bind(`user-${id}`, now),
    env.DB.prepare('INSERT INTO org (id, name, created_at, updated_at) VALUES (?1, ?1, ?2, ?2)').bind(`org-${id}`, now),
    env.DB.prepare("INSERT INTO org_member (id, org_id, user_id, role, created_at) VALUES (?1, ?1, ?2, 'admin', ?3)").bind(`org-${id}`, `user-${id}`, now),
    env.DB.prepare("INSERT INTO database (id, org_id, backend, created_at, updated_at) VALUES (?1, ?1, 'clickhouse', ?2, ?2)").bind(`org-${id}`, now),
    env.DB.prepare("INSERT INTO project (id, slug, org_id, database_id, created_at, updated_at) VALUES (?1, 'web', ?2, ?2, ?3, ?3)").bind(`project-${id}`, `org-${id}`, now),
  ]
  await env.DB.batch([
    ...['alert_event', 'alert_rule', 'org_member', 'project', 'database', 'org', 'user'].map((table) => env.DB.prepare(`DELETE FROM ${table}`)),
    ...insertProject('a'),
    ...insertProject('b'),
    env.DB.prepare("INSERT INTO alert_rule (id, org_id, type, name, created_at, updated_at) VALUES ('rule-a', 'org-a', 'error_threshold', 'All', ?1, ?1)").bind(now),
  ])
})

async function connect(sub: string) {
  const events = new EventsClientExtension()
  const client = new Client({ name: 'test', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' }, extensions: [events] })
  await client.connect(new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), {
    fetch: (url, init) => handleAuthenticatedMcp({ request: new Request(url, init), sub, clientId: 'test' }),
  }))
  return { client, events }
}

type AlertRow = typeof schema.alertEvent.$inferInsert

function storeAlerts(rows: AlertRow[]) {
  return getDb().insert(schema.alertEvent).values(rows)
}

function issueAlert(id: string, fingerprintHash: string, overrides: Partial<AlertRow> = {}): AlertRow {
  return {
    orgId: `org-${id}`,
    projectId: `project-${id}`,
    reason: 'first_seen',
    fingerprintHash,
    createdAt: now,
    details: {
      type: 'issue',
      service: 'api',
      exceptionType: 'TypeError',
      exceptionMessage: 'boom',
      exceptionStacktrace: '',
      count: 3,
      windowMinutes: 60,
      usualPerHour: 0,
      usersImpacted: 0,
      firstSeenAt: now,
    },
    ...overrides,
  }
}

test('a subscriber gets the alerts of its orgs, from its cursor, by poll and push', async () => {
  const { client, events } = await connect('user-a')
  const subscription = { name: 'issue.alert', arguments: { reasons: ['first_seen', 'spike'] } }
  const { cursor } = await events.subscribe({ ...subscription, delivery: 'poll' })

  await storeAlerts([
    issueAlert('b', 'other-org'),
    issueAlert('a', 'one'),
    issueAlert('a', 'over-the-limit', { suppressed: true }),
    issueAlert('a', 'other-reason', { reason: 'regression' }),
    issueAlert('a', 'two', { reason: 'spike' }),
  ])

  for (const delivery of ['poll', 'push'] as const) {
    const received: unknown[] = []
    for await (const event of await events.subscribe({ ...subscription, cursor, delivery })) {
      received.push([event.data.reason, event.data.fingerprint, event.data.investigate])
      if (received.length === 2) break
    }
    expect(received).toEqual([
      ['first_seen', 'one', 'strada issues view one -p web --org org-a'],
      ['spike', 'two', 'strada issues view two -p web --org org-a'],
    ])
  }
  await client.close()
})

test('a client that was offline gets the alerts it missed, and learns when some were deleted', async () => {
  const { client, events } = await connect('user-a')
  const { cursor } = await events.subscribe({ name: 'issue.alert', delivery: 'poll' })
  await storeAlerts([issueAlert('a', 'pruned'), issueAlert('a', 'kept')])
  // No rule is left, but the stored alert must still arrive.
  await env.DB.batch([
    env.DB.prepare("DELETE FROM alert_event WHERE fingerprint_hash = 'pruned'"),
    env.DB.prepare('DELETE FROM alert_rule'),
  ])
  let gaps = 0
  for await (const event of await events.subscribe({ name: 'issue.alert', cursor, delivery: 'poll', onGap: () => { gaps++ } })) {
    expect(event.data.fingerprint).toBe('kept')
    break
  }
  expect(gaps).toBe(1)
  await client.close()
})

test('a subscription that would stay silent is refused', async () => {
  const { client, events } = await connect('user-b')
  await expect(events.subscribe({ name: 'issue.alert' })).rejects.toThrow(/No alert rule covers this scope/)
  await expect(events.subscribe({ name: 'issue.alert', arguments: { org: 'org-a' } })).rejects.toThrow(/Org "org-a" not found/)
  await expect(events.subscribe({ name: 'health_check.changed' })).rejects.toThrow(/No health check in this scope/)
  await client.close()
})

test('a removed member gets no new alert', async () => {
  const { client, events } = await connect('user-a')
  const { cursor } = await events.subscribe({ name: 'issue.alert', delivery: 'poll' })
  await env.DB.exec("DELETE FROM org_member WHERE user_id = 'user-a'")
  await storeAlerts([issueAlert('a', 'secret')])
  for (const delivery of ['poll', 'push'] as const) {
    await expect(events.subscribe({ name: 'issue.alert', cursor, delivery })).rejects.toThrow(/You belong to no org/)
  }
  await client.close()
})

test('tools work for new and old protocol versions', async () => {
  for (const mode of ['auto', 'legacy'] as const) {
    const client = new Client({ name: 'test', version: '1.0.0' }, { versionNegotiation: { mode } })
    await client.connect(new StreamableHTTPClientTransport(new URL('http://localhost/mcp'), {
      fetch: (url, init) => handleAuthenticatedMcp({ request: new Request(url, init), sub: 'user-a', clientId: 'test' }),
    }))
    const { tools } = await client.listTools()
    expect(tools.map((tool) => tool.name)).toContain('issues_view')
    const result = await client.callTool({ name: 'orgs_list', arguments: {} })
    expect(JSON.stringify(result.content)).toContain('org-a')
    expect(JSON.stringify(result.content)).not.toContain('org-b')
    await client.close()
  }
})
