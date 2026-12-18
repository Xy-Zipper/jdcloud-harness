/** Host owner of browser-scoped Ontology Runtime login state. */

import { AsyncLocalStorage } from 'node:async_hooks'
import type { Context } from '@deepseek-ai/cordis'
import { createHash } from 'node:crypto'
import { mkdir, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type {} from '@deepseek-ai/dsh-api-session-controller/types'
import type {} from '@deepseek-ai/dsh-commands/types'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import { createUserMessage, HarnessError, type ContextFormed } from '@deepseek-ai/dsh-llm'
import { renderSkillContent } from '@deepseek-ai/dsh-skill'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import type { CredentialRecord, GrantRecord } from '@deepseek-ai/dsh-credentials/types'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import z from '@deepseek-ai/schemastery'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { isOntologyObjectTool, resetOntologyObjectHistory } from './object-history.ts'
import {
  normalizeOntologyBaseUrl,
  OntologyApiError,
  OntologyClient,
  type OntologyTokenPair,
} from './client.ts'
import type {
  OntologyAuthStatus,
  OntologyAuthenticatedRequest,
  OntologyKnowledgeSource,
  OntologyKnowledgeOptions,
  OntologyLoginRequest,
  OntologyModelingContext,
  OntologyProjectContext,
  OntologyRuntimeIdentity,
  OntologyRuntimeSessionImport,
  OntologyRuntimeSessionTransfer,
  OntologySkillCredential,
  OntologySkillReadScope,
} from './types.ts'

export type * from './types.ts'
export { resetOntologyObjectHistory } from './object-history.ts'
export {
  normalizeOntologyBaseUrl,
  OntologyApiError,
  OntologyClient,
} from './client.ts'

interface BrowserSessionIdentity {
  currentIdRequired(): string
}

interface AuthPayload extends OntologyTokenPair {
  readonly version: 1
  readonly baseUrl: string
  readonly context?: OntologyProjectContext
}

interface ExternalAuthPayload {
  readonly accessToken: string
  readonly projectId: string
  readonly user: OntologyRuntimeIdentity
}

type AuthenticationState =
  | { readonly kind: 'missing' }
  | { readonly kind: 'expired' }
  | { readonly kind: 'authenticated'; readonly auth: AuthPayload }

/** Ontology authentication controller configuration. */
export interface Config {
  /** Deployment-owned Ontology Runtime service address. */
  readonly ontologyBaseUrl: string
  /** Stable address used for resource ownership when a deployment changes its Runtime listener. */
  readonly ontologyScopeBaseUrl?: string
  /** Network deadline for login, refresh, validation, and logout requests. */
  readonly requestTimeoutMs?: number
  /** Permit explicit HTTP only for loopback development addresses. */
  readonly allowInsecureLoopback?: boolean
  /** Persistent parent directory for Ontology user workspaces; defaults below `$DSH_HOME`. */
  readonly userWorkspaceDirectory?: string
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Browser-scoped Ontology Runtime authentication state. */
    ontologyAuthController: OntologyAuthController
  }
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    /** Selected Ontology Project captured at prompt admission. @persistenceAttribution */
    'ontology-project': { readonly kind: 'ontology-project' } & ContextFormed
  }
}

/** Authenticate each browser independently and validate every submitted prompt. */
export class OntologyAuthController extends TypertRemoteService {
  static inject = ['credentials', 'browserSession']

  static Config: z<Config> = z.object({
    ontologyBaseUrl: z.string().required(),
    ontologyScopeBaseUrl: z.string().default(''),
    requestTimeoutMs: z.number().step(1).min(1).default(15_000),
    allowInsecureLoopback: z.boolean().default(false),
    userWorkspaceDirectory: z.string().default(''),
  })

  private readonly baseUrl: string
  private readonly scopeBaseUrl: string
  private readonly requestTimeoutMs: number
  private readonly userWorkspaceDirectory: string
  private readonly fetcher: typeof fetch
  private readonly externalRequests = new AsyncLocalStorage<ExternalAuthPayload>()
  private readonly resourceScope = new AsyncLocalStorage<string>()
  private readonly embedSessions = new AsyncLocalStorage<ReadonlySet<SessionId>>()
  private readonly modelingAgents = new WeakSet<Agent>()
  private readonly objectHistoryRefreshes = new WeakMap<Agent, Promise<void>>()

