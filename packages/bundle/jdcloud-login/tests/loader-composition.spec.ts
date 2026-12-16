import { unsupportedModel } from '@deepseek-ai/dsh-agent-loop-testkit'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import * as NativeRegistry from '@deepseek-ai/dsh-tool-registry-native'
/** JDCloud bundle rows must activate through the real Cordis Loader. */

import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Include, { applyEntryPatches, parseEntryYaml, type PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import * as ExternalApi from '@deepseek-ai/dsh-api-external'
import * as Media from '@deepseek-ai/dsh-creation-studio-media'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import AgentRegistry, { agentEvents, type Agent } from '../../../core/agent/src/index.ts'
import { createInboxStub, createUnpublishedSession, MemorySessionDataService } from '../../../test-support/agent-loop-testkit/src/index.ts'
import { createAssistantMessage, createUserMessage, ToolCallId } from '../../../llm/llm/src/index.ts'
import { SessionId } from '../../../core/session/src/index.ts'
import SessionProjectionRegistry from '../../../session/session-projection/src/index.ts'
import SystemPrompt from '../../../core/system-prompt/src/index.ts'
import ToolRuntime from '../../../core/tools/src/index.ts'
import JdcloudAuthController from '../../../api/jdcloud-auth-controller/src/index.ts'
import { MemoryCredentials } from '../../../credentials/credentials/tests/memory.ts'
import WebServer from '../../../host/webserver/src/index.ts'

let directory: string | undefined
let ctx: Context | undefined
const localFetch = globalThis.fetch

afterEach(async () => {
  await ctx?.fiber.dispose()
  ctx = undefined
  vi.unstubAllGlobals()
  if (directory !== undefined) await rm(directory, { recursive: true, force: true })
  directory = undefined
})

/** Build one successful JDCloud JSON envelope. */
function json(data: unknown): Response {
  return Response.json({ code: 200, msg: 'ok', data })
}

/** Return the tenant-list data accepted by the authentication controller. */
function corpData(): Record<string, unknown> {
  return {
    corpId: 'corp-current',
    corpList: [{ corpId: 'corp-current', corpName: 'Current Tenant' }],
    joinCorpList: [],
  }
}

/** Create the real Loader tree used by both composition assertions. */
async function bootComposition(fetcher?: typeof fetch, externalApi = false, media = false): Promise<Context> {
  if (fetcher !== undefined) vi.stubGlobal('fetch', fetcher)
  const lowcodeEntry = pathToFileURL(join(
    import.meta.dirname,
    '../../../jdcloud/tool-jdcloud-lowcode/src/index.ts',
  )).href
  const loginUiEntry = pathToFileURL(join(
    import.meta.dirname,
    '../../../client/ui-jdcloud-login/src/index.ts',
  )).href
  const lowcodeActionsUiEntry = pathToFileURL(join(
    import.meta.dirname,
    '../../../client/ui-jdcloud-lowcode-actions/src/index.ts',
  )).href
  const lowcodeModule = await import(lowcodeEntry) as Record<string, unknown>
  const loginUiModule = await import(loginUiEntry) as Record<string, unknown>
  const lowcodeActionsUiModule = await import(lowcodeActionsUiEntry) as Record<string, unknown>
  expect('default' in lowcodeModule).toBe(false)
  expect('default' in loginUiModule).toBe(false)
  expect('default' in lowcodeActionsUiModule).toBe(false)

  directory = await mkdtemp(join(tmpdir(), 'dsh-jdcloud-login-loader-'))
  const configPath = join(directory, 'cordis.yml')
  const externalEntries = externalApi
    ? [
      "- name: '@fixture/external-services'",
      "- name: '@deepseek-ai/dsh-host-webserver'",
      '  config:',
      "    host: '127.0.0.1'",
      '    port: 0',
    ]
    : []
  await writeFile(configPath, [
    "- name: '@fixture/memory-credentials'",
    ...externalEntries,
    "- name: '@deepseek-ai/dsh-session-projection'",
    "- name: '@deepseek-ai/dsh-system-prompt'",
    '  config:',
    "    persona: ''",
    "- name: '@deepseek-ai/dsh-tools'",
    "- name: '@deepseek-ai/dsh-tool-registry-native'",
    "- name: '@deepseek-ai/dsh-agent'",
    "- name: '@deepseek-ai/dsh-api-jdcloud-auth-controller'",
    '  config:',
    '    defaultBaseUrl: https://kindoucloud.com',
    '    requestTimeoutMs: 15000',
    ...externalApi ? ["- name: '@deepseek-ai/dsh-api-external'"] : [],
    ...media ? [
      "- name: '@deepseek-ai/dsh-creation-studio-media'",
      '  config:',
      '    platformURL: https://kindoucloud.com',
      `    tenantId: ${'a'.repeat(24)}`,
      `    stateDirectory: ${JSON.stringify(join(directory, 'media'))}`,
    ] : [],
    "- name: '@deepseek-ai/dsh-tool-jdcloud-lowcode'",
    "- name: '@deepseek-ai/dsh-client-ui-jdcloud-login'",
    "- name: '@deepseek-ai/dsh-client-ui-jdcloud-lowcode-actions'",
    '',
  ].join('\n'))

  ctx = new Context()
  ctx.baseUrl = pathToFileURL(directory).href + '/'
  ctx.provide('attachments', {
    readImage: () => Promise.reject(new Error('unused')),
    saveImage: async () => ({ width: 1024, height: 1024 }),
  } as never)
  // The existing UI composition needs only a route registry; the external API test uses a real listener.
  if (!externalApi) ctx.provide('webServer', { register: () => () => {} } as never)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  // The external API is loaded through its production dependency names while this test owns only their data.
  const externalServicesModule = {
    apply(context: Context) {
      context.provide('sessionController', {} as never)
      context.provide('sessionSkillCatalog', {
        listAccount: async () => ({
          skills: [{ name: 'global-skill', scope: 'built-in' }],
          canManageBuiltIn: true,
        }),
      } as never)
      context.provide('workspaceController', {} as never)
      context.provide('workspaceFiles', {} as never)
    },
  }
  const modules = new Map<string, unknown>([
    ['@fixture/memory-credentials', MemoryCredentials],
    ['@fixture/external-services', externalServicesModule],
    ['@deepseek-ai/dsh-host-webserver', WebServer],
    ['@deepseek-ai/dsh-session-projection', SessionProjectionRegistry],
    ['@deepseek-ai/dsh-system-prompt', SystemPrompt],
    ['@deepseek-ai/dsh-tools', ToolRuntime],
    ['@deepseek-ai/dsh-tool-registry-native', NativeRegistry],
    ['@deepseek-ai/dsh-agent', AgentRegistry],
    ['@deepseek-ai/dsh-api-jdcloud-auth-controller', JdcloudAuthController],
    ['@deepseek-ai/dsh-api-external', ExternalApi],
    ['@deepseek-ai/dsh-creation-studio-media', Media],
    ['@deepseek-ai/dsh-tool-jdcloud-lowcode', lowcodeModule],
    ['@deepseek-ai/dsh-client-ui-jdcloud-login', loginUiModule],
    ['@deepseek-ai/dsh-client-ui-jdcloud-lowcode-actions', lowcodeActionsUiModule],
  ])
  ctx.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
      return modules.get(specifier)
    },
  } as unknown as NonNullable<typeof ctx.loader.internal>

  await ctx.loader.create({
    name: 'cordis:include',
    config: { path: pathToFileURL(configPath).href },
  })
  await ctx.loader.await()
  return ctx
}

