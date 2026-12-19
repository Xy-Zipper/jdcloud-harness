import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { Context } from '@deepseek-ai/cordis'
import type { WorkspaceCreateValue, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace/types'
import { zipSync } from 'fflate'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchExternalApi } from '../src/index.ts'

const contexts: Context[] = []

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
})

function request(
  path: string,
  init: RequestInit = {},
  headers: Record<string, string> = {},
): Request {
  return new Request(`http://harness.test${path}`, {
    ...init,
    headers: {
      authorization: 'Bearer provider-token',
      'x-tenant-id': 'tenant-a',
      'x-jdcloud-base-url': 'https://mi.kindoucloud.com',
      ...headers,
    },
  })
}

/** Build the public multipart upload with one optionally wrapped Skill folder. */
function skillArchiveForm(scope: 'personal' | 'built-in' = 'personal'): FormData {
  const archive = zipSync({
    'sample-skill/SKILL.md': new TextEncoder().encode(
      '---\nname: sample-skill\ndescription: Sample external Skill.\n---\n\nUse the sample.\n',
    ),
    'sample-skill/references/guide.md': new TextEncoder().encode('Guide.\n'),
  })
  const form = new FormData()
  form.set('scope', scope)
  form.set('file', new Blob([Uint8Array.from(archive)], { type: 'application/zip' }), 'sample-skill.zip')
  return form
}

function context(services: {
  readonly provider?: 'jdcloud' | 'ontology'
  readonly authenticate?: (
    token: string,
    scopeId: string,
    serviceBaseUrl: string | undefined,
    signal: AbortSignal,
    operation: () => unknown,
  ) => Promise<unknown>
  readonly skills?: object
  readonly sessions?: object
  readonly workspaces?: object
  readonly workspaceRoot?: string
  readonly files?: object
  readonly uploads?: object
  readonly attachments?: object
  readonly agents?: object
  readonly questions?: object
} = {}): Context {
  const ctx = new Context()
  contexts.push(ctx)
  ctx.provide('agents', (services.agents ?? { get: () => undefined }) as never)
  ctx.provide(services.provider === 'ontology' ? 'ontologyAuthController' : 'jdcloudAuthController', {
    externalScopeHeader: () => services.provider === 'ontology' ? 'x-project-id' : 'x-tenant-id',
    runExternalRequest: services.authenticate ?? (async (
      _token: string,
      _scopeId: string,
      _serviceBaseUrl: string | undefined,
      _signal: AbortSignal,
      operation: () => unknown,
    ) => await operation()),
    workspaceRoot: () => Promise.resolve(services.workspaceRoot ?? 'C:\\external-workspaces'),
  } as never)
  ctx.provide('sessionSkillCatalog', services.skills ?? {
    listAccount: () => Promise.resolve({
      skills: [{ name: 'shared-skill', scope: 'built-in' }],
      installScopes: ['personal'],
    }),
  } as never)
  ctx.provide('sessionController', services.sessions ?? {} as never)
  ctx.provide('workspaceController', services.workspaces ?? {} as never)
  ctx.provide('workspaceFiles', services.files ?? {} as never)
  if (services.questions !== undefined) ctx.provide('userQuestions', services.questions as never)
  if (services.uploads !== undefined) ctx.provide('fileUploads', services.uploads as never)
  if (services.attachments !== undefined) ctx.provide('attachments', services.attachments as never)
  return ctx
}

