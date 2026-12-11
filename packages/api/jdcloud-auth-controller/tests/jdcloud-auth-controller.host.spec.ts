import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryCredentials } from '../../../credentials/credentials/tests/memory.ts'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import {
  BrowserSessionService,
  type BrowserSessionTransport,
} from '../../../client/connection/src/browser-session.ts'
import JdcloudAuthController, {
  JdcloudApiError,
  JdcloudClient,
  normalizeJdcloudBaseUrl,
  readJdcloudLowcodeCapabilities,
  readJdcloudWritableMenus,
} from '../src/index.ts'
import type { JdcloudAuthenticatedRequest, JdcloudLoginRequest } from '../src/index.ts'

const contexts: Context[] = []
const tempDirs: string[] = []

describe('Host file download', () => {
  it('keeps file authorization inside the current account and refuses invalid ids or missing login', async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(new Uint8Array([1, 2, 3])))
    const ctx = await boot(fetcher as typeof fetch)
    const signal = AbortSignal.timeout(1000)
    await expect(ctx.jdcloudAuthController.downloadFileAuthenticated('bad/../id', signal)).rejects.toMatchObject({ code: 'gateway/bad-request' })
    await expect(ctx.jdcloudAuthController.downloadFileAuthenticated('a'.repeat(24), signal)).rejects.toMatchObject({ code: 'jdcloud/auth-required' })
    await ctx.credentials.modifyRecord(credentialKey('jdcloud-auth-controller', 'login'), () => Promise.resolve({
      kind: 'grant',
      payload: { version: 4, baseUrl: 'https://files.example', token: 'private-file-token', username: 'user', userId: 'user-a',
        corpId: 'tenant-a', corpName: 'Tenant A', corps: [{ corpId: 'tenant-a', corpName: 'Tenant A' }], systemAdministrator: false },
    }))
    const response = await ctx.jdcloudAuthController.downloadFileAuthenticated('a'.repeat(24), signal)
    expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([1, 2, 3])
    expect(fetcher).toHaveBeenCalledWith(`https://files.example/api/file/dowloadFile/tenant-a/${'a'.repeat(24)}`,
      expect.objectContaining({ headers: { authorization: 'private-file-token' }, redirect: 'error', cache: 'no-store' }))
    expect(JSON.stringify(await ctx.jdcloudAuthController.status())).not.toContain('private-file-token')
  })
})

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  for (const path of tempDirs.splice(0)) rmSync(path, { recursive: true, force: true })
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

function json(value: unknown): Response {
  return new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } })
}

function corpData(
  corpId = 'corp-current',
  corpName = 'Current Tenant',
  joined = false,
  extraOwned: Array<{ corpId: string; corpName: string }> = [],
  extraJoined: Array<{ corpId: string; corpName: string }> = [],
) {
  const current = { corpId, corpName }
  return {
    corpId,
    corpList: joined ? extraOwned : [current, ...extraOwned],
    joinCorpList: joined ? [current, ...extraJoined] : extraJoined,
  }
}

function currentUserData(
  corpId = 'corp-current',
  systemAdministrator = false,
  username = 'user',
) {
  return {
    userInfo: { id: `id-${username}`, userName: username, corpId },
    userPermission: { systemAdministrator },
  }
}

async function boot(fetcher: typeof fetch, config: {
  defaultBaseUrl?: string
  requestTimeoutMs?: number
  userWorkspaceDirectory?: string
} = {
  defaultBaseUrl: 'https://kindoucloud.com',
}) {
  vi.stubGlobal('fetch', fetcher)
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(MemoryCredentials)
  await ctx.plugin(JdcloudAuthController, config)
  return ctx
}

describe('JDCloud user directories', () => {
  it('uses the Harness home account-workspaces directory by default', async () => {
    const dshHome = mkdtempSync(join(tmpdir(), 'dsh-jdcloud-home-'))
    tempDirs.push(dshHome)
    vi.stubEnv('DSH_HOME', dshHome)
    const ctx = await boot(fetch)
    await expect(ctx.jdcloudAuthController.workspaceRoot()).rejects.toMatchObject({ code: 'jdcloud/auth-required' })
    await ctx.credentials.modifyRecord(credentialKey('jdcloud-auth-controller', 'login'), () => Promise.resolve({
      kind: 'grant',
      payload: {
        version: 4, baseUrl: 'https://example.com', token: 'token', username: 'admin', userId: 'user-admin',
        corpId: 'corp-a', corpName: 'Tenant', corps: [{ corpId: 'corp-a', corpName: 'Tenant' }],
        systemAdministrator: true,
      },
    }))

    const workspaceRoot = await ctx.jdcloudAuthController.workspaceRoot()
    if (workspaceRoot === undefined) throw new Error('default JDCloud user workspace was not created')
    await expect(ctx.jdcloudAuthController.currentSkillAccess()).resolves.toEqual({
      userId: 'user-admin',
      administrator: true,
      workspaceRoot,
      personalSkillDirectory: join(workspaceRoot, '.dsh', 'skills'),
      managedSkillDirectory: join(dshHome, 'account-workspaces', '.dsh', 'skills'),
    })
  })

  it('assigns distinct roots for users, tenants, and service addresses, rejecting sibling and symlink paths', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'dsh-jdcloud-users-'))
    tempDirs.push(parent)
    const ctx = await boot(fetch, { userWorkspaceDirectory: parent })
    await expect(ctx.jdcloudAuthController.workspaceRoot()).rejects.toMatchObject({ code: 'jdcloud/auth-required' })
    const setLogin = async (baseUrl: string, corpId: string, userId: string): Promise<void> => {
      await ctx.credentials.modifyRecord(credentialKey('jdcloud-auth-controller', 'login'), () => Promise.resolve({
        kind: 'grant',
        payload: {
          version: 4, baseUrl, token: 'token', username: 'user', userId,
          corpId, corpName: 'Tenant', corps: [{ corpId, corpName: 'Tenant' }],
          systemAdministrator: false,
        },
      }))
    }
    await setLogin('https://example.com', 'corp-a', 'user-a')
    const first = await ctx.jdcloudAuthController.workspaceRoot()
    await setLogin('https://example.com', 'corp-a', 'user-b')
    const second = await ctx.jdcloudAuthController.workspaceRoot()
    await setLogin('https://example.com', 'corp-b', 'user-a')
    const third = await ctx.jdcloudAuthController.workspaceRoot()
    await setLogin('https://elsewhere.example', 'corp-a', 'user-a')
    const fourth = await ctx.jdcloudAuthController.workspaceRoot()
    if (first === undefined || second === undefined || third === undefined || fourth === undefined) {
      throw new Error('configured JDCloud user-directory parent did not create a user directory')
    }
    expect(new Set([first, second, third, fourth]).size).toBe(4)
    await setLogin('https://example.com', 'corp-a', 'user-a')
    mkdirSync(join(first, 'project'))
    symlinkSync(second, join(first, 'escape'), process.platform === 'win32' ? 'junction' : 'dir')
    await expect(ctx.jdcloudAuthController.assertWorkspacePath(join(first, 'project'))).resolves.toBeUndefined()
    await expect(ctx.jdcloudAuthController.assertWorkspacePath(second)).rejects.toMatchObject({ code: 'gateway/bad-request' })
    await expect(ctx.jdcloudAuthController.assertWorkspacePath(join(first, 'escape')))
      .rejects.toMatchObject({ code: 'gateway/bad-request' })
  })
})

