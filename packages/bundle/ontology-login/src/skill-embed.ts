/** Native Harness pages for one published role. Each browser document owns its own restricted Peer. */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import type { Context } from '@deepseek-ai/cordis'
import { RemoteStreamMuxServer } from '@deepseek-ai/dsh-api-gateway'
import type { RemoteAccessBinding, RemoteAccessAction } from '@deepseek-ai/dsh-api-remote-access/types'
import { handleFileUploadHttp } from '@deepseek-ai/dsh-client-file-upload'
import { bridgeFetchRequest } from '@deepseek-ai/dsh-client-connection'
import { RemoteError, type PeerScope } from '@deepseek-ai/dsh-typert-protocol'
import { SessionId, type SessionEvent, type SessionSeq } from '@deepseek-ai/dsh-session'
import { formatSessionMarkdown, sessionLogZipFilename } from '@deepseek-ai/dsh-session-log-export'
import { strToU8, zipSync } from 'fflate'
import type { AgentHandle, AgentSetup } from '@deepseek-ai/dsh-agent'
import { createUserMessage, HarnessError } from '@deepseek-ai/dsh-llm'
import type { Workspace } from '@deepseek-ai/dsh-workspace/types'
import type {} from '@deepseek-ai/dsh-session-query'
import {
  ONTOLOGY_KNOWLEDGE_QUESTION_LIMIT, ONTOLOGY_KNOWLEDGE_TOOL, ontologyKnowledgeNotice,
  readOntologyKnowledgeContext, readOntologyKnowledgeSources,
  type OntologyKnowledgeSource, type OntologyRuntimeIdentity, type OntologySkillCredential,
} from '@deepseek-ai/dsh-api-ontology-auth-controller/types'
import { resetOntologyObjectHistory } from '@deepseek-ai/dsh-api-ontology-auth-controller'
import type {} from '@deepseek-ai/dsh-api-workspace-controller'
import type {} from '@deepseek-ai/dsh-api-remote-access'
import type {} from '@deepseek-ai/dsh-workspace'
import { createOntologyReadTools, installKnowledgeTool } from '@deepseek-ai/dsh-tool-ontology'
import { installSkillAttachmentReader } from './skill-attachment.ts'
import { allowsSkillExportPath, installSkillFileWriters, SKILL_EXCEL_TOOL, SKILL_FILE_TOOL } from './skill-files.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap { 'ontology-skill-visitor': { readonly kind: 'ontology-skill-visitor'; readonly visitor: string } }
}

const prefix = '/api/ontology-skill/v1/visit'
const visitIdleMs = 60 * 60_000
const loginTokenPattern = /^slt_[a-f0-9]{64}$/u
type Role = {
  id: string
  projectId: string
  name: string
  version: number
  generation: string
  instructions: string
  allowedSites: string[]
  knowledgeEnabled?: boolean
  embedKeyId?: string
  identity?: OntologyRuntimeIdentity
  keyAccess?: { authorizationVersion: string; queryEnabled: boolean }
}
type Selection = ReturnType<Context['agentDefaultModel']['currentSelection']>
type SkillVisitRejection = 400 | 401 | 403 | 429 | 503
interface Visit {
  readonly id: string
  readonly principal: string
  readonly origin: string
  role: Role
  peer: PeerScope
  readonly linkKeyId: string | undefined
  readonly loginProject: string | undefined
  readonly passwordLogin: boolean
  readonly loginCookie?: { name: string; framed: boolean }
  loginExpiresAt?: number
  owner?: ConversationOwner | undefined
  sessionId?: SessionId
  revision: number
  credential?: OntologySkillCredential
  starting?: Promise<SessionId | SkillVisitRejection> | undefined
  checked?: Promise<boolean> | undefined
  lastUse: number
}
/** One durable workspace per verified entry and current data-permission scope. */
interface ConversationOwner {
  readonly scope: string
  role: Role
  readonly model: Selection
  readonly visits: Set<Visit>
  readonly sessions: Set<SessionId>
  readonly handles: Map<SessionId, AgentHandle>
  readonly permissionChangeSeqs: Map<SessionId, SessionSeq>
  readonly accessScope: string
  workspace?: Workspace
  loading?: Promise<void>
  creating?: Promise<SessionId> | undefined
  closing?: Promise<void>
  refreshing?: Promise<void> | undefined
}
const globalActions: RemoteAccessAction[] = ['session/list', 'session/create', 'session/control', 'session/modelCatalog', 'workspace/follow', 'officeKit/generation']
const exportFileActions: RemoteAccessAction[] = ['workspaceFiles/stat', 'workspaceFiles/readBytes', 'workspaceFiles/read', 'workspaceFiles/list', 'workspaceFiles/changes', 'officeKit/render']
const sessionActions: RemoteAccessAction[] = ['session/list', 'session/control', 'session/state', 'session/observeState',
  'session/page', 'session/follow', 'session/events', 'session/projections', 'session/observeProjections', 'workspace/follow',
  'session/prompt', 'session/cancel', 'session/rename', 'session/attachment', 'fileUploads/upload',
  'messageFeedback/list', 'messageFeedback/put', 'messageFeedback/delete',
  'event:api-session/added', 'event:api-session/status', 'event:api-session/activity', ...exportFileActions]
const denied = (status: number) => Response.json({ error: status === 401 ? '请使用包含有效嵌入 SK Key 的链接。'
  : status === 403 ? '此网站无权使用此 Skill。' : '此 Skill 会话不可用，请重新打开。' },
{ status, headers: { 'cache-control': 'no-store' } })
const sameRelease = (a: Role, b: Role) => a.id === b.id && a.projectId === b.projectId
  && a.version === b.version && a.generation === b.generation && a.knowledgeEnabled === b.knowledgeEnabled