describe('POST /workspaces/copy', () => {
  const route = '/api/external/v1/workspaces/copy'
  const sourceId = brandString<WorkspaceId>('source-workspace')

  async function fixture(onTestFinished: (cleanup: () => Promise<void>) => void) {
    const temp = await mkdtemp(join(tmpdir(), 'external-workspace-copy-'))
    onTestFinished(() => rm(temp, { recursive: true, force: true }))
    const root = join(await realpath(temp), 'account')
    const source = join(root, 'source')
    await mkdir(join(source, 'nested', 'empty'), { recursive: true })
    const view: WorkspaceView = {
      workspaceId: sourceId, title: 'source', path: source,
      sessionIds: [brandString<SessionId>('original-session')], createdAt: '', updatedAt: '',
    }
    const listVisible = vi.fn(async () => [view])
    const create = vi.fn(async ({ path }: { path: string }): Promise<WorkspaceCreateValue> => {
      expect(await readFile(join(path, 'nested', 'asset.bin'))).toEqual(Buffer.from([0, 255, 10]))
      return { created: true, workspace: { ...view, workspaceId: brandString<WorkspaceId>(path), path, title: '副本', sessionIds: [] } }
    })
    await writeFile(join(source, 'nested', 'asset.bin'), Buffer.from([0, 255, 10]))
    await writeFile(join(source, '.project'), 'project contents')
    const ctx = context({ workspaceRoot: root, workspaces: { listVisible, create } })
    const copy = (id = sourceId, name = '副本', signal?: AbortSignal) => fetchExternalApi(ctx, request(route, {
      method: 'POST', body: JSON.stringify({ workspaceId: id, name }), signal: signal ?? null,
    }, { 'content-type': 'application/json' }))
    return { temp, root, source, copy, listVisible, create, view }
  }

  it('registers independent copies of nested binary files, dotfiles, and empty directories', async ({ onTestFinished }) => {
    const { copy, create, root, source } = await fixture(onTestFinished)
    const responses = await Promise.all([copy(), copy()])
    const paths = create.mock.calls.map(([{ path }]) => path)
    expect(new Set(paths).size).toBe(2)
    for (const response of responses) {
      expect(response.status).toBe(200)
      const payload = await response.json() as {
        code: number
        data: WorkspaceCreateValue
      }
      expect(payload).toMatchObject({ code: 200, data: { created: true, workspace: { title: '副本', sessionIds: [] } } })
      expect(payload.data.workspace.workspaceId).not.toBe(sourceId)
    }
    for (const path of paths) {
      expect(dirname(dirname(path))).toBe(root)
      expect(await readFile(join(path, '.project'), 'utf8')).toBe('project contents')
      expect(await readdir(join(path, 'nested', 'empty'))).toEqual([])
      await writeFile(join(path, 'nested', 'asset.bin'), 'modified copy')
    }
    expect(await readFile(join(source, 'nested', 'asset.bin'))).toEqual(Buffer.from([0, 255, 10]))
  })

  it('rejects unknown, out-of-account, account-root, and traversal inputs before writing', async ({ onTestFinished }) => {
    const { copy, create, listVisible, root, temp, view } = await fixture(onTestFinished)
    const missing = await copy(brandString<WorkspaceId>('other-account'))
    expect(missing.status).toBe(404)
    expect(await missing.json()).toMatchObject({ errorCode: 'workspace/not-found' })
    for (const path of [root, temp]) {
      listVisible.mockResolvedValueOnce([{ ...view, path }])
      expect((await copy()).status).toBe(400)
    }
    expect((await copy(sourceId, '../escape')).status).toBe(400)
    const controller = new AbortController()
    controller.abort()
    expect((await copy(sourceId, 'cancelled', controller.signal)).status).toBe(499)
    expect(create).not.toHaveBeenCalled()
    expect(await readdir(root)).toEqual(['source'])
  })

  // Windows file symlinks require OS privileges that the test runner may lack.
  it.skipIf(process.platform === 'win32')('removes staged files when a source entry is a symbolic link', async ({ onTestFinished }) => {
    const { copy, create, root, source, temp } = await fixture(onTestFinished)
    const outside = join(temp, 'outside')
    await writeFile(outside, 'private')
    await symlink(outside, join(source, 'nested', 'link'))
    const response = await copy()
    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ errorCode: 'workspace/copy-unsupported-entry', details: { path: 'nested/link' } })
    expect(create).not.toHaveBeenCalled()
    expect(await readdir(root)).toEqual(['source'])
    expect(await readFile(outside, 'utf8')).toBe('private')
  })
})

// External callers use the deployment model; provider changes belong to Harness administration.
it('does not expose model selection through the external integration API', async () => {
  const selectModel = vi.fn()
  const modelCatalog = vi.fn()
  const ctx = context({ sessions: { selectModel, modelCatalog } })
  for (const path of ['/api/external/v1/models', '/api/external/v1/sessions/model']) {
    const response = await fetchExternalApi(ctx, request(path, {
      method: 'POST', body: JSON.stringify({ sessionId: 'owned', provider: 'backup', model: 'backup-model' }),
    }, { 'content-type': 'application/json' }))
    expect(response.status).toBe(404)
  }
  expect((await fetchExternalApi(ctx, request('/api/external/v1/models'))).status).toBe(404)
  expect(selectModel).not.toHaveBeenCalled()
  expect(modelCatalog).not.toHaveBeenCalled()
})