describe('JDCloud external request authentication', () => {
  it('uses a validated raw token only for the request-local tenant scope', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'dsh-jdcloud-external-'))
    tempDirs.push(parent)
    const fetcher = vi.fn()
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: corpData('corp-current', 'Current Tenant') }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: currentUserData('corp-current', true, 'external') }))
    const ctx = await boot(fetcher as typeof fetch, {
      defaultBaseUrl: '',
      userWorkspaceDirectory: parent,
    })

    const result = await ctx.jdcloudAuthController.runExternalRequest(
      ' raw-token ',
      'corp-current',
      ' http://127.0.0.1:9000/ ',
      AbortSignal.timeout(1000),
      async () => ({
        status: await ctx.jdcloudAuthController.status(),
        access: await ctx.jdcloudAuthController.currentSkillAccess(),
      }),
    )

    expect(result.status).toMatchObject({
      authenticated: true,
      baseUrl: 'http://127.0.0.1:9000',
      username: 'external',
      corpId: 'corp-current',
      systemAdministrator: true,
    })
    expect(result.access).toMatchObject({ userId: 'id-external', administrator: true })
    await expect(ctx.jdcloudAuthController.status()).resolves.toEqual({
      authenticated: false,
      baseUrl: '',
    })
    expect(fetcher.mock.calls.map((call) => {
      const url = new URL(String(call[0]))
      return `${url.origin}${url.pathname}`
    })).toEqual([
      'http://127.0.0.1:9000/api/system/corp/getCorpList',
      'http://127.0.0.1:9000/api/oauth/currentUser',
    ])
    expect(fetcher.mock.calls.map(call => (call[1] as RequestInit).headers)).toEqual([
      { authorization: 'raw-token' },
      { authorization: 'raw-token' },
    ])
  })

  it('keeps the request identity for stream work created before the external operation returns', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: corpData('corp-current', 'Current Tenant') }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: currentUserData('corp-current', false, 'stream') }))
    const ctx = await boot(fetcher as typeof fetch)
    const encoder = new TextEncoder()

    const response = await ctx.jdcloudAuthController.runExternalRequest(
      'raw-token',
      'corp-current',
      'https://kindoucloud.com',
      AbortSignal.timeout(1000),
      () => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          setTimeout(() => {
            void ctx.jdcloudAuthController.currentScopeKey().then((scopeKey) => {
              controller.enqueue(encoder.encode(scopeKey ?? 'missing'))
              controller.close()
            })
          }, 0)
        },
      })),
    )

    expect(await response.text()).not.toBe('missing')
    await expect(ctx.jdcloudAuthController.currentScopeKey()).resolves.toBeUndefined()
  })

  it('rejects a raw token whose current tenant differs from the requested tenant', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: corpData('corp-current', 'Current Tenant') }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: currentUserData('corp-current') }))
    const ctx = await boot(fetcher as typeof fetch)

    await expect(ctx.jdcloudAuthController.runExternalRequest(
      'raw-token',
      'corp-other',
      'https://kindoucloud.com',
      AbortSignal.timeout(1000),
      () => Promise.resolve('unreachable'),
    )).rejects.toMatchObject({ code: 'jdcloud/external-tenant-forbidden' })
  })

  it('rejects an external service address that contains a query', async () => {
    const ctx = await boot(fetch)

    await expect(ctx.jdcloudAuthController.runExternalRequest(
      'raw-token',
      'corp-current',
      'https://kindoucloud.com?redirect=private',
      AbortSignal.timeout(1000),
      () => Promise.resolve('unreachable'),
    )).rejects.toMatchObject({ code: 'gateway/bad-request' })
  })
})

async function bootWithBrowserSession(fetcher: typeof fetch, transport: BrowserSessionTransport = 'cookie') {
  vi.stubGlobal('fetch', fetcher)
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(MemoryCredentials)
  let browserSession: BrowserSessionService | undefined
  const sessionFiber = ctx.plugin({
    inject: ['credentials'],
    apply: async (sessionCtx: Context) => {
      browserSession = await BrowserSessionService.create(
        sessionCtx,
        sessionCtx.credentials,
        30,
        'strict',
        transport,
      )
    },
  })
  await sessionFiber.await()
  await ctx.plugin(JdcloudAuthController, { defaultBaseUrl: 'https://kindoucloud.com' })
  if (browserSession === undefined) throw new Error('browser session service was not created')
  return { ctx, browserSession }
}