const sameIdentity = (a: Role, b: Role) => a.identity?.userId === b.identity?.userId
  && a.identity?.authorizationVersion === b.identity?.authorizationVersion
  && a.keyAccess?.authorizationVersion === b.keyAccess?.authorizationVersion && a.keyAccess?.queryEnabled === b.keyAccess?.queryEnabled
const queryVersion = (role: Role) => role.keyAccess === undefined ? role.identity?.authorizationVersion
  : role.keyAccess.queryEnabled ? role.keyAccess.authorizationVersion : undefined
const roleVersion = (role: Role) => JSON.stringify([
  role.identity?.authorizationVersion, role.keyAccess?.authorizationVersion, role.keyAccess?.queryEnabled,
])
const exportDirectory = (role: Role) => role.identity === undefined && role.keyAccess === undefined ? 'exports'
  : 'exports-' + createHash('sha256').update(roleVersion(role)).digest('hex').slice(0, 20)
const workspaceScope = (parts: readonly (string | number | undefined)[]) =>
  'skill-' + createHash('sha256').update(JSON.stringify(parts)).digest('hex')

/** Stable owner identity while an account or key retains its published entry. */
function visitScope(role: Role, keyId: string | undefined): string {
  return workspaceScope([role.id, role.projectId, keyId ?? 'login', role.version, keyId === undefined ? role.identity?.userId : undefined])
}

function previousVisitScope(role: Role, keyId: string | undefined): string {
  if (role.keyAccess !== undefined) {
    return workspaceScope([role.id, role.projectId, keyId, role.version, role.keyAccess.authorizationVersion])
  }
  if (role.identity === undefined) return workspaceScope([role.id, keyId])
  return workspaceScope([role.id, role.projectId, keyId ?? 'login', role.version, role.identity.userId, role.identity.authorizationVersion])
}

/** Recover the last permission change for live output and citation source reads. */
function lastPermissionChange(events: readonly SessionEvent[]): SessionSeq | undefined {
  return events.findLast(event => event.type === 'user/message' && event.surfaceOp !== 'append'
    && event.data.source.kind === 'ontology-project' && event.data.source.form === 'notice')?.seq
}

function requestSession(payload: unknown): SessionId | undefined {
  if (typeof payload !== 'object' || payload === null || !('args' in payload)) return undefined
  const args = payload.args
  if (typeof args !== 'object' || args === null || !('request' in args)) return undefined
  const request = args.request
  if (typeof request !== 'object' || request === null) return undefined
  if ('sessionId' in request && typeof request.sessionId === 'string') return SessionId(request.sessionId)
  if (!('address' in request) || typeof request.address !== 'object' || request.address === null) return undefined
  return 'sessionId' in request.address && typeof request.address.sessionId === 'string' ? SessionId(request.address.sessionId) : undefined
}

/** The document navigation is the only place we take the parent origin. Subrequests use the saved origin. */
function navigationOrigin(referrer: string | null): string {
  try {
    const url = new URL(referrer ?? '')
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.origin : ''
  } catch { return '' }
}

/** Read only the HttpOnly cookie for this Skill and entry. */
function readLoginCookie(request: Request, visit: Visit): string | undefined {
  const name = visit.loginCookie?.name
  if (name === undefined) return undefined
  const cookie = request.headers.get('cookie')?.split(';').map(part => part.trim()).find(part => part.startsWith(name + '='))
  const token = cookie?.slice(name.length + 1)
  return token !== undefined && loginTokenPattern.test(token) ? token : undefined
}

/** Return only the Skill-scoped token in a cookie; upstream credentials stay on the server. */
function setLoginCookie(response: Response, request: Request, visit: Visit): Response {
  const cookie = visit.loginCookie
  const token = visit.credential?.login?.sessionToken
  const expiry = visit.loginExpiresAt
  if (cookie === undefined || token === undefined || expiry === undefined) return response
  const secure = request.headers.get('origin')?.startsWith('http://') !== true
  const site = cookie.framed && secure ? 'None; Partitioned' : 'Lax'
  response.headers.set('set-cookie', `${cookie.name}=${token}; Path=/; HttpOnly; SameSite=${site}; Expires=${new Date(expiry).toUTCString()}${secure ? '; Secure' : ''}`)
  return response
}

