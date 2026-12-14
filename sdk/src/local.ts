/**
 * Local projects: telemetry stays on this machine.
 *
 * A project id that starts with `local-` (for example `local-my-app`) is
 * served by `strada dev`, a background server on a fixed loopback port that
 * stores rows in an embedded ClickHouse (chDB). The project id is the first
 * path segment, so OTLP exporters append `/v1/traces` as usual:
 *
 *   http://127.0.0.1:7872/local-my-app/v1/traces
 *
 * Kept in its own file so the CLI and collector can import these constants
 * without loading the SDK runtime.
 */

export const LOCAL_PROJECT_PREFIX = "local-";

/** Fixed port of `strada dev`. Below the Linux ephemeral range (32768+), so outgoing connections never take it. */
export const LOCAL_SERVER_PORT = 7872;

export const LOCAL_SERVER_ORIGIN = `http://127.0.0.1:${LOCAL_SERVER_PORT}`;

const LOCAL_PROJECT_ID_REGEX = /^local-[a-z0-9][a-z0-9-]*$/;

export function isLocalProjectId(projectId: string | undefined): boolean {
  return Boolean(projectId?.startsWith(LOCAL_PROJECT_PREFIX));
}

/** True for well formed ids like `local-my-app` (lowercase letters, digits and dashes). */
export function isValidLocalProjectId(projectId: string): boolean {
  return LOCAL_PROJECT_ID_REGEX.test(projectId);
}

/** OTLP base endpoint of a local project. Exporters append `/v1/traces`, `/v1/logs`, `/v1/batch`. */
export function localIngestEndpoint(projectId: string): string {
  return `${LOCAL_SERVER_ORIGIN}/${projectId}`;
}
