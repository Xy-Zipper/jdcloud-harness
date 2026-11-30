/** Native Harness pages for one published role. Each browser document owns its own restricted Peer. */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import type { Context } from '@deepseek-ai/cordis'
import { RemoteStreamMuxServer } from '@deepseek-ai/dsh-api-gateway'
import type { RemoteAccessBinding, RemoteAccessAction } from '@deepseek-ai/dsh-api-remote-access/types'
import { handleFileUploadHttp } from '@deepseek-ai/dsh-client-file-upload'
import { bridgeFetchRequest } from '@deepseek-ai/dsh-client-connection'
import type { PeerScope } from '@deepseek-ai/dsh-typert-protocol'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import type { AgentHandle, AgentSetup } from '@deepseek-ai/dsh-agent'
import type { Workspace } from '@deepseek-ai/dsh-workspace/types'
import type {} from '@deepseek-ai/dsh-session-query'
import { ONTOLOGY_KNOWLEDGE_TOOL, readOntologyKnowledgeSources } from '@deepseek-ai/dsh-api-ontology-auth-controller/types'
import type {} from '@deepseek-ai/dsh-api-workspace-controller'
import type {} from '@deepseek-ai/dsh-api-remote-access'
import type {} from '@deepseek-ai/dsh-workspace'
import { installKnowledgeTool } from '@deepseek-ai/dsh-tool-ontology'
import { installSkillAttachmentReader } from './skill-attachment.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap { 'ontology-skill-visitor': { readonly kind: 'ontology-skill-visitor'; readonly visitor: string } }
}

const prefix = '/api/ontology-skill/v1/visit'
type Role = {
  id: string
  name: string
  version: number
  generation: string
  instructions: string
  allowedSites: string[]
  embedKeyId?: string
}
type Selection = ReturnType<Context['agentDefaultModel']['currentSelection']>
interface Visit {
  readonly id: string
  readonly principal: string
  readonly origin: string
  readonly role: Role
  readonly peer: PeerScope
  readonly linkKeyId: string | undefined
  owner?: ConversationOwner
  keyId?: string
  starting?: Promise<SessionId | 401 | 403 | 400>
  checked?: Promise<boolean> | undefined
  lastUse: number
}
/** One durable workspace per SK Key, shared by its currently open documents. */
interface ConversationOwner {
  readonly scope: string
  readonly role: Role
  readonly keyId: string
  readonly model: Selection
  readonly visits: Set<Visit>
  readonly sessions: Set<SessionId>
  readonly handles: Map<SessionId, AgentHandle>
  workspace?: Workspace
  loading?: Promise<void>
  creating?: Promise<SessionId> | undefined
  closing?: Promise<void>
}
const globalActions: RemoteAccessAction[] = ['session/list', 'session/create', 'session/control', 'session/modelCatalog', 'workspace/follow']
const sessionActions: RemoteAccessAction[] = ['session/list', 'session/control', 'session/state', 'session/observeState',
  'session/page', 'session/follow', 'session/events', 'session/projections', 'session/observeProjections', 'workspace/follow',
  'session/prompt', 'session/cancel', 'session/rename', 'session/attachment', 'fileUploads/upload',
  'messageFeedback/list', 'messageFeedback/put', 'messageFeedback/delete',
  'event:api-session/added', 'event:api-session/status', 'event:api-session/activity']
const denied = (status: number) => Response.json({ error: status === 401 ? '请使用包含有效嵌入 SK Key 的链接。'
  : status === 403 ? '此网站无权使用此 Skill。' : '此 Skill 会话不可用，请重新打开。' },
{ status, headers: { 'cache-control': 'no-store' } })
const sameRelease = (a: Role, b: Role) => a.version === b.version && a.generation === b.generation

/** The document navigation is the only place we take the parent origin. Subrequests use the saved origin. */
function navigationOrigin(referrer: string | null): string {
  try {
    const url = new URL(referrer ?? '')
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.origin : ''
  } catch { return '' }
}