  /** @param ctx - Host context carrying browser sessions and durable credentials. @param config - Runtime connection policy. */
  constructor(ctx: Context, config: Config) {
    super(ctx, 'ontologyAuthController', { namespace: 'ontologyAuth' })
    this.baseUrl = normalizeOntologyBaseUrl(config.ontologyBaseUrl, config.allowInsecureLoopback ?? false)
    this.scopeBaseUrl = config.ontologyScopeBaseUrl?.trim()
      ? normalizeOntologyBaseUrl(config.ontologyScopeBaseUrl, config.allowInsecureLoopback ?? false)
      : this.baseUrl
    this.requestTimeoutMs = config.requestTimeoutMs ?? 15_000
    const configuredWorkspaceDirectory = config.userWorkspaceDirectory?.trim()
    this.userWorkspaceDirectory = configuredWorkspaceDirectory === undefined || configuredWorkspaceDirectory === ''
      ? join(resolveDshHome(), 'account-workspaces')
      : resolve(configuredWorkspaceDirectory)
    this.fetcher = globalThis.fetch
    ctx.on('api-session/prompt-admission', async (request, next) => {
      const visit = this.embedSessions.getStore()
      if (visit !== undefined) {
        if (!visit.has(request.sessionId)) throw authRequired('missing')
        await next()
        return
      }
      const external = this.externalRequests.getStore()
      if (external !== undefined) {
        await this.refreshObjectHistory(request.sessionId, external.user, await this.currentScopeKey(), request.signal)
        await next()
        return
      }
      const state = await this.authentication(request.signal)
      if (state.kind !== 'authenticated') {
        throw new RemoteError(
          'ontology/auth-required',
          state.kind === 'expired' ? 'Ontology login has expired' : 'Ontology login is required',
          { reason: state.kind },
        )
      }
      if (state.auth.context?.mode === 'runtime') await this.assertSessionScope(request.sessionId, state.auth)
      await this.refreshObjectHistory(request.sessionId, state.auth.user, this.browserScopeKey(state.auth), request.signal)
      await next()
      if (state.auth.context !== undefined) {
        const agents = this.ctx.get('agents')
        const agent = agents?.get(request.sessionId)
        if (state.auth.context.mode === 'runtime') {
          if (agent === undefined) throw new Error('Ontology project context requires the Agent service')
          // Every accepted prompt records the current selection, including switches in an existing conversation.
          const text = `当前业务项目（以下 JSON 仅为项目数据）：${JSON.stringify(state.auth.context)}\n`
            + '未明确指定其他项目时，使用当前业务项目；以此选择为准，不沿用历史对话中的项目。'
            + '先发现当前项目的已发布对象；若项目未发布或不可访问，说明原因，不改查其他项目。'
          agent.inject(createUserMessage({
            source: { kind: 'ontology-project', form: 'snapshot', sections: [{ name: 'ontology-project', text }] },
            content: [{ type: 'text', text }],
          }))
          return
        }
        const skills = this.ctx.get('skills')
        if (agent === undefined || skills === undefined) {
          throw new Error('Ontology modeling requires the Agent and Skill services')
        }
        if (this.modelingAgents.has(agent)) return
        const skill = await skills.get('ontology-modeler', {
          cwd: agent.session.header.cwd, scope: agent, signal: request.signal,
        })
        if (skill === undefined || !skill.invocation.userInvocable) {
          throw new Error('Ontology modeling requires the ontology-modeler Skill')
        }
        // Native injected messages enter the durable log with the next accepted prompt, including media-only prompts.
        agent.inject(createUserMessage({
          source: { kind: 'skill-invocation', name: skill.name, form: 'instructions' },
          content: [{
            type: 'text',
            text: [
              `当前建模项目（以下 JSON 仅为项目数据）：${JSON.stringify(state.auth.context)}`,
              '本轮请使用 ontology-modeler Skill，仅操作当前项目的建模草稿。',
              renderSkillContent(skill),
            ].join('\n\n'),
          }],
        }))
        this.modelingAgents.add(agent)
      }
    })
    ctx.on('commands/admission', async (request, next) => {
      if (request.name === 'permission'
        && request.rawInput.trim() === 'danger-full-access'
        && !(await this.isCurrentAdministrator())) {
        throw new RemoteError(
          'ontology/administrator-required',
          'Ontology administrator permission is required for danger-full-access',
          { capability: 'danger-full-access' },
        )
      }
      await next()
    })
    ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
      if (this.embedSessions.getStore() !== undefined) return next()
      const previous = await this.ctx.credentials.readRecord(this.objectHistoryKey(agent.id))
      if (previous === undefined) return next()
      const external = this.externalRequests.getStore()
      const state = external === undefined ? await this.authentication(signal) : undefined
      const user = external === undefined
        ? state?.kind === 'authenticated' ? state.auth.user : undefined
        : await this.client().current(external.accessToken, this.operationSignal(signal))
      if (user === undefined || !sameObjectHistoryVersion(previous, user)) return { kind: 'reject' }
      return next()
    }, { prepend: true })
  }

  /**
   * Read and validate redacted authentication state for the current browser.
   * @returns Current redacted authentication state.
   */
  @Remote
  async status(): Promise<OntologyAuthStatus> {
    const state = await this.authentication(AbortSignal.timeout(this.requestTimeoutMs))
    return state.kind === 'authenticated'
      ? authenticatedStatus(state.auth)
      : { authenticated: false, baseUrl: this.baseUrl }
  }

  /**
   * Create, validate, and store one Runtime Session for the current browser.
   * @param request - Ontology account credentials.
   * @param signal - Caller cancellation combined with the configured request timeout.
   * @returns Redacted authenticated state.
   */
  @Remote
  async login(request: OntologyLoginRequest, signal: AbortSignal): Promise<OntologyAuthStatus> {
    const username = request.username.trim()
    if (username === '' || request.password === '') {
      throw new RemoteError('gateway/bad-request', 'Ontology account and password are required', {})
    }
    const client = this.client()
    const operationSignal = this.operationSignal(signal)
    let tokens: OntologyTokenPair
    let identity: OntologyRuntimeIdentity
    try {
      tokens = await client.login(username, request.password, operationSignal)
      identity = await client.current(tokens.accessToken, operationSignal)
      if (identity.userId !== tokens.user.userId) {
        throw new Error('Ontology login returned inconsistent users')
      }
    } catch (error) {
      throw this.remoteError('login', error)
    }
    const { auth } = await this.replaceAuthentication(tokens, identity, client)
    return authenticatedStatus(auth)
  }

  /**
   * Validate and store a Runtime Session supplied by the authenticated embedding page.
   * @param request - Runtime tokens and their expected identity.
   * @param signal - Caller cancellation combined with the configured request timeout.
   * @returns Redacted authenticated state and whether the conversation scope stayed the same.
   */
  @Remote
  async importSession(
    request: OntologyRuntimeSessionTransfer,
    signal: AbortSignal,
  ): Promise<OntologyRuntimeSessionImport> {
    validateSessionTransfer(request)
    const client = this.client()
    const operationSignal = this.operationSignal(signal)
    let identity: OntologyRuntimeIdentity
    try {
      identity = await client.current(request.accessToken, operationSignal)
      if (identity.userId !== request.user.userId) {
        throw new Error('transferred Ontology Runtime Session belongs to a different user')
      }
      if (request.context !== undefined) {
        // Administrators may select unpublished Projects; members validate through the published roster.
        const canReadDraft = request.context.mode === 'modeling' || identity.accountType === 'admin'
        const project = await client.requestAuthenticated(request.accessToken, {
          method: 'GET',
          path: canReadDraft
            ? `/api/runtime/projects/${encodeURIComponent(request.context.projectId)}/draft`
            : '/api/runtime/projects',
        }, operationSignal)
        if (typeof project !== 'object' || project === null || Array.isArray(project)) {
          throw new Error('Ontology Project response is invalid')
        }
        if (!canReadDraft && !readProjectIds(project).includes(request.context.projectId)) {
          throw new Error('Ontology user cannot access the selected Project')
        }
      }
    } catch (error) {
      throw this.remoteError('import', error)
    }
    const { auth, previous } = await this.replaceAuthentication(request, identity, client, request.context)
    return {
      ...authenticatedStatus(auth),
      preserveSelection: previous?.user.userId === identity.userId
        && previous.context?.projectId === auth.context?.projectId
        && previous.context?.mode === auth.context?.mode,
    }
  }

  /**
   * Revoke and delete only the current browser's Runtime Session.
   * @returns Redacted unauthenticated state.
   */
  @Remote
  async logout(): Promise<OntologyAuthStatus> {
    const state = await this.authentication(AbortSignal.timeout(this.requestTimeoutMs))
    if (state.kind !== 'authenticated') {
      await this.ctx.credentials.deleteRecord(this.authKey())
      return { authenticated: false, baseUrl: this.baseUrl }
    }
    try {
      await this.client().logout(state.auth.accessToken, AbortSignal.timeout(this.requestTimeoutMs))
    } catch (error) {
      if (!(error instanceof OntologyApiError && isUnauthenticated(error))) {
        throw this.remoteError('logout', error)
      }
    }
    await this.ctx.credentials.deleteRecord(this.authKey())
    return { authenticated: false, baseUrl: this.baseUrl }
  }

  /**
   * Select the request header that identifies the external Ontology Project scope.
   * @returns The required external Project header.
   */
  externalScopeHeader(): 'x-project-id' {
    return 'x-project-id'
  }

  /**
   * Validate one Runtime Access Token and run an external API operation in one visible Project.
   * @param token - Go Runtime Access Token supplied by the external caller.
   * @param projectId - Project that the caller must be authorized to access.
   * @param _serviceBaseUrl - Unused because Ontology rejects JDCloud service-address headers.
   * @param signal - Caller cancellation for Runtime validation requests.
   * @param operation - Request-local operation that consumes the Project and user scope.
   * @returns The operation result.
   */
  async runExternalRequest<Value>(
    token: string,
    projectId: string,
    _serviceBaseUrl: string | undefined,
    signal: AbortSignal,
    operation: () => Value,
  ): Promise<Awaited<Value>> {
    const accessToken = token.trim()
    const normalizedProjectId = projectId.trim()
    if (accessToken === '' || normalizedProjectId === '') {
      throw new RemoteError('gateway/bad-request', 'Ontology token and projectId are required', {})
    }
    const client = this.client()
    const operationSignal = this.operationSignal(signal)
    let user: OntologyRuntimeIdentity
    let projectIds: readonly string[]
    try {
      user = await client.current(accessToken, operationSignal)
      projectIds = readProjectIds(await client.requestAuthenticated(accessToken, {
        method: 'GET', path: '/api/runtime/projects',
      }, operationSignal))
    } catch (error) {
      if (error instanceof OntologyApiError && isUnauthenticated(error)) throw authRequired('expired', error)
      throw this.remoteError('validate', error)
    }
    if (!projectIds.includes(normalizedProjectId)) {
      throw new RemoteError(
        'ontology/external-project-forbidden',
        'Ontology user cannot access the requested Project',
        { projectId: normalizedProjectId },
      )
    }
    return await this.externalRequests.run({ accessToken, projectId: normalizedProjectId, user }, operation)
  }

  /**
   * Return the stable owner key for the current browser login or external Project request.
   * @returns A durable owner key for the deployment, user, and any selected Project.
   */
  async currentScopeKey(): Promise<string | undefined> {
    const bound = this.resourceScope.getStore()
    if (bound !== undefined) return bound
    const external = this.externalRequests.getStore()
    if (external !== undefined) {
      return createHash('sha256')
        .update(this.scopeBaseUrl).update('\0')
        .update(external.projectId).update('\0')
        .update(external.user.userId).digest('hex')
    }
    const state = await this.authentication(AbortSignal.timeout(this.requestTimeoutMs))
    if (state.kind !== 'authenticated') return undefined
    return this.browserScopeKey(state.auth)
  }

  /**
   * Keep path checks and durable ownership in the scope that started a resource creation.
   * @param operation - Creation or fork operation with one verified owner.
   * @returns The operation result. An unauthenticated request cannot start the operation.
   */
  async runWithResourceScope<Value>(operation: () => Promise<Value>): Promise<Value> {
    const scopeKey = await this.currentScopeKey()
    if (scopeKey === undefined) throw authRequired('missing')
    return this.resourceScope.run(scopeKey, operation)
  }

  /** Match the account and selected Project from a single validated login record. */
  private browserScopeKey(auth: AuthPayload): string {
    const hash = createHash('sha256').update(this.scopeBaseUrl).update('\0')
    const context = auth.context
    if (context !== undefined) {
      hash.update(context.projectId).update('\0')
      // The full assistant keeps its own conversations alongside the existing modeling scope.
      if (context.mode === 'runtime') hash.update('runtime').update('\0')
    }
    return hash.update(auth.user.userId).digest('hex')
  }

  /** Reject a prompt or tool request that would use another Project's active login. */
  private async assertSessionScope(id: SessionId, auth: AuthPayload): Promise<void> {
    if (await this.owns('session', id, this.browserScopeKey(auth))) return
    throw new RemoteError('session/not-found', '当前项目中没有此会话。', { sessionId: id })
  }

  /** Commit the new authorization only after the prior model context has been cut from the Session. */
  private async refreshObjectHistory(
    id: SessionId,
    user: OntologyRuntimeIdentity,
    owner: string | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    const key = this.objectHistoryKey(id)
    const session = this.ctx.get('sessions')?.get(id)
    const current = await this.ctx.credentials.readRecord(key)
    if (current !== undefined && sameObjectHistoryVersion(current, user)) return
    if (current === undefined && !await this.hasUnversionedObjectHistory(id, signal)) return
    const agent = this.ctx.get('agents')?.get(id)
    if (agent === undefined || session === undefined || owner === undefined || !await this.owns('session', id, owner)) {
      throw objectHistoryChanged()
    }
    let refresh = this.objectHistoryRefreshes.get(agent)
    if (refresh === undefined) {
      refresh = (async () => {
        // Wait outside the credential lock so any in-flight object reads can settle.
        agent.cancel({ kind: 'hook', reason: 'Ontology data permissions changed' })
        await agent.whenIdle()
        await agent.runMaintenance(async (maintenanceSignal) => {
          await this.ctx.credentials.modifyRecord(key, async (record) => {
            maintenanceSignal.throwIfAborted()
            if (record !== undefined && sameObjectHistoryVersion(record, user)) return undefined
            // A different account may not adopt another account's history.
            if (record !== undefined && !ownsObjectHistory(record, user)) throw objectHistoryChanged()
            if (resetOntologyObjectHistory(session) !== undefined) {
              const sessions = this.ctx.get('sessions')
              if (sessions === undefined) throw objectHistoryChanged()
              await sessions.flush(session)
            }
            maintenanceSignal.throwIfAborted()
            return objectHistoryRecord(user)
          })
        })
      })().finally(() => { this.objectHistoryRefreshes.delete(agent) })
      this.objectHistoryRefreshes.set(agent, refresh)
    }
    await refresh
    signal.throwIfAborted()
    requireObjectHistoryVersion(await this.ctx.credentials.readRecord(key), user)
  }

  /** Find the original Object tool calls when a summary has already replaced them. */
  private async hasUnversionedObjectHistory(id: SessionId, signal: AbortSignal): Promise<boolean> {
    const history = this.ctx.get('sessions')?.get(id)?.deriveMessages() ?? []
    if (history.some(message => message.role === 'assistant' && message.content.some(block =>
      block.type === 'tool-call' && isOntologyObjectTool(block.name)))) return true
    if (!history.some(message => String(message.source.kind) === 'compact-checkpoint')) return false
    using observation = await this.ctx.get('sessionQuery')?.observeSession(id, { signal, projectionMode: 'none' })
    return observation === undefined || observation.events.some((event: SessionEvent) => event.type === 'tool/call' && isOntologyObjectTool(event.data.name))
  }

  /** Bind structured results to the live caller's authorization version before the tool reads data. */
  private async rememberObjectHistory(id: SessionId, user: OntologyRuntimeIdentity): Promise<void> {
    const record = await this.ctx.credentials.modifyRecord(this.objectHistoryKey(id), current => Promise.resolve(
      current === undefined ? objectHistoryRecord(user) : undefined,
    ))
    requireObjectHistoryVersion(record, user)
  }

  private objectHistoryKey(id: SessionId): ReturnType<typeof credentialKey> {
    const suffix = createHash('sha256').update(this.scopeBaseUrl).update('\0').update(id).digest('hex')
    return credentialKey('ontology-auth-controller', `object-history-${suffix}`)
  }

  /**
   * Read the management page's authenticated draft-modeling selection.
   * @returns Current browser Project context, or absence in standalone and external requests.
   */
  async currentModelingContext(): Promise<OntologyModelingContext | undefined> {
    if (this.externalRequests.getStore() !== undefined) return undefined
    const state = await this.authentication(AbortSignal.timeout(this.requestTimeoutMs))
    return state.kind === 'authenticated' && state.auth.context?.mode === 'modeling' ? state.auth.context : undefined
  }

  /**
   * Create and return the current browser-user or external Project-user persistent directory.
   * @returns Canonical scope directory under the configured or default account-workspace parent.
   */
  async workspaceRoot(): Promise<string | undefined> {
    const scopeKey = await this.currentScopeKey()
    if (scopeKey === undefined) throw authRequired('missing')
    await mkdir(this.userWorkspaceDirectory, { recursive: true })
    const parent = await realpath(this.userWorkspaceDirectory)
    const directory = join(parent, scopeKey)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const canonical = await realpath(directory)
    if (relative(parent, canonical) !== scopeKey) {
      throw new RemoteError('gateway/bad-request', 'Ontology user workspace is not a private directory', {})
    }
    return canonical
  }

  /**
   * Reject an existing directory outside the current Ontology user's workspace tree.
   * @param path - Absolute directory supplied by a browser or selected by the Host.
   */
  async assertWorkspacePath(path: string): Promise<void> {
    const root = await this.workspaceRoot()
    if (root === undefined) return
    if (!isAbsolute(path)) {
      throw new RemoteError('gateway/bad-request', 'Ontology workspace path must be absolute', {})
    }
    const canonical = await realpath(path)
    const suffix = relative(root, canonical)
    if (suffix === '..' || suffix.startsWith(`..${sep}`) || isAbsolute(suffix)) {
      throw new RemoteError('gateway/bad-request', 'Ontology workspace path is outside the current user directory', {})
    }
  }

  /**
   * Return whether the current Runtime account can use administrator-only Harness operations.
   * @returns Whether the authenticated account is an Ontology administrator.
   */
  async isCurrentAdministrator(): Promise<boolean> {
    const external = this.externalRequests.getStore()
    if (external !== undefined) return external.user.accountType === 'admin'
    const state = await this.authentication(AbortSignal.timeout(this.requestTimeoutMs))
    return state.kind === 'authenticated' && state.auth.user.accountType === 'admin'
  }

  /**
   * Resolve the authenticated scope's personal Skill directory and the shared administrator-managed directory.
   * @returns Browser-user or external Project-user Skill access, or undefined without authentication.
   */
  async currentSkillAccess(): Promise<{
    readonly userId: string
    readonly administrator: boolean
    readonly workspaceRoot: string
    readonly personalSkillDirectory: string
    readonly managedSkillDirectory: string
  } | undefined> {
    const external = this.externalRequests.getStore()
    let user: OntologyRuntimeIdentity
    if (external === undefined) {
      const state = await this.authentication(AbortSignal.timeout(this.requestTimeoutMs))
      if (state.kind !== 'authenticated') return undefined
      user = state.auth.user
    } else {
      user = external.user
    }
    const workspaceRoot = await this.workspaceRoot()
    if (workspaceRoot === undefined) return undefined
    await mkdir(this.userWorkspaceDirectory, { recursive: true })
    const parent = await realpath(this.userWorkspaceDirectory)
    return {
      userId: user.userId,
      administrator: user.accountType === 'admin',
      workspaceRoot,
      personalSkillDirectory: join(workspaceRoot, '.dsh', 'skills'),
      managedSkillDirectory: join(parent, '.dsh', 'skills'),
    }
  }

  /**
   * Claim a newly created Session or Workspace for the current Ontology account scope.
   * @param kind - Durable resource kind.
   * @param id - Durable resource identifier.
   */
  async claimOwned(kind: 'session' | 'workspace', id: string): Promise<void> {
    const scopeKey = await this.currentScopeKey()
    if (scopeKey === undefined) return
    await this.ctx.credentials.modifyRecord(this.ownerKey(kind, id), () => Promise.resolve({
      kind: 'grant', payload: { version: 1, scopeKey },
    }))
  }

  /**
   * Check whether a durable Session or Workspace belongs to an Ontology user scope.
   * @param kind - Durable resource kind.
   * @param id - Durable resource identifier.
   * @param expectedScopeKey - Optional opening scope retained by a live feed.
   * @param listedHeaders - Optional complete persisted inventory already read by the caller.
   * @returns Whether the resource or an unclaimed subagent's ancestor belongs to the selected scope.
   */
  async owns(
    kind: 'session' | 'workspace',
    id: string,
    expectedScopeKey?: string,
    listedHeaders?: ReadonlyMap<SessionId, SessionHeader>,
  ): Promise<boolean> {
    const scopeKey = expectedScopeKey ?? await this.currentScopeKey()
    if (scopeKey === undefined) return false
    const visited = new Set<string>()
    let current = id
    while (!visited.has(current)) {
      visited.add(current)
      const record = await this.ctx.credentials.readRecord(this.ownerKey(kind, current))
      if (record !== undefined) {
        return record.kind === 'grant'
          && typeof record.payload === 'object'
          && record.payload !== null
          && Reflect.get(record.payload, 'version') === 1
          && Reflect.get(record.payload, 'scopeKey') === scopeKey
      }
      if (kind !== 'session') return false
      // Delegated Sessions inherit their creator's owner, including children persisted before this browser request.
      const sessionId = current as SessionId
      const header = this.ctx.get('sessions')?.get(sessionId)?.header
        ?? (listedHeaders === undefined
          ? (await this.ctx.get('sessionPersistence')?.stat(sessionId))?.header
          : listedHeaders.get(sessionId))
      if (header?.origin !== 'subagent' || header.parentSession === undefined) return false
      current = header.parentSession
    }
    return false
  }

  /**
   * Filter one Workspace inventory against its verified opening scope.
   * @param ids - Session ids from the Workspace baseline.
   * @param scopeKey - authenticated account scope for the stream.
   * @param signal - lifetime of the stream generation.
   * @returns ids visible to that account.
   */
  async ownedSessionIds(ids: readonly SessionId[], scopeKey: string, signal: AbortSignal): Promise<Set<SessionId>> {
    const owned = new Set<SessionId>()
    if (ids.length === 0) return owned
    // Unclaimed legacy ids can require ancestor resolution. Read headers once for the whole baseline.
    const records: readonly { header: SessionHeader }[] = await this.ctx.get('sessionPersistence')?.list({ signal }) ?? []
    const headers = new Map(records.map(({ header }) => [header.id, header]))
    for (const id of ids) {
      signal.throwIfAborted()
      if (await this.owns('session', id, scopeKey, headers)) owned.add(id)
    }
    return owned
  }

  /**
   * Send one Runtime request with the current browser's stored login.
   * @param request - Fixed Runtime API path, method, and optional JSON body.
   * @param signal - Caller cancellation combined with the configured request timeout.
   * @returns Untrusted JSON for the owning consumer to validate at the wire boundary.
   */
  async requestAuthenticated(request: OntologyAuthenticatedRequest, signal: AbortSignal): Promise<unknown> {
    const structuredData = /^\/api\/runtime\/(?:projects\/[^/]+\/(?:manifest|objects|links|actions|rules)(?:\/|$)|action-invocations\/)/
      .test(request.path)
    const workflow = /^\/api\/runtime\/projects\/([^/]+)\/(?:workflows|workflow-requests)(?:\/|$)/u.exec(request.path)
    return this.withRuntimeToken(signal, (token, selected, operationSignal) => {
      if (workflow && selected !== undefined && workflow[1] !== encodeURIComponent(selected)) {
        throw new OntologyApiError(404, 'workflow_not_found', null, '工作流不属于当前项目。')
      }
      return this.client().requestAuthenticated(token, request, operationSignal)
    }, this.requestTimeoutMs, structuredData || workflow !== null)
  }

  /**
   * Search the current Ontology scope for document excerpts.
   * @param question - Search query derived from the current user turn.
   * @param signal - Caller cancellation.
   * @param options - Discover authorized fields or narrow the document set before ranking.
   * @returns Runtime JSON containing field definitions or permitted excerpts.
   */
  async searchKnowledge(question: string, signal: AbortSignal, options?: OntologyKnowledgeOptions): Promise<unknown> {
    return this.withRuntimeToken(signal, (token, projectId, operationSignal) =>
      this.client().requestAuthenticated(token, {
        method: 'POST', path: '/api/runtime/knowledge/retrieve',
        body: { question, ...(projectId === undefined ? {} : { projectId }),
          ...(options?.describe ? { describe: true } : {}),
          ...(options?.filters === undefined ? {} : { filters: options.filters }) },
      }, operationSignal), 28_000, true)
  }

  /**
   * Relay a fixed knowledge route for the authenticated browser.
   * @param request - Knowledge management, published question, or original-file request.
   * @param signal - Caller cancellation.
   * @param project - Project named by a scoped Skill management route.
   * @returns The upstream body for the proxy to stream.
   */
  async fetchKnowledge(request: Omit<OntologyAuthenticatedRequest, 'path'> & { path: `/api/runtime/knowledge/${string}` }, signal: AbortSignal, project?: string): Promise<Response> {
    const slow = request.path.endsWith('/ask') || request.path.startsWith('/api/runtime/knowledge/files/')
    return this.withRuntimeToken(signal, (token, selected, operationSignal) => {
      if (project !== undefined && selected !== undefined && selected !== project) {
        throw new OntologyApiError(404, 'knowledge_not_found', null, '项目不存在或无权访问。')
      }
      return this.client().fetchAuthenticated(token, request, operationSignal)
    }, slow ? 120_000 : undefined)
  }

  /**
   * Forward one public Skill request to the configured Runtime, which validates its own credential.
   * @param endpoint - An allowlisted delivery route selected by the HTTP plugin.
   * @param request - Incoming request carrying the external Bearer credential.
   * @returns Runtime response with its original status and body.
   */
  async fetchSkillDelivery(endpoint: 'embed' | 'embed/chat' | `skills/${string}/chat` | `skills/${string}/sessions` | `skills/${string}/sessions/${string}`, request: Request): Promise<Response> {
    const headers = new Headers()
    for (const name of ['authorization', 'content-type', 'x-request-id']) {
      const value = request.headers.get(name)
      if (value !== null) headers.set(name, value)
    }
    const url = new URL(`${this.baseUrl}/api/runtime/skill-delivery/v1/${endpoint}`)
    url.search = new URL(request.url).search
    return this.fetcher(url.href, {
      method: request.method, headers, redirect: 'error',
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(endpoint.endsWith('/chat') ? 120_000 : this.requestTimeoutMs)]),
      ...(request.method === 'POST' ? { body: await request.text() } : {}),
    })
  }

  /** Bind a server-admitted iframe operation to its own sessions and resource grants. */
  runEmbedVisit<T>(scope: string, sessions: ReadonlySet<SessionId>, operation: () => T): T {
    return this.resourceScope.run(scope, () => this.embedSessions.run(sessions, operation))
  }

  /**
   * Persist the owner authorization used by a Skill workspace under its stable scope.
   * @param scope - verified Skill workspace scope.
   * @param access - stable workspace key and the last allowed revision, or omission to read.
   * @returns last committed workspace key and revision, if the workspace has been opened.
   */
  async skillWorkspaceRevision(
    scope: string,
    access?: { workspace: string; revision: string },
  ): Promise<{ workspace: string; revision: string } | undefined> {
    const key = credentialKey('ontology-auth-controller', scope)
    const record = access === undefined ? await this.ctx.credentials.readRecord(key)
      : await this.ctx.credentials.modifyRecord(key, () => Promise.resolve({ kind: 'grant', payload: access }))
    const payload = record?.kind === 'grant' ? record.payload : undefined
    if (typeof payload !== 'object' || payload === null || !('workspace' in payload) || !('revision' in payload)
      || typeof payload.workspace !== 'string' || !/^skill-[0-9a-f]{64}$/u.test(payload.workspace) || typeof payload.revision !== 'string') return undefined
    return { workspace: payload.workspace, revision: payload.revision }
  }

  /** Load the release or its knowledge hits for the admitted website and optional verified key. */
  async fetchEmbedRole(id: string, origin: string, signal: AbortSignal,
    options?: OntologySkillCredential & { question?: string }): Promise<Response> {
    return options?.question === undefined
      ? this.fetchEmbeddedSkill(id, origin, 'native-role', signal, this.requestTimeoutMs, undefined, options)
      : this.fetchEmbeddedSkill(id, origin, 'native-search', signal, 30_000, { question: options.question }, options)
  }

  /**
   * Exchange an account login for a Skill session or renew the current Skill session.
   * @param id - Published Skill that owns the visit.
   * @param origin - Parent website origin for the handoff.
   * @param login - Project and entry mode, with the current session token for renewal.
   * @param credentials - Password credentials or handoff token for a new session. Omit for renewal.
   * @param signal - Lifetime of the login operation.
   * @returns The private Runtime response with the Skill session token and expiry.
   */
  async skillLogin(id: string, origin: string, login: NonNullable<OntologySkillCredential['login']>,
    credentials: OntologyLoginRequest | { token: string } | undefined, signal: AbortSignal): Promise<Response> {
    return this.fetchEmbeddedSkill(id, origin, 'native-login', signal, this.requestTimeoutMs, credentials ?? {}, { login })
  }

  /**
   * Read the original of a source verified in the visitor's Session.
   * @param id - Published Skill that produced the citation.
   * @param origin - Website admitted when the visitor opened the iframe.
   * @param release - Version and activation generation the visitor entered.
   * @param source - Source from the successful knowledge tool result.
   * @param signal - Lifetime of the preview request and the visit.
   * @param credential - Verified visit credential or SK Key identifier.
   */
  async fetchEmbedSource(id: string, origin: string, release: { version: number; generation: string },
    source: OntologyKnowledgeSource, signal: AbortSignal, credential?: OntologySkillCredential | string): Promise<Response> {
    const { fileId, knowledgeBaseId, documentId, chunkId, page } = source
    return this.fetchEmbeddedSkill(id, origin, 'native-source', signal, 120_000, {
      version: release.version, generation: release.generation, fileId, knowledgeBaseId, documentId,
      ...(page === undefined ? { chunkId } : {}),
    }, typeof credential === 'string' ? { keyId: credential } : credential)
  }

  /**
   * Read published Object data using the Skill's bound Project and currently verified identity.
   * @param scope - Project, release, and authorization revision captured at admission.
   * @param origin - Admitted site for a browser visit or empty for an API Key.
   * @param credential - Server-held visit or delivery credential.
   * @param request - Published read from the Ontology tool suite.
   * @param signal - Lifetime of the tool call.
   * @returns Authorized Runtime JSON validated by the tool.
   */
  async readSkillObjects(scope: OntologySkillReadScope, origin: string, credential: OntologySkillCredential,
    request: OntologyAuthenticatedRequest, signal: AbortSignal): Promise<unknown> {
    const prefix = `/api/runtime/projects/${encodeURIComponent(scope.projectId)}/`
    if (!request.path.startsWith(prefix)) {
      throw new HarnessError('Skill 只能查询所属项目。', 'ONTOLOGY_SKILL_PROJECT_MISMATCH')
    }
    const result = await this.fetchEmbeddedSkill(scope.skillId, origin, 'native-object', signal, this.requestTimeoutMs,
      { ...request, version: scope.version, authorizationVersion: scope.authorizationVersion }, credential)
    if (!result.ok) {
      const detail: unknown = await result.json().catch(() => undefined)
      const message: unknown = typeof detail === 'object' && detail !== null ? Reflect.get(detail, 'message') : undefined
      throw new HarnessError(typeof message === 'string' ? message : '无法读取此 Skill 的本体数据。', 'ONTOLOGY_SKILL_QUERY_FAILED')
    }
    return result.json()
  }

  private fetchEmbeddedSkill(id: string, origin: string, action: 'native-role' | 'native-search' | 'native-source' | 'native-object' | 'native-login',
    signal: AbortSignal, timeoutMs: number, body?: object, credential?: OntologySkillCredential): Promise<Response> {
    const token = process.env.FILE_ASSISTANT_SERVICE_TOKEN?.trim()
    if (!token) throw new Error('Skill service is not configured')
    return this.fetcher(this.baseUrl + '/api/runtime/skill-delivery/v1/skills/' + encodeURIComponent(id) + '/' + action, {
      method: body === undefined ? 'GET' : 'POST', redirect: 'error', cache: 'no-store',
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
      headers: { authorization: 'Bearer ' + token, 'x-ontology-embed-origin': origin, 'content-type': 'application/json',
        ...(credential?.key === undefined ? {} : { 'x-ontology-embed-key': credential.key }),
        ...(credential?.keyId === undefined ? {} : { 'x-ontology-embed-key-id': credential.keyId }),
        ...(credential?.apiKey === undefined ? {} : { 'x-ontology-skill-api-key': credential.apiKey }),
        ...(credential?.login === undefined ? {} : { 'x-ontology-login-project': credential.login.projectId }),
        ...(credential?.login?.sessionToken === undefined ? {} : { 'x-ontology-skill-session': credential.login.sessionToken }),
        ...(credential?.login?.standalone === true ? { 'x-ontology-login-standalone': 'true' } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  }

  private async withRuntimeToken<T>(
    signal: AbortSignal,
    send: (token: string, project: string | undefined, signal: AbortSignal) => Promise<T>,
    timeoutMs = this.requestTimeoutMs,
    structuredData = false,
  ): Promise<T> {
    const operationSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    const external = this.externalRequests.getStore()
    const sessionId = this.ctx.get('agents')?.currentInitiator()?.id
    if (external !== undefined) {
      try {
        if (structuredData && sessionId !== undefined) await this.rememberObjectHistory(sessionId, external.user)
        return await send(external.accessToken, external.projectId, operationSignal)
      } catch (error) {
        if (error instanceof OntologyApiError && isUnauthenticated(error)) throw authRequired('expired', error)
        throw error
      }
    }
    const sendForSession = async (auth: AuthPayload): Promise<T> => {
      if (sessionId !== undefined) {
        await this.assertSessionScope(sessionId, auth)
        if (structuredData) await this.rememberObjectHistory(sessionId, auth.user)
      }
      return send(auth.accessToken, auth.context?.projectId, operationSignal)
    }
    let state = await this.authentication(operationSignal)
    if (state.kind !== 'authenticated') throw authRequired(state.kind)
    try {
      return await sendForSession(state.auth)
    } catch (error) {
      if (!(error instanceof OntologyApiError && isUnauthenticated(error))) throw error
    }
    state = await this.authentication(operationSignal)
    if (state.kind !== 'authenticated') throw authRequired(state.kind)
    return sendForSession(state.auth)
  }

  private client(): OntologyClient {
    return new OntologyClient(this.baseUrl, this.fetcher)
  }

  private operationSignal(callerSignal: AbortSignal): AbortSignal {
    return AbortSignal.any([callerSignal, AbortSignal.timeout(this.requestTimeoutMs)])
  }

  /** Replace only the current browser's login and asynchronously revoke its previous Runtime Session. */
  private async replaceAuthentication(
    tokens: OntologyTokenPair,
    identity: OntologyRuntimeIdentity,
    client: OntologyClient,
    context?: OntologyProjectContext,
  ): Promise<{ auth: AuthPayload; previous: AuthPayload | undefined }> {
    const auth: AuthPayload = {
      version: 1, baseUrl: this.baseUrl, ...tokens, user: identity,
      ...(context === undefined ? {} : { context }),
    }
    let replaced: AuthPayload | undefined
    await this.ctx.credentials.modifyRecord(this.authKey(), (current) => {
      replaced = current === undefined ? undefined : parseAuthRecord(current, this.baseUrl)
      return Promise.resolve(authRecord(auth))
    })
    if (replaced !== undefined && replaced.accessToken !== auth.accessToken) {
      // A replacement owns cleanup of the previous Runtime Session without making the new login depend on that cleanup.
      void client.logout(replaced.accessToken, AbortSignal.timeout(this.requestTimeoutMs)).catch((error: unknown) => {
        this.ctx.logger.warn('ontology-auth-controller: replaced Runtime Session logout failed')
        this.ctx.logger.warn(error)
      })
    }
    return { auth, previous: replaced }
  }

  /** Resolve a stored login, rotating tokens once after Access Token expiry. */
  private async authentication(callerSignal: AbortSignal): Promise<AuthenticationState> {
    if (this.embedSessions.getStore() !== undefined) return { kind: 'missing' }
    const record = await this.ctx.credentials.readRecord(this.authKey())
    if (record === undefined) return { kind: 'missing' }
    const auth = parseAuthRecord(record, this.baseUrl)
    const signal = this.operationSignal(callerSignal)
    try {
      const identity = await this.client().current(auth.accessToken, signal)
      return { kind: 'authenticated', auth: await this.commitIdentity(auth, identity) }
    } catch (error) {
      if (!(error instanceof OntologyApiError && isUnauthenticated(error))) {
        throw this.remoteError('validate', error)
      }
    }
    try {
      const refreshed = await this.refresh(auth, signal)
      const identity = await this.client().current(refreshed.accessToken, signal)
      return { kind: 'authenticated', auth: await this.commitIdentity(refreshed, identity) }
    } catch (error) {
      if (error instanceof OntologyApiError
        && (isUnauthenticated(error) || error.code === 'runtime_refresh_rejected')) {
        await this.ctx.credentials.deleteRecord(this.authKey())
        return { kind: 'expired' }
      }
      throw this.remoteError('validate', error)
    }
  }

  /** Rotate a still-current stored refresh token under the credential provider's record lock. */
  private async refresh(stale: AuthPayload, signal: AbortSignal): Promise<AuthPayload> {
    const record = await this.ctx.credentials.modifyRecord(this.authKey(), async (current) => {
      if (current === undefined) return undefined
      const latest = parseAuthRecord(current, this.baseUrl)
      if (!sameRuntimeSession(latest, stale)) return undefined
      const tokens = await this.client().refresh(latest.refreshToken, signal)
      if (tokens.user.userId !== latest.user.userId) {
        throw new Error('Ontology refresh returned a different user')
      }
      return authRecord({
        version: 1, baseUrl: this.baseUrl, ...tokens,
        ...(latest.context === undefined ? {} : { context: latest.context }),
      })
    })
    if (record === undefined) throw new OntologyApiError(401, 'runtime_refresh_rejected', null, 'Ontology login has expired')
    return parseAuthRecord(record, this.baseUrl)
  }

  /** Update changed identity fields only while the validated Runtime Session is still current. */
  private async commitIdentity(auth: AuthPayload, identity: OntologyRuntimeIdentity): Promise<AuthPayload> {
    if (identity.userId !== auth.user.userId) throw new Error('Ontology current-user response changed Runtime Session user')
    const record = await this.ctx.credentials.modifyRecord(this.authKey(), (current) => {
      if (current === undefined) return Promise.resolve(undefined)
      const latest = parseAuthRecord(current, this.baseUrl)
      if (!sameRuntimeSession(latest, auth)) return Promise.resolve(undefined)
      if (sameIdentity(latest.user, identity)) return Promise.resolve(undefined)
      return Promise.resolve(authRecord({ ...latest, user: identity }))
    })
    if (record === undefined) throw new Error('Ontology login changed during validation')
    const committed = parseAuthRecord(record, this.baseUrl)
    if (!sameRuntimeSession(committed, auth)) throw new Error('Ontology login changed during validation')
    return committed
  }

  /** Select the current browser's exact deployment-scoped credential record. */
  private authKey(): ReturnType<typeof credentialKey> {
    const browserSession = this.ctx.get('browserSession') as BrowserSessionIdentity | undefined
    if (browserSession === undefined) throw new Error('Ontology authentication requires the browser-session service')
    let browserId: string
    try {
      browserId = browserSession.currentIdRequired()
    } catch (error) {
      throw new Error('Ontology authentication requires a browser request', { cause: error })
    }
    const digest = createHash('sha256').update(this.baseUrl).update(browserId).digest('hex')
    return credentialKey('ontology-auth-controller', `login-${digest}`)
  }

  /** Select one stable credential key for a durable resource owner record. */
  private ownerKey(kind: 'session' | 'workspace', id: string): ReturnType<typeof credentialKey> {
    const suffix = createHash('sha256').update(id).digest('hex')
    return credentialKey('ontology-auth-controller', `owner-${kind}-${suffix}`)
  }

  private remoteError(operation: 'login' | 'import' | 'validate' | 'logout', error: unknown): RemoteError {
    const code = error instanceof OntologyApiError ? error.code : null
    const status = error instanceof OntologyApiError ? error.status : null
    const message = error instanceof Error ? error.message : String(error)
    if (operation === 'login') return new RemoteError('ontology/auth-failed', message, { code, status })
    if (operation === 'import') return new RemoteError('ontology/session-import-failed', message, { code, status })
    if (operation === 'logout') return new RemoteError('ontology/logout-failed', message, { code, status })
    return new RemoteError('ontology/validation-failed', message, { code, status })
  }
}

/** An unreadable or old version can never authorize reusing historical object values. */
function ownsObjectHistory(record: CredentialRecord, user: OntologyRuntimeIdentity): record is GrantRecord & { payload: object } {
  return record.kind === 'grant' && typeof record.payload === 'object' && record.payload !== null
    && Reflect.get(record.payload, 'userId') === user.userId
}

function sameObjectHistoryVersion(record: CredentialRecord, user: OntologyRuntimeIdentity): boolean {
  return ownsObjectHistory(record, user) && Reflect.get(record.payload, 'authorizationVersion') === user.authorizationVersion
}

function requireObjectHistoryVersion(record: CredentialRecord | undefined, user: OntologyRuntimeIdentity): void {
  if (record === undefined || !sameObjectHistoryVersion(record, user)) throw objectHistoryChanged()
}

function objectHistoryRecord(user: OntologyRuntimeIdentity): GrantRecord {
  return { kind: 'grant', payload: { userId: user.userId, authorizationVersion: user.authorizationVersion } }
}

function objectHistoryChanged(): RemoteError {
  return new RemoteError('ontology/authorization-changed', '数据权限已更新，请在当前会话重新发送。', { resolution: 'retry' })
}

function isUnauthenticated(error: OntologyApiError): boolean {
  return error.status === 401 && error.code === 'runtime_unauthenticated'
}

function authRequired(reason: 'missing' | 'expired', cause?: unknown): RemoteError {
  return new RemoteError(
    'ontology/auth-required',
    reason === 'expired' ? 'Ontology login has expired' : 'Ontology login is required',
    { reason },
    cause === undefined ? undefined : { cause },
  )
}

/** Validate the visible Project list before using it for external request authorization. */
function readProjectIds(value: unknown): readonly string[] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Ontology Project list is invalid')
  }
  const projects: unknown = Reflect.get(value, 'projects')
  if (!Array.isArray(projects)) throw new Error('Ontology Project list is invalid')
  return projects.map((project) => {
    if (typeof project !== 'object' || project === null || Array.isArray(project)) {
      throw new Error('Ontology Project list is invalid')
    }
    const id: unknown = Reflect.get(project, 'id')
    if (typeof id !== 'string' || id.length === 0) throw new Error('Ontology Project list is invalid')
    return id
  })
}

/** Reject empty or malformed Runtime Session fields before they enter the credential store. */
function validateSessionTransfer(request: OntologyRuntimeSessionTransfer): void {
  const user = request.user
  if (request.accessToken.length === 0
    || request.refreshToken.length === 0
    || !isTimestamp(request.accessTokenExpiresAt)
    || !isTimestamp(request.refreshTokenExpiresAt)
    || user.userId.length === 0
    || user.username.length === 0
    || user.displayName.length === 0
    || user.authorizationVersion.length === 0) {
    throw new RemoteError('gateway/bad-request', 'transferred Ontology Runtime Session is invalid', {})
  }
  if (request.context !== undefined) parseModelingContext(request.context)
}

/** Validate the owner-defined durable grant before using either token. */
function parseAuthRecord(record: CredentialRecord, expectedBaseUrl: string): AuthPayload {
  if (record.kind !== 'grant' || typeof record.payload !== 'object' || record.payload === null) {
    throw new Error('stored Ontology authentication record is invalid')
  }
  const payload = record.payload
  const version: unknown = Reflect.get(payload, 'version')
  const baseUrl: unknown = Reflect.get(payload, 'baseUrl')
  const accessToken: unknown = Reflect.get(payload, 'accessToken')
  const accessTokenExpiresAt: unknown = Reflect.get(payload, 'accessTokenExpiresAt')
  const refreshToken: unknown = Reflect.get(payload, 'refreshToken')
  const refreshTokenExpiresAt: unknown = Reflect.get(payload, 'refreshTokenExpiresAt')
  const user = parseIdentity(Reflect.get(payload, 'user'))
  const contextValue: unknown = Reflect.get(payload, 'context')
  const context = contextValue === undefined ? undefined : parseModelingContext(contextValue)
  if (version !== 1
    || baseUrl !== expectedBaseUrl
    || typeof accessToken !== 'string' || accessToken.length === 0
    || typeof refreshToken !== 'string' || refreshToken.length === 0
    || !isTimestamp(accessTokenExpiresAt)
    || !isTimestamp(refreshTokenExpiresAt)) {
    throw new Error('stored Ontology authentication record is invalid')
  }
  return {
    version,
    baseUrl,
    accessToken,
    accessTokenExpiresAt,
    refreshToken,
    refreshTokenExpiresAt,
    user,
    ...(context === undefined ? {} : { context }),
  }
}

/** Validate the durable or wire Project selection before it controls ownership and model context. */
function parseModelingContext(value: unknown): OntologyProjectContext {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Ontology modeling context is invalid')
  }
  const projectId: unknown = Reflect.get(value, 'projectId')
  const projectName: unknown = Reflect.get(value, 'projectName')
  const mode: unknown = Reflect.get(value, 'mode')
  if (typeof projectId !== 'string' || projectId.trim() === ''
    || typeof projectName !== 'string' || projectName.trim() === '' || (mode !== 'modeling' && mode !== 'runtime')) {
    throw new Error('Ontology modeling context is invalid')
  }
  return { projectId, projectName, mode }
}