function browserCookie(browserSession: BrowserSessionService, authority: string): string {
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

function browserRequest(
  browserSession: BrowserSessionService,
  authority: string,
  transport: BrowserSessionTransport,
) {
  if (transport === 'cookie') {
    return { headers: { host: authority, cookie: browserCookie(browserSession, authority) } }
  }
  const session = browserSession.issueBearer({ headers: { host: authority } })
  return { headers: { host: authority, authorization: `Bearer ${session.token}` } }
}

describe('minimal JDCloud HTTP client', () => {
  it('projects only type 3/4 menus with a supported data permission', () => {
    expect(readJdcloudWritableMenus({
      userInfo: { corpId: 'corp-current' },
      menuList: [{
        id: 'app',
        parentId: '-1',
        fullName: '人事管理',
        type: 1,
        children: [
          {
            id: 'leave',
            fullName: '请假申请',
            type: 4,
            icon: 'iconfont   icon-wo',
            agentPermissions: ['readData', 'addData', 'queryData', 'readData', 'addData'],
          },
          {
            id: 'attendance',
            fullName: '打卡记录',
            type: 3,
            icon: '/api/file/previewImage/corp-current/attendance',
            agentPermissions: ['editData'],
          },
          { id: 'read-only', fullName: '只读表单', type: 3, agentPermissions: ['readData'] },
          { id: 'board', fullName: '数据看板', type: 6, agentPermissions: ['deleteData'] },
        ],
      }],
    })).toEqual({
      corpId: 'corp-current',
      menus: [
        {
          menuId: 'leave',
          fullName: '请假申请',
          path: '人事管理 / 请假申请',
          type: 4,
          icon: 'iconfont   icon-wo',
          agentPermissions: ['readData', 'addData'],
        },
        {
          menuId: 'attendance',
          fullName: '打卡记录',
          path: '人事管理 / 打卡记录',
          type: 3,
          icon: '/api/file/previewImage/corp-current/attendance',
          agentPermissions: ['editData'],
        },
        {
          menuId: 'read-only',
          fullName: '只读表单',
          path: '人事管理 / 只读表单',
          type: 3,
          agentPermissions: ['readData'],
        },
      ],
    })
  })

  it('exposes a read-only menu to the browser picker', () => {
    const currentUser = {
      userInfo: { corpId: 'corp-current' },
      menuList: [{
        id: 'read-only', fullName: '只读表单', type: 3, agentPermissions: ['readData'],
      }],
    }

    expect(readJdcloudLowcodeCapabilities(currentUser).menus).toEqual([{
      menuId: 'read-only', fullName: '只读表单', path: '只读表单', type: 3, agentPermissions: ['readData'],
    }])
    expect(readJdcloudWritableMenus(currentUser).menus).toEqual([{
      menuId: 'read-only', fullName: '只读表单', path: '只读表单', type: 3, agentPermissions: ['readData'],
    }])
  })

  it('requires a current tenant for the browser writable-menu projection', () => {
    expect(() => readJdcloudWritableMenus({ userInfo: {}, menuList: [] }))
      .toThrow('JDCloud current-user response current tenant is invalid')
  })

  it('rejects a non-string menu icon from the external current-user response', () => {
    expect(() => readJdcloudWritableMenus({
      userInfo: { corpId: 'corp-current' },
      menuList: [{
        id: 'leave', fullName: '请假申请', type: 4, icon: 7, agentPermissions: ['addData'],
      }],
    })).toThrow('JDCloud menu "leave" icon is invalid')
  })

  it.each([
    ['not a url', 'absolute HTTP or HTTPS URL'],
    ['ftp://kindoucloud.com', 'must use HTTP or HTTPS'],
    ['https://user@kindoucloud.com', 'must not contain credentials'],
    ['https://:secret@kindoucloud.com', 'must not contain credentials'],
    ['https://kindoucloud.com?tenant=x', 'must not contain credentials'],
    ['https://kindoucloud.com#login', 'must not contain credentials'],
  ])('rejects unsupported service address %s', (value, message) => {
    expect(() => normalizeJdcloudBaseUrl(value)).toThrow(message)
  })

  it('normalizes HTTP and HTTPS service addresses', () => {
    expect(normalizeJdcloudBaseUrl(' http://kindoucloud.com/ ')).toBe('http://kindoucloud.com')
    expect(normalizeJdcloudBaseUrl('https://kindoucloud.com/')).toBe('https://kindoucloud.com')
  })

  it('copies password-login query and MD5 semantics without a tenant parameter', async () => {
    const fetcher = vi.fn(() => Promise.resolve(json({ code: 200, msg: 'ok', data: { token: 'bearer token' } })))
    const client = new JdcloudClient('https://kindoucloud.com', fetcher)
    await expect(client.loginPassword('user', 'secret', AbortSignal.timeout(1000))).resolves.toBe('bearer token')
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit]
    const parsed = new URL(url)
    expect(parsed.pathname).toBe('/api/oauth/login')
    expect(Object.fromEntries(parsed.searchParams)).toEqual({
      client_id: 'admin', client_secret: '123456', scope: 'all', grant_type: 'password',
    })
    expect(parsed.searchParams.has('corpId')).toBe(false)
    expect(typeof init.body).toBe('string')
    if (typeof init.body !== 'string') throw new Error('login request body must be a string')
    expect(JSON.parse(init.body)).toEqual({
      username: 'user',
      password: createHash('md5').update('secret').digest('hex'),
    })
  })

  it.each([
    [null, 'did not contain a token'],
    [{}, 'did not contain a token'],
    [{ token: 42 }, 'did not contain a token'],
    [{ token: '' }, 'did not contain a token'],
  ])('rejects a login response without a usable token', async (data, message) => {
    const client = new JdcloudClient('https://kindoucloud.com', vi.fn(() => Promise.resolve(json({
      code: 200, msg: 'ok', data,
    }))))
    await expect(client.loginPassword('user', 'secret', AbortSignal.timeout(1000))).rejects.toThrow(message)
  })

  it.each([
    [{ userInfo: { id: 'user-id', corpId: 'corp-a', userName: ' account ' } }, { userId: 'user-id', username: 'account', corpId: 'corp-a', systemAdministrator: false }],
    [{ userInfo: { id: 'user-id', corpId: 'corp-a', realName: 'Real Name' } }, { userId: 'user-id', username: 'Real Name', corpId: 'corp-a', systemAdministrator: false }],
    [{ userInfo: { corpId: 'corp-a', id: 'user-id' }, userPermission: { systemAdministrator: true } }, { userId: 'user-id', username: 'user-id', corpId: 'corp-a', systemAdministrator: true }],
  ])('reads the transferred-token identity from currentUser', async (data, expected) => {
    const fetcher = vi.fn(() => Promise.resolve(json({ code: 200, msg: 'ok', data })))
    const client = new JdcloudClient('https://kindoucloud.com', fetcher)
    await expect(client.getCurrentUser('transferred-token', AbortSignal.timeout(1000))).resolves.toEqual(expected)
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit]
    expect(new URL(url).pathname).toBe('/api/oauth/currentUser')
    expect(init).toMatchObject({ method: 'GET', headers: { authorization: 'transferred-token' }, cache: 'no-store' })
  })

  it.each([
    null,
    {},
    { userInfo: null },
    { userInfo: {} },
    { userInfo: { corpId: '' } },
    { userInfo: { corpId: 'corp-a' } },
  ])('rejects an unusable currentUser identity %j', async (data) => {
    const client = new JdcloudClient('https://kindoucloud.com', vi.fn(() => Promise.resolve(json({
      code: 200, msg: 'ok', data,
    }))))
    await expect(client.getCurrentUser('token', AbortSignal.timeout(1000))).rejects.toThrow('current-user response')
  })

  it('returns all owned and joined tenants with stable duplicate removal', async () => {
    const duplicate = { corpId: 'owned', corpName: 'Ignored Duplicate' }
    const joined = { corpId: 'joined', corpName: 'Joined Tenant' }
    const fetcher = vi.fn()
      .mockResolvedValueOnce(json({
        code: 200,
        msg: 'ok',
        data: corpData('owned', 'Owned Tenant', false, [], [duplicate, joined]),
      }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: corpData('joined', 'Joined Tenant', true) }))
    const client = new JdcloudClient('https://kindoucloud.com', fetcher as typeof fetch)
    const signal = AbortSignal.timeout(1000)
    await expect(client.getCorpList('token', signal)).resolves.toEqual({
      corpId: 'owned',
      corpName: 'Owned Tenant',
      corps: [
        { corpId: 'owned', corpName: 'Owned Tenant' },
        { corpId: 'joined', corpName: 'Joined Tenant' },
      ],
    })
    await expect(client.getCorpList('token', signal)).resolves.toEqual({
      corpId: 'joined',
      corpName: 'Joined Tenant',
      corps: [{ corpId: 'joined', corpName: 'Joined Tenant' }],
    })
  })

  it.each([
    [null, 'tenant-list response is invalid'],
    [[], 'tenant-list response is invalid'],
    [{}, 'has no current tenant'],
    [{ corpId: '' }, 'has no current tenant'],
    [{ corpId: 'current', corpList: [] }, 'has no name for the current tenant'],
    [{ corpId: 'current', corpList: [{ corpId: 'current', corpName: '' }] }, 'contains an invalid tenant'],
    [{ corpId: 'current', corpList: {} }, 'contains an invalid tenant list'],
    [{ corpId: 'current', corpList: [null] }, 'contains an invalid tenant'],
    [{ corpId: 'current', corpList: [[]] }, 'contains an invalid tenant'],
    [{ corpId: 'current', corpList: [{ corpId: '', corpName: 'Tenant' }] }, 'contains an invalid tenant'],
    [{ corpId: 'current', corpList: [{ corpId: 'current', corpName: 42 }] }, 'contains an invalid tenant'],
  ])('rejects an unusable tenant-list payload', async (data, message) => {
    const client = new JdcloudClient('https://kindoucloud.com', vi.fn(() => Promise.resolve(json({
      code: 200, msg: 'ok', data,
    }))))
    await expect(client.getCorpList('token', AbortSignal.timeout(1000))).rejects.toThrow(message)
  })

  it.each([
    ['string', 'corp/next'],
    ['object', { corpId: 'corp/next' }],
  ])('switches tenants when the backend confirms the encoded path identity as a %s', async (_format, data) => {
    const fetcher = vi.fn(() => Promise.resolve(json({ code: 200, msg: 'ok', data })))
    const client = new JdcloudClient('https://kindoucloud.com', fetcher)
    await expect(client.switchCorp('token', 'corp/next', AbortSignal.timeout(1000))).resolves.toBe('corp/next')
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('https://kindoucloud.com/api/system/corp/switchCorp/corp%2Fnext')
    expect(init).toMatchObject({ method: 'GET', headers: { authorization: 'token' }, cache: 'no-store' })
  })

  it.each([null, '', 'another-corp', {}, { corpId: '' }, { corpId: 'another-corp' }])(
    'rejects an unconfirmed tenant switch result %j',
    async (data) => {
      const client = new JdcloudClient('https://kindoucloud.com', vi.fn(() => Promise.resolve(json({
        code: 200, msg: 'ok', data,
      }))))
      await expect(client.switchCorp('token', 'corp-next', AbortSignal.timeout(1000)))
        .rejects.toThrow('did not confirm the requested tenant')
    },
  )

  it('rejects non-JSON, invalid, and message-less business responses', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response('not-json', { status: 502 }))
      .mockResolvedValueOnce(json('invalid'))
      .mockResolvedValueOnce(json(null))
      .mockResolvedValueOnce(json({}))
      .mockResolvedValueOnce(json({ code: '200' }))
      .mockResolvedValueOnce(json({ code: 500, data: null }))
      .mockResolvedValueOnce(json({ code: 400, msg: '', data: null }))
    const client = new JdcloudClient('https://kindoucloud.com', fetcher as typeof fetch)
    const signal = AbortSignal.timeout(1000)
    await expect(client.getCorpList('token', signal)).rejects.toThrow('non-JSON response with HTTP 502')
    for (let index = 0; index < 4; index += 1) {
      await expect(client.getCorpList('token', signal)).rejects.toThrow('invalid response')
    }
    await expect(client.getCorpList('token', signal)).rejects.toEqual(expect.objectContaining({
      name: 'JdcloudApiError', code: 500, message: 'JDCloud request failed with code 500',
    }))
    await expect(client.getCorpList('token', signal)).rejects.toEqual(expect.objectContaining({
      name: 'JdcloudApiError', code: 400, message: 'JDCloud request failed with code 400',
    }))
  })
})