function ancestors(sites: string[], origin: string): string {
  if (!sites.length) return '*'
  // CSP host sources do not portably match IP literals. For an already verified IP parent,
  // check the browser's actual ancestor origins before it can open the native Session.
  if (origin && isIP(new URL(origin).hostname.replace(/^\[|\]$/gu, ''))) return 'https: http:'
  return sites.flatMap((site) => {
    const authority = /:\d+$/u.test(site) ? site : site + ':*'
    return ['https://' + authority, 'http://' + authority]
  }).join(' ')
}

/** Accept a source only from a successful knowledge search recorded by the current Session. */
function findVisitorCitation(events: readonly SessionEvent[], citationId: string) {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]
    if (event?.type !== 'tool/result' || event.data.message.isError === true
      || typeof event.data.meta !== 'object' || event.data.meta === null || !('knowledgeSources' in event.data.meta)) continue
    const source = readOntologyKnowledgeSources(event.data.meta.knowledgeSources)?.find(value => value.citationId === citationId)
    if (source !== undefined && event.sourceEventSeqs?.some((seq) => {
      const call = events[seq]
      return call?.type === 'tool/call' && call.data.name === ONTOLOGY_KNOWLEDGE_TOOL && call.data.callId === event.data.message.toolCallId
    })) return source
  }
}