describe('external API authentication', () => {
  it('requires a provider Bearer token, JDCloud tenant scope, and service address', async () => {
    const ctx = context()
    const missingToken = await fetchExternalApi(ctx, request('/api/external/v1/skills', {}, {
      authorization: '',
    }))
    expect(missingToken.status).toBe(401)
    await expect(missingToken.json()).resolves.toMatchObject({ code: 401, errorCode: 'unauthorized' })

    const missingScope = await fetchExternalApi(ctx, request('/api/external/v1/skills', {}, {
      'x-tenant-id': '',
    }))
    expect(missingScope.status).toBe(400)
    await expect(missingScope.json()).resolves.toMatchObject({ code: 400, errorCode: 'invalid_scope' })

    const missingServiceAddress = await fetchExternalApi(ctx, request('/api/external/v1/skills', {}, {
      'x-jdcloud-base-url': '',
    }))
    expect(missingServiceAddress.status).toBe(400)
    await expect(missingServiceAddress.json()).resolves.toMatchObject({ code: 400, errorCode: 'invalid_request' })
  })

  it('accepts only the scope header selected by the active authentication controller', async () => {
    const jdcloud = context()
    expect((await fetchExternalApi(jdcloud, request('/api/external/v1/skills', {}, {
      'x-project-id': 'project-a',
    }))).status).toBe(400)

    const ontology = context({ provider: 'ontology' })
    const accepted = await fetchExternalApi(ontology, request('/api/external/v1/skills', {}, {
      'x-tenant-id': '',
      'x-project-id': 'project-a',
      'x-jdcloud-base-url': '',
    }))
    expect(accepted.status).toBe(200)
    expect((await fetchExternalApi(ontology, request('/api/external/v1/skills'))).status).toBe(400)
    expect((await fetchExternalApi(ontology, request('/api/external/v1/skills', {}, {
      'x-tenant-id': '',
      'x-project-id': 'project-a',
    }))).status).toBe(400)
  })

  it('passes the raw token and scope to the active authentication controller', async () => {
    const authenticate = vi.fn(async (
      _token: string,
      _scopeId: string,
      _serviceBaseUrl: string | undefined,
      _signal: AbortSignal,
      operation: () => unknown,
    ) => await operation())
    const ctx = context({ authenticate })

    const response = await fetchExternalApi(ctx, request('/api/external/v1/skills'))

    expect(response.status).toBe(200)
    expect(authenticate).toHaveBeenCalledWith(
      'provider-token',
      'tenant-a',
      'https://mi.kindoucloud.com',
      expect.any(AbortSignal),
      expect.any(Function),
    )
    await expect(response.json()).resolves.toMatchObject({
      code: 200,
      data: { installScopes: ['personal'] },
    })
  })

  it('maps tenant and administrator refusals without exposing an internal failure', async () => {
    const tenant = context({
      authenticate: () => Promise.reject(new RemoteError(
        'jdcloud/external-tenant-forbidden',
        'wrong tenant',
        { tenantId: 'tenant-a' },
      )),
    })
    const tenantResponse = await fetchExternalApi(tenant, request('/api/external/v1/skills'))
    expect(tenantResponse.status).toBe(403)
    await expect(tenantResponse.json()).resolves.toMatchObject({
      code: 403,
      errorCode: 'jdcloud/external-tenant-forbidden',
    })

    const member = context({
      skills: {
        createAccount: () => Promise.reject(new RemoteError(
          'skill/forbidden',
          'administrator required',
          { scope: 'built-in' },
        )),
      },
    })
    const response = await fetchExternalApi(member, request('/api/external/v1/skills/upload', {
      method: 'POST',
      body: skillArchiveForm('built-in'),
    }))
    expect(response.status).toBe(403)
    await expect(response.json()).resolves.toMatchObject({ code: 403, errorCode: 'skill/forbidden' })
  })

  it('installs one ZIP archive after removing its wrapping directory', async () => {
    const createAccount = vi.fn(() => Promise.resolve({
      skill: { name: 'sample-skill', description: 'Sample external Skill.', scope: 'personal' },
    }))
    const ctx = context({ skills: { createAccount } })

    const response = await fetchExternalApi(ctx, request('/api/external/v1/skills/upload', {
      method: 'POST',
      body: skillArchiveForm(),
    }))

    expect(response.status).toBe(200)
    await expect(response.clone().json()).resolves.toMatchObject({
      code: 200,
      data: { skill: { name: 'sample-skill', scope: 'personal' } },
    })
    expect(createAccount).toHaveBeenCalledWith({
      scope: 'personal',
      files: [
        {
          path: 'references/guide.md',
          contentBase64: Buffer.from('Guide.\n').toString('base64'),
        },
        {
          path: 'SKILL.md',
          contentBase64: Buffer.from(
            '---\nname: sample-skill\ndescription: Sample external Skill.\n---\n\nUse the sample.\n',
          ).toString('base64'),
        },
      ],
    }, expect.any(AbortSignal))
  })

  it('rejects the former JSON file-array upload format', async () => {
    const ctx = context({ skills: { createAccount: vi.fn() } })
    const response = await fetchExternalApi(ctx, request('/api/external/v1/skills/upload', {
      method: 'POST',
      body: JSON.stringify({ scope: 'personal', files: [] }),
    }, { 'content-type': 'application/json' }))

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({
      code: 400,
      errorCode: 'gateway/bad-request',
      message: 'content type must be multipart/form-data',
    })
  })

  it('returns numeric envelopes for unknown routes and unsupported methods', async () => {
    const ctx = context()
    const missing = await fetchExternalApi(ctx, request('/api/external/v1/missing'))
    expect(missing.status).toBe(404)
    await expect(missing.json()).resolves.toEqual({
      code: 404,
      errorCode: 'not_found',
      message: 'External API route not found',
    })

    const method = await fetchExternalApi(ctx, request('/api/external/v1/skills', { method: 'POST' }))
    expect(method.status).toBe(405)
    expect(method.headers.get('allow')).toBe('GET')
    await expect(method.json()).resolves.toEqual({
      code: 405,
      errorCode: 'method_not_allowed',
      message: 'Method not allowed',
    })

    const unavailable = new Context()
    contexts.push(unavailable)
    const unavailableResponse = await fetchExternalApi(unavailable, request('/api/external/v1/skills'))
    expect(unavailableResponse.status).toBe(503)
    await expect(unavailableResponse.json()).resolves.toEqual({
      code: 503,
      errorCode: 'external_api_unavailable',
      message: 'External API authentication is unavailable',
    })

    const failed = context({ authenticate: () => Promise.reject(new Error('private failure')) })
    const failedResponse = await fetchExternalApi(failed, request('/api/external/v1/skills'))
    expect(failedResponse.status).toBe(500)
    await expect(failedResponse.json()).resolves.toEqual({
      code: 500,
      errorCode: 'internal_error',
      message: 'External API request failed',
    })
  })
})