describe('JDCloud authentication controller', () => {
  it('does not fall back to the process-wide login outside a browser request', async () => {
    const { ctx } = await bootWithBrowserSession(vi.fn() as typeof fetch)
    await ctx.credentials.modifyRecord(credentialKey('jdcloud-auth-controller', 'login'), () => Promise.resolve({
      kind: 'grant',
      payload: {
        version: 4,
        baseUrl: 'https://kindoucloud.com',
        token: 'legacy-token',
        userId: 'legacy-id',
        username: 'legacy-user',
        corpId: 'corp-current',
        corpName: 'Current Tenant',
        corps: [{ corpId: 'corp-current', corpName: 'Current Tenant' }],
        systemAdministrator: false,
      },
    }))
    await expect(ctx.jdcloudAuthController.status())
      .rejects.toThrow('JDCloud authentication requires a browser session')
  })

  it.each<BrowserSessionTransport>(['cookie', 'bearer'])(
    'keeps browser logins and logout records independent with %s sessions',
    async (transport) => {
      const fetcher = vi.fn(async (url: string | URL) => {
        const pathname = new URL(url).pathname
        if (pathname.endsWith('/oauth/login')) return json({ code: 200, msg: 'ok', data: { token: 'bearer token' } })
        if (pathname.endsWith('/getCorpList')) return json({ code: 200, msg: 'ok', data: corpData() })
        if (pathname.endsWith('/currentUser')) return json({ code: 200, msg: 'ok', data: currentUserData() })
        throw new Error(`unexpected JDCloud path ${pathname}`)
      })
      const { ctx, browserSession } = await bootWithBrowserSession(fetcher as typeof fetch, transport)
      const firstRequest = browserRequest(browserSession, 'harness.example', transport)
      const secondRequest = browserRequest(browserSession, 'harness.example', transport)
      let firstId = ''
      let secondId = ''

      await browserSession.run(firstRequest, async () => {
        firstId = browserSession.currentIdRequired()
        await ctx.jdcloudAuthController.login({
          baseUrl: 'https://kindoucloud.com', username: 'user', password: 'secret',
        }, AbortSignal.timeout(1000))
      })
      await browserSession.run(secondRequest, async () => {
        secondId = browserSession.currentIdRequired()
        await ctx.jdcloudAuthController.login({
          baseUrl: 'https://kindoucloud.com', username: 'user', password: 'secret',
        }, AbortSignal.timeout(1000))
      })

      expect(firstId).not.toBe(secondId)
      const firstKey = credentialKey('jdcloud-auth-controller', `login-${createHash('sha256').update(firstId).digest('hex')}`)
      const secondKey = credentialKey('jdcloud-auth-controller', `login-${createHash('sha256').update(secondId).digest('hex')}`)
      expect(await ctx.credentials.readRecord(firstKey)).toBeDefined()
      expect(await ctx.credentials.readRecord(secondKey)).toBeDefined()

      await browserSession.run(firstRequest, () => ctx.jdcloudAuthController.logout())
      await expect(browserSession.run(firstRequest, () => ctx.jdcloudAuthController.status()))
        .resolves.toMatchObject({ authenticated: false })
      await expect(browserSession.run(secondRequest, () => ctx.jdcloudAuthController.status()))
        .resolves.toMatchObject({ authenticated: true, username: 'user' })
    },
  )

  it('uses an empty initial address for omitted or blank configuration', async () => {
    const omitted = await boot(vi.fn() as typeof fetch, {})
    expect(await omitted.jdcloudAuthController.status()).toEqual({ authenticated: false, baseUrl: '' })
    const blank = await boot(vi.fn() as typeof fetch, { defaultBaseUrl: '   ', requestTimeoutMs: 1000 })
    expect(await blank.jdcloudAuthController.status()).toEqual({ authenticated: false, baseUrl: '' })
  })

  it('retains the constructor timeout default for direct service assembly', async () => {
    vi.stubGlobal('fetch', vi.fn())
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(MemoryCredentials)
    const controller = new JdcloudAuthController(ctx, {})
    expect(await controller.status()).toEqual({ authenticated: false, baseUrl: '' })
  })

  it('upgrades a version-3 stored login with the current tenant permission', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: currentUserData('corp-current', true) }))
    const ctx = await boot(fetcher as typeof fetch)
    const key = credentialKey('jdcloud-auth-controller', 'login')
    await ctx.credentials.modifyRecord(key, () => Promise.resolve({
      kind: 'grant',
      payload: {
        version: 3,
        baseUrl: 'https://kindoucloud.com',
        token: 'legacy-token',
        username: 'legacy-user',
        corpId: 'corp-current',
        corpName: 'Current Tenant',
        corps: [{ corpId: 'corp-current', corpName: 'Current Tenant' }],
      },
    }))

    await expect(ctx.jdcloudAuthController.status()).resolves.toMatchObject({
      authenticated: true,
      username: 'legacy-user',
      systemAdministrator: true,
    })
    await expect(ctx.credentials.readRecord(key)).resolves.toMatchObject({
      kind: 'grant',
      payload: { version: 4, systemAdministrator: true },
    })
    expect(fetcher).toHaveBeenCalledOnce()
  })

  it.each([
    [{ baseUrl: 'https://kindoucloud.com', username: ' ', password: 'secret' }],
    [{ baseUrl: 'https://kindoucloud.com', username: 'user', password: '' }],
  ])('rejects incomplete login credentials', async (request) => {
    const ctx = await boot(vi.fn() as typeof fetch)
    await expect(ctx.jdcloudAuthController.login(request, AbortSignal.timeout(1000)))
      .rejects.toMatchObject({ code: 'gateway/bad-request' })
  })

  it('rejects an invalid login service address', async () => {
    const ctx = await boot(vi.fn() as typeof fetch)
    await expect(ctx.jdcloudAuthController.login({
      baseUrl: 'relative', username: 'user', password: 'secret',
    }, AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'gateway/bad-request' })
  })

  it('stores only the validated Host login and reports redacted state', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: { token: 'bearer token' } }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: corpData('corp-beta', 'Beta Tenant') }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: currentUserData('corp-beta', true) }))
    const ctx = await boot(fetcher as typeof fetch)
    expect(await ctx.jdcloudAuthController.status()).toEqual({ authenticated: false, baseUrl: 'https://kindoucloud.com' })
    await expect(ctx.jdcloudAuthController.login({
      baseUrl: 'https://beta.kindoucloud.com/', username: 'user', password: 'secret',
    } satisfies JdcloudLoginRequest, AbortSignal.timeout(1000)))
      .resolves.toEqual({
        authenticated: true,
        baseUrl: 'https://beta.kindoucloud.com',
        username: 'user',
        corpId: 'corp-beta',
        corpName: 'Beta Tenant',
        corps: [{ corpId: 'corp-beta', corpName: 'Beta Tenant' }],
        systemAdministrator: true,
      })
    expect(await ctx.jdcloudAuthController.status())
      .toEqual({
        authenticated: true,
        baseUrl: 'https://beta.kindoucloud.com',
        username: 'user',
        corpId: 'corp-beta',
        corpName: 'Beta Tenant',
        corps: [{ corpId: 'corp-beta', corpName: 'Beta Tenant' }],
        systemAdministrator: true,
      })
    expect(await ctx.credentials.readRecord(credentialKey('jdcloud-auth-controller', 'login'))).toEqual({
      kind: 'grant',
      payload: {
        version: 4,
        baseUrl: 'https://beta.kindoucloud.com',
        token: 'bearer token',
        userId: 'id-user',
        username: 'user',
        corpId: 'corp-beta',
        corpName: 'Beta Tenant',
        corps: [{ corpId: 'corp-beta', corpName: 'Beta Tenant' }],
        systemAdministrator: true,
      },
    })
    const [tenantUrl, tenantInit] = fetcher.mock.calls[1] as unknown as [string, RequestInit]
    expect(new URL(tenantUrl).pathname).toBe('/api/system/corp/getCorpList')
    expect(tenantInit.headers).toEqual({ authorization: 'bearer token' })
  })

  it('switches a transferred token to its tenant-list selection before storing the login', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: corpData('corp-beta', 'Beta Tenant') }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: { corpId: 'corp-beta' } }))
      .mockResolvedValueOnce(json({
        code: 200,
        msg: 'ok',
        data: currentUserData('corp-beta', true, 'transfer-user'),
      }))
    const ctx = await boot(fetcher as typeof fetch)
    await ctx.credentials.modifyRecord(credentialKey('jdcloud-auth-controller', 'login'), () => Promise.resolve({
      kind: 'grant',
      payload: {
        version: 3,
        baseUrl: 'https://kindoucloud.com',
        token: 'old-token',
        username: 'old-user',
        corpId: 'old-corp',
        corpName: 'Old Tenant',
        corps: [{ corpId: 'old-corp', corpName: 'Old Tenant' }],
      },
    }))
    await expect(ctx.jdcloudAuthController.loginWithToken({
      baseUrl: 'https://kindoucloud.com/',
      token: ' transferred-token ',
    }, AbortSignal.timeout(1000))).resolves.toEqual({
      authenticated: true,
      baseUrl: 'https://kindoucloud.com',
      username: 'transfer-user',
      corpId: 'corp-beta',
      corpName: 'Beta Tenant',
      corps: [{ corpId: 'corp-beta', corpName: 'Beta Tenant' }],
      systemAdministrator: true,
    })
    expect(await ctx.credentials.readRecord(credentialKey('jdcloud-auth-controller', 'login'))).toMatchObject({
      kind: 'grant',
      payload: { token: 'transferred-token', username: 'transfer-user', corpId: 'corp-beta' },
    })
    expect(fetcher.mock.calls.map(call => new URL(String(call[0])).pathname)).toEqual([
      '/api/system/corp/getCorpList',
      '/api/system/corp/switchCorp/corp-beta',
      '/api/oauth/currentUser',
    ])
  })

  it('accepts a transfer address when the default differs', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: corpData('corp-a', 'Tenant A') }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: 'corp-a' }))
      .mockResolvedValueOnce(json({
        code: 200, msg: 'ok', data: {
          userInfo: { id: 'transfer-user', realName: 'Transferred User', corpId: 'corp-a' },
          userPermission: { systemAdministrator: false },
        },
      }))
    const ctx = await boot(fetcher as typeof fetch, { defaultBaseUrl: 'https://kindoucloud.com' })
    await expect(ctx.jdcloudAuthController.loginWithToken({
      baseUrl: 'https://transfer.kindoucloud.com', token: 'token',
    }, AbortSignal.timeout(1000))).resolves.toMatchObject({ username: 'Transferred User', corpId: 'corp-a' })
  })

  it.each([
    { baseUrl: 'relative', token: 'token' },
    { baseUrl: 'https://kindoucloud.com', token: ' ' },
  ])('clears the previous login and rejects invalid transfer information %#', async (request) => {
    const fetcher = vi.fn()
    const ctx = await boot(fetcher as typeof fetch)
    await ctx.credentials.modifyRecord(credentialKey('jdcloud-auth-controller', 'login'), () => Promise.resolve({
      kind: 'grant',
      payload: {
        version: 3,
        baseUrl: 'https://kindoucloud.com',
        token: 'old-token',
        username: 'old-user',
        corpId: 'old-corp',
        corpName: 'Old Tenant',
        corps: [{ corpId: 'old-corp', corpName: 'Old Tenant' }],
      },
    }))
    await expect(ctx.jdcloudAuthController.loginWithToken(request, AbortSignal.timeout(1000)))
      .rejects.toMatchObject({ code: 'gateway/bad-request' })
    expect(await ctx.credentials.readRecord(credentialKey('jdcloud-auth-controller', 'login'))).toBeUndefined()
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('rejects a transferred token whose currentUser and tenant list disagree', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: corpData('corp-b', 'Tenant B') }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: 'corp-b' }))
      .mockResolvedValueOnce(json({
        code: 200, msg: 'ok', data: currentUserData('corp-a'),
      }))
    const ctx = await boot(fetcher as typeof fetch)
    await expect(ctx.jdcloudAuthController.loginWithToken({
      baseUrl: 'https://kindoucloud.com', token: 'token',
    }, AbortSignal.timeout(1000))).rejects.toMatchObject({ code: 'jdcloud/auth-failed' })
    expect((await ctx.jdcloudAuthController.status()).authenticated).toBe(false)
  })

  it('sends authenticated Host requests without exposing the stored token', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: { token: 'bearer token' } }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: corpData() }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: currentUserData('corp-current', true) }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: { menuList: ['menu'] } }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: { id: 'created' } }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: { id: 'updated' } }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: true }))
    const ctx = await boot(fetcher as typeof fetch)
    const signal = AbortSignal.timeout(1000)
    await ctx.jdcloudAuthController.login({
      baseUrl: 'https://kindoucloud.com', username: 'user', password: 'secret',
    }, signal)

    await expect(ctx.jdcloudAuthController.requestAuthenticated({
      path: '/api/oauth/currentUser?include=menu', method: 'GET',
    }, signal)).resolves.toEqual({ menuList: ['menu'] })
    for (const [method, body, expected] of [
      ['POST', { name: 'created' }, { id: 'created' }],
      ['PUT', { name: 'updated' }, { id: 'updated' }],
      ['DELETE', { id: 'deleted' }, true],
    ] as const) {
      await expect(ctx.jdcloudAuthController.requestAuthenticated({
        path: '/api/visualdev/form/action', method, body,
      }, signal)).resolves.toEqual(expected)
    }

    const [getUrl, getInit] = fetcher.mock.calls[3] as unknown as [string, RequestInit]
    const parsedGetUrl = new URL(getUrl)
    expect(parsedGetUrl.pathname).toBe('/api/oauth/currentUser')
    expect(parsedGetUrl.searchParams.get('include')).toBe('menu')
    expect(parsedGetUrl.searchParams.get('n')).toMatch(/^\d+$/)
    expect(getInit).toMatchObject({
      method: 'GET', headers: { authorization: 'bearer token' }, cache: 'no-store',
    })
    expect(getInit.body).toBeUndefined()
    for (const [index, method, body] of [
      [4, 'POST', { name: 'created' }],
      [5, 'PUT', { name: 'updated' }],
      [6, 'DELETE', { id: 'deleted' }],
    ] as const) {
      const [, init] = fetcher.mock.calls[index] as unknown as [string, RequestInit]
      expect(init).toMatchObject({
        method,
        headers: { authorization: 'bearer token', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      expect(init.cache).toBeUndefined()
    }
  })

  it('returns a browser-safe writable-menu list through the authenticated Remote method', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: { token: 'bearer token' } }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: corpData() }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: currentUserData() }))
      .mockResolvedValueOnce(json({
        code: 200,
        msg: 'ok',
        data: {
          userInfo: { corpId: 'corp-current' },
          userPermission: { systemAdministrator: false },
          menuList: [
            {
              id: 'leave',
              parentId: '-1',
              fullName: '请假申请',
              type: 4,
              icon: 'iconfont icon-wo',
              agentPermissions: ['addData'],
            },
            {
              id: 'read-only',
              parentId: '-1',
              fullName: '只读表单',
              type: 3,
            },
          ],
        },
      }))
    const ctx = await boot(fetcher as typeof fetch)
    const signal = AbortSignal.timeout(1000)
    await ctx.jdcloudAuthController.login({
      baseUrl: 'https://kindoucloud.com', username: 'user', password: 'secret',
    }, signal)

    await expect(ctx.jdcloudAuthController.writableMenus(signal)).resolves.toEqual({
      baseUrl: 'https://kindoucloud.com',
      corpId: 'corp-current',
      menus: [{
        menuId: 'leave',
        fullName: '请假申请',
        path: '请假申请',
        type: 4,
        icon: 'iconfont icon-wo',
        agentPermissions: ['addData'],
      }],
    })
    const [url, init] = fetcher.mock.calls[3] as unknown as [string, RequestInit]
    expect(new URL(url).pathname).toBe('/api/oauth/currentUser')
    expect(init).toMatchObject({ headers: { authorization: 'bearer token' }, cache: 'no-store' })
  })

  it('requires a stored login for authenticated Host requests', async () => {
    const fetcher = vi.fn()
    const ctx = await boot(fetcher as typeof fetch)
    await expect(ctx.jdcloudAuthController.requestAuthenticated({
      path: '/api/oauth/currentUser', method: 'GET',
    }, AbortSignal.timeout(1000))).rejects.toMatchObject({
      code: 'jdcloud/auth-required', details: { reason: 'missing' },
    })
    expect(fetcher).not.toHaveBeenCalled()
  })

  it('sends one authenticated multipart file without overriding the FormData boundary', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: { token: 'bearer token' } }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: corpData() }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: currentUserData() }))
      .mockResolvedValueOnce(json({
        code: 200,
        msg: 'ok',
        data: { name: 'receipt.png', url: '/api/file/dowloadFile/corp-current/file-1' },
      }))
    const ctx = await boot(fetcher as typeof fetch)
    const signal = AbortSignal.timeout(1000)
    await ctx.jdcloudAuthController.login({
      baseUrl: 'https://kindoucloud.com', username: 'user', password: 'secret',
    }, signal)

    await expect(ctx.jdcloudAuthController.requestAuthenticated({
      path: '/api/file/uploader',
      method: 'POST',
      multipartFile: {
        name: 'receipt.png',
        mediaType: 'image/png',
        data: Uint8Array.from([1, 2, 3]),
      },
    }, signal)).resolves.toEqual({
      name: 'receipt.png',
      url: '/api/file/dowloadFile/corp-current/file-1',
    })

    const [url, init] = fetcher.mock.calls[3] as unknown as [string, RequestInit]
    expect(new URL(url).pathname).toBe('/api/file/uploader')
    expect(init.method).toBe('POST')
    expect(init.headers).toEqual({ authorization: 'bearer token' })
    expect(init.body).toBeInstanceOf(FormData)
    const form = init.body as FormData
    const file = form.get('file')
    expect(file).toBeInstanceOf(File)
    expect(file).toMatchObject({ name: 'receipt.png', type: 'image/png', size: 3 })
    expect(Array.from(new Uint8Array(await (file as File).arrayBuffer()))).toEqual([1, 2, 3])
  })

  it('streams one authenticated multipart file with an exact content length', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: { token: 'bearer token' } }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: corpData() }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: currentUserData() }))
      .mockResolvedValueOnce(json({
        code: 200,
        msg: 'ok',
        data: { name: '熊香玉简历(2)(1).pdf', url: '/api/file/dowloadFile/corp-current/file-2' },
      }))
    const ctx = await boot(fetcher as typeof fetch)
    const signal = AbortSignal.timeout(1000)
    await ctx.jdcloudAuthController.login({
      baseUrl: 'https://kindoucloud.com', username: 'user', password: 'secret',
    }, signal)

    await expect(ctx.jdcloudAuthController.requestAuthenticated({
      path: '/api/file/uploader',
      method: 'POST',
      multipartFile: {
        name: '熊香玉简历(2)(1)"\r\nX-Test: injected.pdf',
        mediaType: 'application/pdf',
        bytes: 3,
        stream: (async function* () {
          yield Uint8Array.from([1, 2])
          yield Uint8Array.from([3])
        })(),
      },
    }, signal)).resolves.toEqual({
      name: '熊香玉简历(2)(1).pdf',
      url: '/api/file/dowloadFile/corp-current/file-2',
    })

    const [, init] = fetcher.mock.calls[3] as unknown as [string, RequestInit & { duplex?: string }]
    const headers = init.headers as Record<string, string>
    const contentType = headers['content-type']
    const boundary = contentType?.slice('multipart/form-data; boundary='.length)
    expect(boundary).toBeTruthy()
    expect(init.duplex).toBe('half')
    expect(init.body).toBeInstanceOf(ReadableStream)
    const body = new Uint8Array(await new Response(init.body).arrayBuffer())
    const encoder = new TextEncoder()
    const prefix = encoder.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="熊香玉简历(2)(1)\\"__X-Test: injected.pdf"\r\n`
      + 'Content-Type: application/pdf\r\n\r\n',
    )
    const suffix = encoder.encode(`\r\n--${boundary}--\r\n`)
    expect(body).toEqual(Uint8Array.from([...prefix, 1, 2, 3, ...suffix]))
    expect(headers['content-length']).toBe(String(body.byteLength))
  })

  it('rejects authenticated Host requests outside the JDCloud API path', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: { token: 'bearer token' } }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: corpData() }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: currentUserData() }))
    const ctx = await boot(fetcher as typeof fetch)
    const signal = AbortSignal.timeout(1000)
    await ctx.jdcloudAuthController.login({
      baseUrl: 'https://kindoucloud.com', username: 'user', password: 'secret',
    }, signal)
    for (const path of ['/oauth/currentUser', 'https://example.com/api/currentUser', '/api/../oauth/currentUser']) {
      await expect(ctx.jdcloudAuthController.requestAuthenticated({
        path: path as JdcloudAuthenticatedRequest['path'], method: 'GET',
      }, signal)).rejects.toThrow('must start with /api/')
    }
    expect(fetcher).toHaveBeenCalledTimes(3)
  })

  it.each([600, 601, 602])('deletes an expired login when an authenticated Host request returns code %i', async (code) => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: { token: 'bearer token' } }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: corpData() }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: currentUserData() }))
      .mockResolvedValueOnce(json({ code, msg: 'token expired', data: null }))
    const ctx = await boot(fetcher as typeof fetch)
    const signal = AbortSignal.timeout(1000)
    await ctx.jdcloudAuthController.login({
      baseUrl: 'https://kindoucloud.com', username: 'user', password: 'secret',
    }, signal)
    await expect(ctx.jdcloudAuthController.requestAuthenticated({
      path: '/api/oauth/currentUser', method: 'GET',
    }, signal)).rejects.toMatchObject({
      code: 'jdcloud/auth-required', details: { reason: 'expired' },
    })
    expect((await ctx.jdcloudAuthController.status()).authenticated).toBe(false)
  })

  it('keeps the login and preserves ordinary JDCloud business errors for Host callers', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: { token: 'bearer token' } }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: corpData() }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: currentUserData() }))
      .mockResolvedValueOnce(json({ code: 409, msg: 'operation denied', data: null }))
    const ctx = await boot(fetcher as typeof fetch)
    const signal = AbortSignal.timeout(1000)
    await ctx.jdcloudAuthController.login({
      baseUrl: 'https://kindoucloud.com', username: 'user', password: 'secret',
    }, signal)
    const error = await ctx.jdcloudAuthController.requestAuthenticated({
      path: '/api/visualdev/form/action', method: 'POST', body: {},
    }, signal).catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(JdcloudApiError)
    expect(error).toMatchObject({ code: 409, message: 'operation denied' })
    expect((await ctx.jdcloudAuthController.status()).authenticated).toBe(true)
  })

  it('switches to an available tenant, confirms it, and keeps the login page hidden', async () => {
    const next = { corpId: 'corp-next', corpName: 'Next Tenant' }
    const nextUsername = 'next-tenant-user'
    const fetcher = vi.fn()
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: { token: 'bearer token' } }))
      .mockResolvedValueOnce(json({
        code: 200, msg: 'ok', data: corpData('corp-current', 'Current Tenant', false, [next]),
      }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: currentUserData('corp-current') }))
      .mockResolvedValueOnce(json({ code: 200, msg: '切换成功', data: { corpId: next.corpId } }))
      .mockResolvedValueOnce(json({
        code: 200, msg: 'ok', data: corpData(next.corpId, next.corpName, false, [
          { corpId: 'corp-current', corpName: 'Current Tenant' },
        ]),
      }))
      .mockResolvedValueOnce(json({
        code: 200, msg: 'ok', data: currentUserData(next.corpId, true, nextUsername),
      }))
    const ctx = await boot(fetcher as typeof fetch)
    await ctx.jdcloudAuthController.login({
      baseUrl: 'https://kindoucloud.com', username: 'user', password: 'secret',
    }, AbortSignal.timeout(1000))

    await expect(ctx.jdcloudAuthController.switchCorp(next.corpId, AbortSignal.timeout(1000))).resolves.toEqual({
      authenticated: true,
      baseUrl: 'https://kindoucloud.com',
      username: nextUsername,
      corpId: next.corpId,
      corpName: next.corpName,
      corps: [next, { corpId: 'corp-current', corpName: 'Current Tenant' }],
      systemAdministrator: true,
    })
    const [switchUrl, switchInit] = fetcher.mock.calls[3] as unknown as [string, RequestInit]
    expect(new URL(switchUrl).pathname).toBe('/api/system/corp/switchCorp/corp-next')
    expect(switchInit.headers).toEqual({ authorization: 'bearer token' })
    expect((await ctx.jdcloudAuthController.status()).authenticated).toBe(true)
  })

  it('does not call JDCloud when selecting the current tenant and rejects unknown tenants', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: { token: 'bearer token' } }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: corpData() }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: currentUserData() }))
    const ctx = await boot(fetcher as typeof fetch)
    await ctx.jdcloudAuthController.login({
      baseUrl: 'https://kindoucloud.com', username: 'user', password: 'secret',
    }, AbortSignal.timeout(1000))
    await expect(ctx.jdcloudAuthController.switchCorp('corp-current', AbortSignal.timeout(1000)))
      .resolves.toMatchObject({ authenticated: true, corpId: 'corp-current' })
    await expect(ctx.jdcloudAuthController.switchCorp('unknown', AbortSignal.timeout(1000)))
      .rejects.toMatchObject({ code: 'gateway/bad-request' })
    expect(fetcher).toHaveBeenCalledTimes(3)
  })

  it('requires a stored login before switching tenants', async () => {
    const ctx = await boot(vi.fn() as typeof fetch)
    await expect(ctx.jdcloudAuthController.switchCorp('corp-next', AbortSignal.timeout(1000)))
      .rejects.toMatchObject({ code: 'jdcloud/auth-required', details: { reason: 'missing' } })
  })

  it.each([600, 601, 602])('deletes an expired login when tenant switch returns code %i', async (code) => {
    const next = { corpId: 'corp-next', corpName: 'Next Tenant' }
    const fetcher = vi.fn()
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: { token: 'bearer token' } }))
      .mockResolvedValueOnce(json({
        code: 200, msg: 'ok', data: corpData('corp-current', 'Current Tenant', false, [next]),
      }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: currentUserData('corp-current') }))
      .mockResolvedValueOnce(json({ code, msg: 'token expired', data: null }))
    const ctx = await boot(fetcher as typeof fetch)
    await ctx.jdcloudAuthController.login({
      baseUrl: 'https://kindoucloud.com', username: 'user', password: 'secret',
    }, AbortSignal.timeout(1000))
    await expect(ctx.jdcloudAuthController.switchCorp(next.corpId, AbortSignal.timeout(1000)))
      .rejects.toMatchObject({ code: 'jdcloud/auth-required', details: { reason: 'expired' } })
    expect((await ctx.jdcloudAuthController.status()).authenticated).toBe(false)
  })

  it('keeps the login and current tenant after an ordinary switch failure', async () => {
    const next = { corpId: 'corp-next', corpName: 'Next Tenant' }
    const fetcher = vi.fn()
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: { token: 'bearer token' } }))
      .mockResolvedValueOnce(json({
        code: 200, msg: 'ok', data: corpData('corp-current', 'Current Tenant', false, [next]),
      }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: currentUserData('corp-current') }))
      .mockResolvedValueOnce(json({ code: 500, msg: 'switch failed', data: null }))
    const ctx = await boot(fetcher as typeof fetch)
    await ctx.jdcloudAuthController.login({
      baseUrl: 'https://kindoucloud.com', username: 'user', password: 'secret',
    }, AbortSignal.timeout(1000))
    await expect(ctx.jdcloudAuthController.switchCorp(next.corpId, AbortSignal.timeout(1000)))
      .rejects.toMatchObject({ code: 'jdcloud/switch-failed', details: { code: 500 } })
    await expect(ctx.jdcloudAuthController.status()).resolves.toMatchObject({
      authenticated: true, corpId: 'corp-current',
    })
  })

  it('keeps the current tenant when confirmation reports another tenant', async () => {
    const next = { corpId: 'corp-next', corpName: 'Next Tenant' }
    const fetcher = vi.fn()
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: { token: 'bearer token' } }))
      .mockResolvedValueOnce(json({
        code: 200, msg: 'ok', data: corpData('corp-current', 'Current Tenant', false, [next]),
      }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: currentUserData('corp-current') }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: next.corpId }))
      .mockResolvedValueOnce(json({
        code: 200, msg: 'ok', data: corpData('corp-current', 'Current Tenant', false, [next]),
      }))
    const ctx = await boot(fetcher as typeof fetch)
    await ctx.jdcloudAuthController.login({
      baseUrl: 'https://kindoucloud.com', username: 'user', password: 'secret',
    }, AbortSignal.timeout(1000))
    await expect(ctx.jdcloudAuthController.switchCorp(next.corpId, AbortSignal.timeout(1000)))
      .rejects.toMatchObject({ code: 'jdcloud/switch-failed', details: { code: null } })
    await expect(ctx.jdcloudAuthController.status()).resolves.toMatchObject({ corpId: 'corp-current' })
  })

  it('does not recreate a login deleted while a tenant switch is in flight', async () => {
    const next = { corpId: 'corp-next', corpName: 'Next Tenant' }
    let resolveConfirmation: ((response: Response) => void) | undefined
    const confirmation = new Promise<Response>((resolve) => { resolveConfirmation = resolve })
    const fetcher = vi.fn()
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: { token: 'bearer token' } }))
      .mockResolvedValueOnce(json({
        code: 200, msg: 'ok', data: corpData('corp-current', 'Current Tenant', false, [next]),
      }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: currentUserData('corp-current') }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: next.corpId }))
      .mockReturnValueOnce(confirmation)
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: currentUserData(next.corpId) }))
    const ctx = await boot(fetcher as typeof fetch)
    await ctx.jdcloudAuthController.login({
      baseUrl: 'https://kindoucloud.com', username: 'user', password: 'secret',
    }, AbortSignal.timeout(1000))
    const pending = ctx.jdcloudAuthController.switchCorp(next.corpId, AbortSignal.timeout(1000))
    await vi.waitFor(() => { expect(fetcher).toHaveBeenCalledTimes(5) })
    await ctx.credentials.deleteRecord(credentialKey('jdcloud-auth-controller', 'login'))
    resolveConfirmation?.(json({ code: 200, msg: 'ok', data: corpData(next.corpId, next.corpName) }))
    await expect(pending).rejects.toMatchObject({ code: 'jdcloud/switch-failed' })
    expect(await ctx.credentials.readRecord(credentialKey('jdcloud-auth-controller', 'login'))).toBeUndefined()
  })

  it('does not overwrite another login committed while a tenant switch is in flight', async () => {
    const next = { corpId: 'corp-next', corpName: 'Next Tenant' }
    let resolveConfirmation: ((response: Response) => void) | undefined
    const confirmation = new Promise<Response>((resolve) => { resolveConfirmation = resolve })
    const fetcher = vi.fn()
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: { token: 'bearer token' } }))
      .mockResolvedValueOnce(json({
        code: 200, msg: 'ok', data: corpData('corp-current', 'Current Tenant', false, [next]),
      }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: currentUserData('corp-current') }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: next.corpId }))
      .mockReturnValueOnce(confirmation)
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: currentUserData(next.corpId) }))
    const ctx = await boot(fetcher as typeof fetch)
    await ctx.jdcloudAuthController.login({
      baseUrl: 'https://kindoucloud.com', username: 'user', password: 'secret',
    }, AbortSignal.timeout(1000))
    const pending = ctx.jdcloudAuthController.switchCorp(next.corpId, AbortSignal.timeout(1000))
    await vi.waitFor(() => { expect(fetcher).toHaveBeenCalledTimes(5) })
    await ctx.credentials.modifyRecord(credentialKey('jdcloud-auth-controller', 'login'), () => Promise.resolve({
      kind: 'grant',
      payload: {
        version: 4,
        baseUrl: 'https://kindoucloud.com',
        token: 'another token',
        userId: 'other-id',
        username: 'other-user',
        corpId: 'other-corp',
        corpName: 'Other Tenant',
        corps: [{ corpId: 'other-corp', corpName: 'Other Tenant' }],
        systemAdministrator: false,
      },
    }))
    resolveConfirmation?.(json({ code: 200, msg: 'ok', data: corpData(next.corpId, next.corpName) }))
    await expect(pending).rejects.toMatchObject({ code: 'jdcloud/switch-failed' })
    await expect(ctx.jdcloudAuthController.status()).resolves.toMatchObject({
      username: 'other-user', corpId: 'other-corp',
    })
  })

  it('synchronizes tenant state during prompt admission when the backend selection changes', async () => {
    const next = { corpId: 'corp-next', corpName: 'Next Tenant' }
    const current = { corpId: 'corp-current', corpName: 'Current Tenant' }
    const fetcher = vi.fn()
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: { token: 'bearer token' } }))
      .mockResolvedValueOnce(json({
        code: 200, msg: 'ok', data: corpData(current.corpId, current.corpName, false, [next]),
      }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: currentUserData(current.corpId) }))
      .mockResolvedValueOnce(json({
        code: 200, msg: 'ok', data: corpData(next.corpId, next.corpName, false, [current]),
      }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: currentUserData(next.corpId, true) }))
    const ctx = await boot(fetcher as typeof fetch)
    await ctx.jdcloudAuthController.login({
      baseUrl: 'https://kindoucloud.com', username: 'user', password: 'secret',
    }, AbortSignal.timeout(1000))
    const nextAdmission = vi.fn(() => Promise.resolve())
    await ctx.waterfall('api-session/prompt-admission', {
      sessionId: 'session-test' as never, signal: AbortSignal.timeout(1000),
    }, nextAdmission)
    expect(nextAdmission).toHaveBeenCalledOnce()
    await expect(ctx.jdcloudAuthController.status()).resolves.toMatchObject({
      corpId: next.corpId,
      corpName: next.corpName,
      corps: [next, current],
      systemAdministrator: true,
    })
  })

  it.each([
    ['deleted', undefined],
    ['replaced', {
      kind: 'grant' as const,
      payload: {
        version: 4,
        baseUrl: 'https://kindoucloud.com',
        token: 'another token',
        username: 'other-user',
        corpId: 'other-corp',
        corpName: 'Other Tenant',
        corps: [{ corpId: 'other-corp', corpName: 'Other Tenant' }],
        systemAdministrator: false,
      },
    }],
  ])('does not overwrite a %s login during prompt tenant synchronization', async (_name, replacement) => {
    const next = { corpId: 'corp-next', corpName: 'Next Tenant' }
    let resolveValidation: ((response: Response) => void) | undefined
    const validation = new Promise<Response>((resolve) => { resolveValidation = resolve })
    const fetcher = vi.fn()
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: { token: 'bearer token' } }))
      .mockResolvedValueOnce(json({
        code: 200, msg: 'ok', data: corpData('corp-current', 'Current Tenant', false, [next]),
      }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: currentUserData('corp-current') }))
      .mockReturnValueOnce(validation)
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: currentUserData(next.corpId) }))
    const ctx = await boot(fetcher as typeof fetch)
    const key = credentialKey('jdcloud-auth-controller', 'login')
    await ctx.jdcloudAuthController.login({
      baseUrl: 'https://kindoucloud.com', username: 'user', password: 'secret',
    }, AbortSignal.timeout(1000))
    const nextAdmission = vi.fn(() => Promise.resolve())
    const pending = ctx.waterfall('api-session/prompt-admission', {
      sessionId: 'session-test' as never, signal: AbortSignal.timeout(1000),
    }, nextAdmission)
    await vi.waitFor(() => { expect(fetcher).toHaveBeenCalledTimes(4) })
    if (replacement === undefined) {
      await ctx.credentials.deleteRecord(key)
    } else {
      await ctx.credentials.modifyRecord(key, () => Promise.resolve(replacement))
    }
    resolveValidation?.(json({ code: 200, msg: 'ok', data: corpData(next.corpId, next.corpName) }))
    await pending
    expect(nextAdmission).toHaveBeenCalledOnce()
    expect(await ctx.credentials.readRecord(key)).toEqual(replacement)
  })

  it('admits a prompt after validation and deletes the login on logout', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: { token: 'bearer token' } }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: corpData() }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: currentUserData() }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: corpData() }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: currentUserData() }))
    const ctx = await boot(fetcher as typeof fetch, {
      defaultBaseUrl: 'https://kindoucloud.com', requestTimeoutMs: 1000,
    })
    await ctx.jdcloudAuthController.login({
      baseUrl: 'https://kindoucloud.com', username: ' user ', password: 'secret',
    }, AbortSignal.timeout(1000))
    const next = vi.fn(() => Promise.resolve())
    await ctx.waterfall('api-session/prompt-admission', {
      sessionId: 'session-test' as never, signal: AbortSignal.timeout(1000),
    }, next)
    expect(next).toHaveBeenCalledOnce()
    await expect(ctx.jdcloudAuthController.logout()).resolves.toEqual({
      authenticated: false, baseUrl: 'https://kindoucloud.com',
    })
    expect(await ctx.credentials.readRecord(credentialKey('jdcloud-auth-controller', 'login'))).toBeUndefined()
  })

  it('rejects prompt admission while no login is stored', async () => {
    const ctx = await boot(vi.fn() as typeof fetch)
    await expect(ctx.waterfall('api-session/prompt-admission', {
      sessionId: 'session-test' as never, signal: AbortSignal.timeout(1000),
    }, () => Promise.resolve())).rejects.toMatchObject({
      code: 'jdcloud/auth-required', details: { reason: 'missing' },
    })
  })

  it('requires the current tenant to be a system administrator for model selection', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: { token: 'ordinary-token' } }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: corpData() }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: currentUserData() }))
    const ctx = await boot(fetcher as typeof fetch)
    await ctx.jdcloudAuthController.login({
      baseUrl: 'https://kindoucloud.com', username: 'user', password: 'secret',
    }, AbortSignal.timeout(1000))

    await expect(ctx.waterfall('api-session/model-selection-admission', {
      sessionId: 'session-test' as never,
      provider: 'deepseek-official',
      model: 'deepseek-chat',
    }, () => Promise.resolve())).rejects.toMatchObject({
      code: 'jdcloud/administrator-required',
      details: { capability: 'model-selection' },
    })
  })

  it('admits model selection for a system administrator', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: { token: 'administrator-token' } }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: corpData() }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: currentUserData('corp-current', true) }))
    const ctx = await boot(fetcher as typeof fetch)
    await ctx.jdcloudAuthController.login({
      baseUrl: 'https://kindoucloud.com', username: 'administrator', password: 'secret',
    }, AbortSignal.timeout(1000))
    const next = vi.fn(() => Promise.resolve())

    await ctx.waterfall('api-session/model-selection-admission', {
      sessionId: 'session-test' as never,
      provider: 'deepseek-official',
      model: 'deepseek-chat',
    }, next)
    expect(next).toHaveBeenCalledOnce()
  })

  it('reports login business and transport failures without storing a token', async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(json({ code: 500, msg: 'login failed', data: null }))
      .mockRejectedValueOnce(new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 127.0.0.1:443') }))
    const ctx = await boot(fetcher as typeof fetch)
    const request = { baseUrl: 'https://kindoucloud.com', username: 'user', password: 'secret' }
    await expect(ctx.jdcloudAuthController.login(request, AbortSignal.timeout(1000)))
      .rejects.toMatchObject({ code: 'jdcloud/auth-failed', details: { code: 500 } })
    await expect(ctx.jdcloudAuthController.login(request, AbortSignal.timeout(1000)))
      .rejects.toMatchObject({
        code: 'jdcloud/auth-failed',
        message: 'fetch failed: connect ECONNREFUSED 127.0.0.1:443',
        details: { code: null },
      })
    expect(await ctx.credentials.readRecord(credentialKey('jdcloud-auth-controller', 'login'))).toBeUndefined()
  })

  it.each([600, 601, 602])('deletes an expired token for JDCloud code %i before rejecting prompt admission', async (code) => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: { token: 'bearer token' } }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: corpData() }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: currentUserData() }))
      .mockResolvedValueOnce(json({ code, msg: 'token expired', data: null }))
    const ctx = await boot(fetcher as typeof fetch)
    await ctx.jdcloudAuthController.login({
      baseUrl: 'https://kindoucloud.com', username: 'user', password: 'secret',
    }, AbortSignal.timeout(1000))
    await expect(ctx.waterfall(
      'api-session/prompt-admission',
      { sessionId: 'session-test' as never, signal: AbortSignal.timeout(1000) },
      () => Promise.resolve(),
    )).rejects.toMatchObject({ code: 'jdcloud/auth-required', details: { reason: 'expired' } })
    expect(await ctx.jdcloudAuthController.status()).toEqual({ authenticated: false, baseUrl: 'https://kindoucloud.com' })
  })

  it.each([400, 500])('keeps the token for network and non-auth business code %i failures', async (code) => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: { token: 'bearer token' } }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: corpData() }))
      .mockResolvedValueOnce(json({ code: 200, msg: 'ok', data: currentUserData() }))
      .mockRejectedValueOnce(new Error('network unavailable'))
      .mockResolvedValueOnce(json({ code, msg: 'backend failed', data: null }))
    const ctx = await boot(fetcher as typeof fetch)
    await ctx.jdcloudAuthController.login({
      baseUrl: 'https://kindoucloud.com', username: 'user', password: 'secret',
    }, AbortSignal.timeout(1000))
    const request = { sessionId: 'session-test' as never, signal: AbortSignal.timeout(1000) }
    await expect(ctx.waterfall('api-session/prompt-admission', request, () => Promise.resolve()))
      .rejects.toMatchObject({ code: 'jdcloud/validation-failed', details: { code: null } })
    expect((await ctx.jdcloudAuthController.status()).authenticated).toBe(true)
    await expect(ctx.waterfall('api-session/prompt-admission', request, () => Promise.resolve()))
      .rejects.toMatchObject({ code: 'jdcloud/validation-failed', details: { code } })
    expect((await ctx.jdcloudAuthController.status()).authenticated).toBe(true)
  })

  it.each([
    { kind: 'api-key', payload: {} },
    { kind: 'grant', payload: 'invalid' },
    { kind: 'grant', payload: null },
    { kind: 'grant', payload: { version: 1, baseUrl: 'https://kindoucloud.com', token: 'token' } },
    { kind: 'grant', payload: { version: 2, baseUrl: 'https://kindoucloud.com', token: 'token', username: 'u', corpId: 'c', corpName: 'n' } },
    { kind: 'grant', payload: { version: 2, baseUrl: 42, token: 'token', username: 'u', corpId: 'c', corpName: 'n' } },
    { kind: 'grant', payload: { version: 2, baseUrl: 'https://kindoucloud.com', token: 42, username: 'u', corpId: 'c', corpName: 'n' } },
    { kind: 'grant', payload: { version: 2, baseUrl: 'https://kindoucloud.com', token: '', username: 'u', corpId: 'c', corpName: 'n' } },
    { kind: 'grant', payload: { version: 2, baseUrl: 'https://kindoucloud.com', token: 'token', username: '', corpId: 'c', corpName: 'n' } },
    { kind: 'grant', payload: { version: 2, baseUrl: 'https://kindoucloud.com', token: 'token', username: 'u', corpId: '', corpName: 'n' } },
    { kind: 'grant', payload: { version: 2, baseUrl: 'https://kindoucloud.com', token: 'token', username: 'u', corpId: 'c', corpName: '' } },
    { kind: 'grant', payload: { version: 3, baseUrl: 'https://kindoucloud.com', token: 'token', username: 'u', corpId: 'c', corpName: 'n', corps: [] } },
    { kind: 'grant', payload: { version: 3, baseUrl: 'https://kindoucloud.com', token: 'token', username: 'u', corpId: 'c', corpName: 'n', corps: [null] } },
    { kind: 'grant', payload: { version: 3, baseUrl: 'https://kindoucloud.com', token: 'token', username: 'u', corpId: 'c', corpName: 'n', corps: [[]] } },
    { kind: 'grant', payload: { version: 3, baseUrl: 'https://kindoucloud.com', token: 'token', username: 'u', corpId: 'c', corpName: 'n', corps: [{ corpId: '', corpName: 'n' }] } },
    { kind: 'grant', payload: { version: 3, baseUrl: 'https://kindoucloud.com', token: 'token', username: 'u', corpId: 'c', corpName: 'n', corps: [{ corpId: 'c', corpName: '' }] } },
    { kind: 'grant', payload: { version: 3, baseUrl: 'https://kindoucloud.com', token: 'token', username: 'u', corpId: 'c', corpName: 'n', corps: [{ corpId: 'c', corpName: 'n' }, { corpId: 'c', corpName: 'n' }] } },
    { kind: 'grant', payload: { version: 3, baseUrl: 'https://kindoucloud.com', token: 'token', username: 'u', corpId: 'c', corpName: 'n', corps: [{ corpId: 'other', corpName: 'Other' }] } },
  ])('rejects an invalid stored authentication record', async (record) => {
    const ctx = await boot(vi.fn() as typeof fetch)
    await ctx.credentials.modifyRecord(
      credentialKey('jdcloud-auth-controller', 'login'),
      () => Promise.resolve(record as never),
    )
    await expect(ctx.jdcloudAuthController.status()).rejects.toThrow('stored JDCloud authentication record is invalid')
  })
})
