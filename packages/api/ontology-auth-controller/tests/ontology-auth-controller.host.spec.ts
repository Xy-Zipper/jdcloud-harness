import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSystemMessage, createUserMessage, type ImageBlock, type UserMessage } from '@deepseek-ai/dsh-llm'
import { Session, type SessionId } from '@deepseek-ai/dsh-session'
import { BrowserSessionService } from '../../../client/connection/src/browser-session.ts'
import { credentialKey } from '../../../credentials/credentials/src/index.ts'
import { MemoryCredentials } from '../../../credentials/credentials/tests/memory.ts'
import OntologyAuthController, {
  normalizeOntologyBaseUrl,
  type OntologyProjectContext,
  type OntologyRuntimeIdentity,
} from '../src/index.ts'

const contexts: Context[] = []
const temporaryRoots: string[] = []

afterEach(async () => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  await Promise.all(temporaryRoots.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

interface RuntimeSession {
  accessToken: string
  refreshToken: string
  user: OntologyRuntimeIdentity
  active: boolean
  accessValid: boolean
}

/** Build a deterministic in-memory implementation of the four Runtime identity endpoints. */
function runtimeServer() {
  let sequence = 0
  let authorizationVersion = '1'
  const sessions = new Map<string, RuntimeSession>()
  const users = new Map<string, OntologyRuntimeIdentity>()

  const identity = (username: string): OntologyRuntimeIdentity => {
    const current = users.get(username)
    if (current !== undefined) return current
    const created = {
      userId: `user-${username}`,
      username,
      displayName: username === 'alice' ? 'Alice' : 'Bob',
      accountType: username === 'alice' ? 'admin' as const : 'member' as const,
      authorizationVersion: '1',
    }
    users.set(username, created)
    return created
  }

  const issue = (user: OntologyRuntimeIdentity): RuntimeSession => {
    sequence += 1
    const session = {
      accessToken: `access-${user.username}-${String(sequence)}`,
      refreshToken: `refresh-${user.username}-${String(sequence)}`,
      user,
      active: true,
      accessValid: true,
    }
    sessions.set(session.accessToken, session)
    return session
  }

  const tokenBody = (session: RuntimeSession) => ({
    accessToken: session.accessToken,
    accessTokenExpiresAt: '2026-10-09T10:15:00Z',
    refreshToken: session.refreshToken,
    refreshTokenExpiresAt: '2026-11-08T10:00:00Z',
    user: session.user,
  })

  const error = (status: number, code: string, message: string): Response => Response.json({
    code,
    message,
    requestId: `request-${String(sequence)}`,
  }, { status })

  const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
    if (url.pathname.endsWith('/api/runtime/auth/login')) {
      if (typeof init?.body !== 'string') throw new Error('login request did not contain a JSON body')
      const body = JSON.parse(init.body) as { username: string; password: string }
      if (body.password !== 'password123') return error(401, 'runtime_invalid_credentials', '账号或密码错误')
      return Response.json(tokenBody(issue(identity(body.username))))
    }
    if (url.pathname.endsWith('/api/runtime/auth/refresh')) {
      if (typeof init?.body !== 'string') throw new Error('refresh request did not contain a JSON body')
      const body = JSON.parse(init.body) as { refreshToken: string }
      const previous = [...sessions.values()].find(session => session.refreshToken === body.refreshToken && session.active)
      if (previous === undefined) return error(401, 'runtime_refresh_rejected', '刷新凭证已失效')
      previous.active = false
      return Response.json(tokenBody(issue(previous.user)))
    }
    const authorization = new Headers(init?.headers).get('authorization')
    const token = authorization?.startsWith('Bearer ') === true ? authorization.slice('Bearer '.length) : ''
    const session = sessions.get(token)
    if (session === undefined || !session.active || !session.accessValid) {
      return error(401, 'runtime_unauthenticated', '登录状态已失效')
    }
    if (url.pathname.endsWith('/api/runtime/auth/current')) return Response.json({ ...session.user, authorizationVersion })
    if (url.pathname.endsWith('/api/runtime/auth/logout')) {
      session.active = false
      return new Response(null, { status: 204 })
    }
    if (url.pathname.endsWith('/api/runtime/knowledge/retrieve')) {
      if (typeof init?.body !== 'string') throw new Error('missing knowledge request')
      return Response.json(JSON.parse(init.body))
    }
    if (url.pathname.endsWith('/api/runtime/projects')) {
      return Response.json({ projects: [{ id: 'project-sales', name: 'Sales' }] })
    }
    if (url.pathname.endsWith('/projects/project-sales/objects/order/query')) {
      return Response.json({ records: [], total: 0 })
    }
    if (url.pathname === '/api/runtime/projects/project-unpublished/draft'
      || url.pathname === '/api/runtime/projects/project-sales/draft') {
      return Response.json({ project: { id: url.pathname.split('/')[4] }, draft: {} })
    }
    return error(404, 'runtime_not_found', '不存在')
  })

  return {
    fetcher,
    setAuthorizationVersion(version: string) {
      authorizationVersion = version
    },
    transferFor(username: string) {
      return tokenBody(issue(identity(username)))
    },
    expireAccessToken(token: string) {
      const session = sessions.get(token)
      if (session !== undefined) session.accessValid = false
    },
    sessionFor(username: string) {
      return [...sessions.values()].find(session => session.user.username === username && session.active)
    },
  }
}