describe('external API chat stream', () => {
  it.each([{ fileReceiptIds: [] }, { fileReceiptIds: ['receipt-1'] }])('creates a Session, invokes selected Skills, and admits file receipts $fileReceiptIds', async ({ fileReceiptIds }) => {
    let promptRequest: {
      readonly requestId: string
      readonly content: readonly { readonly type: string; readonly text: string }[]
    } | undefined
    let promptAccepted: (() => void) | undefined
    const promptReady = new Promise<void>((resolve) => { promptAccepted = resolve })
    const create = vi.fn(() => Promise.resolve({ sessionId: 'session-external' }))
    const prompt = vi.fn((value: typeof promptRequest) => {
      promptRequest = value
      promptAccepted?.()
      return Promise.resolve({ accepted: true })
    })
    async function* follow() {
      yield {
        type: 'snapshot',
        header: { id: 'session-external' },
        cursor: -1,
        records: [],
        hasMore: false,
        projections: { asOfSeq: -1, values: {} },
        assistantStream: { revision: 0 },
      }
      await promptReady
      yield {
        type: 'event',
        event: {
          type: 'user/message', seq: 0, time: 1,
          data: { source: { kind: 'user', rpcId: promptRequest?.requestId } },
        },
      }
      yield {
        type: 'assistant-stream',
        frame: {
          type: 'chunk', attemptId: 'attempt-1', revision: 1, index: 0, time: 2,
          chunk: { reasoning: 'model-provided reasoning', content: 'answer' },
        },
      }
      yield { type: 'event', event: { type: 'turn/end', seq: 1, time: 3, data: {} } }
    }
    const ctx = context({
      skills: {
        list: () => Promise.resolve({ skills: [{ name: 'shared-skill' }] }),
      },
      sessions: { create, prompt, follow },
    })

    const response = await fetchExternalApi(ctx, request('/api/external/v1/chat', {
      method: 'POST',
      body: JSON.stringify({
        workspaceId: 'workspace-a',
        message: '完成任务',
        skillNames: ['shared-skill'],
        fileReceiptIds,
      }),
    }, { 'content-type': 'application/json' }))
    const stream = await response.text()

    expect(response.headers.get('content-type')).toContain('text/event-stream')
    expect(create).toHaveBeenCalledWith({ workspaceId: 'workspace-a' })
    expect(promptRequest?.content).toEqual([
      { type: 'text', text: '/shared-skill\n完成任务' },
      ...fileReceiptIds.map(receiptId => ({ type: 'file', receiptId })),
    ])
    expect(stream).toContain('event: assistant')
    expect(stream).toContain('model-provided reasoning')
    expect(stream).toContain('event: done')
    expect(stream).toContain('data: {"code":200,"data":{"sessionId":"session-external"}}')
  })

  it('streams a numeric error envelope after the response has opened', async () => {
    async function* follow() {
      yield {
        type: 'snapshot',
        header: { id: 'session-external' },
        cursor: -1,
        records: [],
        hasMore: false,
        projections: { asOfSeq: -1, values: {} },
        assistantStream: { revision: 0 },
      }
    }
    const ctx = context({
      skills: { list: () => Promise.resolve({ skills: [] }) },
      sessions: {
        create: () => Promise.resolve({ sessionId: 'session-external' }),
        follow,
        prompt: () => Promise.reject(new RemoteError('gateway/bad-request', 'prompt rejected', {})),
      },
    })

    const response = await fetchExternalApi(ctx, request('/api/external/v1/chat', {
      method: 'POST',
      body: JSON.stringify({ workspaceId: 'workspace-a', message: 'test' }),
    }, { 'content-type': 'application/json' }))
    const stream = await response.text()

    expect(response.status).toBe(200)
    expect(stream).toContain('event: error')
    expect(stream).toContain('data: {"code":400,"errorCode":"gateway/bad-request","message":"prompt rejected","details":{}}')
  })
})

