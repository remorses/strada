// Triage state of issues (status, assignee) in the telemetry database, next to the errors.
//
// The table is a ReplacingMergeTree: every change inserts a full row with a higher Version, so
// read the state first and pass the fields that stay the same. Reads use argMax(column, Version)
// instead of FINAL, because Tinybird wraps JWT queries in a subquery, where FINAL fails.

import dedent from 'string-dedent'
import type { Deployment, IssueState } from './alert-core.ts'
import { executeBackendQuery, insertBackendRow, type DbConfig, type ProjectJwtInfo } from './query-backend.ts'

interface IssueQuery {
  dbConfig: DbConfig
  project: ProjectJwtInfo
  fingerprints: string[]
}

export const NEW_ISSUE_STATE: IssueState = {
  status: 'open',
  assigneeMemberId: '',
  resolvedAt: null,
  resolvedByMemberId: '',
  resolvedInDeploymentIds: [],
}

/** Issues nobody touched yet are not in the map. */
export async function readIssueStates({ dbConfig, project, fingerprints }: IssueQuery): Promise<Map<string, IssueState>> {
  const sql = dedent`
    SELECT
      FingerprintHash,
      argMax(Status, Version) AS status,
      argMax(AssigneeMemberId, Version) AS assignee,
      toUnixTimestamp64Milli(argMax(ResolvedAt, Version)) AS resolved_at,
      argMax(ResolvedByMemberId, Version) AS resolved_by,
      argMax(ResolvedInDeploymentIds, Version) AS deployment_ids
    FROM otel_issue_state
    WHERE FingerprintHash IN (${sqlList(fingerprints)})
    GROUP BY FingerprintHash
    LIMIT ${fingerprints.length}
    FORMAT JSON
  `
  const { data = [] } = await executeBackendQuery({ dbConfig, project, sql })
  return new Map(data.map((row) => {
    const status = String(row.status) as IssueState['status']
    return [String(row.FingerprintHash), {
      status,
      assigneeMemberId: String(row.assignee),
      // argMax skips NULL, so after a reopen it still returns the old time.
      resolvedAt: status === 'resolved' && row.resolved_at != null ? Number(row.resolved_at) : null,
      resolvedByMemberId: String(row.resolved_by),
      resolvedInDeploymentIds: String(row.deployment_ids).split(',').filter(Boolean),
    }]
  }))
}

export async function writeIssueState({ dbConfig, projectId, fingerprintHash, state }: {
  dbConfig: DbConfig
  projectId: string
  fingerprintHash: string
  state: IssueState
}): Promise<void> {
  const now = Date.now()
  await insertBackendRow({
    dbConfig,
    table: 'otel_issue_state',
    row: {
      ProjectId: projectId,
      FingerprintHash: fingerprintHash,
      Status: state.status,
      AssigneeMemberId: state.assigneeMemberId,
      ResolvedAt: state.resolvedAt == null ? null : new Date(state.resolvedAt).toISOString(),
      ResolvedByMemberId: state.resolvedByMemberId,
      LastAlertedAt: null,
      ResolvedInDeploymentIds: state.resolvedInDeploymentIds.join(','),
      Version: now,
      UpdatedAt: new Date(now).toISOString(),
    },
  })
}

/** Deployments that sent each issue in the last hours. Empty when the app does not set deployment.id. */
export async function queryDeployments({ dbConfig, project, fingerprints, hours }: IssueQuery & { hours: number }): Promise<Map<string, Deployment[]>> {
  const sql = dedent`
    SELECT FingerprintHash, groupArray(50)((deployment_id, last_seen)) AS deployments
    FROM (
      SELECT
        FingerprintHash,
        ResourceAttributes['deployment.id'] AS deployment_id,
        toUnixTimestamp64Milli(max(Timestamp)) AS last_seen
      FROM otel_errors
      WHERE Timestamp >= now() - INTERVAL ${hours} HOUR
        AND FingerprintHash IN (${sqlList(fingerprints)})
        AND ResourceAttributes['deployment.id'] != ''
      GROUP BY FingerprintHash, deployment_id
      ORDER BY last_seen DESC
    )
    GROUP BY FingerprintHash
    LIMIT ${fingerprints.length}
    FORMAT JSON
  `
  const { data = [] } = await executeBackendQuery({ dbConfig, project, sql })
  return new Map(data.map((row) => [
    String(row.FingerprintHash),
    (row.deployments as Array<[string, number | string]>).map(([id, lastSeenAt]) => ({ id, lastSeenAt: Number(lastSeenAt) })),
  ]))
}

export function sqlList(values: string[]): string {
  return values.map((value) => `'${value}'`).join(', ')
}
