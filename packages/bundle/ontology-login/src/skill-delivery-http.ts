/** Public transport for published Skills. Runtime owns credential validation and knowledge scope. */
import type { Context } from '@deepseek-ai/cordis'
import { bridgeFetchRequest } from '@deepseek-ai/dsh-client-connection'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { skillChatScript, skillChatStyle } from './skill-chat.ts'
import { skillWidgetScript } from './skill-widget.ts'
import { installSkillEmbed } from './skill-embed.ts'

const prefix = '/api/ontology-skill/v1'
const skillPath = /^skills\/(ks_[a-zA-Z0-9-]{1,80})\/(chat|sessions)(?:\/(ss_[a-zA-Z0-9-]{1,80}))?$/u

/**
 * Expose exactly the versioned delivery routes and the embeddable widget script.
 * @param ctx - Host HTTP, connection and configured Ontology services.
 */
export function installSkillDeliveryHttp(ctx: Context): void {
  const nativePage = installSkillEmbed(ctx)
  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix', path: prefix, auth: 'embed',
    handler: (req, res) => bridgeFetchRequest(req, res, {
      requestBodyMode: () => 'buffered',
      fetch: async (request) => {
        const url = new URL(request.url)
        const entry = /^\/api\/ontology-skill\/v1\/skills\/(ks_[a-zA-Z0-9-]{1,80})\/(embed|login|sign-in)$/u.exec(url.pathname)
        // The public key ID makes a switch between iframe URLs a full navigation.
        const linkKeyId = url.searchParams.get('keyId') ?? undefined
        const keyedLink = url.searchParams.size === 1 && linkKeyId !== undefined && /^sek_[a-zA-Z0-9-]{1,80}$/u.test(linkKeyId)
        const project = url.searchParams.get('projectId')
        if (entry?.[1] !== undefined && (request.method === 'GET' || request.method === 'HEAD')) {
          if (entry[2] === 'embed' && (!url.search || keyedLink)) {
            return nativePage(request, entry[1], linkKeyId === undefined ? {} : { keyId: linkKeyId })
          }
          if (entry[2] !== 'embed' && url.searchParams.size === 1 && project !== null && /^[A-Za-z0-9._-]{1,128}$/u.test(project)) {
            return nativePage(request, entry[1], { loginProject: project, passwordLogin: entry[2] === 'sign-in' })
          }
          return failure(400, 'invalid_skill_entry')
        }
        return deliver(ctx, request)
      },
    }, ctx.connection.browserPeer, (req.url === `${prefix}/embed/chat` ? 48 : 16) * 1024),
  }), 'ontology: public skill delivery')
}

async function deliver(ctx: Context, request: Request): Promise<Response> {
  const url = new URL(request.url)
  const path = url.pathname.slice(prefix.length + 1)
  if (url.search === '' && (request.method === 'GET' || request.method === 'HEAD')) {
    if (path === 'chat') return readSkillChat(ctx, request)
    const asset = path === 'chat.css' ? { body: skillChatStyle, type: 'text/css' }
      : path === 'chat.js' ? { body: skillChatScript, type: 'text/javascript' }
        : path === 'widget.js' ? { body: skillWidgetScript, type: 'text/javascript' } : undefined
    if (asset !== undefined) return new Response(request.method === 'HEAD' ? null : asset.body, { headers: {
      'content-type': `${asset.type}; charset=utf-8`,
      'cache-control': 'public, max-age=300',
      'cross-origin-resource-policy': 'cross-origin',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    } })
  }
  const method = request.method
  const match = skillPath.exec(path)
  const id = match?.[1]
  const session = match?.[3]
  const sessions = id !== undefined && match?.[2] === 'sessions'
  const endpoint = method === 'GET' && path === 'embed' ? 'embed'
    : method === 'POST' && path === 'embed/chat' ? 'embed/chat'
      : method === 'POST' && id !== undefined && match?.[2] === 'chat' && session === undefined ? `skills/${id}/chat` as const
        : sessions && session === undefined && (method === 'GET' || method === 'POST') ? `skills/${id}/sessions` as const
          : sessions && session !== undefined && (method === 'GET' || method === 'DELETE') ? `skills/${id}/sessions/${session}` as const : undefined
  if (endpoint === undefined || (url.search !== '' && !(sessions && method === 'GET'))) return failure(404, 'skill_delivery_not_found')
  if (request.method === 'POST' && request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') {
    return failure(415, 'invalid_content_type')
  }
  try {
    const upstream = await ctx.ontologyAuthController.fetchSkillDelivery(endpoint, request)
    const headers = new Headers({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
    for (const name of ['content-type', 'cache-control', 'x-accel-buffering', 'retry-after', 'www-authenticate', 'x-request-id']) {
      const value = upstream.headers.get(name)
      if (value !== null) headers.set(name, value)
    }
    return new Response(upstream.body, { status: upstream.status, headers })
  } catch (error) {
    return error instanceof Error && error.name === 'TimeoutError'
      ? failure(504, 'knowledge_timeout') : failure(502, 'knowledge_unavailable')
  }
}

/** Serve the native browser entry and resolve its bundles below the Harness mount. */
async function readSkillChat(ctx: Context, request: Request): Promise<Response> {
  const resource = await ctx.webServer.readResource(
    new Request(new URL('/skill-chat.html', request.url), { method: request.method, signal: request.signal }),
    ctx.connection.browserPeer,
  )
  if (!resource.ok) return failure(503, 'skill_chat_unavailable')
  const html = request.method === 'HEAD' ? null
    : (await resource.text()).replace(/((?:src|href)=")\.\/assets\//gu, '$1../../../assets/')
  return new Response(html, { headers: {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'cross-origin-resource-policy': 'cross-origin',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'",
  } })
}

function failure(status: number, code: string): Response {
  return Response.json({ code }, { status, headers: { 'cache-control': 'no-store' } })
}