describe('external API Session cancellation', () => {
  it('checks Session ownership before cancelling the active turn and closes its reader', async () => {
    const close = vi.fn()
    const cancel = vi.fn(() => ({ accepted: true }))
    const follow = vi.fn(async function* () {
      try { yield { type: 'snapshot', records: [], cursor: 0, hasMore: false } }
      finally { close() }
    })
    const ctx = context({ sessions: { follow, cancel }, agents: { get: () => ({ status: 'running' }) } })
    const response = await fetchExternalApi(ctx, request('/api/external/v1/sessions/cancel', {
      method: 'POST', body: JSON.stringify({ sessionId: 'owned-session' }),
    }, { 'content-type': 'application/json' }))
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({ data: { accepted: true, sessionId: 'owned-session' } })
    expect(follow).toHaveBeenCalledWith({ address: { kind: 'session', sessionId: 'owned-session' }, maxMessages: 1 }, expect.any(AbortSignal))
    expect(follow.mock.invocationCallOrder[0]).toBeLessThan(cancel.mock.invocationCallOrder[0]!)
    expect(cancel).toHaveBeenCalledWith({ sessionId: 'owned-session' })
    expect(close).toHaveBeenCalledOnce()
  })

  it('does not cancel another identity’s Session or create a replacement Agent', async () => {
    const cancel = vi.fn()
    const follow = async function* () {
      throw new RemoteError('session/not-found', 'not owned', { sessionId: brandString<SessionId>('foreign-session') })
    }
    const get = vi.fn()
    const ctx = context({ sessions: { follow, cancel }, agents: { get } })
    const response = await fetchExternalApi(ctx, request('/api/external/v1/sessions/cancel', {
      method: 'POST', body: JSON.stringify({ sessionId: 'foreign-session' }),
    }, { 'content-type': 'application/json' }))
    expect(response.status).toBe(404)
    expect(cancel).not.toHaveBeenCalled()
    expect(get).not.toHaveBeenCalled()
  })

  it('accepts an already idle owned Session without starting or cancelling work', async () => {
    const cancel = vi.fn()
    const ctx = context({
      sessions: { follow: async function* () { yield { type: 'snapshot', records: [], cursor: 0, hasMore: false } }, cancel },
      agents: { get: () => ({ status: 'idle' }) },
    })
    const response = await fetchExternalApi(ctx, request('/api/external/v1/sessions/cancel', {
      method: 'POST', body: JSON.stringify({ sessionId: 'idle-session' }),
    }, { 'content-type': 'application/json' }))
    expect(response.status).toBe(200)
    expect(cancel).not.toHaveBeenCalled()
  })
})