function parseIdentity(value: unknown): OntologyRuntimeIdentity {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('stored Ontology authentication record is invalid')
  }
  const userId: unknown = Reflect.get(value, 'userId')
  const username: unknown = Reflect.get(value, 'username')
  const displayName: unknown = Reflect.get(value, 'displayName')
  const accountType: unknown = Reflect.get(value, 'accountType')
  const authorizationVersion: unknown = Reflect.get(value, 'authorizationVersion')
  if (typeof userId !== 'string' || userId.length === 0
    || typeof username !== 'string' || username.length === 0
    || typeof displayName !== 'string' || displayName.length === 0
    || (accountType !== 'admin' && accountType !== 'member')
    || typeof authorizationVersion !== 'string' || authorizationVersion.length === 0) {
    throw new Error('stored Ontology authentication record is invalid')
  }
  return { userId, username, displayName, accountType, authorizationVersion }
}

function isTimestamp(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && Number.isFinite(Date.parse(value))
}

function authRecord(payload: AuthPayload): GrantRecord {
  return { kind: 'grant', payload }
}

function authenticatedStatus(auth: AuthPayload): Extract<OntologyAuthStatus, { readonly authenticated: true }> {
  return {
    authenticated: true, baseUrl: auth.baseUrl, user: auth.user,
    ...(auth.context === undefined ? {} : { context: auth.context }),
  }
}

function sameRuntimeSession(left: AuthPayload, right: AuthPayload): boolean {
  return left.baseUrl === right.baseUrl
    && left.accessToken === right.accessToken
    && left.refreshToken === right.refreshToken
    && left.user.userId === right.user.userId
}

function sameIdentity(left: OntologyRuntimeIdentity, right: OntologyRuntimeIdentity): boolean {
  return left.userId === right.userId
    && left.username === right.username
    && left.displayName === right.displayName
    && left.accountType === right.accountType
    && left.authorizationVersion === right.authorizationVersion
}

export default OntologyAuthController