/** Mount persistent credentials, the real browser-session service, and the controller. */
async function boot(fetcher: typeof fetch, userWorkspaceDirectory?: string, scopeBaseUrl?: string) {
  vi.stubGlobal('fetch', fetcher)
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(MemoryCredentials)
  let browserSession: BrowserSessionService | undefined
  const sessionFiber = ctx.plugin({
    inject: ['credentials'],
    apply: async (sessionCtx: Context) => {
      browserSession = await BrowserSessionService.create(sessionCtx, sessionCtx.credentials)
    },
  })
  await sessionFiber.await()
  const authFiber = ctx.plugin(OntologyAuthController, {
    ontologyBaseUrl: 'https://ontology.example.com',
    ...(scopeBaseUrl === undefined ? {} : { ontologyScopeBaseUrl: scopeBaseUrl }),
    requestTimeoutMs: 1_000,
    ...(userWorkspaceDirectory === undefined ? {} : { userWorkspaceDirectory }),
  })
  await authFiber.await()
  if (browserSession === undefined) throw new Error('browser session service was not created')
  return { ctx, browserSession, authFiber }
}

function browserCookie(browserSession: BrowserSessionService, authority = 'harness.example'): string {
  const response: {
    headers: Record<string, string>
    writeHead: (_status: number, headers?: Readonly<Record<string, string>>) => void
    end: () => void
  } = {
    headers: {},
    writeHead: (_status, headers) => { if (headers !== undefined) Object.assign(response.headers, headers) },
    end: () => undefined,
  }
  browserSession.authorizeIndex({ headers: { host: authority }, method: 'GET', url: '/' }, response)
  const cookie = response.headers['set-cookie']?.split(';', 1)[0]
  if (cookie === undefined) throw new Error('browser session cookie was not created')
  return cookie
}

function browserRequest(cookie: string, authority = 'harness.example') {
  return { headers: { host: authority, cookie } }
}

describe('Ontology Runtime HTTP client', () => {
  it('requires HTTPS unless loopback HTTP is explicitly enabled', () => {
    expect(normalizeOntologyBaseUrl('https://ontology.example.com/', false)).toBe('https://ontology.example.com')
    expect(() => normalizeOntologyBaseUrl('http://ontology.example.com', true)).toThrow('must use HTTPS')
    expect(() => normalizeOntologyBaseUrl('http://127.0.0.1:8080', false)).toThrow('must use HTTPS')
    expect(normalizeOntologyBaseUrl('http://127.0.0.1:8080/', true)).toBe('http://127.0.0.1:8080')
  })
})