describe('external API Session files', () => {
  function snapshot() {
    return { type: 'snapshot', header: { id: 'session-files', cwd: '/owned/project' }, cursor: -1, records: [], hasMore: false }
  }

  it('creates an ordinary Session without submitting a prompt', async () => {
    const create = vi.fn(async () => ({ sessionId: 'session-files' }))
    const prompt = vi.fn()
    const ctx = context({ sessions: { create, prompt } })
    const response = await fetchExternalApi(ctx, request('/api/external/v1/sessions/create', {
      method: 'POST', body: JSON.stringify({ workspaceId: 'workspace-a' }),
    }, { 'content-type': 'application/json' }))
    await expect(response.json()).resolves.toEqual({ code: 200, data: { sessionId: 'session-files' } })
    expect(create).toHaveBeenCalledWith({ workspaceId: 'workspace-a' })
    expect(prompt).not.toHaveBeenCalled()
  })

  it('reads through the owned Session and closes the history iterator', async () => {
    let closed = false
    const follow = vi.fn(async function* () {
      try { yield snapshot() } finally { closed = true }
    })
    // An ordinary preview ends before the closing bracket of a long artifact.
    const text = JSON.stringify(Array.from({ length: 5100 }, (_, index) => index), null, 2)
    const readCompleteText = vi.fn(async () => ({ text, version: 'v1' }))
    const ctx = context({ sessions: { follow }, files: { read: async () => ({ text: '[', eof: false }), readCompleteText } })
    const response = await fetchExternalApi(ctx, request('/api/external/v1/sessions/file?sessionId=session-files&path=artifact.json'))
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ code: 200, data: { path: 'artifact.json', text, version: 'v1' } })
    expect(readCompleteText).toHaveBeenCalledWith({ sessionId: 'session-files', workspaceRoot: '/owned/project' }, 'artifact.json', expect.any(AbortSignal))
    expect(closed).toBe(true)
  })

  it('refuses ownership failures before reading or staging file bytes', async () => {
    const follow = vi.fn(async function* () {
      throw new RemoteError('session/not-found', 'not owned', { sessionId: brandString<SessionId>('foreign') })
    })
    const read = vi.fn()
    const uploadStream = vi.fn()
    const ctx = context({ sessions: { follow }, files: { readCompleteText: read }, uploads: { uploadStream } })
    const response = await fetchExternalApi(ctx, request('/api/external/v1/sessions/file?sessionId=foreign&path=secret.json'))
    expect(response.status).toBe(404)
    const upload = await fetchExternalApi(ctx, request('/api/external/v1/sessions/files/upload?sessionId=foreign', {
      method: 'POST', body: 'file',
    }, { 'content-type': 'application/octet-stream' }))
    expect(upload.status).toBe(404)
    expect(read).not.toHaveBeenCalled()
    expect(uploadStream).not.toHaveBeenCalled()
  })

  it('preserves the byte limit refusal without returning a partial artifact', async () => {
    const follow = async function* () { yield snapshot() }
    const readCompleteText = async () => { throw new RemoteError('workspace-file/too-large', 'too large', { path: 'big.json', limit: 32 }) }
    const ctx = context({ sessions: { follow }, files: { readCompleteText } })
    const response = await fetchExternalApi(ctx, request('/api/external/v1/sessions/file?sessionId=session-files&path=big.json'))
    expect(response.ok).toBe(false)
    await expect(response.json()).resolves.toMatchObject({ errorCode: 'workspace-file/too-large', details: { limit: 32 } })
  })

  it('stages exact raw file bytes using the existing receipt service', async () => {
    const follow = async function* () { yield snapshot() }
    let stored = ''
    const uploadStream = vi.fn(async (input: { data: AsyncIterable<Uint8Array> }) => {
      for await (const bytes of input.data) stored += new TextDecoder().decode(bytes)
      return { receiptId: 'receipt-1', file: { attachmentId: 'digest', name: 'brief.txt', bytes: 7 } }
    })
    const ctx = context({ sessions: { follow }, uploads: { uploadStream } })
    const response = await fetchExternalApi(ctx, request('/api/external/v1/sessions/files/upload?sessionId=session-files&name=brief.txt', {
      method: 'POST', body: 'example',
    }, { 'content-type': 'application/octet-stream' }))
    expect(response.status).toBe(200)
    expect(stored).toBe('example')
    expect(uploadStream).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'session-files', name: 'brief.txt' }))
    await expect(response.json()).resolves.toMatchObject({ code: 200, data: { receiptId: 'receipt-1' } })
  })

  it('rejects empty or incorrectly typed uploads and missing query parameters', async () => {
    const follow = async function* () { yield snapshot() }
    const uploadStream = async (input: { data: AsyncIterable<Uint8Array> }) => {
      for await (const _bytes of input.data) { /* Consume the checked request stream. */ }
    }
    const ctx = context({ sessions: { follow }, uploads: { uploadStream } })
    for (const path of ['/api/external/v1/sessions/file', '/api/external/v1/sessions/file?sessionId=session-files']) {
      expect((await fetchExternalApi(ctx, request(path))).status).toBe(400)
    }
    expect((await fetchExternalApi(ctx, request('/api/external/v1/sessions/files/upload?sessionId=session-files', {
      method: 'POST', body: '',
    }, { 'content-type': 'application/octet-stream' }))).status).toBe(400)
    expect((await fetchExternalApi(ctx, request('/api/external/v1/sessions/files/upload?sessionId=session-files', {
      method: 'POST', body: 'content',
    }, { 'content-type': 'application/json' }))).status).toBe(400)
  })

  function attachmentRecord(id = 'sha256:image') {
    return { event: { type: 'user/message', seq: 1, time: 1, data: {
      role: 'user', source: { kind: 'user' },
      content: [{ type: 'file', attachment: { attachmentId: id, name: 'image.png', bytes: 3 } }],
    } } }
  }

  it('returns exact attachment bytes after matching an owned user message and closes the reader', async () => {
    let closed = false
    const follow = async function* () {
      try { yield { ...snapshot(), records: [attachmentRecord()] } } finally { closed = true }
    }
    const readFileStream = vi.fn(async function* () { yield Uint8Array.of(1, 2, 3) })
    const ctx = context({ sessions: { follow }, attachments: { readFileStream } })
    const response = await fetchExternalApi(ctx, request('/api/external/v1/sessions/files/content?sessionId=session-files&attachmentId=sha256:image'))
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/octet-stream')
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([1, 2, 3])
    expect(readFileStream).toHaveBeenCalledWith({ attachmentId: 'sha256:image', name: 'image.png', bytes: 3 }, expect.any(AbortSignal))
    expect(closed).toBe(true)
  })

  it('finds an older attachment through authorized Session pages', async () => {
    const follow = async function* () { yield { ...snapshot(), cursor: 10, hasMore: true } }
    const page = vi.fn(async () => ({ records: [attachmentRecord()], hasMore: false }))
    const ctx = context({
      sessions: { follow, events: page },
      attachments: { readFileStream: async function* () { yield Uint8Array.of(1, 2, 3) } },
    })
    const response = await fetchExternalApi(ctx, request('/api/external/v1/sessions/files/content?sessionId=session-files&attachmentId=sha256:image'))
    expect(response.status).toBe(200)
    expect(page).toHaveBeenCalledWith(expect.objectContaining({ throughSeq: 10, beforeSeq: 11 }), expect.any(AbortSignal))
  })

  it.each(['foreign', 'unreferenced'])('refuses %s attachments before reading stored bytes', async (mode) => {
    const follow = async function* () {
      if (mode === 'foreign') throw new RemoteError('session/not-found', 'not owned', { sessionId: brandString<SessionId>('foreign') })
      yield snapshot()
    }
    const readFileStream = vi.fn()
    const response = await fetchExternalApi(context({ sessions: { follow }, attachments: { readFileStream } }),
      request('/api/external/v1/sessions/files/content?sessionId=foreign&attachmentId=sha256:image'))
    expect(response.status).toBe(mode === 'foreign' ? 404 : 400)
    await expect(response.json()).resolves.toMatchObject({ errorCode: mode === 'foreign' ? 'session/not-found' : 'gateway/bad-request' })
    expect(readFileStream).not.toHaveBeenCalled()
  })

  it('rejects malformed and oversized attachment reads without returning partial bytes', async () => {
    const file = attachmentRecord()
    file.event.data.content[0]!.attachment.bytes = 30 * 1024 * 1024 + 1
    const readFileStream = vi.fn()
    const follow = async function* () { yield { ...snapshot(), records: [file] } }
    const ctx = context({ sessions: { follow }, attachments: { readFileStream } })
    expect((await fetchExternalApi(ctx, request('/api/external/v1/sessions/files/content?sessionId=session-files&attachmentId=sha256:image'))).ok).toBe(false)
    expect(readFileStream).not.toHaveBeenCalled()
    expect((await fetchExternalApi(ctx, request('/api/external/v1/sessions/files/content?sessionId=session-files'))).status).toBe(400)
    expect((await fetchExternalApi(ctx, request('/api/external/v1/sessions/files/content', { method: 'POST' }))).status).toBe(405)
  })

  it.each(['injected', 'malformed'])('does not authorize an %s history entry as a user file', async (mode) => {
    const file = attachmentRecord()
    if (mode === 'injected') file.event.data.source.kind = 'runtime-context'
    else file.event.data.content[0]!.attachment.bytes = -1
    const readFileStream = vi.fn()
    const follow = async function* () { yield { ...snapshot(), records: [file] } }
    const response = await fetchExternalApi(context({ sessions: { follow }, attachments: { readFileStream } }),
      request('/api/external/v1/sessions/files/content?sessionId=session-files&attachmentId=sha256:image'))
    expect(response.status).toBe(400)
    expect(readFileStream).not.toHaveBeenCalled()
  })

  it.each(['oversized-chunk', 'incorrect-length', 'storage-failure'])('returns a JSON error without partial file bytes for %s', async (mode) => {
    const follow = async function* () { yield { ...snapshot(), records: [attachmentRecord()] } }
    const readFileStream = async function* () {
      if (mode === 'oversized-chunk') yield new Uint8Array(30 * 1024 * 1024 + 1)
      else yield Uint8Array.of(1)
      if (mode === 'storage-failure') throw new Error('private storage failure')
    }
    const response = await fetchExternalApi(context({ sessions: { follow }, attachments: { readFileStream } }),
      request('/api/external/v1/sessions/files/content?sessionId=session-files&attachmentId=sha256:image'))
    expect(response.status).toBe(mode === 'storage-failure' ? 500 : 400)
    expect(response.headers.get('content-type')).toContain('application/json')
    expect(await response.text()).not.toContain('private storage failure')
  })

  it('reports unavailable history and attachment storage explicitly', async () => {
    const requestFile = () => request('/api/external/v1/sessions/files/content?sessionId=session-files&attachmentId=sha256:image')
    const noHistory = context({ sessions: { follow: async function* () { /* No opening snapshot. */ } } })
    expect((await fetchExternalApi(noHistory, requestFile())).status).toBe(400)
    const noStorage = context({ sessions: { follow: async function* () { yield { ...snapshot(), records: [attachmentRecord()] } } } })
    expect((await fetchExternalApi(noStorage, requestFile())).status).toBe(400)
  })
})