/** Verify the private login response before storing its credential or applying an expiry. */
async function readSkillLogin(response: Response): Promise<{ sessionToken: string; expiresAt: number } | undefined> {
  const data: unknown = await response.json()
  if (typeof data !== 'object' || data === null || !('sessionToken' in data) || !('expiresAt' in data)
    || typeof data.sessionToken !== 'string' || !loginTokenPattern.test(data.sessionToken) || typeof data.expiresAt !== 'string') return undefined
  const expiresAt = Date.parse(data.expiresAt)
  return Number.isFinite(expiresAt) ? { sessionToken: data.sessionToken, expiresAt } : undefined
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

/** Resolve citations from the current Session's authorized retrievals, including manual searches in older turns. */
function findVisitorCitation(events: readonly SessionEvent[], citationId: string, cut?: SessionSeq) {
  for (let index = events.length - 1; index > (cut ?? -1); index--) {
    const event = events[index]
    if (event?.type === 'user/message' && event.surfaceOp === 'append') {
      const source = readOntologyKnowledgeContext(event.data)?.find(value => value.citationId === citationId)
      if (source !== undefined) return source
    }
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

  /** Check the typed file lookup's Session and canonical path before reaching any filesystem RPC. */
  async function permitsExportFile(
    runtime: Context,
    owner: ConversationOwner,
    method: string,
    payload: unknown,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (owner.workspace === undefined || typeof payload !== 'object' || payload === null || !('args' in payload)) return false
    const args = payload.args
    if (typeof args !== 'object' || args === null || !('workspaceFileScopeId' in args) || !('path' in args)
      || typeof args.workspaceFileScopeId !== 'string' || typeof args.path !== 'string' || args.path.length === 0
      || !owner.sessions.has(SessionId(args.workspaceFileScopeId))) return false
    const options = 'options' in args ? args.options : undefined
    if (typeof options === 'object' && options !== null && 'baseFile' in options) return false
    return allowsSkillExportPath(runtime, owner.workspace.path, args.path, method, signal, exportDirectory(owner.role))
  }

  /** Drain the last live Agent before a later tab can resume the same saved session. */
  async function releaseVisitScope(v: Visit): Promise<void> {
    byPrincipal.delete(v.principal)
    const peerClosed = v.peer.dispose()
    const owner = v.owner
    v.owner = undefined
    owner?.visits.delete(v)
    if (owner && owner.visits.size === 0) {
      owner.closing = (async () => {
        await Promise.allSettled([peerClosed, owner.loading, owner.creating, owner.refreshing])
        await Promise.allSettled(Array.from(owner.handles.values(), handle => handle.dispose()))
      })().finally(() => { owners.delete(owner.accessScope) })
    }
    await (owner?.closing ?? peerClosed)
  }

  async function close(v: Visit): Promise<void> {
    if (visits.delete(v.id)) await releaseVisitScope(v)
  }

  /** Refresh every open Session for this owner before admitting another prompt. */
  async function refreshOwner(owner: ConversationOwner, role: Role, runtime: Context, expected = owner.role): Promise<void> {
    if (owner.refreshing !== undefined) await owner.refreshing
    if (owner.role !== expected || sameIdentity(owner.role, role)) return
    owner.refreshing = (async () => {
      // Quiesce old generation and stop writes before updating the authorized tool scope.
      await owner.loading
      await owner.creating
      for (const { agent } of owner.handles.values()) {
        agent.cancel({ kind: 'hook', reason: 'Skill data permissions changed' })
      }
      for (const { agent } of owner.handles.values()) {
        await agent.whenIdle()
        await agent.runMaintenance(async () => {
          const cut = resetOntologyObjectHistory(agent.session)
          if (cut !== undefined) {
            await runtime.sessions.flush(agent.session)
            owner.permissionChangeSeqs.set(agent.id, cut)
          }
        })
      }
      await saveWorkspaceRevision(owner, role)
      owner.role = role
      for (const visit of owner.visits) {
        visit.role = role
        visit.revision++
      }
    })().finally(() => { owner.refreshing = undefined })
    await owner.refreshing
  }

  /** Recheck the entry and update the same workspace only while the credential remains authorized. */
  async function refreshVisit(v: Visit): Promise<boolean> {
    if (!visits.has(v.id)) return false
    const credential = v.credential
    const runtime = engine
    if (credential === undefined || runtime === undefined) return false
    v.checked ??= (async () => {
      const expected = v.owner?.role
      const response = await ctx.ontologyAuthController.fetchEmbedRole(v.role.id, v.origin, v.peer.signal, credential)
      if (!response.ok) {
        if (response.status < 500) void close(v)
        return false
      }
      const role = await response.json() as Role
      if (!visits.has(v.id)) return false
      if (!sameRelease(role, v.role) || role.embedKeyId !== credential.keyId
        || (credential.login !== undefined && (role.identity === undefined || role.identity.userId !== v.role.identity?.userId))) {
        void close(v)
        return false
      }
      if (v.owner === undefined || expected === undefined) return false
      try {
        await refreshOwner(v.owner, role, runtime, expected)
      } catch (error: unknown) {
        ctx.logger.warn('Could not refresh the Skill authorization', error)
        return false
      }
      return visits.has(v.id)
    })().finally(() => { v.checked = undefined })
    return v.checked
  }

  /** A captured connection is authorized only while the visit and its current permissions remain valid. */
  async function current(v: Visit, peer = v.peer): Promise<boolean> {
    return v.peer === peer && await refreshVisit(v) && v.peer === peer
  }
  ctx.effect(() => {
    const timer = setInterval(() => {
      const now = Date.now()
      for (const v of visits.values()) {
        if (now >= (v.loginExpiresAt ?? v.lastUse + visitIdleMs)) void close(v)
        else if (v.owner && now - v.lastUse < visitIdleMs) void refreshVisit(v).catch(() => { void close(v) })
      }
    }, 30_000)
    timer.unref()
    return async () => {
      clearInterval(timer)
      await Promise.allSettled(Array.from(visits.values(), close))
      await Promise.allSettled(Array.from(owners.values(), owner => owner.closing))
    }
  })
  // Each document has its own Peer. Its grants point to the verified key's conversations.
  ctx.inject(['remoteAccess', 'typertGateway', 'workspaceController', 'workspaceRegistry', 'agents', 'sessions', 'fileUploads', 'attachments', 'tools', 'systemPrompt', 'sessionQuery', 'fs'], (scope) => {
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
      if (!v || !(await current(v, peer)) || !v.owner) throw new Error('Skill is unavailable')
      const owner = v.owner
      const revision = v.revision
      const sessionId = requestSession(payload)
      if (endpoint !== '$events' && endpoint !== 'remoteAccess/follow' && !sessionActions.includes(endpoint as RemoteAccessAction)) throw new Error('Unavailable in this Skill')
      if (exportFileActions.includes(endpoint as RemoteAccessAction)
        && !(await permitsExportFile(scope, owner, endpoint, payload, control.signal))) {
        throw new RemoteError('remote-access/denied', 'Workspace file unavailable in this Skill.', { action: endpoint, reason: 'skill' })
      }
      const source = await inOwner(owner, () => scope.typertGateway.wireStream.open(endpoint, payload, uplink, peer, control.signal))
      const iterator = source[Symbol.asyncIterator]()
      return (async function* () {
        let nextPermissionCheck = 0
        const attempts = new Map<string, number>()
        try {
          for (;;) {
            const result = await inOwner(owner, () => iterator.next())
            if (result.done || peer.signal.aborted || v.peer !== peer) return
            // An open stream must follow the same permission scope as new requests.
            if (owner.refreshing !== undefined) await owner.refreshing
            if (Date.now() >= nextPermissionCheck) {
              if (!(await current(v, peer))) return
              nextPermissionCheck = Date.now() + 1_000
            }
            if (exportFileActions.includes(endpoint as RemoteAccessAction) && revision !== v.revision) return
            const cut = sessionId === undefined ? undefined : owner.permissionChangeSeqs.get(sessionId)
            let frame = result.value
            // Keep saved messages and drop only live output from a superseded permission scope.
            if (typeof frame === 'object' && frame !== null && 'type' in frame) {
              if (frame.type === 'snapshot' && 'assistantStream' in frame && typeof frame.assistantStream === 'object'
                && frame.assistantStream !== null && 'activeAttempt' in frame.assistantStream) {
                const attempt = frame.assistantStream.activeAttempt
                if (typeof attempt === 'object' && attempt !== null && 'attemptId' in attempt && typeof attempt.attemptId === 'string'
                  && 'startedAfterSeq' in attempt && typeof attempt.startedAfterSeq === 'number') {
                  attempts.set(attempt.attemptId, attempt.startedAfterSeq)
                  if (cut !== undefined && attempt.startedAfterSeq < cut) {
                    const streamRevision = 'revision' in frame.assistantStream ? frame.assistantStream.revision : 0
                    frame = { ...frame, assistantStream: { revision: streamRevision } }
                  }
                }
              } else if (frame.type === 'assistant-stream' && 'frame' in frame) {
                const attempt = frame.frame
                if (typeof attempt === 'object' && attempt !== null && 'attemptId' in attempt && typeof attempt.attemptId === 'string') {
                  if ('startedAfterSeq' in attempt && typeof attempt.startedAfterSeq === 'number') attempts.set(attempt.attemptId, attempt.startedAfterSeq)
                  const started = attempts.get(attempt.attemptId)
                  if ('type' in attempt && attempt.type === 'end') attempts.delete(attempt.attemptId)
                  if (cut !== undefined && started !== undefined && started < cut) return
                }
              }
            }
            yield frame
          }
        } finally { await inOwner(owner, async () => { await iterator.return?.() }) }
      })()
    }, scope.typertGateway.wireStream.failure, { heartbeatIntervalMs: 20_000, streamInboxBytes: 1 << 20, compression: false })
    scope.effect(() => () => mux.close())
    scope.effect(() => scope.webServer.registerUpgrade({ path: prefix + '/stream', auth: 'anonymous', async handler(req, socket, head) {
      const protocol = req.headers['sec-websocket-protocol']
      const v = typeof protocol === 'string' && protocol.startsWith('skill.') ? visits.get(protocol.slice(6)) : undefined
      if (!v || !(await refreshVisit(v)) || !v.owner) { socket.destroy(); return }
      mux.handleUpgrade(req, socket, head, v.peer)
    } }))
  })
  /** Reuse the active workspace, waiting for any earlier owner of its sessions to drain. */
  async function attachOwner(v: Visit, accessScope: string): Promise<ConversationOwner | undefined> {
    while (visits.has(v.id)) {
      let owner = owners.get(accessScope)
      if (owner?.closing) {
        await owner.closing
        continue
      }
      if (owner && !sameRelease(owner.role, v.role)) {
        if (owners.get(accessScope) === owner) await Promise.all(Array.from(owner.visits, close))
        continue
      }
      if (!owner) {
        // Reuse the workspace previously scoped to this exact authorization if one exists.
        const stored = await ctx.ontologyAuthController.skillWorkspaceRevision(accessScope)
        const previous = previousVisitScope(v.role, v.role.embedKeyId)
        const scope = stored?.workspace ?? await ctx.ontologyAuthController.runEmbedVisit(previous, new Set(), async () => {
          const existing = await runtimeWorkspace(previous)
          return existing ? previous : accessScope
        })
        // Another tab may have attached during the durable owner lookup.
        if (owners.has(accessScope)) continue
        owner = { scope, accessScope, role: v.role, model: { ...ctx.agentDefaultModel.currentSelection() },
          visits: new Set(), sessions: new Set(), handles: new Map(), permissionChangeSeqs: new Map() }
        owners.set(accessScope, owner)
      }
      if (!visits.has(v.id)) return
      owner.visits.add(v)
      v.owner = owner
      return owner
    }
  }

  async function runtimeWorkspace(key: string): Promise<boolean> {
    const directory = await ctx.ontologyAuthController.workspaceRoot()
    if (directory === undefined || engine === undefined) return false
    const candidates = await engine.workspaceRegistry.resolveAllByPath(directory)
    for (const candidate of candidates) {
      if (await ctx.ontologyAuthController.owns('workspace', candidate.id, key)) return true
    }
    return false
  }

  function saveWorkspaceRevision(owner: ConversationOwner, role = owner.role): Promise<unknown> {
    return ctx.ontologyAuthController.skillWorkspaceRevision(owner.accessScope, { workspace: owner.scope, revision: roleVersion(role) })
  }

  /** Validate active access without waiting on a refresh that must first drain this Agent. */
  async function authorizedVisit(owner: ConversationOwner, signal: AbortSignal): Promise<{
    visit: Visit
    credential: OntologySkillCredential
    role: Role
  }> {
    for (const v of owner.visits) {
      const credential = v.credential
      if (credential === undefined || v.owner !== owner) continue
      const response = await ctx.ontologyAuthController.fetchEmbedRole(
        owner.role.id, v.origin, AbortSignal.any([signal, v.peer.signal]), credential,
      )
      if (!response.ok) continue
      const role = await response.json() as Role
      if (v.owner === owner && sameRelease(role, owner.role)
        && visitScope(role, role.embedKeyId) === visitScope(owner.role, owner.role.embedKeyId)
        && sameIdentity(role, owner.role)) return { visit: v, credential, role }
    }
    throw new HarnessError('此 Skill 的数据权限或状态已变化，请重新发送。', 'ONTOLOGY_SKILL_ACCESS_CHANGED')
  }

  async function ensureTurnAccess(owner: ConversationOwner, role: Role, signal: AbortSignal): Promise<void> {
    const authorized = await authorizedVisit(owner, signal)
    if (!sameIdentity(authorized.role, role)) throw new HarnessError('此 Skill 的数据权限已更新。', 'ONTOLOGY_SKILL_ACCESS_CHANGED')
  }

  /** Retrieve verified excerpts using the same release and credentials as the conversation. */
  async function searchSkillKnowledge({ visit, credential, role }: Awaited<ReturnType<typeof authorizedVisit>>,
    question: string, signal: AbortSignal): Promise<{ sources: OntologyKnowledgeSource[] }> {
    const response = await ctx.ontologyAuthController.fetchEmbedRole(role.id, visit.origin, signal, { ...credential, question })
    if (!response.ok) {
      await response.body?.cancel()
      throw new HarnessError('此 Skill 的知识库不可用。', 'ONTOLOGY_KNOWLEDGE_REQUEST_FAILED')
    }
    const value: unknown = await response.json()
    const sources = typeof value === 'object' && value !== null && 'sources' in value ? readOntologyKnowledgeSources(value.sources) : undefined
    if (sources === undefined || sources.some(source => source.projectId !== role.projectId)) {
      throw new HarnessError('文件检索结果格式无效', 'ONTOLOGY_KNOWLEDGE_INVALID_RESPONSE')
    }
    return { sources }
  }

  /** Apply the published role and guest tools to both fresh and restored conversations. */
  function guestAgentSetup(owner: ConversationOwner): AgentSetup {
    return async (agentScope, agent) => {
      await agentScope.inject(['tools', 'systemPrompt', 'attachments', 'agents', 'fs'], (agentCtx) => {
        const workspace = owner.workspace
        if (workspace === undefined) throw new Error('Missing visitor workspace')
        const knowledgeEnabled = owner.role.knowledgeEnabled === true
        const objectTools = createOntologyReadTools(async (request, signal) => {
          const role = owner.role
          const authorizationVersion = queryVersion(role)
          // A running turn must finish under the authorization admitted for that turn.
          if (authorizationVersion === undefined) throw new HarnessError('此 Skill 当前没有数据查询权限。', 'ONTOLOGY_SKILL_ACCESS_CHANGED')
          const { visit: v, credential } = await authorizedVisit(owner, signal)
          const result = await ctx.ontologyAuthController.readSkillObjects({
            skillId: role.id, projectId: role.projectId, version: role.version, authorizationVersion,
          }, v.origin, credential, request, signal)
          await ensureTurnAccess(owner, role, signal)
          return result
        }, { workflows: false })
        const readableTools = new Set(objectTools.map(tool => tool.name))
        agentCtx.tools.restrict({ allow: [] })
        agentCtx.tools.guard(exec => exec.name === 'read_skill_attachment' || exec.name === SKILL_EXCEL_TOOL || exec.name === SKILL_FILE_TOOL
          || readableTools.has(exec.name) || (knowledgeEnabled && exec.name === ONTOLOGY_KNOWLEDGE_TOOL)
          ? undefined : 'Unavailable in this published Skill')
        for (const tool of objectTools) agentCtx.tools.register(tool, { when: () => queryVersion(owner.role) !== undefined })
        agentCtx.systemPrompt.section({ name: 'deployment:persona-prefix', order: agentCtx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'),
          text: owner.role.instructions })
        agentCtx.systemPrompt.section({ name: 'tool:ontology', order: agentCtx.systemPrompt.getSectionOrder('TOOL_SESSION_QUERY') + 20,
          text: () => [
            'Use the published role. Use read_skill_attachment only for files the user uploaded in this conversation.',
            `Use ${SKILL_EXCEL_TOOL} for Excel tables and ${SKILL_FILE_TOOL} when asked for any other file. Save the requested format and preserve the available fields and masked values.`,
            queryVersion(owner.role) === undefined ? 'This conversation cannot query structured business records.'
              : `For business records such as customers, products, and orders, use the read-only Ontology tools for project_id ${JSON.stringify(owner.role.projectId)}. Start with ontology_list_objects, describe the matching object, then query its records or traverse its relationships. Do not guess object or property IDs.`,
          ].filter(Boolean).join('\n') })
        if (knowledgeEnabled) {
          installKnowledgeTool(agentCtx, async (question, signal) => {
            const access = await authorizedVisit(owner, signal)
            const result = await searchSkillKnowledge(access, question, signal)
            await ensureTurnAccess(owner, access.role, signal)
            return result
          }, true)
        } else {
          // Override the full assistant's inherited knowledge instructions for this visitor.
          agentCtx.systemPrompt.section({ name: 'tool:ontology-knowledge', order: agentCtx.systemPrompt.getSectionOrder('TOOL_SESSION_QUERY') + 21, text: '' })
        }
        installSkillAttachmentReader(agentCtx, agent)
        installSkillFileWriters(agentCtx, agent, workspace.path,
          signal => ensureTurnAccess(owner, owner.role, signal), () => exportDirectory(owner.role))
        agentCtx.on('agent/pre-step', async ({ signal, turn }, next) => {
          const access = await authorizedVisit(owner, signal)
          const decision = await next()
          if (!knowledgeEnabled || decision.kind !== 'enter') return decision
          const newest = decision.messages.findLast(message => message.source.kind === 'user')
          const text = newest?.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n').trim()
          if (!text) return decision
          const question = text.length <= ONTOLOGY_KNOWLEDGE_QUESTION_LIMIT ? text
            : Array.from(text).slice(0, ONTOLOGY_KNOWLEDGE_QUESTION_LIMIT).join('')
          let sources: OntologyKnowledgeSource[] = []
          let summary: string
          try {
            const retrievalSignal = AbortSignal.any([signal, access.visit.peer.signal])
            const result = await searchSkillKnowledge(access, question, retrievalSignal)
            sources = result.sources
            summary = sources.length === 0 ? 'No RAGFlow excerpts matched this question.' : 'RAGFlow excerpts for the current question'
          } catch (error) {
            signal.throwIfAborted()
            ctx.logger.warn('Automatic Skill knowledge search failed', error)
            summary = 'RAGFlow retrieval did not complete for this question.'
          }
          // Recheck after retrieval so a permission change cannot admit stale evidence.
          await ensureTurnAccess(owner, access.role, signal)
          const retrieval = createUserMessage({
            source: { kind: 'ontology-project', form: 'notice', summary: ontologyKnowledgeNotice(turn) },
            content: [{ type: 'text', text: summary }, { type: 'text', text: JSON.stringify(sources) }],
          })
          return { ...decision, messages: [...decision.messages, retrieval] }
        }, { prepend: true })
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
      const recorded = await ctx.ontologyAuthController.skillWorkspaceRevision(owner.accessScope)
      if (registered.title !== owner.role.name) await registered.setTitle(owner.role.name)
      for (const id of registered.sessionIds) {
        if (!await ctx.ontologyAuthController.owns('session', id, owner.scope)) continue
        const handle = await runtime.agents.resume({ resumeSessionId: id, agentOptions: owner.model, setup: guestAgentSetup(owner) })
        owner.handles.set(id, handle)
        if (recorded !== undefined && recorded.revision !== roleVersion(owner.role)) {
          resetOntologyObjectHistory(handle.agent.session)
          await runtime.sessions.flush(handle.agent.session)
        }
        using observation = await runtime.sessionQuery.observeSession(id, { projectionMode: 'none' })
        const cut = lastPermissionChange(observation.events)
        if (cut !== undefined) owner.permissionChangeSeqs.set(id, cut)
        owner.sessions.add(id)
      }
      await saveWorkspaceRevision(owner)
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

  /** Validate the configured entry and account before loading or creating any conversation. */
  async function startVisit(v: Visit, request: Request, runtime: Context): Promise<SessionId | SkillVisitRejection> {
    const body = await request.text()
    let input: unknown
    try { input = body === '' ? {} : JSON.parse(body) } catch { return 400 }
    if (typeof input !== 'object' || input === null || Array.isArray(input)) return 400
    const key = 'skKey' in input ? input.skKey : undefined
    const token = 'token' in input ? input.token : undefined
    let credential: OntologySkillCredential
    let loginExpiresAt: number | undefined
    if (v.loginProject !== undefined) {
      if (key !== undefined) return 401
      const username = 'username' in input ? input.username : undefined
      const password = 'password' in input ? input.password : undefined
      let submitted: { username: string; password: string } | { token: string } | undefined
      let savedToken: string | undefined
      if (token === undefined && username === undefined && password === undefined) {
        savedToken = readLoginCookie(request, v)
        if (savedToken === undefined) return 401
      } else if (v.passwordLogin) {
        if (token !== undefined || typeof username !== 'string' || typeof password !== 'string') return 400
        submitted = { username, password }
      } else {
        if (username !== undefined || password !== undefined || typeof token !== 'string' || !/^[A-Za-z0-9_-]{1,512}$/u.test(token)) return 401
        submitted = { token }
      }
      const login = {
        projectId: v.loginProject, standalone: v.passwordLogin,
        ...(savedToken === undefined ? {} : { sessionToken: savedToken }),
      }
      const response = await ctx.ontologyAuthController.skillLogin(v.role.id, v.origin, login, submitted,
        AbortSignal.any([request.signal, v.peer.signal]))
      if (!response.ok) {
        const status = response.status
        return status === 400 || status === 401 || status === 403 || status === 429 ? status : 503
      }
      const verified = await readSkillLogin(response)
      if (verified === undefined || savedToken !== undefined && verified.sessionToken !== savedToken) return 503
      credential = { login: { ...login, sessionToken: verified.sessionToken } }
      loginExpiresAt = verified.expiresAt
    } else {
      if (token !== undefined || typeof key !== 'string' || !/^sk_[A-Z2-7]{26,77}$/u.test(key)) return 401
      credential = { key }
    }
    const response = await ctx.ontologyAuthController.fetchEmbedRole(v.role.id, v.origin, v.peer.signal, credential)
    if (!response.ok) return response.status === 401 ? 401 : 403
    const role = await response.json() as Role
    if (!sameRelease(role, v.role)) return 403
    const keyId = role.embedKeyId
    if (v.loginProject !== undefined) {
      if (role.projectId !== v.loginProject || !role.identity?.userId || !role.identity.authorizationVersion) return 403
    } else {
      if (!keyId || (v.linkKeyId !== undefined && v.linkKeyId !== keyId)) return 401
      credential = { keyId }
    }
    v.role = role
    v.credential = credential
    if (loginExpiresAt !== undefined) v.loginExpiresAt = loginExpiresAt
    return bindVisitSession(v, runtime)
  }

  /** Extend an admitted prompt's login and keep the cookie for the same browser account current. */
  async function renewPromptLogin(v: Visit, request: Request, response: Response, signal: AbortSignal): Promise<void> {
    const login = v.credential?.login
    if (login?.sessionToken === undefined || !response.ok) return
    try {
      const admitted = await response.clone().json() as { result?: { ok?: boolean } }
      if (admitted.result?.ok !== true) return
      const result = await ctx.ontologyAuthController.skillLogin(v.role.id, v.origin, login, undefined, signal)
      if (!result.ok) return
      const renewed = await readSkillLogin(result)
      if (renewed?.sessionToken !== login.sessionToken) return
      v.loginExpiresAt = Math.max(v.loginExpiresAt ?? 0, renewed.expiresAt)
      if (readLoginCookie(request, v) === login.sessionToken) setLoginCookie(response, request, v)
    } catch (error) {
      // The prompt already entered the inbox. Keep its response and the previously verified expiry.
      if (!signal.aborted) ctx.logger.warn('Skill login renewal failed', error)
    }
  }

  /** Reopen the workspace for this credential and release across permission changes. */
  async function bindVisitSession(v: Visit, runtime: Context): Promise<SessionId | 403> {
    const role = v.role
    const keyId = role.embedKeyId
    const owner = await attachOwner(v, visitScope(role, keyId))
    if (!owner) return 403
    await refreshOwner(owner, role, runtime)
    await loadWorkspace(owner, runtime)
    if (!visits.has(v.id)) return 403
    const existing = owner.workspace?.sessionIds.find(id => owner.sessions.has(id))
    const id = existing ?? await createSession(owner, runtime)
    if (!visits.has(v.id)) return 403
    v.sessionId = id
    runtime.remoteAccess.invalidate(v.peer.principal)
    return id
  }

  /** Return browser navigation state without returning the role's credential. */
  function visitState(v: Visit, changed = false): Response {
    if (v.owner === undefined || v.sessionId === undefined) return denied(403)
    return Response.json({ sessionId: v.sessionId, name: v.role.name, model: v.owner.model.model, revision: v.revision }, {
      status: changed ? 409 : 200,
      headers: { 'cache-control': 'no-store', ...(changed ? { 'x-ontology-skill-refresh': '1' } : {}) },
    })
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
      if (typeof id === 'number') {
        // A rejected password does not consume the standalone form's visit.
        if (v.passwordLogin && v.starting === start) v.starting = undefined
        if (!v.passwordLogin) void close(v)
        return denied(id)
      }
      return await refreshVisit(v) ? setLoginCookie(visitState(v), request, v) : denied(403)
    }
    if (!(await refreshVisit(v))) return denied(visits.has(v.id) ? 503 : 403)
    if (url.pathname === prefix + '/refresh') return visitState(v)
    const owner = v.owner
    if (!owner) return denied(403)
    const revision = v.revision
    const peer = v.peer
    return inOwner(owner, async () => {
      if (url.pathname === prefix + '/export') {
        const id = url.searchParams.get('sessionId')
        const format = url.searchParams.get('format')
        if (!id || (format !== 'zip' && format !== 'markdown')) return denied(400)
        const sessionId = SessionId(id)
        if (!owner.sessions.has(sessionId)) return denied(403)
        const signal = AbortSignal.any([request.signal, peer.signal])
        const headers = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }
        try {
          using observation = await runtime.sessionQuery.observeSession(sessionId, { signal, projectionMode: 'none' })
          // Export the conversation itself. Tool output and private runtime records stay in the Host log.
          const transcript = formatSessionMarkdown(observation.events.filter(({ type }) =>
            type === 'session/title' || type === 'turn/start' || type === 'turn/end'
            || type === 'user/message' || type === 'assistant/message'))
          signal.throwIfAborted()
          if (!(await current(v, peer))) return visitState(v, true)
          if (format === 'markdown') {
            return new Response(transcript, { headers: { ...headers, 'content-type': 'text/markdown; charset=utf-8' } })
          }
          return new Response(zipSync({ 'conversation.md': strToU8(transcript) }), { headers: {
            ...headers, 'content-type': 'application/zip',
            'content-disposition': `attachment; filename="${sessionLogZipFilename(sessionId)}"`,
          } })
        } catch (error) {
          signal.throwIfAborted()
          ctx.logger.warn('Skill Session export failed', error)
          return new Response('读取 Skill 会话失败，请重试。', { status: 500, headers })
        }
      }
      if (url.pathname === prefix + '/upload') {
        const session = url.searchParams.get('sessionId') as SessionId
        if (!owner.sessions.has(session)) return denied(403)
        return handleFileUploadHttp(runtime.fileUploads, request)
      }
      if (url.pathname === prefix + '/source') {
        const input = await request.json().catch(() => undefined) as { sessionId?: SessionId; citationId?: string } | undefined
        if (typeof input?.sessionId !== 'string' || typeof input.citationId !== 'string') return denied(400)
        if (!owner.sessions.has(input.sessionId)) return denied(403)
        const signal = AbortSignal.any([request.signal, peer.signal])
        using observation = await runtime.sessionQuery.observeSession(input.sessionId, { signal, projectionMode: 'none' })
        const source = findVisitorCitation(observation.events, input.citationId, owner.permissionChangeSeqs.get(input.sessionId))
        if (source === undefined) return denied(404)
        const upstream = await ctx.ontologyAuthController.fetchEmbedSource(v.role.id, v.origin, v.role, source, signal, v.credential)
        if (!(await current(v, peer)) || revision !== v.revision) {
          await upstream.body?.cancel()
          return visitState(v, true)
        }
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
      if (v.peer !== peer || revision !== v.revision) return visitState(v, true)
      const answer = (result: object) => Response.json({ type: 'server-response', rpcId: body.rpcId, result })
      const refusal = () => answer({ ok: false, error: { code: 'remote-access/denied', message: '此操作不在已发布 Skill 的权限内。', details: { action: body.method, reason: 'skill' } } })
      const args = body.payload?.args?.request
      if (args?.sessionId && !owner.sessions.has(args.sessionId)) return refusal()
      const sessionId = requestSession(body.payload)
      if (sessionId !== undefined && !owner.sessions.has(sessionId)) return refusal()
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
      const fileRead = exportFileActions.includes(method)
      const signal = AbortSignal.any([request.signal, peer.signal])
      if (fileRead && !(await permitsExportFile(runtime, owner, method, body.payload, signal))) return refusal()
      if (v.peer !== peer || revision !== v.revision) return visitState(v, true)
      const response = await rpc.fetch(new Request(new URL('/api/' + body.method, url), { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body), signal }), peer)
      if (body.method === 'session/prompt') {
        await renewPromptLogin(v, request, response, signal)
        return response
      }
      const historyRead = method === 'session/page' || method === 'session/events'
      if (v.peer === peer && (!(fileRead || historyRead) || await current(v, peer)) && (!fileRead || revision === v.revision)) {
        return response
      }
      await response.body?.cancel()
      return visitState(v, true)
    })
  }
  // Register the dedicated carrier; the public page never borrows a signed-in browser's credential.
  const documentPeer = ctx.connection.createPeer({ principal: { kind: 'ontology-skill-visitor', visitor: '' } })
  ctx.effect(() => () => documentPeer.dispose())
  ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: prefix, auth: 'anonymous', handler: (req, res) =>
    bridgeFetchRequest(req, res, { requestBodyMode: () => 'buffered', fetch: visitRequest }, documentPeer,
      req.url?.startsWith(prefix + '/upload?') ? 20 * 1024 * 1024 : 1024 * 1024) }))

  return async (
    request: Request,
    id: string,
    entry: { keyId?: string; loginProject?: string; passwordLogin?: boolean },
  ): Promise<Response> => {
    const origin = navigationOrigin(request.headers.get('referer'))
    const roleResponse = await ctx.ontologyAuthController.fetchEmbedRole(id, origin, request.signal,
      entry.loginProject === undefined ? undefined : { login: { projectId: entry.loginProject, standalone: entry.passwordLogin === true } })
    if (!roleResponse.ok) return denied(roleResponse.status)
    const role = await roleResponse.json() as Role
    const resource = await ctx.webServer.readResource(new Request(new URL('/', request.url), { method: request.method, signal: request.signal }), documentPeer)
    if (!resource.ok) return denied(503)
    const nonce = randomBytes(18).toString('base64')
    const headers = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
      'cross-origin-resource-policy': 'cross-origin', 'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'self'; script-src 'self' 'nonce-" + nonce +
        "' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; font-src 'self' data:; worker-src 'self' blob:; frame-src 'self' blob:; connect-src 'self'; base-uri 'self'; form-action 'none'; frame-ancestors " + (entry.passwordLogin ? "'none'" : ancestors(role.allowedSites, origin)) }
    if (request.method === 'HEAD') return new Response(null, { headers })
    const html = await resource.text()
    const visitor = randomUUID()
    const principal = randomUUID()
    const peer = ctx.connection.createPeer({ principal: { kind: 'ontology-skill-visitor', visitor: principal } })
    const framed = ['iframe', 'frame'].includes(request.headers.get('sec-fetch-dest') ?? '')
    const cookieName = 'dsh-skill-' + createHash('sha256').update(JSON.stringify([id, entry.loginProject, entry.passwordLogin, framed ? origin : null])).digest('hex').slice(0, 24)
    const visit: Visit = { id: visitor, principal, origin, role, peer, linkKeyId: entry.keyId, loginProject: entry.loginProject,
      passwordLogin: entry.passwordLogin === true, revision: 0, lastUse: Date.now(),
      ...(entry.loginProject === undefined ? {} : { loginCookie: { name: cookieName, framed } }) }
    visits.set(visitor, visit)
    byPrincipal.set(principal, visit)
    const mode = entry.passwordLogin ? ' data-login="true" data-sign-in="true" data-name="' + encodeURIComponent(role.name) + '"'
      : entry.loginProject === undefined ? '' : ' data-login="true"'
    return new Response(html.replace('<base href="./">', '<base href="../../../../../"><meta name="ontology-skill-visit" content="' + visitor + '" data-sites="' + role.allowedSites.join(' ') + '"' + mode + '>')
      .replace(/<script(?=[\s>])/gu, '<script nonce="' + nonce + '"'), { headers })
  }
}