describe('Ontology authentication controller', () => {
  it('keeps ownership under the previous address while calling the configured Runtime', async () => {
    const server = runtimeServer()
    const previous = 'https://previous.example.com'
    const { ctx, browserSession } = await boot(server.fetcher, undefined, previous)
    const controller = ctx.ontologyAuthController
    const request = browserRequest(browserCookie(browserSession))
    const context = { projectId: 'project-sales', projectName: 'Sales', mode: 'runtime' as const }
    await browserSession.run(request, () => controller.importSession({ ...server.transferFor('alice'), context }, AbortSignal.timeout(1_000)))
    await expect(browserSession.run(request, () => controller.currentScopeKey())).resolves.toBe(createHash('sha256')
      .update(previous).update('\0').update(context.projectId).update('\0runtime\0').update('user-alice').digest('hex'))
    expect(server.fetcher.mock.calls.every(([input]) => String(input).startsWith('https://ontology.example.com/'))).toBe(true)
  })

  it('uses a Go Runtime Access Token only for the request-local Project and user scope', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-ontology-external-'))
    temporaryRoots.push(root)
    const server = runtimeServer()
    const transfer = server.transferFor('alice')
    const { ctx } = await boot(server.fetcher, join(root, 'users'))
    const admitted = vi.fn(() => Promise.resolve())

    const result = await ctx.ontologyAuthController.runExternalRequest(
      transfer.accessToken,
      'project-sales',
      undefined,
      AbortSignal.timeout(1_000),
      async () => {
        await ctx.waterfall('api-session/prompt-admission', {
          sessionId: 'external-session' as never,
          signal: AbortSignal.timeout(1_000),
        }, admitted)
        return {
          scopeKey: await ctx.ontologyAuthController.currentScopeKey(),
          access: await ctx.ontologyAuthController.currentSkillAccess(),
          projects: await ctx.ontologyAuthController.requestAuthenticated({
            method: 'GET', path: '/api/runtime/projects',
          }, AbortSignal.timeout(1_000)),
        }
      },
    )

    const scopeKey = createHash('sha256')
      .update('https://ontology.example.com').update('\0')
      .update('project-sales').update('\0')
      .update('user-alice').digest('hex')
    expect(result).toMatchObject({
      scopeKey,
      access: { userId: 'user-alice', administrator: true, workspaceRoot: join(root, 'users', scopeKey) },
      projects: { projects: [{ id: 'project-sales', name: 'Sales' }] },
    })
    expect(admitted).toHaveBeenCalledOnce()
    await expect(ctx.ontologyAuthController.currentScopeKey()).rejects.toThrow('requires a browser request')
  })

  it('keeps external Project identity for stream work and rejects an inaccessible Project', async () => {
    const server = runtimeServer()
    const transfer = server.transferFor('bob')
    const { ctx } = await boot(server.fetcher)
    const encoder = new TextEncoder()

    const response = await ctx.ontologyAuthController.runExternalRequest(
      transfer.accessToken,
      'project-sales',
      undefined,
      AbortSignal.timeout(1_000),
      () => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          setTimeout(() => {
            void ctx.ontologyAuthController.currentScopeKey().then((scopeKey) => {
              controller.enqueue(encoder.encode(scopeKey ?? 'missing'))
              controller.close()
            })
          }, 0)
        },
      })),
    )

    expect(await response.text()).not.toBe('missing')
    await expect(ctx.ontologyAuthController.runExternalRequest(
      transfer.accessToken,
      'project-private',
      undefined,
      AbortSignal.timeout(1_000),
      () => Promise.resolve('unreachable'),
    )).rejects.toMatchObject({
      code: 'ontology/external-project-forbidden',
      details: { projectId: 'project-private' },
    })
  })

  it('imports one transferred Runtime Session into only the current browser and keeps refresh working', async () => {
    const server = runtimeServer()
    const { ctx, browserSession } = await boot(server.fetcher)
    const importedRequest = browserRequest(browserCookie(browserSession))
    const otherRequest = browserRequest(browserCookie(browserSession))
    const transfer = server.transferFor('alice')

    await expect(browserSession.run(importedRequest, () => ctx.ontologyAuthController.importSession(
      transfer, AbortSignal.timeout(1_000),
    ))).resolves.toMatchObject({ authenticated: true, user: { userId: 'user-alice' }, preserveSelection: false })
    await expect(browserSession.run(otherRequest, () => ctx.ontologyAuthController.status()))
      .resolves.toEqual({ authenticated: false, baseUrl: 'https://ontology.example.com' })

    server.expireAccessToken(transfer.accessToken)
    await expect(browserSession.run(importedRequest, () => ctx.ontologyAuthController.status()))
      .resolves.toMatchObject({ authenticated: true, user: { userId: 'user-alice' } })
    expect(server.sessionFor('alice')?.accessToken).not.toBe(transfer.accessToken)
  })

  it('rejects a transferred identity that does not own the supplied Runtime Session', async () => {
    const server = runtimeServer()
    const { ctx, browserSession } = await boot(server.fetcher)
    const request = browserRequest(browserCookie(browserSession))
    const transfer = server.transferFor('alice')

    await expect(browserSession.run(request, () => ctx.ontologyAuthController.importSession({
      ...transfer,
      user: { ...transfer.user, userId: 'user-bob' },
    }, AbortSignal.timeout(1_000)))).rejects.toMatchObject({ code: 'ontology/session-import-failed' })
    await expect(browserSession.run(request, () => ctx.ontologyAuthController.status()))
      .resolves.toEqual({ authenticated: false, baseUrl: 'https://ontology.example.com' })
  })

  it('preserves the selected conversation only when the browser imports the same account and Project', async () => {
    const server = runtimeServer()
    const { ctx, browserSession } = await boot(server.fetcher)
    const request = browserRequest(browserCookie(browserSession))
    const context = { projectId: 'project-sales', projectName: 'Sales', mode: 'runtime' as const }
    const importFor = (username: 'alice' | 'bob', project: OntologyProjectContext) =>
      browserSession.run(request, () => ctx.ontologyAuthController.importSession({
        ...server.transferFor(username), context: project,
      }, AbortSignal.timeout(1_000)))
    await expect(importFor('alice', context)).resolves.toMatchObject({ preserveSelection: false })
    await expect(importFor('alice', { ...context, projectName: 'Renamed' })).resolves.toMatchObject({ preserveSelection: true })
    await expect(importFor('alice', { ...context, projectId: 'project-unpublished' })).resolves.toMatchObject({ preserveSelection: false })
    await expect(importFor('alice', context)).resolves.toMatchObject({ preserveSelection: false })
    await expect(importFor('alice', { ...context, mode: 'modeling' })).resolves.toMatchObject({ preserveSelection: false })
    await expect(importFor('alice', context)).resolves.toMatchObject({ preserveSelection: false })
    await expect(importFor('bob', context)).resolves.toMatchObject({ preserveSelection: false })
  })

  it('imports an authorized runtime Project for a member and retains their unbound history separately', async () => {
    const server = runtimeServer()
    const { ctx, browserSession } = await boot(server.fetcher)
    const request = browserRequest(browserCookie(browserSession))
    await browserSession.run(request, () => ctx.ontologyAuthController.login(
      { username: 'bob', password: 'password123' }, AbortSignal.timeout(1_000),
    ))
    const owner = await browserSession.run(request, () => ctx.ontologyAuthController.currentScopeKey())
    await browserSession.run(request, () => ctx.ontologyAuthController.claimOwned('session', 'unbound-chat'))
    const transfer = server.transferFor('bob')
    const context = { projectId: 'project-sales', projectName: 'Sales', mode: 'runtime' as const }
    await expect(browserSession.run(request, () => ctx.ontologyAuthController.importSession({
      ...transfer, context,
    }, AbortSignal.timeout(1_000)))).resolves.toMatchObject({ authenticated: true, context })
    expect(server.fetcher.mock.calls.some(([url]) =>
      (typeof url === 'string' ? url : url instanceof URL ? url.href : url.url).endsWith('/draft'))).toBe(false)
    const projectOwner = await browserSession.run(request, () => ctx.ontologyAuthController.currentScopeKey())
    expect(projectOwner).not.toBe(owner)
    await expect(browserSession.run(request, () => ctx.ontologyAuthController.owns('session', 'unbound-chat'))).resolves.toBe(false)
    expect(await browserSession.run(request, () => ctx.ontologyAuthController.currentModelingContext())).toBeUndefined()
    await expect(browserSession.run(request, () => ctx.ontologyAuthController.requestAuthenticated({
      method: 'GET', path: '/api/runtime/projects/other/workflows',
    }, AbortSignal.timeout(1_000)))).rejects.toMatchObject({ code: 'workflow_not_found', status: 404 })
    server.expireAccessToken(transfer.accessToken)
    await expect(browserSession.run(request, () => ctx.ontologyAuthController.status())).resolves.toMatchObject({ context })
    await expect(browserSession.run(request, () => ctx.ontologyAuthController.importSession({
      ...server.transferFor('bob'), context: { ...context, projectId: 'private-project' },
    }, AbortSignal.timeout(1_000)))).rejects.toMatchObject({ code: 'ontology/session-import-failed' })
    await expect(browserSession.run(request, () => ctx.ontologyAuthController.status())).resolves.toMatchObject({ context })
    expect(await browserSession.run(request, () => ctx.ontologyAuthController.currentScopeKey())).toBe(projectOwner)
    await browserSession.run(request, () => ctx.ontologyAuthController.login(
      { username: 'bob', password: 'password123' }, AbortSignal.timeout(1_000),
    ))
    await expect(browserSession.run(request, () => ctx.ontologyAuthController.owns('session', 'unbound-chat'))).resolves.toBe(true)
  })

  it('queues the selected runtime Project on prompts in each Project conversation', async () => {
    const server = runtimeServer()
    const { ctx, browserSession } = await boot(server.fetcher)
    const request = browserRequest(browserCookie(browserSession))
    const inject = vi.fn((_message: UserMessage) => {})
    const agent = { inject }
    let initiator: { id: string } | undefined
    ctx.provide('agents', { get: () => agent, currentInitiator: () => initiator } as never)
    for (const context of [
      { projectId: 'project-sales', projectName: 'Sales', mode: 'runtime' as const },
      { projectId: 'project-unpublished', projectName: '阳光食堂', mode: 'runtime' as const },
    ]) {
      await browserSession.run(request, () => ctx.ontologyAuthController.importSession({
        ...server.transferFor('alice'), context,
      }, AbortSignal.timeout(1_000)))
      const sessionId = `chat-${context.projectId}` as never
      await browserSession.run(request, () => ctx.ontologyAuthController.claimOwned('session', sessionId))
      await browserSession.run(request, () => ctx.waterfall('api-session/prompt-admission', {
        sessionId, signal: AbortSignal.timeout(1_000),
      }, () => Promise.resolve()))
    }
    const oldSessionId = 'chat-project-sales' as never
    const unavailable = { code: 'session/not-found' }
    await expect(browserSession.run(request, () => ctx.waterfall('api-session/prompt-admission', {
      sessionId: oldSessionId, signal: AbortSignal.timeout(1_000),
    }, () => Promise.resolve()))).rejects.toMatchObject(unavailable)
    initiator = { id: oldSessionId }
    await expect(browserSession.run(request, () => ctx.ontologyAuthController.requestAuthenticated({
      method: 'GET', path: '/api/runtime/projects',
    }, AbortSignal.timeout(1_000)))).rejects.toMatchObject(unavailable)
    initiator = { id: 'chat-project-unpublished' }
    await expect(browserSession.run(request, () => ctx.ontologyAuthController.requestAuthenticated({
      method: 'GET', path: '/api/runtime/projects',
    }, AbortSignal.timeout(1_000)))).resolves.toHaveProperty('projects')
    expect(inject).toHaveBeenCalledTimes(2)
    const messages = inject.mock.calls.map(([message]) => ({ source: message.source, content: message.content }))
    expect(messages).toMatchSnapshot()
  })

  it('binds both knowledge calls to the selected project', async () => {
    const server = runtimeServer()
    const { ctx, browserSession } = await boot(server.fetcher)
    const request = browserRequest(browserCookie(browserSession))
    const context = { projectId: 'project-sales', projectName: 'Sales', mode: 'runtime' as const }
    await browserSession.run(request, () => ctx.ontologyAuthController.importSession({
      ...server.transferFor('bob'), context,
    }, AbortSignal.timeout(1_000)))
    const filters = [{ field: 'metadata.area', operator: 'eq', value: '湖南省' }]
    for (const options of [{ describe: true }, { filters }]) {
      await expect(browserSession.run(request, () =>
        ctx.ontologyAuthController.searchKnowledge('A政策', AbortSignal.timeout(1_000), options)))
        .resolves.toEqual({ projectId: context.projectId, question: 'A政策', ...options })
    }
  })

  it.each(['object', 'knowledge'])('refreshes model context after %s permissions change', async (kind) => {
    const server = runtimeServer()
    const { ctx, browserSession } = await boot(server.fetcher)
    const request = browserRequest(browserCookie(browserSession))
    const controller = ctx.ontologyAuthController
    const sessionId = 'chat-data' as SessionId
    const session = Session.create(sessionId)
    const targetQuestion = '查询户主甲的记录'
    const attachment: ImageBlock['attachment'] = {
      attachmentId: `sha256:${'a'.repeat(64)}` as ImageBlock['attachment']['attachmentId'],
      name: 'prior-image.png', mediaType: 'image/png', bytes: 1, width: 1, height: 1,
    }
    session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('System instructions') }, { surfaceOp: 'append' })
    session.append('user/message', createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: targetQuestion }, { type: 'image', attachment }],
    }), { surfaceOp: 'append' })
    session.append('user/message', createUserMessage({
      source: { kind: 'ontology-project', form: 'notice', summary: 'Prior authorized business data' },
      content: [{ type: 'text', text: 'Prior authorized business data' }],
    }), { surfaceOp: 'append' })
    const maintenance = async (job: (signal: AbortSignal) => Promise<void>) => job(AbortSignal.timeout(1000))
    const agent = { id: sessionId, session, cancel: vi.fn(), runMaintenance: maintenance, whenIdle: () => Promise.resolve() }
    ctx.provide('agents', { currentInitiator: () => agent, get: () => agent } as never)
    ctx.provide('sessions', { get: () => session, flush: () => Promise.resolve(true) } as never)
    await browserSession.run(request, () => controller.login({ username: 'bob', password: 'password123' }, AbortSignal.timeout(1_000)))
    await browserSession.run(request, () => controller.claimOwned('session', sessionId))
    await browserSession.run(request, () => kind === 'knowledge'
      ? controller.searchKnowledge('资料', AbortSignal.timeout(1_000))
      : controller.requestAuthenticated({
        method: 'POST', path: '/api/runtime/projects/project-sales/objects/order/query', body: { page: 1, pageSize: 1 },
      }, AbortSignal.timeout(1_000)))
    const admit = (id: SessionId) => browserSession.run(request, () => ctx.waterfall('api-session/prompt-admission', {
      sessionId: id, signal: AbortSignal.timeout(1_000),
    }, () => Promise.resolve()))
    await expect(admit(sessionId)).resolves.toBeUndefined()
    server.setAuthorizationVersion('2')
    await expect(admit(sessionId)).resolves.toBeUndefined()
    expect(JSON.stringify(session.deriveMessages())).toContain(targetQuestion)
    expect(JSON.stringify(session.deriveMessages())).not.toContain(attachment.name)
    expect(JSON.stringify(session.deriveMessages())).not.toContain('Prior authorized business data')
    expect(JSON.stringify(session.deriveMessages())).toContain('System instructions')
    expect(JSON.stringify(session.snapshotEvents())).toContain('Prior authorized business data')
    expect(agent.cancel).toHaveBeenCalledTimes(1)
    const checkpoint = session.seq
    await expect(admit(sessionId)).resolves.toBeUndefined()
    expect(session.seq).toBe(checkpoint)

    const followUp = '重新查一下创建人是谁'
    session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: followUp }] }),
      { surfaceOp: 'append' })
    server.setAuthorizationVersion('3')
    await expect(admit(sessionId)).resolves.toBeUndefined()
    const refreshed = JSON.stringify(session.deriveMessages())
    expect(refreshed).toContain(followUp)
    expect(refreshed.split(targetQuestion)).toHaveLength(2)
    expect(refreshed).not.toContain('Prior authorized business data')
  })

  it('keeps a creation with its original Project if the browser switches before ownership is saved', async () => {
    const server = runtimeServer()
    const { ctx, browserSession } = await boot(server.fetcher)
    const request = browserRequest(browserCookie(browserSession))
    const controller = ctx.ontologyAuthController
    const select = (projectId: string) => browserSession.run(request, () => controller.importSession({
      ...server.transferFor('alice'), context: { projectId, projectName: projectId, mode: 'runtime' },
    }, AbortSignal.timeout(1_000)))
    await select('project-sales')
    const started = Promise.withResolvers<undefined>()
    const finish = Promise.withResolvers<undefined>()
    const creating = browserSession.run(request, () => controller.runWithResourceScope(async () => {
      started.resolve(undefined)
      await finish.promise
      await controller.claimOwned('workspace', 'sales-folder')
      await controller.claimOwned('session', 'sales-chat')
    }))
    try {
      await Promise.race([started.promise, creating])
      await select('project-unpublished')
    } finally {
      finish.resolve(undefined)
      await creating
    }
    const ownsBoth = () => browserSession.run(request, () => Promise.all([
      controller.owns('workspace', 'sales-folder'), controller.owns('session', 'sales-chat'),
    ]))
    await expect(ownsBoth()).resolves.toEqual([false, false])
    await select('project-sales')
    await expect(ownsBoth()).resolves.toEqual([true, true])
  })

  it('imports an unpublished modeling Project, isolates its owner scope, and preserves it after refresh', async () => {
    const server = runtimeServer()
    const { ctx, browserSession } = await boot(server.fetcher)
    const selectedRequest = browserRequest(browserCookie(browserSession))
    const otherRequest = browserRequest(browserCookie(browserSession))
    const selected = server.transferFor('alice')
    const context = { projectId: 'project-unpublished', projectName: '未发布项目', mode: 'modeling' as const }
    const status = await browserSession.run(selectedRequest, () => ctx.ontologyAuthController.importSession({
      ...selected, context,
    }, AbortSignal.timeout(1_000)))
    expect(status).toMatchObject({ authenticated: true, context })
    expect(status).not.toHaveProperty('accessToken')
    await browserSession.run(selectedRequest, () => ctx.ontologyAuthController.claimOwned('session', 'modeling-session'))
    await browserSession.run(otherRequest, () => ctx.ontologyAuthController.importSession({
      ...server.transferFor('alice'),
      context: { ...context, projectId: 'project-sales' },
    }, AbortSignal.timeout(1_000)))
    await expect(browserSession.run(otherRequest, () =>
      ctx.ontologyAuthController.owns('session', 'modeling-session'))).resolves.toBe(false)
    server.expireAccessToken(selected.accessToken)
    await expect(browserSession.run(selectedRequest, () =>
      ctx.ontologyAuthController.status())).resolves.toMatchObject({ authenticated: true, context })
    await expect(browserSession.run(selectedRequest, () =>
      ctx.ontologyAuthController.currentModelingContext())).resolves.toEqual(context)
    await expect(browserSession.run(selectedRequest, () =>
      ctx.ontologyAuthController.currentScopeKey())).resolves.toBe(createHash('sha256')
      .update('https://ontology.example.com').update('\0')
      .update(context.projectId).update('\0').update('user-alice').digest('hex'))
  })

  it('rejects a modeling Project denied by the draft endpoint before replacing a browser login', async () => {
    const server = runtimeServer()
    const { ctx, browserSession } = await boot(server.fetcher)
    const request = browserRequest(browserCookie(browserSession))
    await expect(browserSession.run(request, () => ctx.ontologyAuthController.importSession({
      ...server.transferFor('alice'),
      context: { projectId: 'project-private', projectName: 'Private', mode: 'modeling' },
    }, AbortSignal.timeout(1_000)))).rejects.toMatchObject({ code: 'ontology/session-import-failed' })
    await expect(browserSession.run(request, () => ctx.ontologyAuthController.status()))
      .resolves.toMatchObject({ authenticated: false })
  })

  it('injects the selected Project and loaded modeling Skill through the native message path on admission', async () => {
    const server = runtimeServer()
    const { ctx, browserSession } = await boot(server.fetcher)
    const request = browserRequest(browserCookie(browserSession))
    const inject = vi.fn((_message: UserMessage) => {})
    const agent = { inject, session: { header: { cwd: '/private/project' } } }
    ctx.provide('agents', { get: () => agent } as never)
    const getSkill = vi.fn(() => Promise.resolve({
      name: 'ontology-modeler', provider: 'bundled', content: 'Read the draft before adding resources.',
      invocation: { userInvocable: true, modelInvocable: true },
    }))
    ctx.provide('skills', { get: getSkill } as never)
    const context = { projectId: 'project-unpublished', projectName: '未发布项目', mode: 'modeling' as const }
    await browserSession.run(request, () => ctx.ontologyAuthController.importSession({
      ...server.transferFor('alice'), context,
    }, AbortSignal.timeout(1_000)))
    await browserSession.run(request, () => ctx.waterfall('api-session/prompt-admission', {
      sessionId: 'modeling-session' as never, signal: AbortSignal.timeout(1_000),
    }, () => Promise.resolve()))
    await browserSession.run(request, () => ctx.waterfall('api-session/prompt-admission', {
      sessionId: 'modeling-session' as never, signal: AbortSignal.timeout(1_000),
    }, () => Promise.resolve()))
    expect(inject).toHaveBeenCalledOnce()
    expect(getSkill).toHaveBeenCalledWith('ontology-modeler', expect.objectContaining({ cwd: '/private/project' }))
    expect(inject).toHaveBeenCalledWith(expect.objectContaining({
      source: { kind: 'skill-invocation', name: 'ontology-modeler', form: 'instructions' },
    }))
    expect(inject.mock.calls[0]?.[0].content).toHaveLength(1)
    const content = inject.mock.calls[0]?.[0].content[0]
    expect(content?.type === 'text' ? content.text : undefined).toContain(JSON.stringify(context))
    expect(content?.type === 'text' ? content.text : undefined).toContain('Read the draft before adding resources.')
  })

  it('isolates different browsers and deletes only the browser that logs out', async () => {
    const server = runtimeServer()
    const { ctx, browserSession } = await boot(server.fetcher)
    const firstCookie = browserCookie(browserSession)
    const secondCookie = browserCookie(browserSession)
    const firstRequest = browserRequest(firstCookie)
    const secondRequest = browserRequest(secondCookie)

    await browserSession.run(firstRequest, () => ctx.ontologyAuthController.login({
      username: 'alice', password: 'password123',
    }, AbortSignal.timeout(1_000)))
    await browserSession.run(secondRequest, () => ctx.ontologyAuthController.login({
      username: 'bob', password: 'password123',
    }, AbortSignal.timeout(1_000)))

    await expect(browserSession.run(firstRequest, () => ctx.ontologyAuthController.status()))
      .resolves.toMatchObject({ authenticated: true, user: { userId: 'user-alice' } })
    await expect(browserSession.run(secondRequest, () => ctx.ontologyAuthController.status()))
      .resolves.toMatchObject({ authenticated: true, user: { userId: 'user-bob' } })

    await browserSession.run(firstRequest, () => ctx.ontologyAuthController.logout())
    await expect(browserSession.run(firstRequest, () => ctx.ontologyAuthController.status()))
      .resolves.toEqual({ authenticated: false, baseUrl: 'https://ontology.example.com' })
    await expect(browserSession.run(secondRequest, () => ctx.ontologyAuthController.status()))
      .resolves.toMatchObject({ authenticated: true, user: { userId: 'user-bob' } })
  })

  it('uses deployment and browser identity in credential keys but stable user identity in owner scopes', async () => {
    const server = runtimeServer()
    const { ctx, browserSession } = await boot(server.fetcher)
    const firstRequest = browserRequest(browserCookie(browserSession))
    const secondRequest = browserRequest(browserCookie(browserSession))
    let firstBrowserId = ''
    let secondBrowserId = ''

    const firstScope = await browserSession.run(firstRequest, async () => {
      firstBrowserId = browserSession.currentIdRequired()
      await ctx.ontologyAuthController.login({ username: 'alice', password: 'password123' }, AbortSignal.timeout(1_000))
      return ctx.ontologyAuthController.currentScopeKey()
    })
    const secondScope = await browserSession.run(secondRequest, async () => {
      secondBrowserId = browserSession.currentIdRequired()
      await ctx.ontologyAuthController.login({ username: 'alice', password: 'password123' }, AbortSignal.timeout(1_000))
      return ctx.ontologyAuthController.currentScopeKey()
    })

    expect(firstBrowserId).not.toBe(secondBrowserId)
    expect(firstScope).toBe(secondScope)
    expect(firstScope).toBe(createHash('sha256').update('https://ontology.example.com').update('\0').update('user-alice').digest('hex'))
    const firstKey = credentialKey('ontology-auth-controller', `login-${createHash('sha256')
      .update('https://ontology.example.com').update(firstBrowserId).digest('hex')}`)
    const secondKey = credentialKey('ontology-auth-controller', `login-${createHash('sha256')
      .update('https://ontology.example.com').update(secondBrowserId).digest('hex')}`)
    expect(firstKey).not.toBe(secondKey)
    expect(await ctx.credentials.readRecord(firstKey)).toBeDefined()
    expect(await ctx.credentials.readRecord(secondKey)).toBeDefined()
  })

  it('keeps resource ownership stable across browsers for the same Ontology user', async () => {
    const server = runtimeServer()
    const { ctx, browserSession } = await boot(server.fetcher)
    const firstRequest = browserRequest(browserCookie(browserSession))
    const secondRequest = browserRequest(browserCookie(browserSession))
    const otherRequest = browserRequest(browserCookie(browserSession))

    await browserSession.run(firstRequest, async () => {
      await ctx.ontologyAuthController.login({ username: 'alice', password: 'password123' }, AbortSignal.timeout(1_000))
      await ctx.ontologyAuthController.claimOwned('session', 'session-shared')
    })
    await browserSession.run(secondRequest, () => ctx.ontologyAuthController.login({
      username: 'alice', password: 'password123',
    }, AbortSignal.timeout(1_000)))
    await browserSession.run(otherRequest, () => ctx.ontologyAuthController.login({
      username: 'bob', password: 'password123',
    }, AbortSignal.timeout(1_000)))

    await expect(browserSession.run(secondRequest, () => ctx.ontologyAuthController.owns('session', 'session-shared')))
      .resolves.toBe(true)
    await expect(browserSession.run(otherRequest, () => ctx.ontologyAuthController.owns('session', 'session-shared')))
      .resolves.toBe(false)
  })

  it.each(['live', 'persisted', 'listed'] as const)('inherits the parent owner for %s subagents without granting another account access', async (storage) => {
    const { ctx, browserSession } = await boot(runtimeServer().fetcher)
    const alice = browserRequest(browserCookie(browserSession))
    const bob = browserRequest(browserCookie(browserSession))
    const headers = new Map([
      ['child', { origin: 'subagent', parentSession: 'parent' }],
      ['grandchild', { origin: 'subagent', parentSession: 'child' }],
      ['ordinary-fork', { parentSession: 'parent' }],
      ['unrelated', { origin: 'subagent', parentSession: 'unowned' }],
      ['cycle', { origin: 'subagent', parentSession: 'cycle' }],
    ])
    ctx.provide('sessions', {
      get: (id: string) => storage === 'live' && headers.has(id) ? { header: headers.get(id) } : undefined,
    } as never)
    const stat = vi.fn((id: string) => Promise.resolve(headers.has(id) ? { header: headers.get(id) } : undefined))
    const list = vi.fn(() => Promise.resolve([...headers].map(([id, header]) => ({ header: { ...header, id } }))))
    ctx.provide('sessionPersistence', { stat, list } as never)
    const owns = (id: string, scopeKey?: string) => ctx.ontologyAuthController.owns(
      'session', id, scopeKey, storage === 'listed' ? headers as never : undefined,
    )
    await browserSession.run(alice, async () => {
      await ctx.ontologyAuthController.login({ username: 'alice', password: 'password123' }, AbortSignal.timeout(1_000))
      await ctx.ontologyAuthController.claimOwned('session', 'parent')
    })
    await browserSession.run(bob, () => ctx.ontologyAuthController.login({
      username: 'bob', password: 'password123',
    }, AbortSignal.timeout(1_000)))

    await browserSession.run(alice, async () => {
      expect(await owns('child')).toBe(true)
      expect(await owns('grandchild')).toBe(true)
      expect(await owns('ordinary-fork')).toBe(false)
      expect(await owns('unrelated')).toBe(false)
      expect(await owns('cycle')).toBe(false)
      expect(await ctx.ontologyAuthController.owns('workspace', 'child')).toBe(false)
    })
    await expect(browserSession.run(bob, () => owns('child'))).resolves.toBe(false)
    const scopeKey = await browserSession.run(alice, () => ctx.ontologyAuthController.currentScopeKey())
    expect(await owns('grandchild', scopeKey)).toBe(true)

    if (storage === 'listed') {
      const groups = ['parent', 'child', 'grandchild', 'ordinary-fork', 'missing']
      const batch = await ctx.ontologyAuthController.ownedSessionIds(groups as never, scopeKey!, AbortSignal.timeout(1000))
      expect([...batch]).toEqual(['parent', 'child', 'grandchild'])
      expect(list).toHaveBeenCalledOnce()
      expect(stat).not.toHaveBeenCalled()
    }
    await browserSession.run(bob, () => ctx.ontologyAuthController.claimOwned('session', 'child'))
    await expect(browserSession.run(alice, () => owns('child'))).resolves.toBe(false)
  })

  it('confines configured workspaces to a private Ontology user directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-ontology-auth-'))
    temporaryRoots.push(root)
    const users = join(root, 'users')
    const outside = join(root, 'outside')
    await mkdir(outside)
    const server = runtimeServer()
    const { ctx, browserSession } = await boot(server.fetcher, users)
    const request = browserRequest(browserCookie(browserSession))
    await browserSession.run(request, () => ctx.ontologyAuthController.login({
      username: 'alice', password: 'password123',
    }, AbortSignal.timeout(1_000)))

    const workspace = await browserSession.run(request, () => ctx.ontologyAuthController.workspaceRoot())
    if (workspace === undefined) throw new Error('configured Ontology workspace root was not created')
    await expect(browserSession.run(request, () => ctx.ontologyAuthController.currentSkillAccess()))
      .resolves.toEqual({
        userId: 'user-alice',
        administrator: true,
        workspaceRoot: workspace,
        personalSkillDirectory: join(workspace, '.dsh', 'skills'),
        managedSkillDirectory: join(users, '.dsh', 'skills'),
      })
    const child = join(workspace, 'project')
    await mkdir(child)
    await expect(browserSession.run(request, () => ctx.ontologyAuthController.assertWorkspacePath(child)))
      .resolves.toBeUndefined()
    await expect(browserSession.run(request, () => ctx.ontologyAuthController.assertWorkspacePath(outside)))
      .rejects.toMatchObject({ code: 'gateway/bad-request' })
  })

  it('uses the Harness home account-workspaces directory by default', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-ontology-auth-default-'))
    temporaryRoots.push(root)
    const dshHome = join(root, 'harness-home')
    vi.stubEnv('DSH_HOME', dshHome)
    const server = runtimeServer()
    const { ctx, browserSession } = await boot(server.fetcher)
    const request = browserRequest(browserCookie(browserSession))
    await browserSession.run(request, () => ctx.ontologyAuthController.login({
      username: 'alice', password: 'password123',
    }, AbortSignal.timeout(1_000)))

    const scopeKey = createHash('sha256')
      .update('https://ontology.example.com').update('\0').update('user-alice').digest('hex')
    const workspace = join(dshHome, 'account-workspaces', scopeKey)
    const resolvedWorkspace = await browserSession.run(request, () => ctx.ontologyAuthController.workspaceRoot())
    expect(resolvedWorkspace).toBe(await realpath(workspace))
    await expect(browserSession.run(request, () => ctx.ontologyAuthController.currentSkillAccess()))
      .resolves.toMatchObject({
        workspaceRoot: resolvedWorkspace,
        personalSkillDirectory: join(workspace, '.dsh', 'skills'),
        managedSkillDirectory: join(dshHome, 'account-workspaces', '.dsh', 'skills'),
      })
  })

  it('requires an Ontology administrator for danger-full-access commands', async () => {
    const server = runtimeServer()
    const { ctx, browserSession } = await boot(server.fetcher)
    const adminRequest = browserRequest(browserCookie(browserSession))
    const memberRequest = browserRequest(browserCookie(browserSession))
    await browserSession.run(adminRequest, () => ctx.ontologyAuthController.login({
      username: 'alice', password: 'password123',
    }, AbortSignal.timeout(1_000)))
    await browserSession.run(memberRequest, () => ctx.ontologyAuthController.login({
      username: 'bob', password: 'password123',
    }, AbortSignal.timeout(1_000)))
    const command = { sessionId: 'session-test' as never, name: 'permission', rawInput: 'danger-full-access' }
    const next = vi.fn(() => Promise.resolve())

    await browserSession.run(adminRequest, () => ctx.waterfall('commands/admission', command, next))
    expect(next).toHaveBeenCalledOnce()
    await expect(browserSession.run(memberRequest, () => ctx.waterfall(
      'commands/admission', command, () => Promise.resolve(),
    ))).rejects.toMatchObject({ code: 'ontology/administrator-required' })
  })

  it('rotates tokens after Access Token expiry and persists the replacement', async () => {
    const server = runtimeServer()
    const { ctx, browserSession } = await boot(server.fetcher)
    const request = browserRequest(browserCookie(browserSession))
    await browserSession.run(request, () => ctx.ontologyAuthController.login({
      username: 'alice', password: 'password123',
    }, AbortSignal.timeout(1_000)))
    const first = server.sessionFor('alice')
    if (first === undefined) throw new Error('login session was not created')
    server.expireAccessToken(first.accessToken)

    await expect(browserSession.run(request, () => ctx.ontologyAuthController.status()))
      .resolves.toMatchObject({ authenticated: true, user: { username: 'alice' } })
    expect(server.sessionFor('alice')?.accessToken).not.toBe(first.accessToken)
  })

  it('sends authenticated Runtime requests and retries after Access Token expiry', async () => {
    const server = runtimeServer()
    const { ctx, browserSession } = await boot(server.fetcher)
    const request = browserRequest(browserCookie(browserSession))
    await browserSession.run(request, () => ctx.ontologyAuthController.login({
      username: 'alice', password: 'password123',
    }, AbortSignal.timeout(1_000)))
    const first = server.sessionFor('alice')
    if (first === undefined) throw new Error('login session was not created')
    server.expireAccessToken(first.accessToken)

    await expect(browserSession.run(request, () => ctx.ontologyAuthController.requestAuthenticated({
      method: 'GET', path: '/api/runtime/projects',
    }, AbortSignal.timeout(1_000)))).resolves.toEqual({
      projects: [{ id: 'project-sales', name: 'Sales' }],
    })
    expect(server.sessionFor('alice')?.accessToken).not.toBe(first.accessToken)
  })

  it('does not rewrite an unchanged identity during status validation', async () => {
    const server = runtimeServer()
    const { ctx, browserSession } = await boot(server.fetcher)
    const request = browserRequest(browserCookie(browserSession))
    await browserSession.run(request, () => ctx.ontologyAuthController.login({
      username: 'alice', password: 'password123',
    }, AbortSignal.timeout(1_000)))
    const updated = vi.fn()
    ctx.on('credentials/record-updated', updated)

    await expect(browserSession.run(request, () => ctx.ontologyAuthController.status()))
      .resolves.toMatchObject({ authenticated: true, user: { username: 'alice' } })
    expect(updated).not.toHaveBeenCalled()
  })

  it('restores a browser login after the controller is reloaded', async () => {
    const server = runtimeServer()
    const { ctx, browserSession, authFiber } = await boot(server.fetcher)
    const request = browserRequest(browserCookie(browserSession))
    await browserSession.run(request, () => ctx.ontologyAuthController.login({
      username: 'alice', password: 'password123',
    }, AbortSignal.timeout(1_000)))
    await authFiber.dispose()
    const replacement = ctx.plugin(OntologyAuthController, {
      ontologyBaseUrl: 'https://ontology.example.com', requestTimeoutMs: 1_000,
    })
    await replacement.await()

    await expect(browserSession.run(request, () => ctx.ontologyAuthController.status()))
      .resolves.toMatchObject({ authenticated: true, user: { userId: 'user-alice' } })
  })

  it('rejects prompt admission for an unauthenticated browser and admits it after login', async () => {
    const server = runtimeServer()
    const { ctx, browserSession } = await boot(server.fetcher)
    const request = browserRequest(browserCookie(browserSession))
    const admission = { sessionId: 'session-test' as never, signal: AbortSignal.timeout(1_000) }
    await expect(browserSession.run(request, () => ctx.waterfall(
      'api-session/prompt-admission', admission, () => Promise.resolve(),
    ))).rejects.toMatchObject({ code: 'ontology/auth-required', details: { reason: 'missing' } })

    await browserSession.run(request, () => ctx.ontologyAuthController.login({
      username: 'alice', password: 'password123',
    }, AbortSignal.timeout(1_000)))
    const next = vi.fn(() => Promise.resolve())
    await browserSession.run(request, () => ctx.waterfall('api-session/prompt-admission', admission, next))
    expect(next).toHaveBeenCalledOnce()
  })

  it('never stores a failed password and requires a browser request', async () => {
    const server = runtimeServer()
    const { ctx, browserSession } = await boot(server.fetcher)
    const request = browserRequest(browserCookie(browserSession))
    await expect(browserSession.run(request, () => ctx.ontologyAuthController.login({
      username: 'alice', password: 'wrong',
    }, AbortSignal.timeout(1_000)))).rejects.toMatchObject({
      code: 'ontology/auth-failed', details: { code: 'runtime_invalid_credentials', status: 401 },
    })
    await expect(ctx.ontologyAuthController.status()).rejects.toThrow('requires a browser request')
  })
})
