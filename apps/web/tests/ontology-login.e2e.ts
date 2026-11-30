// Keyless assembled-browser coverage for the optional Ontology login surface.
import { once } from 'node:events'
import { mkdir } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createAssistantMessage, createToolResultMessage, createUserMessage, type ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed, onTestFinished } from 'vitest'
import {
  assertFixtureInventory,
  captureStableAria,
  compareOrRefreshGolden,
  launchWebScaffold,
  watchConsole,
  webSnapshotMode,
  type WebScaffold,
} from './scaffold.ts'
import { readWebClientBuildEnvironment } from './client-build-environment.ts'
import { saveFailureShot, ZH_BROWSER_LOCALE } from './support.ts'
import { startPrefixProxy } from './prefix-proxy.ts'

const SNAPSHOT_DIR = fileURLToPath(new URL('./expected/ontology-login', import.meta.url))
const LOGIN_EXPECTED = join(SNAPSHOT_DIR, 'login.expected.md')
const MODELING_EXPECTED = join(SNAPSHOT_DIR, 'modeling.expected.md')
const ONTOLOGY_BUNDLE_PATCH = fileURLToPath(
  new URL('../../../packages/bundle/ontology-login/cordis.patch.yml', import.meta.url),
)
const ONTOLOGY_BUNDLE_MANIFEST = fileURLToPath(
  new URL('../../../packages/bundle/ontology-login/package.json', import.meta.url),
)
const MODE = webSnapshotMode()
const environment = await readWebClientBuildEnvironment()
const productName = environment.DSH_CLIENT_TITLE ?? 'LSY-Agent'
const loginHeading = `登录 ${productName}`
const firstEmbedKey = 'sk_' + 'A'.repeat(26)
const secondEmbedKey = 'sk_' + 'B'.repeat(26)
const embedKeys = new Map([[firstEmbedKey, 'sek_first'], [secondEmbedKey, 'sek_second']])
const citationSource = {
  projectId: 'project-unpublished', fileId: 'file-survey', fileName: '房产测量规范.pdf', mediaType: 'application/pdf',
  knowledgeBaseId: 'kb-survey', documentId: '74edf7c9c1684ec385840dd719d9a82a', chunkId: 'chunk-survey',
  citationId: 'R-736f5dc7d5', nodeIds: [], text: '分户图用于表示房屋权属范围。',
}
const publishedSkillPath = '/api/runtime/knowledge/skills/ks_existing'
const publishedReply = `**来自已发布 Skill 的答复。**\n\n1. 核对资料。[${citationSource.citationId}]\n2. 确认适用条件。[${citationSource.citationId}]`