/** Serve the normal index, plugins, Session history and composer through a guest-only transport. */
export function installSkillEmbed(ctx: Context) {
  const visits = new Map<string, Visit>()
  const byPrincipal = new Map<string, Visit>()
  const owners = new Map<string, ConversationOwner>()
  let engine: Context | undefined
  const rpc = ctx.connection.createSharedFetchHandler('/api')
  const inOwner = <T>(owner: ConversationOwner, task: () => T) =>
    ctx.ontologyAuthController.runEmbedVisit(owner.scope, owner.sessions, task)

  /** Drain the last live Agent before a later tab can resume the same saved session. */
  async function close(v: Visit): Promise<void> {
    if (!visits.delete(v.id)) return
    byPrincipal.delete(v.principal)
    const peerClosed = v.peer.dispose()
    const owner = v.owner
    owner?.visits.delete(v)
    if (owner && owner.visits.size === 0) {
      owner.closing = (async () => {
        await Promise.allSettled([peerClosed, owner.loading, owner.creating])
        await Promise.allSettled(Array.from(owner.handles.values(), handle => handle.dispose()))
      })().finally(() => { owners.delete(owner.scope) })
    }
    await (owner?.closing ?? peerClosed)
  }

  async function current(v: Visit): Promise<boolean> {
    if (!visits.has(v.id)) return false
    const keyId = v.keyId
    if (keyId === undefined) return false
    v.checked ??= (async () => {
      const response = await ctx.ontologyAuthController.fetchEmbedRole(v.role.id, v.origin, v.peer.signal, { keyId })
      if (response.ok) {
        const role = await response.json() as Role
        if (sameRelease(role, v.role) && role.embedKeyId === keyId && visits.has(v.id)) return true
      }
      void close(v)
      return false
    })().finally(() => { v.checked = undefined })
    return v.checked
  }
  ctx.effect(() => {
    const timer = setInterval(() => {
      for (const v of visits.values()) {
        if (Date.now() - v.lastUse > 60 * 60_000) void close(v)
        else if (v.owner) void current(v).catch(() => { void close(v) })
      }
    }, 30_000)
    timer.unref()
    return async () => { clearInterval(timer); await Promise.allSettled(Array.from(visits.values(), close)) }
  })
  // Each document has its own Peer. Its grants point to the verified key's conversations.
  ctx.inject(['remoteAccess', 'typertGateway', 'workspaceController', 'workspaceRegistry', 'agents', 'fileUploads', 'attachments', 'tools', 'systemPrompt', 'sessionQuery'], (scope) => {
    engine = scope
    scope.effect(() => () => { engine = undefined })
    scope.remoteAccess.registerPolicy('ontology-skill-visitor', { bindings(principal) {
      const owner = byPrincipal.get(principal.visitor)?.owner
      if (!owner) return []
      const grants: RemoteAccessBinding[] = [{ role: { name: 'skill', resource: 'global', actions: globalActions }, resource: { kind: 'global' } }]
      if (owner.workspace) grants.push({ role: { name: 'skill-workspace', resource: 'workspace', actions: ['workspace/follow', 'session/create'] },
        resource: { kind: 'workspace', id: owner.workspace.id } })
      for (const id of owner.sessions) grants.push({ role: { name: 'skill-session', resource: 'session', actions: sessionActions }, resource: { kind: 'session', id } })
      return grants
    } })
    const mux = new RemoteStreamMuxServer(async (endpoint, payload, uplink, peer, control) => {
      const v = peer.principal.kind === 'ontology-skill-visitor' ? byPrincipal.get(peer.principal.visitor) : undefined
      if (!v?.owner || !(await current(v))) throw new Error('Skill is unavailable')
      const owner = v.owner
      if (endpoint !== '$events' && endpoint !== 'remoteAccess/follow' && !sessionActions.includes(endpoint as RemoteAccessAction)) throw new Error('Unavailable in this Skill')
      const source = await inOwner(owner, () => scope.typertGateway.wireStream.open(endpoint, payload, uplink, peer, control.signal))
      const iterator = source[Symbol.asyncIterator]()
      return (async function* () {
        try {
          for (;;) {
            const result = await inOwner(owner, () => iterator.next())
            if (result.done || peer.signal.aborted) return
            yield result.value
          }
        } finally { await inOwner(owner, async () => { await iterator.return?.() }) }
      })()
    }, scope.typertGateway.wireStream.failure, { heartbeatIntervalMs: 20_000, streamInboxBytes: 1 << 20, compression: false })
    scope.effect(() => () => mux.close())
    scope.effect(() => scope.webServer.registerUpgrade({ path: prefix + '/stream', auth: 'anonymous', async handler(req, socket, head) {
      const protocol = req.headers['sec-websocket-protocol']
      const v = typeof protocol === 'string' && protocol.startsWith('skill.') ? visits.get(protocol.slice(6)) : undefined
      if (!v?.owner || !(await current(v))) { socket.destroy(); return }
      mux.handleUpgrade(req, socket, head, v.peer)
    } }))
  })
  /** Reuse the active workspace, waiting for any earlier owner of its sessions to drain. */
  async function attachOwner(v: Visit, scope: string, keyId: string): Promise<ConversationOwner | undefined> {
    while (visits.has(v.id)) {
      let owner = owners.get(scope)
      if (owner?.closing) {
        await owner.closing
        continue
      }
      if (owner && !sameRelease(owner.role, v.role)) {
        if (!(await current(v))) return undefined
        if (owners.get(scope) === owner) await Promise.all(Array.from(owner.visits, close))
        continue
      }
      if (!owner) {
        owner = { scope, keyId, role: v.role, model: { ...ctx.agentDefaultModel.currentSelection() },
          visits: new Set(), sessions: new Set(), handles: new Map() }
        owners.set(scope, owner)
      }
      owner.visits.add(v)
      v.owner = owner
      return owner
    }
  }

  /** A shared Agent can outlive the tab that opened it. Find an authorized tab before each turn. */
  async function activeVisit(owner: ConversationOwner): Promise<Visit> {
    for (const v of owner.visits) {
      if (await current(v).catch(() => false)) return v
    }
    throw new Error('此 Skill 已停用或访问范围已变更。')
  }

  /** Apply the published role and guest tools to both fresh and restored conversations. */
  function guestAgentSetup(owner: ConversationOwner): AgentSetup {
    return async (agentScope, agent) => {
      await agentScope.inject(['tools', 'systemPrompt', 'attachments'], (agentCtx) => {
        agentCtx.tools.restrict({ allow: [] })
        agentCtx.tools.guard(exec => ['ontology_search_knowledge', 'read_skill_attachment'].includes(exec.name) ? undefined : 'Unavailable in this published Skill')
        agentCtx.systemPrompt.section({ name: 'deployment:persona-prefix', order: agentCtx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'),
          text: owner.role.instructions })
        agentCtx.systemPrompt.section({ name: 'tool:ontology', order: agentCtx.systemPrompt.getSectionOrder('TOOL_SESSION_QUERY') + 20,
          text: 'Use the published role, its selected knowledge bases, and files attached in this conversation. Use read_skill_attachment for uploaded documents.' })
        installKnowledgeTool(agentCtx, async (question, signal) => {
          const v = await activeVisit(owner)
          const result = await ctx.ontologyAuthController.fetchEmbedRole(owner.role.id, v.origin, signal,
            { question, keyId: owner.keyId })
          if (!result.ok || !(await current(v))) throw new Error('此 Skill 的知识库不可用。')
          return result.json()
        })
        installSkillAttachmentReader(agentCtx, agent)
        agentCtx.on('agent/request', async (_request, next) => {
          await activeVisit(owner)
          return next()
        })
      })
    }
  }

  /** Restore only this workspace's owned sessions before the generic gateway can open them. */
  async function loadWorkspace(owner: ConversationOwner, runtime: Context): Promise<void> {
    return owner.loading ??= inOwner(owner, async () => {
      const directory = await ctx.ontologyAuthController.workspaceRoot()
      if (!directory) throw new Error('Missing visitor workspace')
      const { workspace } = await runtime.workspaceController.create({ path: directory })
      const registered = runtime.workspaceRegistry.get(workspace.workspaceId)
      if (!registered) throw new Error('Missing visitor workspace')
      owner.workspace = registered
      if (registered.title !== owner.role.name) await registered.setTitle(owner.role.name)
      for (const id of registered.sessionIds) {
        if (!await ctx.ontologyAuthController.owns('session', id, owner.scope)) continue
        const handle = await runtime.agents.resume({ resumeSessionId: id, agentOptions: owner.model, setup: guestAgentSetup(owner) })
        owner.handles.set(id, handle)
        owner.sessions.add(id)
      }
    })
  }

  /** Create and claim a guest Agent before granting any tab access to its new Session. */
  async function createSession(owner: ConversationOwner, runtime: Context): Promise<SessionId> {
    if (owner.creating) return owner.creating
    owner.creating = inOwner(owner, async () => {
      const workspace = owner.workspace
      if (!workspace) throw new Error('Missing visitor workspace')
      const id = ('session-' + randomUUID()) as SessionId
      const handle = await runtime.agents.create({
        sessionId: id, meta: { cwd: workspace.path }, agentOptions: owner.model, setup: guestAgentSetup(owner),
      })
      owner.handles.set(id, handle)
      await ctx.ontologyAuthController.claimOwned('session', id)
      await workspace.attachSession(id)
      owner.sessions.add(id)
      for (const visit of owner.visits) runtime.remoteAccess.invalidate(visit.peer.principal)
      return id
    }).finally(() => { owner.creating = undefined })
    return owner.creating
  }

  /** Require a valid SK Key before loading or creating any conversation. */
  async function startVisit(v: Visit, request: Request, runtime: Context): Promise<SessionId | 401 | 403 | 400> {
    const body = await request.text()
    let input: unknown
    try { input = body === '' ? {} : JSON.parse(body) } catch { return 400 }
    if (typeof input !== 'object' || input === null || Array.isArray(input)) return 400
    const key = 'skKey' in input ? input.skKey : undefined
    if (typeof key !== 'string' || !/^sk_[A-Z2-7]{26,77}$/u.test(key)) return 401
    const response = await ctx.ontologyAuthController.fetchEmbedRole(v.role.id, v.origin, v.peer.signal, { key })
    if (!response.ok) return response.status === 401 ? 401 : 403
    const role = await response.json() as Role
    if (!sameRelease(role, v.role)) return 403
    const keyId = role.embedKeyId
    if (!keyId || (v.linkKeyId !== undefined && v.linkKeyId !== keyId)) return 401
    v.keyId = keyId
    const scope = 'skill-' + createHash('sha256').update(JSON.stringify([v.role.id, keyId])).digest('hex')
    const owner = await attachOwner(v, scope, keyId)
    if (!owner) return 403
    await loadWorkspace(owner, runtime)
    if (!visits.has(v.id)) return 403
    const existing = owner.workspace?.sessionIds.find(id => owner.sessions.has(id))
    const id = existing ?? await createSession(owner, runtime)
    runtime.remoteAccess.invalidate(v.peer.principal)
    return id
  }

  /** Use the native gateway only after mapping the browser operation to this private visit. */
  async function visitRequest(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const v = visits.get(request.headers.get('x-ontology-visit') ?? '')
    if (!v || request.method !== 'POST') return denied(403)
    const runtime = engine
    if (!runtime) return denied(503)
    v.lastUse = Date.now()
    if (url.pathname === prefix + '/close') { await close(v); return new Response(null, { status: 204 }) }
    if (url.pathname === prefix + '/start') {
      const start = v.starting ??= startVisit(v, request, runtime)
      const id = await start.catch((error: unknown) => {
        if (visits.has(v.id)) {
          void close(v)
          throw error
        }
        return 403 as const
      })
      if (typeof id === 'number') { void close(v); return denied(id) }
      if (!v.owner || !(await current(v))) return denied(403)
      return Response.json({ sessionId: id, name: v.role.name, model: v.owner.model.model }, { headers: { 'cache-control': 'no-store' } })
    }
    const owner = v.owner
    if (!owner || !(await current(v))) return denied(403)
    return inOwner(owner, async () => {
      if (url.pathname === prefix + '/upload') {
        const session = url.searchParams.get('sessionId') as SessionId
        if (!owner.sessions.has(session)) return denied(403)
        return handleFileUploadHttp(runtime.fileUploads, request)
      }
      if (url.pathname === prefix + '/source') {
        const input = await request.json().catch(() => undefined) as { sessionId?: SessionId; citationId?: string } | undefined
        if (typeof input?.sessionId !== 'string' || typeof input.citationId !== 'string') return denied(400)
        if (!owner.sessions.has(input.sessionId)) return denied(403)
        const signal = AbortSignal.any([request.signal, v.peer.signal])
        using observation = await runtime.sessionQuery.observeSession(input.sessionId, { signal, projectionMode: 'none' })
        const source = findVisitorCitation(observation.events, input.citationId)
        if (source === undefined) return denied(404)
        const upstream = await ctx.ontologyAuthController.fetchEmbedSource(v.role.id, v.origin, v.role, source, signal, owner.keyId)
        const headers = new Headers({ 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
        for (const name of ['content-type', 'content-disposition', 'x-ontology-source-page']) {
          const value = upstream.headers.get(name)
          if (value !== null) headers.set(name, value)
        }
        return new Response(upstream.body, { status: upstream.status, headers })
      }
      if (url.pathname !== prefix + '/rpc') return denied(404)
      const body = await request.json() as {
        method?: string
        rpcId?: string
        payload?: { args?: { request?: {
          sessionId?: SessionId
          workspaceId?: string
          cwd?: string
          agentPreset?: string
          attachment?: { attachmentId?: string }
        } } }
      }
      if (typeof body.method !== 'string' || typeof body.rpcId !== 'string') return denied(400)
      const answer = (result: object) => Response.json({ type: 'server-response', rpcId: body.rpcId, result })
      const refusal = () => answer({ ok: false, error: { code: 'remote-access/denied', message: '此操作不在已发布 Skill 的权限内。', details: { action: body.method, reason: 'skill' } } })
      const args = body.payload?.args?.request
      if (args?.sessionId && !owner.sessions.has(args.sessionId)) return refusal()
      if (body.method === 'session/attachment') {
        const session = args?.sessionId === undefined ? undefined : owner.handles.get(args.sessionId)?.agent.session
        const owned = session?.surface.nodes.some((seq) => {
          const event = session.eventAt(seq)
          return event?.type === 'user/message' && event.data.content.some(part => part.type === 'image' && part.attachment.attachmentId === args?.attachment?.attachmentId)
        })
        if (!owned) return refusal()
      }
      if (body.method === 'session/create') {
        if (!owner.workspace || args?.workspaceId !== owner.workspace.id || args.cwd || args.agentPreset) return refusal()
        const existing = args.sessionId === undefined ? undefined : owner.handles.get(args.sessionId)
        const id = existing && runtime.agents.turnBoundaryOf(existing.agent.session).lastTurn === 0
          ? existing.agent.id : await createSession(owner, runtime)
        return answer({ ok: true, value: { sessionId: id } })
      }
      if (body.method === 'session/modelCatalog') {
        const model = owner.model
        return answer({ ok: true, value: { default: model, routableProviders: [model.provider], failures: [],
          groups: [{ id: model.provider, name: model.provider, models: [{ id: model.model, name: model.model }] }] } })
      }
      const method = body.method as RemoteAccessAction
      if (!globalActions.includes(method) && !sessionActions.includes(method)) return refusal()
      return rpc.fetch(new Request(new URL('/api/' + body.method, url), { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body), signal: request.signal }), v.peer)
    })
  }
  // Register the dedicated carrier; the public page never borrows a signed-in browser's credential.
  const documentPeer = ctx.connection.createPeer({ principal: { kind: 'ontology-skill-visitor', visitor: '' } })
  ctx.effect(() => () => documentPeer.dispose())
  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: prefix, auth: 'anonymous', handler: (req, res) =>
    bridgeFetchRequest(req, res, { requestBodyMode: () => 'buffered', fetch: visitRequest }, documentPeer,
      req.url?.startsWith(prefix + '/upload?') ? 20 * 1024 * 1024 : 1024 * 1024) }))

  return async (request: Request, id: string, linkKeyId: string | undefined): Promise<Response> => {
    const origin = navigationOrigin(request.headers.get('referer'))
    const roleResponse = await ctx.ontologyAuthController.fetchEmbedRole(id, origin, request.signal)
    if (!roleResponse.ok) return denied(roleResponse.status)
    const role = await roleResponse.json() as Role
    const resource = await ctx.webServer.readResource(new Request(new URL('/', request.url), { method: request.method, signal: request.signal }), documentPeer)
    if (!resource.ok) return denied(503)
    const nonce = randomBytes(18).toString('base64')
    const headers = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
      'cross-origin-resource-policy': 'cross-origin', 'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'self'; script-src 'self' 'nonce-" + nonce +
        "' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; font-src 'self' data:; worker-src 'self' blob:; frame-src 'self' blob:; connect-src 'self'; base-uri 'self'; form-action 'none'; frame-ancestors " + ancestors(role.allowedSites, origin) }
    if (request.method === 'HEAD') return new Response(null, { headers })
    const html = await resource.text()
    const visitor = randomUUID()
    const principal = randomUUID()
    const peer = ctx.connection.createPeer({ principal: { kind: 'ontology-skill-visitor', visitor: principal } })
    const visit: Visit = { id: visitor, principal, origin, role, peer, linkKeyId, lastUse: Date.now() }
    visits.set(visitor, visit)
    byPrincipal.set(principal, visit)
    return new Response(html.replace('<base href="./">', '<base href="../../../../../"><meta name="ontology-skill-visit" content="' + visitor + '" data-sites="' + role.allowedSites.join(' ') + '">')
      .replace(/<script(?=[\s>])/gu, '<script nonce="' + nonce + '"'), { headers })
  }
}