/** Build a registered running Agent for the real scoped pre-step waterfall. */
async function runningAgent(context: Context): Promise<Agent> {
  const id = SessionId('jdcloud-loader-agent')
  const session = await createUnpublishedSession(context, { id })
  return {
    id,
    options: {},
    model: unsupportedModel(),
    session,
    inbox: createInboxStub(),
    status: 'running',
    ctx: context,
    send: () => {},
    followup: () => {},
    steer: () => ({ outcome: Promise.resolve({ status: 'rejected' as const }) }),
    inject: () => {},
    cancel: () => {},
    runMaintenance: task => task(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
  }
}

describe('JDCloud login through a real Loader composition', () => {
  it('preserves JDCloud deployment settings through the Docker overlay', () => {
    const web = parseEntryYaml(readFileSync(join(import.meta.dirname, '../../web-app/cordis.patch.yml'), 'utf8')) as PatchOptions[]
    const jdcloud = parseEntryYaml(readFileSync(join(import.meta.dirname, '../cordis.patch.yml'), 'utf8')) as PatchOptions[]
    const docker = parseEntryYaml(readFileSync(join(import.meta.dirname, '../../../../docker.no-browser-auth.patch.yml'), 'utf8')) as PatchOptions[]
    const rows = applyEntryPatches([], [...web, ...jdcloud, ...docker], () => {}).data
    expect(rows.find(row => row.id === 'ui-settings-models')).toMatchObject({
      name: '@deepseek-ai/dsh-client-ui-settings-models',
      config: { welcomeNotice: false, credentialOnboarding: false },
    })
    expect(rows.find(row => row.id === 'authentication-token')).toMatchObject({ disabled: true })
    expect(rows.find(row => row.id === 'browser-session')?.name)
      .toBe('@deepseek-ai/dsh-client-connection/browser-session')
    expect(rows.find(row => row.id === 'ui-settings-account')).toMatchObject({ disabled: true })
    expect(rows.find(row => row.id === 'ui-account-notifications')).toMatchObject({ disabled: true })
    expect(rows.find(row => row.id === 'directory-picker')).toMatchObject({
      name: '@deepseek-ai/dsh-host-directory-picker-auto',
      config: { backend: 'browse' },
    })
    expect(rows.some(row => row.name === '@deepseek-ai/dsh-client-ui-directory-picker-browse')).toBe(true)
    expect(rows.find(row => row.id === 'external-api')?.name)
      .toBe('@deepseek-ai/dsh-api-external')
    expect(rows.find(row => row.id === 'creation-studio-media')?.name)
      .toBe('@deepseek-ai/dsh-creation-studio-media')
    expect(jdcloud.find(row => row.id === 'skill-filesystem')).toMatchObject({
      disabled: false,
      config: {
        includeDefaultRoots: false,
        scopedUserWorkspaceDir: {
          __jsExpr: "process.env.JDCLOUD_USER_WORKSPACE_DIR ?? process.getBuiltinModule('node:path').join(process.env.DSH_HOME ?? process.getBuiltinModule('node:path').join(process.getBuiltinModule('node:os').homedir(), '.dsh'), 'account-workspaces')",
        },
      },
    })
    expect(rows.find(row => row.id === 'ui-jdcloud-login')).toMatchObject({
      config: {
        transferFrameAncestorOrigin: { __jsExpr: 'process.env.JDCLOUD_IFRAME_PARENT_ORIGIN' },
      },
    })
  })

  it('keeps an explicit media preflight rejection distinguishable on the registered HTTP route', async () => {
    const context = await bootComposition(undefined, true, true)
    const rejection = vi.spyOn(context.jdcloudAuthController, 'runExternalRequest').mockRejectedValueOnce(
      Object.assign(new Error('参考图超过30MB，未提交视频。'), {
        status: 400, code: 'video/reference-too-large', submissionState: 'not-submitted',
      }),
    )
    try {
      const response = await localFetch(`http://127.0.0.1:${context.webServer.port}/api/external/v1/creation-studio/media/video/tasks`, {
        method: 'POST',
        headers: { authorization: 'Bearer fixture-token', 'x-tenant-id': 'a'.repeat(24), 'x-jdcloud-base-url': 'https://kindoucloud.com' },
        body: '{}',
      })
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({
        errorCode: 'video/reference-too-large', submissionState: 'not-submitted', message: '参考图超过30MB，未提交视频。',
      })
    } finally { rejection.mockRestore() }
  })

  it('loads media tools and authenticated routes from the JDCloud bundle and removes them on unload', async () => {
    const tenantId = 'a'.repeat(24)
    const projectId = 'b'.repeat(24)
    const spaceId = 'c'.repeat(24)
    const materialMenu = '6ad81c871f280486bb45ac43'
    const relationMenu = '6ad81c871f280486bb45ac45'
    const model = 'doubao-seedream-5-0-flash-260915'
    const preview = `/api/file/previewImage/${tenantId}/${'4'.repeat(24)}`
    const upload = `/api/file/dowloadFile/${tenantId}/${'5'.repeat(24)}`
    const usageRows: Record<string, unknown>[] = []
    const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {}
      if (url.pathname === '/api/system/corp/getCorpList')
        return json({ corpId: tenantId, corpList: [{ corpId: tenantId, corpName: 'Media' }], joinCorpList: [] })
      if (url.pathname === '/api/oauth/currentUser')
        return json({ userInfo: { id: 'media-user', corpId: tenantId }, userPermission: {},
          menuList: [materialMenu, relationMenu].map(id => ({ id, fullName: id, type: 3, agentPermissions: ['addData'] })) })
      if (url.pathname === '/api/visualdev/form/info' && body._id === projectId)
        return json({ _id: projectId, spaceId })
      if (url.pathname === '/api/visualdev/form/info')
        return json({ _id: spaceId, ownerUserId: 'media-user', status: 'active', points: '20' })
      if (url.pathname === upload) {
        expect(new Headers(init?.headers).get('authorization')).toBe('media-token')
        return new Response(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6VZkAAAAASUVORK5CYII=', 'base64'))
      }
      if (url.pathname === '/api/v3/images/generations') {
        expect(body).toMatchObject({ model, size: '1024x1024' })
        expect(body.image).toEqual([`https://kindoucloud.com/api/file/previewImage/${tenantId}/${'5'.repeat(24)}`])
        expect(body.prompt).toContain('scene')
        return Response.json({ data: [{ url: 'https://result.volces.com/scene.png' }] })
      }
      if (url.href === 'https://result.volces.com/scene.png')
        return new Response('fixture', { headers: { 'content-type': 'image/png' } })
      if (url.pathname === '/api/v3/contents/generations/tasks') {
        expect(body).toMatchObject({ duration: 5, model: 'doubao-seedance-2-5-260628', content: [{ type: 'text', text: 'scene' }] })
        return Response.json({ id: 'general-video' })
      }
      if (url.pathname === '/api/v3/contents/generations/tasks/general-video')
        return Response.json({ status: 'succeeded', content: { video_url: 'https://result.volces.com/scene.mp4' },
          usage: { completion_tokens: 100, total_tokens: 100 } })
      if (url.href === 'https://result.volces.com/scene.mp4')
        return new Response(Buffer.from('0000ftypisom-video-bytes'), { headers: { 'content-type': 'video/mp4' } })
      if (url.pathname === '/api/file/uploader') {
        expect(init?.body).toBeInstanceOf(FormData)
        return json({ url: preview })
      }
      if (url.pathname === '/api/visualdev/form/list') {
        if (body.menuId === '6ad81c871f280486bb45ac59') return json({ list: [{
          _id: 'd'.repeat(24), scenario: 'agent', provider: 'deepseek-official', modelKey: 'deepseek-flash',
          currency: 'CNY', pricingStatus: 'published', billingUnit: 'million_tokens',
          inputPerMillionYuan: '4', cacheReadPerMillionYuan: '0.1', cacheWritePerMillionYuan: '4', outputPerMillionYuan: '16',
        }] })
        const filters = body.filter as Array<{ enCode: string; value: unknown }> | undefined
        return json({ list: usageRows.filter(row => filters?.every(item => row[item.enCode] === item.value)) })
      }
      if (url.pathname === '/api/visualdev/form/create') {
        expect(init?.method).toBe('POST')
        if (body.menuId === materialMenu) return json('1'.repeat(24))
        if (body.menuId === relationMenu) return json('2'.repeat(24))
        expect(body.menuId).toBe('6ad81c871f280486bb45ac5b')
        const payload = JSON.parse(String(body.data)) as Record<string, unknown>
        const row: Record<string, unknown> = { _id: `${'f'.repeat(23)}${usageRows.length}`, ...payload }
        usageRows.push(row)
        return json(row._id)
      }
      if (url.pathname === '/api/visualdev/form/update') {
        expect(init?.method).toBe('PUT')
        Object.assign(usageRows.find(row => row._id === body._id)!, JSON.parse(String(body.data)))
        return json(body._id)
      }
      throw new Error(`unexpected media request: ${url.pathname}`)
    })
    const context = await bootComposition(fetcher, true, true)
    expect('default' in Media).toBe(false)
    expect(context.tools.getAll().map(schema => schema.name)).toEqual(expect.arrayContaining([
      'creation_studio_image_generate', 'creation_studio_image_task', 'creation_studio_video_task',
    ]))
    const address = `http://127.0.0.1:${context.webServer.port}/api/external/v1/creation-studio/media/config`
    const headers = {
      authorization: 'Bearer media-token',
      'x-tenant-id': tenantId,
      'x-jdcloud-base-url': 'https://kindoucloud.com',
    }
    // Only the remote platform is mocked; the listener, Loader, auth, and registry are real.
    expect((await localFetch(address, { method: 'POST' })).status).toBe(401)
    for (const operation of ['images/general', 'images/tasks', 'images/refresh', 'images/list', 'billing/list', 'billing/sync',
      'video/general', 'video/general/refresh', 'video/general/list',
      'white-background/tasks', 'white-background/refresh', 'white-background/list']) {
      const route = address.replace(/config$/u, operation)
      expect((await localFetch(route, { method: 'POST' })).status).toBe(401)
      expect((await localFetch(route, { method: 'GET' })).status).toBe(405)
    }
    const response = await localFetch(address, { method: 'POST', headers, body: '{}' })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      code: 200,
      data: { image: { model: 'doubao-seedream-5-0-pro-260628' }, video: { model: 'doubao-seedance-2-5-260628' } },
    })
    const invalidImage = await localFetch(address.replace(/config$/u, 'images/general'), {
      method: 'POST', headers, body: JSON.stringify({
        projectId: 'b'.repeat(24), spaceId: 'c'.repeat(24), requestId: 'general-test', prompt: 'scene',
        model: 'unknown', size: '1024x1024',
      }),
    })
    expect(invalidImage.status).toBe(400)
    expect(await invalidImage.text()).toContain('通用生图')
    const invalidVideo = await localFetch(address.replace(/config$/u, 'video/general'), {
      method: 'POST', headers, body: JSON.stringify({
        projectId: 'b'.repeat(24), spaceId: 'c'.repeat(24), prompt: 'scene', duration: 3,
      }),
    })
    expect(invalidVideo.status).toBe(400)
    expect(await invalidVideo.json()).toMatchObject({ errorCode: 'video/invalid-request', submissionState: 'not-submitted' })
    const batch = await localFetch(address.replace(/config$/u, 'images/refresh'), {
      method: 'POST', headers, body: JSON.stringify({ taskIds: [] }),
    })
    expect(batch.status).toBe(400)
    expect(await batch.json()).toMatchObject({ code: 400, message: '请传入非空且不重复的 taskIds 数组。' })
    const usage = await localFetch(address.replace(/config$/u, 'billing/list'), {
      method: 'POST', headers, body: JSON.stringify({ spaceId: 'c'.repeat(24) }),
    })
    expect(usage.status).toBe(200)
    expect(await usage.json()).toMatchObject({ code: 200, data: { mode: 'metered', rows: [] } })
    const agent = await runningAgent(context)
    const direct = createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: `/creation-studio-creative-plans\n${JSON.stringify({
        context: { tenantId, spaceId: 'c'.repeat(24), billingRequestId: 'loader-operation' },
      })}` }],
    })
    await context.jdcloudAuthController.runExternalRequest('media-token', tenantId, 'https://kindoucloud.com', new AbortController().signal, async () => {
      await context.jdcloudAuthController.claimOwned('session', agent.session.id)
      await agentEvents(context, agent).waterfall('agent/pre-step', {
        messages: [direct], turn: 1, step: 1, modelSelection: { provider: 'fixture', model: 'fixture' }, signal: new AbortController().signal,
      }, () => Promise.resolve({ kind: 'enter' as const, messages: [direct] }))
    })
    await context.jdcloudAuthController.runExternalRequest('media-token', tenantId, 'https://kindoucloud.com', new AbortController().signal, async () => {
      agent.session.append('assistant/message', {
        turn: 1, step: 1,
        message: createAssistantMessage({ source: { provider: 'deepseek-official', model: 'deepseek-flash' },
          content: [{ type: 'text', text: '完成' }] }),
        usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
        stream: [{ type: 'chunk', time: 0, chunk: { type: 'usage', usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } } }],
      }, { surfaceOp: 'append' })
      await context.serial('agent/turn-stopping', { agent, turn: 1, signal: new AbortController().signal })
    })
    const recorded = await localFetch(address.replace(/config$/u, 'billing/list'), {
      method: 'POST', headers, body: JSON.stringify({ spaceId: 'c'.repeat(24) }),
    })
    expect(await recorded.json()).toMatchObject({ code: 200, data: { rows: [
      { requestId: 'loader-operation', inputTokens: 100, outputTokens: 20, initiatedByUserId: 'media-user', syncStatus: 'synced' },
    ] } })
    expect(usageRows).toHaveLength(1)
    expect(usageRows[0]).toMatchObject({ initiatedByUserId: 'media-user', spaceId: 'c'.repeat(24),
      scenario: 'agent', chargeStatus: 'settled', billingMode: 'metered' })
    await context.credentials.set(credentialRef('ARK_API_KEY'), 'fixture-ark')
    const generalRoute = address.replace(/config$/u, 'images/general')
    const image = await localFetch(generalRoute, {
      method: 'POST', headers, body: JSON.stringify({
        projectId, spaceId, model, prompt: 'scene', size: '1024x1024', referenceUrls: [upload],
      }),
    })
    const generated = await image.json() as { data: { requestId: string } }
    expect(image.status, JSON.stringify(generated)).toBe(200)
    expect(generated).toMatchObject({ code: 200, data: {
      imageUrl: `https://kindoucloud.com${preview}`, materialId: '1'.repeat(24), relationId: '2'.repeat(24),
      needsConfirmation: true, generation: { model, referenceIds: [], referenceFileIds: ['5'.repeat(24)] },
    } })
    expect(generated.data.requestId).toMatch(/^[0-9a-f-]{36}$/u)
    const videoRoute = address.replace(/config$/u, 'video/general')
    const video = await localFetch(videoRoute, {
      method: 'POST', headers, body: JSON.stringify({ projectId, spaceId, prompt: 'scene', duration: 5 }),
    })
    const submitted = await video.json() as { data: { requestId: string } }
    expect(submitted).toMatchObject({ code: 200, data: { status: 'queued' } })
    expect(submitted.data.requestId).toMatch(/^[0-9a-f-]{36}$/u)
    const refreshed = await localFetch(`${videoRoute}/refresh`, {
      method: 'POST', headers, body: JSON.stringify({ projectId, spaceId, requestId: submitted.data.requestId }),
    })
    expect(await refreshed.json()).toMatchObject({ code: 200, data: {
      status: 'succeeded', materialId: '1'.repeat(24), relationId: '2'.repeat(24),
      videoUrl: `https://kindoucloud.com${preview.replace('previewImage', 'dowloadFile')}`,
    } })
    const entry = [...context.loader.entries()].find(row => row.options.name === '@deepseek-ai/dsh-creation-studio-media')
    expect(entry?.fiber).toBeDefined()
    await entry!.fiber!.dispose()
    expect(context.tools.getAll().some(schema => schema.name.startsWith('creation_studio_'))).toBe(false)
    expect((await localFetch(address, { method: 'POST', headers })).status).toBe(404)
    expect((await localFetch(generalRoute, { method: 'POST', headers })).status).toBe(404)
    expect((await localFetch(videoRoute, { method: 'POST', headers })).status).toBe(404)
  })

  it('activates the foundation services, Host controller, low-code tools, and login UI node half', async () => {
    const context = await bootComposition()

    expect([...context.loader.entries()].filter(entry => entry.fiber === undefined && !entry.disabled)).toEqual([])
    expect(context.get('agents')).toBeInstanceOf(AgentRegistry)
    expect(context.get('sessionProjections')).toBeInstanceOf(SessionProjectionRegistry)
    expect(context.get('systemPrompt')).toBeInstanceOf(SystemPrompt)
    expect(context.get('tools')).toBeInstanceOf(ToolRuntime)
    expect(context.tools.getAll().map(schema => schema.name)).toEqual([
      'jdcloud_lowcode_find_department',
      'jdcloud_lowcode_find_role',
      'jdcloud_lowcode_find_user',
      'jdcloud_lowcode_describe',
      'jdcloud_lowcode_query',
      'jdcloud_lowcode_get',
      'jdcloud_lowcode_upload_file',
      'jdcloud_lowcode_create',
      'jdcloud_lowcode_update',
      'jdcloud_lowcode_delete',
      'jdcloud_lowcode_create_table',
    ])
    const assembled = await context.systemPrompt.assemble()
    expect(assembled.sections.map(section => section.name)).toContain('tool:jdcloud-lowcode')
    const lowcodeGuidance = assembled.sections.find(section => section.name === 'tool:jdcloud-lowcode')?.text ?? ''
    expect(lowcodeGuidance).toContain('infer every field value that is directly supported')
    expect(lowcodeGuidance).toContain('not only titles, but also values such as amounts, dates')
    expect(lowcodeGuidance).toContain('Never invent opaque ids')
    expect(lowcodeGuidance).toContain('currentMember')
    expect(lowcodeGuidance).toContain('目前还缺少关键信息')
    expect(lowcodeGuidance).toContain('every described field, including required and optional fields')
    await expect(context.jdcloudAuthController.status()).resolves.toEqual({
      authenticated: false,
      baseUrl: 'https://kindoucloud.com',
    })
  })

  it('loads the external API with a low-code Bearer token and current tenant header', async () => {
    const fetcher = vi.fn((input: string | URL | Request, _init?: RequestInit): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      switch (url.pathname) {
        case '/api/system/corp/getCorpList':
          return Promise.resolve(json(corpData()))
        case '/api/oauth/currentUser':
          return Promise.resolve(json({
            userInfo: { id: 'external-user-id', userName: 'external-user', corpId: 'corp-current' },
            userPermission: { systemAdministrator: true },
          }))
        default:
          throw new Error(`unexpected JDCloud request: ${url.pathname}`)
      }
    })
    const context = await bootComposition(fetcher, true)
    const externalResponse = await ExternalApi.fetchExternalApi(context, new Request(
      'http://127.0.0.1/api/external/v1/skills',
      {
        headers: {
          authorization: 'Bearer low-code-token',
          'x-tenant-id': 'corp-current',
          'x-jdcloud-base-url': 'https://kindoucloud.com',
        },
      },
    ))
    expect(externalResponse.status).toBe(200)
    await expect(externalResponse.json()).resolves.toEqual({
      code: 200,
      data: {
        skills: [{ name: 'global-skill', scope: 'built-in' }],
        canManageBuiltIn: true,
      },
    })
    expect(fetcher.mock.calls.map(call => call[1]?.headers)).toEqual([
      { authorization: 'low-code-token' },
      { authorization: 'low-code-token' },
    ])
  })

  it('synchronizes a transferred token to the tenant reported by the real controller composition', async () => {
    const requestPaths: string[] = []
    const fetcher = vi.fn((input: string | URL | Request): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      requestPaths.push(url.pathname)
      switch (url.pathname) {
        case '/api/system/corp/getCorpList':
          return Promise.resolve(json(corpData()))
        case '/api/system/corp/switchCorp/corp-current':
          return Promise.resolve(json({ corpId: 'corp-current' }))
        case '/api/oauth/currentUser':
          return Promise.resolve(json({
            userInfo: { id: 'transfer-user-id', userName: 'transfer-user', corpId: 'corp-current' },
            userPermission: { systemAdministrator: true },
          }))
        default:
          throw new Error(`unexpected JDCloud request: ${url.pathname}`)
      }
    })
    const context = await bootComposition(fetcher)

    await expect(context.jdcloudAuthController.loginWithToken({
      baseUrl: 'https://kindoucloud.com',
      token: 'bearer transferred-token',
    }, AbortSignal.timeout(1_000))).resolves.toMatchObject({
      authenticated: true,
      username: 'transfer-user',
      corpId: 'corp-current',
      systemAdministrator: true,
    })
    expect(requestPaths).toEqual([
      '/api/system/corp/getCorpList',
      '/api/system/corp/switchCorp/corp-current',
      '/api/oauth/currentUser',
    ])
  })

  it('checks the tenant before publishing capabilities and enforces live static options through the loaded write tools', async () => {
    const requestPaths: string[] = []
    const writes: unknown[] = []
    const fetcher = vi.fn((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      requestPaths.push(url.pathname)
      switch (url.pathname) {
        case '/api/oauth/login':
          return Promise.resolve(json({ token: 'stored-token' }))
        case '/api/system/corp/getCorpList':
          return Promise.resolve(json(corpData()))
        case '/api/oauth/currentUser':
          return Promise.resolve(json({
            userInfo: {
              id: 'user-1',
              corpId: 'corp-current',
              departmentId: ['department-1'],
              roleId: null,
            },
            userPermission: { systemAdministrator: true },
            menuList: [
              { id: 'form-1', parentId: '-1', fullName: '项目素材', type: 3, agentPermissions: ['readData', 'addData', 'editData'] },
              { id: 'board-1', parentId: '-1', fullName: '打卡看板', type: 6 },
            ],
          }))
        case '/api/system/permission/users/getMemberName':
          return Promise.resolve(json({
            department: [{ id: 'department-1', fullName: '研发部' }],
            role: [],
            user: [{ id: 'user-1', fullName: '测试用户', phone: '13800000000' }],
          }))
        case '/api/system/permission/organize/selector':
          return Promise.resolve(json([{
            id: 'tenant-root',
            parentId: '-1',
            hasChildren: true,
            fullName: '测试租户',
            children: [{
              id: 'department-it',
              parentId: 'tenant-root',
              hasChildren: false,
              fullName: 'IT部门',
            }],
          }]))
        case '/api/visualdev/base/fields/form-1':
          return Promise.resolve(json([
            { enCode: 'category', value: 'string', jdcloudKey: 'select', fullName: '素材分类' },
            { enCode: 'purpose', value: 'string', jdcloudKey: 'select', fullName: '引用用途' },
          ]))
        case '/api/visualdev/base/form-1':
          return Promise.resolve(json({ formData: JSON.stringify({ fields: [
            { __vModel__: 'category', __config__: { jdcloudKey: 'select', dataType: 'static' }, __slot__: { options: [{ id: '需求附件' }, { id: '参考图片' }] } },
            { __vModel__: 'purpose', __config__: { jdcloudKey: 'select', dataType: 'static' }, __slot__: { options: [{ id: '需求附件' }, { id: '参考图' }] } },
          ] }) }))
        case '/api/visualdev/form/create':
          if (typeof init?.body !== 'string') throw new Error('Expected a JSON create request')
          writes.push(JSON.parse(init.body))
          return Promise.resolve(json({ _id: 'new-material' }))
        default:
          throw new Error(`unexpected JDCloud request: ${url.pathname}`)
      }
    })
    const context = await bootComposition(fetcher)
    const signal = AbortSignal.timeout(1_000)
    await context.jdcloudAuthController.login({
      baseUrl: 'https://kindoucloud.com',
      username: 'user',
      password: 'secret',
    }, signal)
    requestPaths.splice(0)

    const agent = await runningAgent(context)
    context.agents.register(agent)
    agent.session.append('turn/start', { turn: 1 })
    const admission = vi.fn(() => Promise.resolve())
    await context.waterfall('api-session/prompt-admission', {
      sessionId: agent.id,
      signal,
    }, admission)
    const prompt = createUserMessage({
      content: [{ type: 'text', text: '查询这周打卡数据' }],
      source: { kind: 'user', rpcId: 'browser-prompt-1' } as never,
    })
    const decision = await agentEvents(context, agent).waterfall(
      'agent/pre-step',
      { messages: [prompt], turn: 1, step: 1, modelSelection: { provider: 'fixture', model: 'fixture' }, signal },
      () => Promise.resolve({ kind: 'enter' as const, messages: [prompt] }),
    )

    expect(admission).toHaveBeenCalledOnce()
    expect(requestPaths).toEqual([
      '/api/system/corp/getCorpList',
      '/api/oauth/currentUser',
      '/api/oauth/currentUser',
      '/api/system/permission/users/getMemberName',
      '/api/system/permission/organize/selector',
    ])
    expect(decision).toMatchObject({
      kind: 'enter',
      messages: [
        { source: { kind: 'user', rpcId: 'browser-prompt-1' } },
        { source: { kind: 'jdcloud-lowcode', plugin: 'tool-jdcloud-lowcode', form: 'snapshot' } },
      ],
    })
    expect(JSON.stringify(decision)).toContain('form-1')
    expect(JSON.stringify(decision)).toContain('测试用户')
    expect(JSON.stringify(decision)).toContain('研发部')
    expect(JSON.stringify(decision)).toContain('Current Tenant')
    expect(JSON.stringify(decision)).not.toContain('board-1')
    let sequence = 0
    const call = (name: string, data: unknown) => context.agents.withInitiator(agent, () => executeToolFixture(context, {
      name, arguments: data, agent, callId: ToolCallId(`enum-call-${String(++sequence)}`), signal,
    }))
    const described = await call('jdcloud_lowcode_describe', { menu_id: 'form-1' })
    expect(JSON.stringify(described.content)).toContain('enum')
    for (const data of [{ category: '参考视频' }, { purpose: '参考视频' }]) {
      const rejected = await call('jdcloud_lowcode_create', { menu_id: 'form-1', data })
      expect(rejected.isError && rejected.error.info?.code).toBe('JDCLOUD_LOWCODE_FIELD_TYPE')
    }
    expect(writes).toEqual([])
    const data = { category: '需求附件', purpose: '需求附件' }
    expect((await call('jdcloud_lowcode_create', { menu_id: 'form-1', data })).isError).toBe(false)
    expect(writes).toEqual([{ menuId: 'form-1', data: JSON.stringify(data) }])
  })
})