/** Build a small valid PDF so the original viewer can open the returned bytes. */
function citedPDF(): string {
  const stream = 'BT /F1 12 Tf 20 76 Td (Cited original) Tj ET'
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 240 120] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ]
  let pdf = '%PDF-1.4\n'
  const offsets = objects.map((object, index) => {
    const offset = pdf.length
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`
    return String(offset).padStart(10, '0') + ' 00000 n \n'
  })
  return pdf + 'xref\n0 6\n0000000000 65535 f \n' + offsets.join('')
    + `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`
}

interface OntologyServer {
  readonly server: Server
  readonly baseUrl: string
  readonly requests: string[]
  readonly disableSkill: () => void
  readonly restrictSites: () => void
}

/** Start deterministic Runtime authentication endpoints on an atomically allocated loopback port. */
async function startOntologyServer(): Promise<OntologyServer> {
  const requests: string[] = []
  let skillEnabled = true
  let restricted = false
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://ontology.test')
    requests.push(`${request.method ?? 'GET'} ${url.pathname}`)
    const identity = {
      userId: 'user-alice',
      username: 'alice',
      displayName: 'Alice',
      accountType: 'admin',
      authorizationVersion: '1',
    }
    if (request.method === 'GET' && url.pathname === '/skill-host') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      response.end(`<!doctype html><body style="margin:0"><iframe title="公开 Skill" style="display:block;width:100%;height:100dvh;border:0"></iframe><script>
        document.querySelector('iframe').src = ${JSON.stringify(url.searchParams.get('frame'))} + location.hash;
      </script>`)
      return
    }
    if (url.pathname.startsWith('/api/runtime/skill-delivery/v1/skills/ks_shared/native-')) {
      if (request.headers.authorization !== 'Bearer service-fixture') { response.writeHead(401).end(); return }
      if (!skillEnabled) { response.writeHead(404).end(); return }
      const allowed = 'http://' + String(request.headers.host)
      if (restricted && request.headers['x-ontology-embed-origin'] !== allowed) { response.writeHead(403).end(); return }
      const key = request.headers['x-ontology-embed-key']
      const keyId = request.headers['x-ontology-embed-key-id']
      const verifiedId = typeof key === 'string' ? embedKeys.get(key)
        : Array.from(embedKeys.values()).find(id => id === keyId)
      if (verifiedId === undefined && (key !== undefined || keyId !== undefined || !url.pathname.endsWith('native-role'))) { response.writeHead(401).end(); return }
      if (url.pathname.endsWith('native-source')) {
        let body = ''
        request.setEncoding('utf8').on('data', (chunk) => { body += String(chunk) })
        request.on('end', () => {
          const input = JSON.parse(body) as Record<string, unknown>
          if (input.fileId !== citationSource.fileId || input.knowledgeBaseId !== citationSource.knowledgeBaseId
            || input.documentId !== citationSource.documentId || input.version !== 1 || input.generation !== 'enabled') {
            response.writeHead(404).end()
            return
          }
          response.writeHead(200, { 'content-type': 'application/pdf', 'x-ontology-source-page': '1' })
          response.end(citedPDF())
        })
        return
      }
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify(url.pathname.endsWith('native-search') ? { sources: [citationSource] } : {
        id: 'ks_shared', name: '出版资料问答', generation: 'enabled', instructions: '你是培训员场景，依据附件和知识库作答。',
        version: 1, allowedSites: restricted ? [String(request.headers.host)] : [], embedKeyId: verifiedId,
      }))
      return
    }
    if (url.pathname.startsWith('/api/runtime/skill-delivery/v1/embed')) {
      if (!skillEnabled || restricted || !embedKeys.has(request.headers.authorization?.replace(/^Bearer /u, '') ?? '')) {
        response.writeHead(401).end()
        return
      }
      response.setHeader('content-type', 'application/json')
      const responseBody = JSON.stringify(request.method === 'GET'
        ? { id: 'ks_shared', name: '出版资料问答', version: 1 }
        : { answer: `**办理步骤**\n\n1. 核对材料。[${citationSource.citationId}]`, sources: [citationSource], version: 1 })
      if (request.method === 'GET') response.end(responseBody)
      else setTimeout(() => { response.end(responseBody) }, 400)
      return
    }
    if (request.method === 'GET' && url.pathname === '/embed') {
      const runtime = url.searchParams.get('mode') === 'runtime'
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      response.end(`<!doctype html><html lang="zh"><body>${runtime ? '<button id="sales">销售项目</button><button id="training">培训项目</button>' : ''}
      <iframe title="${runtime ? '智能助手' : '建模助手'}" style="width:${runtime ? 1260 : 520}px;height:${runtime ? 860 : 720}px;border:0"></iframe><script>
        const frame = document.querySelector('iframe');
        const harness = new URL(${JSON.stringify(url.searchParams.get('harness'))});
        const runtime = ${String(runtime)};
        if (!runtime) harness.searchParams.set('ontologyEmbed', '1');
        window.handoff = null;
        let sequence = 0;
        function selectProject(projectId, projectName) {
          const count = ++sequence;
          window.handoff = null;
          frame.contentWindow.postMessage({
            type: 'ontology/runtime-session', version: 1, nonce: runtime ? 'runtime-' + count : 'modeling-e2e',
            context: { projectId, projectName, mode: runtime ? 'runtime' : 'modeling' },
            session: {
              accessToken: 'access-alice-' + count, accessTokenExpiresAt: '2026-11-12T12:15:00Z',
              refreshToken: 'refresh-alice-' + count, refreshTokenExpiresAt: '2026-12-12T12:00:00Z',
              user: ${JSON.stringify(identity)}
            }
          }, harness.origin);
        }
        if (runtime) {
          document.querySelector('#sales').onclick = () => selectProject('project-sales', '销售项目');
          document.querySelector('#training').onclick = () => selectProject('project-unpublished', '培训项目');
        }
        window.addEventListener('message', event => {
          if (event.source !== frame.contentWindow || event.origin !== harness.origin) return;
          if (event.data.type === 'ontology/runtime-session-ready') {
            if (runtime) selectProject('project-sales', '销售项目');
            else selectProject('project-unpublished', '未发布项目');
          }
          if (event.data.type === 'ontology/runtime-session-result') window.handoff = event.data;
        });
        frame.src = harness.href;
      </script></body></html>`)
      return
    }
    if (request.method === 'GET' && (url.pathname === '/api/runtime/projects/project-unpublished/draft'
      || url.pathname === '/api/runtime/projects/project-sales/draft')) {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ project: { id: url.pathname.split('/')[4] }, draft: {} }))
      return
    }
    if ((request.method === 'GET' && url.pathname === publishedSkillPath)
      || (request.method === 'POST' && url.pathname === `${publishedSkillPath}/ask`)) {
      if (request.headers.authorization !== 'Bearer access-alice-1') {
        response.writeHead(401).end()
        return
      }
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify(request.method === 'GET'
        ? { id: 'ks_existing', name: '已发布知识问答', projectId: 'project-sales', version: 1 }
        : { answer: publishedReply, sources: [{ ...citationSource, projectId: 'project-sales' }], version: 1 }))
      return
    }
    const filePath = `/api/runtime/knowledge/files/${citationSource.projectId}/${citationSource.fileId}`
    if (request.method === 'POST' && url.pathname === `${filePath}/page-location`) {
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ page: 22 }))
      return
    }
    if (request.method === 'GET' && url.pathname === `${filePath}/preview`) {
      response.setHeader('content-type', 'application/pdf')
      response.end('%PDF-1.4\n')
      return
    }
    if (request.method === 'POST' && url.pathname === '/api/runtime/auth/login') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({
        accessToken: 'access-alice',
        accessTokenExpiresAt: '2026-10-09T10:15:00Z',
        refreshToken: 'refresh-alice',
        refreshTokenExpiresAt: '2026-11-08T10:00:00Z',
        user: identity,
      }))
      return
    }
    if (request.method === 'GET' && url.pathname === '/api/runtime/auth/current') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(identity))
      return
    }
    if (request.method === 'POST' && url.pathname === '/api/runtime/auth/logout') {
      response.writeHead(204)
      response.end()
      return
    }
    response.writeHead(404)
    response.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('Ontology fixture server has no TCP address')
  return { server, baseUrl: `http://127.0.0.1:${String(address.port)}`, requests, disableSkill: () => { skillEnabled = false }, restrictSites: () => { restricted = true } }
}

/** Restore one process environment key to its exact pre-suite presence and value. */
function restoreEnvironment(key: string, original: string | undefined): void {
  if (original === undefined) Reflect.deleteProperty(process.env, key)
  else process.env[key] = original
}

describe('web e2e: Ontology login', () => {
  let ontology: OntologyServer
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>
  const originalBaseUrl = process.env.ONTOLOGY_BASE_URL
  const originalAllowInsecureLoopback = process.env.ONTOLOGY_ALLOW_INSECURE_LOOPBACK
  const originalServiceToken = process.env.FILE_ASSISTANT_SERVICE_TOKEN

  beforeAll(async () => {
    ontology = await startOntologyServer()
    process.env.ONTOLOGY_BASE_URL = ontology.baseUrl
    process.env.ONTOLOGY_ALLOW_INSECURE_LOOPBACK = 'true'
    process.env.FILE_ASSISTANT_SERVICE_TOKEN = 'service-fixture'
    try {
      scaffold = await launchWebScaffold({
        extraOverlayPath: ONTOLOGY_BUNDLE_PATCH,
        extraInstallAnchors: [ONTOLOGY_BUNDLE_MANIFEST],
      })
      // Full Chromium provides the native PDF viewer used by cited originals.
      browser = await chromium.launch({ channel: 'chromium' })
      page = await browser.newPage({ viewport: { width: 1680, height: 1000 }, locale: ZH_BROWSER_LOCALE })
      tripwire = watchConsole(page)
      await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
      await page.getByRole('heading', { name: loginHeading, exact: true }).waitFor({ timeout: 30_000 })
    } catch (error) {
      restoreEnvironment('ONTOLOGY_BASE_URL', originalBaseUrl)
      restoreEnvironment('ONTOLOGY_ALLOW_INSECURE_LOOPBACK', originalAllowInsecureLoopback)
      restoreEnvironment('FILE_ASSISTANT_SERVICE_TOKEN', originalServiceToken)
      throw error
    }
  }, 120_000)

  afterAll(async () => {
    const failures: unknown[] = []
    await browser?.close().catch((error: unknown) => failures.push(error))
    await scaffold?.close().catch((error: unknown) => failures.push(error))
    if (ontology !== undefined) {
      await new Promise<void>((resolve, reject) => {
        ontology.server.close((error) => {
          if (error === undefined) resolve()
          else reject(error)
        })
      }).catch((error: unknown) => failures.push(error))
    }
    restoreEnvironment('ONTOLOGY_BASE_URL', originalBaseUrl)
    restoreEnvironment('ONTOLOGY_ALLOW_INSECURE_LOOPBACK', originalAllowInsecureLoopback)
    restoreEnvironment('FILE_ASSISTANT_SERVICE_TOKEN', originalServiceToken)
    if (failures.length > 0) throw new AggregateError(failures, 'Ontology Web fixture cleanup failed')
  })

  it('opens the native Harness conversation, restores keyed history and enforces the parent website', async () => {
    const guest = await browser.newPage({ locale: ZH_BROWSER_LOCALE, viewport: { width: 1420, height: 900 } })
    const other = await browser.newPage({ locale: ZH_BROWSER_LOCALE })
    const proxy = await startPrefixProxy({ prefix: '/harness/' })
    proxy.setTarget(Number(new URL(scaffold.baseUrl).port))
    const frameUrl = new URL('http://localhost:' + String(proxy.port) + '/harness/api/ontology-skill/v1/skills/ks_shared/embed')
    const keyedLink = (key: string) => {
      const link = new URL(frameUrl)
      link.searchParams.set('keyId', embedKeys.get(key) ?? 'sek_invalid')
      link.hash = 'sk=' + key
      return link
    }
    const skillHost = (key: string) => {
      const link = keyedLink(key)
      const fragment = link.hash
      link.hash = ''
      return ontology.baseUrl + '/skill-host?frame=' + encodeURIComponent(link.href) + fragment
    }
    const skillFrame = (page: Page) => page.frames().find(f => f.url().startsWith(frameUrl.href))!
    const browserErrors: string[] = []
    guest.on('pageerror', (error) => { browserErrors.push(error.message) })
    guest.on('console', (message) => { if (message.type() === 'error') browserErrors.push(message.text().slice(0, 220)) })
    guest.on('response', (res) => {
      const path = new URL(res.url()).pathname
      if (res.status() >= 400 && path.includes('/visit/')) browserErrors.push(String(res.status()) + ' ' + path)
    })
    other.on('response', (res) => {
      const path = new URL(res.url()).pathname
      if (res.status() >= 400 && path.includes('/ontology-skill/')) browserErrors.push(String(res.status()) + ' ' + path)
    })
    guest.setDefaultTimeout(16_000)
    other.setDefaultTimeout(16_000)
    const roles: string[] = []
    const received: string[] = []
    const hostErrors: string[] = []
    const offErrors = scaffold.ctx.on('webserver/request', async (_request, _response, next) => {
      try { await next() } catch (error) {
        hostErrors.push(error instanceof Error ? error.stack ?? error.message : String(error))
        throw error
      }
    })
    const dispose = scaffold.ctx.on('llm/stream', async function* (options, next) {
      const system = JSON.stringify(options.messages.filter(message => message.role === 'system'))
      if (!system.includes('培训员场景')) { yield* next(); return }
      roles.push(system)
      if (roles.length > 5) throw new Error('The native Agent did not receive the expected attachment or knowledge result')
      const previous = options.messages.filter(message => message.role === 'tool')
      const texts = JSON.stringify(previous)
      received.push(texts)
      const resumed = JSON.stringify(options.messages).includes('重新打开后接着问')
      if (resumed) expect(JSON.stringify(options.messages)).toContain('培训员答复')
      const tool = resumed ? undefined
        : !texts.includes('附件校验内容') ? 'read_skill_attachment' : !texts.includes(citationSource.citationId) ? 'ontology_search_knowledge' : undefined
      if (tool) {
        const id = brandString<ToolCallId>('call-' + String(roles.length))
        const args = JSON.stringify(tool === 'read_skill_attachment' ? { name: '条件.txt' } : { question: '分户图的主要用途' })
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id, name: tool, argumentsDelta: args }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: tool, arguments: args } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      } else {
        const text = resumed ? '已从原会话继续。' : '**培训员答复**\n\n已核对附件。[' + citationSource.citationId + ']\n\n'
          + `[${citationSource.fileName}](<${citationSource.fileName}>)`
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'usage', usage: { inputTokens: 72, outputTokens: 18 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }, { prepend: true })
    try {
      expect((await guest.goto(frameUrl.href))?.status()).toBe(200)
      await guest.getByRole('alert').filter({ hasText: '嵌入 SK Key' }).waitFor()
      expect(await guest.locator('[data-composer-card]').count()).toBe(0)
      expect((await guest.goto(keyedLink(firstEmbedKey).href))?.status()).toBe(200)
      await guest.locator('[data-conversation-content] [data-composer-card]').waitFor()
      const modelSwitcher = guest.getByRole('button', { name: /选择模型/ })
      expect(await modelSwitcher.count()).toBe(0)
      ontology.restrictSites()
      expect((await other.goto(frameUrl.href))?.status()).toBe(403)
      await other.goto(skillHost('sk_' + 'C'.repeat(26)))
      await other.frameLocator('iframe').getByRole('alert').filter({ hasText: '请使用包含有效嵌入 SK Key 的链接。' }).waitFor()
      await other.goto('about:blank')
      await guest.goto(skillHost(firstEmbedKey))
      const frame = guest.frameLocator('iframe')
      const editor = frame.locator('[data-composer-card] [contenteditable="true"]')
      await editor.waitFor()
      const framePage = skillFrame(guest)
      const guestVisit = () => {
        const value = (window as Window & { __ONTOLOGY_SKILL_VISIT__?: { sessionId: string } }).__ONTOLOGY_SKILL_VISIT__
        return value?.sessionId
      }
      const ownSession = await framePage.evaluate(guestVisit)
      expect(ownSession).toBeTruthy()
      await other.goto(skillHost(secondEmbedKey))
      await other.frameLocator('iframe').locator('[data-composer-card] [contenteditable="true"]').waitFor()
      const secondSession = await skillFrame(other).evaluate(guestVisit)
      expect(secondSession).not.toBe(ownSession)
      const response = await framePage.evaluate(async () => {
        const root = new URL('api/ontology-skill/v1/visit/rpc', document.baseURI)
        // Exercise the real guest carrier even when a custom caller ignores the locked model seat.
        const hooks = (window as Window & { __DSH_TRANSPORT__?: { fetch: typeof fetch }; __ONTOLOGY_SKILL_VISIT__?: { sessionId: string } })
        const r = await hooks.__DSH_TRANSPORT__!.fetch(root, { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ type: 'client-request', rpcId: 'model-refusal', method: 'session/selectModel',
            payload: { args: { request: { sessionId: hooks.__ONTOLOGY_SKILL_VISIT__!.sessionId, provider: 'other', model: 'other' } } } }) })
        return r.json()
      })
      expect(response.result.ok).toBe(false)
      const [filePicker] = await Promise.all([
        guest.waitForEvent('filechooser'),
        frame.getByRole('button', { name: /^(文件|添加文件或调用指令)$/u }).click(),
      ])
      await filePicker.setFiles({ name: '条件.txt', mimeType: 'text/plain', buffer: Buffer.from('附件校验内容') })
      await frame.getByRole('button', { name: '移除文件 条件.txt', exact: true }).waitFor()
      await editor.fill('根据附件和知识库说明分户图用途')
      await editor.press('Enter')
      await frame.locator('[data-chat-flow]').getByText('培训员答复', { exact: true }).waitFor({ timeout: 30_000 })
      expect(roles.length).toBeGreaterThanOrEqual(3)
      expect(received.at(-1)).toContain('附件校验内容')
      await frame.locator('[data-turn-tail]').waitFor()
      const newConversation = frame.getByRole('button', { name: '新建会话', exact: true }).last()
      await newConversation.waitFor()
      await mkdir(fileURLToPath(new URL('../../../.artifacts/', import.meta.url)), { recursive: true })
      await frame.locator('body').screenshot({ path: fileURLToPath(new URL('../../../.artifacts/ontology-skill-native.png', import.meta.url)) })
      await frame.locator('[data-chat-flow]').getByRole('button', { name: citationSource.fileName, exact: true }).click()
      const original = frame.getByRole('dialog', { name: citationSource.fileName })
      await original.getByText('第 1 页', { exact: true }).waitFor()
      const pdfLocation = await original.locator('iframe').getAttribute('src')
      expect(pdfLocation).toMatch(/^blob:.*#page=1$/u)
      await expect.poll(async () => guest.frames().find(f => f.url() === pdfLocation)
        ?.evaluate(() => document.contentType)).toBe('application/pdf')
      await original.getByRole('button', { name: '关闭', exact: true }).click()
      await frame.getByRole('button', { name: '片段 1', exact: true }).first().click()
      await frame.getByRole('button', { name: '查看原文', exact: true }).click()
      await original.getByText('第 1 页', { exact: true }).waitFor()
      await original.getByRole('button', { name: '关闭', exact: true }).click()
      expect(await frame.getByRole('button', { name: '选择技能', exact: true }).count()).toBe(0)

      const otherFrame = skillFrame(other)
      const requestOriginal = (sessionId: string) => otherFrame.evaluate(async ({ sessionId, citationId }) => {
        const response = await fetch(new URL('api/ontology-skill/v1/visit/source', document.baseURI), {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId, citationId }),
        })
        return response.status
      }, { sessionId, citationId: citationSource.citationId })
      expect(await requestOriginal(ownSession!)).toBe(403)
      expect(await requestOriginal(secondSession!)).toBe(404)
      expect(await other.frameLocator('iframe').getByText('培训员答复', { exact: true }).count()).toBe(0)
      expect(ontology.requests.filter(request => request.endsWith('/native-source'))).toHaveLength(2)

      // The durable history must render after the visit and the live Agent have both been closed.
      await guest.goto('about:blank')
      await expect.poll(() => scaffold.ctx.agents.get(brandString<SessionId>(ownSession!)), { timeout: 10_000 }).toBeUndefined()
      await guest.goto(skillHost(firstEmbedKey))
      await frame.locator('[data-chat-flow]').getByText('培训员答复', { exact: true }).waitFor()
      expect(await skillFrame(guest).evaluate(guestVisit)).toBe(ownSession)
      await other.locator('iframe').evaluate((element: HTMLIFrameElement, href) => { element.src = href }, keyedLink(firstEmbedKey).href)
      await other.frameLocator('iframe').getByText('培训员答复', { exact: true }).waitFor()
      expect(await skillFrame(other).evaluate(guestVisit)).toBe(ownSession)
      await other.goto('about:blank')
      await editor.fill('重新打开后接着问')
      await editor.press('Enter')
      await frame.getByText('已从原会话继续。', { exact: true }).waitFor()
      await newConversation.click()
      await frame.locator('[data-conversation-content] [contenteditable="true"]').waitFor()
      await frame.locator('[data-turn-tail]').waitFor({ state: 'hidden' })
      ontology.disableSkill()
      expect((await other.goto(frameUrl.href, { referer: ontology.baseUrl }))?.status()).toBe(404)
    } catch (error) {
      const frame = guest.frames().at(-1)
      const text = await frame?.locator('body').innerText({ timeout: 1500 }).catch(() => '')
      const otherText = await other.frames().at(-1)?.locator('body').innerText({ timeout: 1500 }).catch(() => '')
      throw new Error('Skill browser state: ' + (text ?? '').slice(-1000) + '\nOther: ' + (otherText ?? '').slice(-500) + '\n' + [...new Set(browserErrors)].slice(-14).join('\n') + '\n' + ontology.requests.slice(-6).join('\n') + '\n' + hostErrors.slice(-2).join('\n'), { cause: error })
    } finally {
      dispose()
      offErrors()
      await Promise.all([other.close(), guest.close()])
      await proxy.close()
    }
  }, 90_000)

  it('shows the fixed-service login gate and exposes only redacted account state after login', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-ontology-login'))
    expect(await page.title()).toBe(productName)
    const snapshot = await captureStableAria(page, 'body', scaffold.workspaceCwd, {
      replacements: [[ontology.baseUrl, '{{ontologyBaseUrl}}'], [productName, '{{productName}}']],
    })
    await compareOrRefreshGolden(LOGIN_EXPECTED, snapshot, MODE)
    expect(await page.getByLabel('Ontology 服务').count()).toBe(0)

    await page.getByLabel('账号').fill('alice')
    await page.getByLabel('密码').fill('password123')
    await page.getByRole('button', { name: '登录', exact: true }).click()

    const account = page.getByRole('button', { name: '当前账号 Alice', exact: true })
    await account.waitFor({ timeout: 30_000 })
    await page.locator('[data-slot="sidebar.brand.name"]').getByText(productName, { exact: true }).waitFor()
    const more = page.getByTestId('ontology-more-trigger')
    await more.waitFor({ timeout: 10_000 })
    expect(await page.getByRole('button', { name: '账号菜单', exact: true }).count()).toBe(0)
    await more.click()
    await page.getByRole('menuitem', { name: 'Skill', exact: true }).waitFor()
    await page.getByRole('menuitem', { name: '面板设置', exact: true }).click()
    await page.getByRole('dialog', { name: '设置', exact: true }).waitFor({ timeout: 10_000 })
    await page.getByRole('dialog', { name: '设置', exact: true }).getByRole('button', { name: '关闭', exact: true }).click()
    await account.click()
    await page.getByText(ontology.baseUrl, { exact: true }).waitFor({ timeout: 10_000 })
    expect(await page.getByText('管理员', { exact: true }).count()).toBe(1)
    expect(await page.getByText('access-alice', { exact: true }).count()).toBe(0)
    expect(await page.getByText('refresh-alice', { exact: true }).count()).toBe(0)
    expect(ontology.requests).toContain('POST /api/runtime/auth/login')
    expect(ontology.requests).toContain('GET /api/runtime/auth/current')
    expect(tripwire.pageErrors).toEqual([])

    await page.getByRole('menuitem', { name: '退出登录', exact: true }).click()
    await page.getByRole('heading', { name: loginHeading, exact: true }).waitFor({ timeout: 30_000 })
    expect(ontology.requests).toContain('POST /api/runtime/auth/logout')
  }, 60_000)

  it('opens the existing published Skill page with the embedding project login', async () => {
    const existingPage = new URL(scaffold.authenticatedUrl)
    existingPage.searchParams.set('knowledgeSkill', 'ks_existing')
    const upstream = ontology.requests.length
    await page.goto(`${ontology.baseUrl}/embed?mode=runtime&harness=${encodeURIComponent(existingPage.href)}`)
    const frame = page.frameLocator('iframe[title="智能助手"]')
    await frame.getByRole('heading', { name: '已发布知识问答' }).waitFor()
    await expect.poll(() => page.evaluate(() => Reflect.get(window, 'handoff'))).toMatchObject({
      type: 'ontology/runtime-session-result', ok: true, projectId: 'project-sales', mode: 'runtime',
    })
    await frame.getByRole('textbox', { name: '输入问题' }).fill('这份资料讲什么？')
    await frame.getByRole('button', { name: '提问' }).click()
    await frame.locator('strong').getByText('来自已发布 Skill 的答复。', { exact: true }).waitFor()
    expect(await frame.getByRole('listitem').count()).toBe(2)
    expect(await frame.getByRole('listitem').getByRole('button', { name: '片段 1' }).count()).toBe(2)
    await frame.getByRole('textbox', { name: '输入问题' }).fill('还有什么条件？')
    const [followUp] = await Promise.all([
      page.waitForRequest(request => request.url().endsWith('/api/ontology-knowledge/skills/ks_existing/ask') && request.method() === 'POST'),
      frame.getByRole('button', { name: '提问' }).click(),
    ])
    expect(followUp.postDataJSON()).toMatchObject({
      question: '还有什么条件？', history: [{ question: '这份资料讲什么？', answer: publishedReply, version: 1 }],
    })
    expect(ontology.requests.slice(upstream)).toContain(`POST ${publishedSkillPath}/ask`)
    expect(ontology.requests.slice(upstream).some(request => request.includes('/ontology-skill/') || request.includes('/skill-delivery/'))).toBe(false)
  })

  it('opens a compact native project conversation with image and document attachments', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-ontology-modeling'))
    await page.goto(`${ontology.baseUrl}/embed?harness=${encodeURIComponent(scaffold.authenticatedUrl)}`)
    const frame = page.frameLocator('iframe[title="建模助手"]')
    const chat = frame.getByRole('main', { name: '本体建模助手', exact: true })
    await chat.waitFor({ timeout: 30_000 })
    await frame.getByRole('textbox').waitFor({ timeout: 30_000 })
    await expect.poll(() => page.evaluate(() => {
      const handoff: unknown = Reflect.get(window, 'handoff')
      return handoff
    })).toMatchObject({
      type: 'ontology/runtime-session-result', version: 1, nonce: 'modeling-e2e',
      ok: true, projectId: 'project-unpublished', mode: 'modeling',
    })
    const snapshot = await chat.ariaSnapshot()
    await compareOrRefreshGolden(MODELING_EXPECTED, snapshot, MODE)
    const originalSessionIds = scaffold.ctx.sessions.list().map(session => session.id)
    const createConversation = frame.getByRole('button', { name: '新建会话', exact: true })
    await createConversation.click()
    await createConversation.click()
    await expect.poll(() => createConversation.isEnabled()).toBe(true)
    expect(scaffold.ctx.sessions.list().map(session => session.id)).toEqual(originalSessionIds)
    expect(await frame.getByRole('combobox', { name: '历史会话' }).locator('option').allTextContents())
      .toEqual(['历史会话'])
    expect(await frame.getByRole('button', { name: '当前账号 Alice', exact: true }).count()).toBe(0)
    await frame.locator('input[type="file"]').setInputFiles([
      { name: 'requirements.txt', mimeType: 'text/plain', buffer: Buffer.from('创建产品对象及产品名称属性') },
      {
        name: 'reference.png', mimeType: 'image/png',
        buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXioAAAAASUVORK5CYII=', 'base64'),
      },
    ])
    await frame.getByRole('button', { name: '移除文件 requirements.txt', exact: true }).waitFor({ timeout: 15_000 })
    await frame.getByRole('button', { name: '移除图片 reference.png', exact: true }).waitFor({ timeout: 15_000 })
    const artifacts = fileURLToPath(new URL('../../../.artifacts', import.meta.url))
    await mkdir(artifacts, { recursive: true })
    await chat.screenshot({ path: join(artifacts, 'ontology-modeling-compact.png') })
    const historyStartVisible = await frame.locator('[data-conversation-scroll]').evaluate((element) => {
      // Overflowing history must remain reachable at scrollTop=0 while short chats keep the composer docked.
      const history = document.createElement('div')
      history.style.height = '1600px'
      history.style.flex = 'none'
      history.textContent = 'Earlier conversation'
      element.prepend(history)
      element.scrollTop = 0
      const reachable = history.getBoundingClientRect().top >= element.getBoundingClientRect().top
      history.remove()
      return reachable
    })
    expect(historyStartVisible).toBe(true)
    expect(ontology.requests).toContain('GET /api/runtime/projects/project-unpublished/draft')
    expect(tripwire.pageErrors).toEqual([])
  }, 60_000)

  it('opens inline citations and original previews from a saved answer', async () => {
    const title = '《房产测量规范 第一单元 GB/T 17986.1-2000》'
    const answer = `${citationSource.text}[citationId:${citationSource.citationId}]\n\n来源：${title}7.3.1、7.3.2（项目知识库，documentId \`${citationSource.documentId}\`）。`
    await page.goto(`${ontology.baseUrl}/embed?harness=${encodeURIComponent(scaffold.authenticatedUrl)}`)
    const frame = page.frameLocator('iframe[title="建模助手"]')
    await frame.getByRole('textbox').waitFor()
    const selectedId = await frame.locator('[data-conversation-content]').getAttribute('data-conversation-session')
    const session = scaffold.ctx.sessions.list().find(item => item.id === selectedId)
    if (session === undefined) throw new Error('Missing conversation for citation replay')
    // Persist a completed retrieval turn before reopening it in the browser.
    const model = { provider: 'fixture', model: 'fixture' }
    const call = {
      type: 'tool-call' as const, id: brandString<ToolCallId>('call-survey'),
      name: 'ontology_search_knowledge', arguments: '{"question":"分户图的用途"}',
    }
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '分户图的用途' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('assistant/message', {
      turn: 1, step: 1, stream: [], message: createAssistantMessage({ content: [call], source: model }),
    }, { surfaceOp: 'append' })
    const tool = session.append('tool/call', { turn: 1, step: 1, callId: call.id, name: call.name, arguments: call.arguments })
    session.append('tool/result', {
      turn: 1, step: 1, message: createToolResultMessage({
        callId: call.id, content: [{ type: 'text', text: citationSource.text }], isError: false,
      }),
      meta: { knowledgeSources: [citationSource] },
    }, { surfaceOp: 'append', sourceEventSeqs: [tool.seq] })
    session.append('step/end', { turn: 1, step: 1 })
    session.append('step/start', { turn: 1, step: 2 })
    session.append('assistant/message', {
      turn: 1, step: 2, stream: [], message: createAssistantMessage({ content: [{ type: 'text', text: answer }], source: model }),
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: 2 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await scaffold.ctx.sessions.flush(session)
    await page.reload()

    // Reopen the saved conversation explicitly when other fixtures have also created blank Sessions.
    const history = frame.getByRole('combobox', { name: '历史会话' })
    await history.locator(`option[value="${session.id}"]`).waitFor({ state: 'attached' })
    await history.selectOption(session.id)
    await frame.getByRole('paragraph').filter({ hasText: citationSource.text })
      .getByRole('button', { name: '片段 1', exact: true }).click()
    expect(await frame.getByText(`[citationId:${citationSource.citationId}]`, { exact: false }).count()).toBe(0)
    const results = frame.getByRole('dialog', { name: '检索结果', exact: true })
    await results.getByRole('article', { name: citationSource.fileName }).waitFor()
    await results.getByRole('button', { name: '关闭', exact: true }).click()
    await frame.getByRole('button', { name: title, exact: true }).click()
    const preview = frame.getByRole('dialog', { name: citationSource.fileName, exact: true })
    await preview.getByText('第 22 页', { exact: true }).waitFor()
    expect(await preview.locator('iframe').getAttribute('src')).toMatch(/^blob:.*#page=22$/u)
    expect(await frame.getByRole('button', { name: '片段 1', exact: true }).count()).toBe(1)
  }, 60_000)

  it('restores the folders and conversations of the selected runtime Project', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-ontology-project-scope'))
    // Send through the project-authenticated composer so catalog updates use the same scope as a user turn.
    const stopModel = scaffold.ctx.on('llm/stream', async function* () {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: '已记录。' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }, { prepend: true })
    onTestFinished(() => { stopModel() })
    await page.goto(`${ontology.baseUrl}/embed?mode=runtime&harness=${encodeURIComponent(scaffold.authenticatedUrl)}`)
    const frame = page.frameLocator('iframe[title="智能助手"]')
    const selected = async (projectId: string): Promise<void> => {
      await expect.poll(() => page.evaluate(() => Reflect.get(window, 'handoff'))).toMatchObject({
        type: 'ontology/runtime-session-result', ok: true, projectId, mode: 'runtime',
      })
    }
    const folderRow = (name: string) => frame.getByRole('treeitem').filter({ hasText: name }).first()
    const addConversation = async (folderName: string, title: string) => {
      await frame.getByRole('button', { name: '添加工作区', exact: true }).click()
      const picker = frame.getByRole('dialog', { name: '选择工作区目录' })
      await picker.getByRole('button', { name: '新建文件夹' }).click()
      await frame.getByLabel('文件夹名称').fill(folderName)
      await frame.getByRole('button', { name: '创建', exact: true }).click()
      await picker.getByRole('button', { name: '打开', exact: true }).click()
      await picker.waitFor({ state: 'hidden' })
      const findWorkspace = () => scaffold.ctx.workspaceRegistry.list().find(item => item.title === folderName)
      await expect.poll(() => findWorkspace()?.sessionIds.length).toBe(1)
      const workspace = findWorkspace()
      const id = workspace?.sessionIds[0]
      const session = id === undefined ? undefined : scaffold.ctx.sessions.get(id)
      if (workspace === undefined || session === undefined) throw new Error('Missing conversation created by the directory picker')
      const editor = frame.locator(`[data-conversation-session="${session.id}"] [contenteditable="true"]`)
      await editor.fill(title)
      await editor.press('Enter')
      await frame.locator('[data-chat-flow]').getByText('已记录。', { exact: true }).waitFor()
      // This fixture disables automatic model titles. Name each conversation through the normal sidebar action.
      await frame.locator(`[data-row-key="session:${session.id}"]`).click({ button: 'right' })
      await frame.getByRole('menuitem', { name: '重命名', exact: true }).click()
      const rename = frame.getByRole('dialog', { name: '重命名会话' })
      await rename.getByLabel('会话名称').fill(title)
      await rename.getByRole('button', { name: '重命名', exact: true }).click()
      await rename.waitFor({ state: 'hidden' })
      await scaffold.ctx.sessions.flush(session)
      await folderRow(folderName).waitFor()
      await frame.getByRole('treeitem').getByText(title, { exact: true }).waitFor()
      return workspace.path
    }

    await selected('project-sales')
    const salesPath = await addConversation('销售文件夹', '销售对话')
    await page.getByRole('button', { name: '培训项目', exact: true }).click()
    await selected('project-unpublished')
    await folderRow('销售文件夹').waitFor({ state: 'hidden' })
    await frame.getByRole('treeitem').getByText('销售对话', { exact: true }).waitFor({ state: 'hidden' })
    const trainingPath = await addConversation('培训文件夹', '培训对话')
    expect(dirname(salesPath)).not.toBe(dirname(trainingPath))

    await page.getByRole('button', { name: '销售项目', exact: true }).click()
    await selected('project-sales')
    await folderRow('培训文件夹').waitFor({ state: 'hidden' })
    await frame.getByRole('treeitem').getByText('培训对话', { exact: true }).waitFor({ state: 'hidden' })
    const folder = folderRow('销售文件夹')
    await folder.waitFor()
    if (await folder.getAttribute('aria-expanded') === 'false') await folder.click()
    await frame.getByRole('treeitem').getByText('销售对话', { exact: true }).click()
    await frame.getByText('销售对话', { exact: true }).last().waitFor()
  }, 60_000)

  it.skipIf(MODE === 'record')('keeps the fixture inventory closed', async () => {
    await assertFixtureInventory(SNAPSHOT_DIR, ['login.expected.md', 'modeling.expected.md'])
  })
})
