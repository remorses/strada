import { requireMcpAuth } from '@better-auth/mcp'
import { createCliTools } from '@goke/mcp'
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server'
import { getLogger } from '@strada.sh/sdk'
import { env } from 'cloudflare:workers'
import { buildCli, isMcpCommand } from 'strada/src/command-tree'
import { inProcessMcp } from 'strada/src/mcp-request'
import { api } from './api.ts'
import { getAuth, getDb } from './db.ts'
import { events } from './mcp-events.ts'
import { isAllowedMcpOrigin, mcpResourceUrl } from './mcp-resource.ts'
import packageJson from '../package.json' with { type: 'json' }

const logger = getLogger('mcp')

const mcpCli = buildCli()

// One handler per isolate, one McpServer per request. Serves protocol 2026-07-28 (tools and
// events) and older clients (tools only) from the same tools.
const mcpHandler = createMcpHandler(
  () => {
    const { tools, callTool } = createCliTools({
      cli: mcpCli.clone({ cwd: '/', env: { STRADA_API_URL: env.BETTER_AUTH_URL } }),
      commandFilter: isMcpCommand,
    })
    const mcp = new McpServer(
      { name: 'strada', version: packageJson.version },
      { capabilities: { tools: {} }, extensions: [events] },
    )
    mcp.server.setRequestHandler('tools/list', () => ({ tools }))
    mcp.server.setRequestHandler('tools/call', ({ params }) => callTool(params.name, params.arguments))
    return mcp
  },
  { onerror: (error) => logger.warn({ message: 'mcp request failed', error: String(error) }) },
)

async function inProcessFetch(input: RequestInfo | URL, init?: RequestInit) {
  const request = input instanceof Request ? new Request(input, init) : new Request(input, init)
  const url = new URL(request.url, env.BETTER_AUTH_URL)
  const headers = new Headers(request.headers)
  headers.delete('authorization')
  return api.handle(new Request(url, { method: request.method, headers, body: request.body }))
}

/** Exported for tests. The caller must have verified `sub`. */
export async function handleAuthenticatedMcp({ request, sub, clientId }: { request: Request; sub: string; clientId: string }) {
  const db = getDb()
  const user = await db.query.user.findFirst({ where: { id: sub } })
  if (!user) return new Response('unauthorized', { status: 401 })

  return inProcessMcp.run(
    {
      userId: user.id,
      user: { name: user.name, email: user.email },
      baseUrl: env.BETTER_AUTH_URL,
      fetch: inProcessFetch,
    },
    () => mcpHandler.fetch(request, {
      // The token is already verified, and tools never need it.
      authInfo: { token: '', clientId, scopes: [], extra: { userId: user.id } },
    }),
  )
}

export async function handleMcpRequest(request: Request): Promise<Response> {
  const origin = request.headers.get('origin')
  if (origin && !isAllowedMcpOrigin(origin)) {
    return new Response(null, { status: 403 })
  }
  // Spiceflow mounts POST /mcp only. Direct GET/DELETE still 405 for MCP 2026-07-28.
  if (request.method !== 'POST') {
    return new Response(null, { status: 405, headers: { Allow: 'POST' } })
  }

  const auth = getAuth()
  const resource = mcpResourceUrl()
  return requireMcpAuth(
    auth,
    async (authenticatedRequest, accessTokenClaims) => {
      const sub = accessTokenClaims.sub
      if (typeof sub !== 'string' || sub.length === 0) {
        return new Response('unauthorized', { status: 401 })
      }
      return handleAuthenticatedMcp({ request: authenticatedRequest, sub, clientId: String(accessTokenClaims.azp ?? '') })
    },
    { resource },
  )(request)
}