describe('external API Session history', () => {
  it('recovers unresolved question text through paged history when the opening window omits the call', async () => {
    const events = [{ type: 'tool/call', seq: 100, time: 100, data: { callId: 'question-call', name: 'ask_user_question',
      arguments: JSON.stringify({ questions: [{ id: 'references', question: 'Use requirements without references?', options: [{ label: 'Allow', description: 'Continue the same script' }] }] }) } }]
    const page = vi.fn(async () => ({ records: events.map(event => ({ type: 'event', event })), hasMore: false }))
    const ctx = context({ agents: { get: () => ({ status: 'running' }) },
      sessions: { follow: async function* () { yield { type: 'snapshot', records: [], cursor: 1000, hasMore: true } }, events: page } })
    const response = await fetchExternalApi(ctx, request('/api/external/v1/sessions/history?sessionId=script'))
    await expect(response.json()).resolves.toMatchObject({ data: { running: true, pendingQuestions: [{
      callId: 'question-call', answerable: false, questions: [{ id: 'references', question: 'Use requirements without references?' }],
    }] } })
    expect(page).toHaveBeenCalledWith(expect.objectContaining({ throughSeq: 1000, beforeSeq: 1001 }), expect.any(AbortSignal))
  })

  it('answers an owned open question without sending another model prompt and rejects foreign Sessions', async () => {
    const prompt = vi.fn()
    const answerOpen = vi.fn(() => true)
    const agent = { id: 'script' }
    const follow = vi.fn(async function* ({ address }: { address: { sessionId: string } }) {
      if (address.sessionId === 'foreign') throw new RemoteError('session/not-found', 'not owned', { sessionId: brandString<SessionId>('foreign') })
      yield { type: 'snapshot', records: [] }
    })
    const ctx = context({ agents: { get: () => agent }, sessions: { follow, prompt }, questions: { answerOpen } })
    const send = (sessionId: string) => fetchExternalApi(ctx, request('/api/external/v1/sessions/questions/answer', {
      method: 'POST', body: JSON.stringify({ sessionId, callId: 'question-call', answers: [{ id: 'references', selected: ['Allow'] }] }),
    }, { 'content-type': 'application/json' }))
    expect((await send('foreign')).status).toBe(404)
    expect(answerOpen).not.toHaveBeenCalled()
    expect((await send('script')).status).toBe(200)
    expect(answerOpen).toHaveBeenCalledWith(agent, 'question-call', { answers: [{ id: 'references', selected: ['Allow'] }] })
    expect(prompt).not.toHaveBeenCalled()
  })

  it('reports a running Agent even after intermediate assistant text and never submits another prompt', async () => {
    let running = true
    const prompt = vi.fn()
    const follow = vi.fn(async function* () {
      yield {
        type: 'snapshot', header: { id: 'session-history' }, cursor: 3, hasMore: false,
        projections: { asOfSeq: 3, values: {} },
        records: [{ type: 'event', event: { type: 'turn/start', seq: 1, time: 100, data: { turn: 1 } } }],
      }
    })
    const ctx = context({ agents: { get: () => ({ status: running ? 'running' : 'idle', session: {
      snapshotEvents: () => [{ type: 'turn/start', time: 100, data: { turn: 1 } }],
    } }) }, sessions: { follow, prompt } })
    const path = '/api/external/v1/sessions/history?sessionId=session-history'
    const active = await fetchExternalApi(ctx, request(path))
    await expect(active.json()).resolves.toMatchObject({ data: { running: true, startedAt: 100 } })
    running = false
    const completed = await fetchExternalApi(ctx, request(path))
    await expect(completed.json()).resolves.toMatchObject({ data: { running: false } })
    expect(prompt).not.toHaveBeenCalled()
  })

  it('returns one owned text-only history page without assistant reasoning or tools', async () => {
    const follow = vi.fn(async function* () {
      yield {
        type: 'snapshot',
        header: { id: 'session-history' },
        cursor: 7,
        hasMore: false,
        projections: { asOfSeq: 7, values: {} },
        records: [
          {
            event: {
              type: 'user/message', seq: 1, time: 10, surfaceOp: 'append',
              data: {
                id: 'user-1', role: 'user', source: { kind: 'user' },
                content: [{ type: 'text', text: '调整平台' }],
              },
            },
          },
          {
            event: {
              type: 'assistant/message', seq: 2, time: 20, surfaceOp: 'append',
              data: {
                message: {
                  id: 'assistant-1', role: 'assistant', source: { kind: 'model' },
                  content: [
                    { type: 'reasoning', text: 'hidden' },
                    { type: 'text', text: '**已生成候选修改**' },
                    { type: 'tool-call', id: 'call-1', name: 'write', arguments: '{}' },
                  ],
                },
              },
            },
          },
          {
            event: {
              type: 'user/message', seq: 3, time: 25, surfaceOp: 'append',
              data: {
                id: 'runtime-1', role: 'user', source: { kind: 'runtime-context', form: 'snapshot' },
                content: [{ type: 'text', text: 'Current runtime context.' }],
              },
            },
          },
          { event: { type: 'tool/result', seq: 4, time: 30, data: { content: 'ignored' } } },
        ],
      }
    })
    const ctx = context({ sessions: { follow } })

    const response = await fetchExternalApi(ctx, request(
      '/api/external/v1/sessions/history?sessionId=session-history&maxMessages=40',
    ))

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      code: 200,
      data: {
        sessionId: 'session-history',
        cursor: 7,
        hasMore: false,
        running: false,
        messages: [
          { id: 'user-1', role: 'user', text: '调整平台', createdAt: 10 },
          { id: 'assistant-1', role: 'assistant', text: '**已生成候选修改**', createdAt: 20 },
        ],
      },
    })
    expect(follow).toHaveBeenCalledWith({
      address: { kind: 'session', sessionId: 'session-history' },
      maxMessages: 40,
    }, expect.any(AbortSignal))
  })

  it('requires a Session id and a bounded message limit', async () => {
    const ctx = context({ sessions: { follow: vi.fn() } })
    const missing = await fetchExternalApi(ctx, request('/api/external/v1/sessions/history'))
    const oversized = await fetchExternalApi(ctx, request(
      '/api/external/v1/sessions/history?sessionId=session-history&maxMessages=201',
    ))

    expect(missing.status).toBe(400)
    expect(oversized.status).toBe(400)
    await expect(missing.json()).resolves.toMatchObject({ code: 400, errorCode: 'gateway/bad-request' })
    await expect(oversized.json()).resolves.toMatchObject({ code: 400, errorCode: 'gateway/bad-request' })
  })
})
