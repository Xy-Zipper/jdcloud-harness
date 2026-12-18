// Keyless assembled-browser coverage for the optional Ontology login surface.
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createAssistantMessage, createToolResultMessage, createUserMessage, type ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { strFromU8, unzipSync } from 'fflate'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed, onTestFinished } from 'vitest'
import {
  assertFixtureInventory,
  assertReplaySession,
  captureStableAria,
  compareOrRefreshGolden,
  fixtureUserPrompts,
  launchWebScaffold,
  recordFixture,
  selectedSessionFixture,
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
const SKILL_SIGN_IN_EXPECTED = join(SNAPSHOT_DIR, 'skill-sign-in.expected.md')
const SKILL_REFRESH_SESSION = fileURLToPath(new URL('../../../snapshots/web/ontology-skill-permission-refresh/session.v4.jsonl', import.meta.url))
const SKILL_LOGIN_REFRESH_SESSION = fileURLToPath(new URL('../../../snapshots/web/ontology-skill-login-refresh/session.v4.jsonl', import.meta.url))
const SKILL_EXPORT_SESSION = fileURLToPath(new URL('../../../snapshots/web/ontology-skill-excel/session.v4.jsonl', import.meta.url))
const SKILL_FILES_SESSION = fileURLToPath(new URL('../../../snapshots/web/ontology-skill-files/session.v4.jsonl', import.meta.url))
const SKILL_LOGIN_SESSION = fileURLToPath(new URL('../../../snapshots/web/ontology-skill-login/session.v4.jsonl', import.meta.url))
const SKILL_KNOWLEDGE_SESSION = fileURLToPath(new URL('../../../snapshots/web/ontology-skill-auto-knowledge/session.v4.jsonl', import.meta.url))
const ASSISTANT_REFRESH_SESSION = fileURLToPath(new URL('../../../snapshots/web/ontology-assistant-permission-refresh/session.v4.jsonl', import.meta.url))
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
const skillLoginToken = 'fixture-orders-user-token'
const skillPasswordToken = 'slt_' + '1'.repeat(64)
const skillHandoffToken = 'slt_' + '2'.repeat(64)
const skillLoginWindowMs = 7 * 24 * 60 * 60_000
const skillPassword = 'fixture-orders-password'
const skillKeyAuthorization = 'skill-key-revision.1'
const skillAPIKey = 'osk_' + 'C'.repeat(26)
const embedKeys = new Map([[firstEmbedKey, 'sek_first'], [secondEmbedKey, 'sek_second']])
const citationSource = {
  projectId: 'project-unpublished', fileId: 'file-survey', fileName: '房产测量规范.pdf', mediaType: 'application/pdf',
  knowledgeBaseId: 'kb-survey', documentId: '74edf7c9c1684ec385840dd719d9a82a', chunkId: 'chunk-survey',
  citationId: 'R-736f5dc7d5', nodeIds: [], text: '分户图用于表示房屋权属范围。',
}
const publishedSkillPath = '/api/runtime/knowledge/skills/ks_existing'
const publishedReply = `**来自已发布 Skill 的答复。**\n\n1. 核对资料。[${citationSource.citationId}]\n2. 确认适用条件。[${citationSource.citationId}]`
const constructionHeading = '10.3 移民安置点建设费用'
const constructionSource = { ...citationSource, citationId: 'R-7413876f3f', page: 1,
  fileName: '安置规划规范.pdf', text: `## ${constructionHeading}\n\n- **集中安置居民点建设费**\n- 分散建房和货币补偿费用\n\n| 费用项 | 范围 |\n| --- | --- |\n| 基础设施 | 道路、给水、排水等 |` }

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
  readonly changeObjectAuthorization: () => void
  readonly changeSkillAuthorization: () => void
  readonly changeSkillLoginAuthorization: () => void
  readonly setSkillLoginClockOffset: (milliseconds: number) => void
}

/** Start deterministic Runtime authentication endpoints on an atomically allocated loopback port. */
async function startOntologyServer(): Promise<OntologyServer> {
  const requests: string[] = []
  let skillEnabled = true
  let restricted = false
  let objectAuthorizationVersion = '1'
  let embedAuthorization = skillKeyAuthorization
  let skillLoginAuthorization = '1'
  let skillLoginClockOffset = 0
  const skillLoginExpiries = new Map<string, number>()
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://ontology.test')
    requests.push(`${request.method ?? 'GET'} ${url.pathname}`)
    const member = String(request.headers.authorization).startsWith('Bearer access-member-')
      || url.pathname === '/embed' && url.searchParams.has('member')
    const identity = member ? {
      userId: 'user-member',
      username: 'member',
      displayName: '县级经办',
      accountType: 'member',
      authorizationVersion: objectAuthorizationVersion,
    } : {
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
    if (request.method === 'GET' && url.pathname === '/permission-requests') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      response.end('<h1>权限工单</h1>')
      return
    }
    const orderSkill = '/api/runtime/skill-delivery/v1/skills/ks_orders/native-'
    if (url.pathname.startsWith(orderSkill)) {
      if (request.headers.authorization !== 'Bearer service-fixture') { response.writeHead(401).end(); return }
      const project = request.headers['x-ontology-login-project']
      const token = request.headers['x-ontology-skill-session']
      const embedKey = request.headers['x-ontology-embed-key']
      const embedKeyId = request.headers['x-ontology-embed-key-id']
      const apiKey = request.headers['x-ontology-skill-api-key']
      if (project !== undefined && project !== 'project-sales') { response.writeHead(404).end(); return }
      const standalone = request.headers['x-ontology-login-standalone'] === 'true'
      const loginToken = standalone ? skillPasswordToken : skillHandoffToken
      const now = Date.now() + skillLoginClockOffset
      if (token !== undefined && (token !== loginToken || (skillLoginExpiries.get(token) ?? 0) <= now)) {
        response.writeHead(401).end()
        return
      }
      const embedded = embedKey === firstEmbedKey || embedKeyId === embedKeys.get(firstEmbedKey)
      const loggedIn = project === 'project-sales' && token !== undefined
      const account = loggedIn ? '登录用户' : '集成账号'
      response.setHeader('content-type', 'application/json')
      if (url.pathname.endsWith('native-login')) {
        if (project !== 'project-sales' || request.method !== 'POST') { response.writeHead(403).end(); return }
        let body = ''
        request.setEncoding('utf8').on('data', (chunk) => { body += String(chunk) })
        request.on('end', () => {
          const input = JSON.parse(body) as Record<string, unknown>
          const authorized = token !== undefined || (standalone ? input.username === 'buyer' && input.password === skillPassword
            : input.token === skillLoginToken && skillLoginClockOffset < 15 * 60_000)
          if (!authorized) { response.writeHead(401).end(); return }
          const expiry = now + skillLoginWindowMs
          skillLoginExpiries.set(loginToken, expiry)
          response.end(JSON.stringify({ sessionToken: loginToken, expiresAt: new Date(expiry).toISOString() }))
        })
        return
      }
      if (url.pathname.endsWith('native-role')) {
        response.end(JSON.stringify({ id: 'ks_orders', projectId: 'project-sales', name: '订单助手',
          generation: project === undefined ? 'embed-orders' : 'login-orders', instructions: '你是订单查询助手。',
          version: 1, allowedSites: [], knowledgeEnabled: false,
          ...(embedded ? {
            embedKeyId: embedKeys.get(firstEmbedKey),
            keyAccess: { authorizationVersion: embedAuthorization, queryEnabled: true },
          } : {}),
          ...(loggedIn ? { identity: { userId: standalone ? 'buyer' : account, username: account, displayName: account,
            accountType: 'member', authorizationVersion: skillLoginAuthorization } } : {}),
        }))
        return
      }
      if (!url.pathname.endsWith('native-object') || (!embedded && !loggedIn && apiKey !== skillAPIKey)) { response.writeHead(403).end(); return }
      let body = ''
      request.setEncoding('utf8').on('data', (chunk) => { body += String(chunk) })
      request.on('end', () => {
        const input = JSON.parse(body) as Record<string, unknown>
        if (input.path !== '/api/runtime/projects/project-sales/objects/object-order/query'
          || input.method !== 'POST' || input.version !== 1 || input.authorizationVersion !== (loggedIn ? skillLoginAuthorization : embedded ? embedAuthorization : skillKeyAuthorization)) {
          response.writeHead(403).end(); return
        }
        const updated = loggedIn ? skillLoginAuthorization !== '1' : embedded && embedAuthorization !== skillKeyAuthorization
        const title = account + (updated ? '新授权可见订单' : '可见订单')
        response.end(JSON.stringify({ records: [{ objectTypeId: 'object-order', primaryKey: null, properties: { title } }],
          page: 1, pageSize: 20, total: 1,
          ...(updated ? { permissionNotice: { projectId: 'project-sales', objectId: 'object-order', objectLabel: '订单',
            rowsRestricted: true, hiddenFields: false, canRequest: loggedIn, fields: [] } } : {}),
        }))
      })
      return
    }
    const nativeSkill =
      /\/api\/runtime\/skill-delivery\/v1\/skills\/(ks_(?:shared|no-knowledge|files|auto-knowledge))\/native-(role|search|source|object)$/u
        .exec(url.pathname)
    if (nativeSkill !== null) {
      if (request.headers.authorization !== 'Bearer service-fixture') { response.writeHead(401).end(); return }
      if (!skillEnabled) { response.writeHead(404).end(); return }
      const allowed = 'http://' + String(request.headers.host)
      if (restricted && request.headers['x-ontology-embed-origin'] !== allowed) { response.writeHead(403).end(); return }
      const key = request.headers['x-ontology-embed-key']
      const keyId = request.headers['x-ontology-embed-key-id']
      const verifiedId = typeof key === 'string' ? embedKeys.get(key)
        : Array.from(embedKeys.values()).find(id => id === keyId)
      if (verifiedId === undefined && (key !== undefined || keyId !== undefined || !url.pathname.endsWith('native-role'))) { response.writeHead(401).end(); return }
      const automaticFixture = nativeSkill[1] === 'ks_auto-knowledge'
      if (url.pathname.endsWith('native-object')) {
        let body = ''
        request.setEncoding('utf8').on('data', (part) => { body += String(part) })
        request.on('end', () => {
          const input = JSON.parse(body) as { path?: string; authorizationVersion?: string }
          if (!automaticFixture || input.path !== '/api/runtime/projects/project-unpublished/rules/construction-cost/run'
            || input.authorizationVersion !== skillKeyAuthorization) { response.writeHead(403).end(); return }
          response.setHeader('content-type', 'application/json')
          response.end(JSON.stringify({ outputNodeId: 'result', output: { description: '安置点项目费用记录' } }))
        })
        return
      }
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
      const knowledgeEnabled = nativeSkill[1] === 'ks_shared' || automaticFixture
      response.end(JSON.stringify(url.pathname.endsWith('native-search') ? { sources: knowledgeEnabled ? [automaticFixture ? constructionSource : citationSource] : [] } : {
        id: nativeSkill[1], projectId: 'project-unpublished', name: knowledgeEnabled ? '出版资料问答' : '附件助手', generation: 'enabled', knowledgeEnabled,
        instructions: automaticFixture ? '你是建设费资料助手。' : knowledgeEnabled ? '你是培训员场景，依据附件和知识库作答。' : '你是附件助手场景。',
        version: 1, allowedSites: restricted ? [String(request.headers.host)] : [], embedKeyId: verifiedId,
        ...(automaticFixture ? { keyAccess: { authorizationVersion: skillKeyAuthorization, queryEnabled: true } } : {}),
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
              accessToken: '${member ? 'access-member-' : 'access-alice-'}' + count, accessTokenExpiresAt: '2026-11-12T12:15:00Z',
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
    if (member && request.method === 'GET' && url.pathname === '/api/runtime/projects') {
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ projects: [{ id: 'project-sales' }] }))
      return
    }
    if (member && request.method === 'POST' && url.pathname === '/api/runtime/projects/project-sales/objects/object-order/query') {
      response.setHeader('content-type', 'application/json')
      const properties = objectAuthorizationVersion === '1' ? { county: 'A 县', phone: '***1234' } : { county: 'B 县' }
      response.end(JSON.stringify({
        records: [{ objectTypeId: 'object-order', primaryKey: null, properties }],
        page: 1, pageSize: 20, total: 1,
        permissionNotice: { projectId: 'project-sales', objectId: 'object-order', objectLabel: '安置订单',
          rowsRestricted: true, hiddenFields: false, canRequest: true,
          fields: objectAuthorizationVersion === '1' ? [{ id: 'phone', label: '手机号', level: 'masked' }] : [],
        },
      }))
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
  return {
    server, baseUrl: `http://127.0.0.1:${String(address.port)}`, requests,
    disableSkill: () => { skillEnabled = false }, restrictSites: () => { restricted = true },
    changeObjectAuthorization: () => { objectAuthorizationVersion = '2' },
    changeSkillAuthorization: () => { embedAuthorization = embedAuthorization === skillKeyAuthorization ? 'skill-key-revision.2' : skillKeyAuthorization },
    changeSkillLoginAuthorization: () => { skillLoginAuthorization = skillLoginAuthorization === '1' ? '2' : '1' },
    setSkillLoginClockOffset: (milliseconds) => { skillLoginClockOffset = milliseconds },
  }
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

  it('queries the Skill project through SK Key, Login, and API entry credentials', async () => {
    const visitor = await browser.newPage({ locale: ZH_BROWSER_LOCALE })
    onTestFinished(() => visitor.close())
    onTestFailed(() => saveFailureShot(visitor, 'ontology-skill-object-queries'))
    const recorded = await selectedSessionFixture(SKILL_LOGIN_SESSION, MODE !== 'replay')
    const question = existsSync(recorded) ? fixtureUserPrompts(await readFile(recorded, 'utf8'))[0]! : '查询已授权的销售订单'
    const dispose = scaffold.ctx.on('llm/stream', async function* (options, next) {
      const prompt = JSON.stringify(options.messages)
      if (!prompt.includes(question)) { yield* next(); return }
      expect(prompt).not.toContain(skillLoginToken)
      expect(prompt).not.toContain(skillPasswordToken)
      expect(prompt).not.toContain(skillHandoffToken)
      expect(prompt).not.toContain(skillPassword)
      expect(prompt).not.toContain(skillAPIKey)
      const tools = options.tools?.map(tool => tool.name) ?? []
      expect(tools).toContain('ontology_query_objects')
      expect(tools).not.toContain('ontology_execute_action')
      expect(tools).not.toContain('ontology_search_knowledge')
      const result = JSON.stringify(options.messages.filter(message => message.role === 'tool'))
      if (!result.includes('可见订单')) {
        const id = brandString<ToolCallId>('skill-orders-query')
        const name = 'ontology_query_objects'
        const args = JSON.stringify({ project_id: 'project-sales', object_type_id: 'object-order' })
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: args }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: args } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      const answer = result.includes('登录用户') ? '登录用户可见订单' : '集成账号可见订单'
      const text = options.system?.includes('sourceIds') ? JSON.stringify({ answer, sourceIds: [] }) : answer
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }, { prepend: true })
    onTestFinished(() => { dispose() })
    const base = new URL('/api/ontology-skill/v1/skills/ks_orders/', scaffold.baseUrl)
    const ask = async (answer: string) => {
      const editor = visitor.locator('[data-composer-card] [contenteditable="true"]')
      await editor.fill(question)
      await editor.press('Enter')
      await visitor.locator('[data-chat-flow]').getByText(answer, { exact: true }).waitFor()
    }
    const embed = new URL('embed', base)
    embed.searchParams.set('keyId', embedKeys.get(firstEmbedKey)!)
    embed.hash = new URLSearchParams({ sk: firstEmbedKey }).toString()
    expect((await visitor.goto(embed.href))?.status()).toBe(200)
    await ask('集成账号可见订单')
    const login = new URL('login', base)
    login.searchParams.set('projectId', 'project-other')
    expect((await visitor.goto(login.href))?.status()).toBe(404)
    login.searchParams.set('projectId', 'project-sales')
    login.hash = new URLSearchParams({ token: 'expired-user-token' }).toString()
    await visitor.goto(login.href)
    await visitor.getByRole('alert').filter({ hasText: '请从接入系统重新登录' }).waitFor()
    login.hash = new URLSearchParams({ token: skillLoginToken }).toString()
    await visitor.goto(login.href)
    await ask('登录用户可见订单')
    expect(new URL(visitor.url()).hash).toBe('')
    expect(await visitor.locator('[data-chat-flow]').getByText('集成账号可见订单', { exact: true }).count()).toBe(0)

    const signIn = new URL('sign-in', base)
    signIn.searchParams.set('projectId', 'project-sales')
    const formPage = await visitor.goto(signIn.href)
    expect(formPage?.status()).toBe(200)
    expect(formPage?.headers()['content-security-policy']).toContain("frame-ancestors 'none'")
    const form = visitor.getByRole('form', { name: '订单助手' })
    await form.getByLabel('账号').fill('buyer')
    await form.getByLabel('密码').fill('wrong-password')
    await form.getByRole('button', { name: '登录', exact: true }).click()
    await form.getByRole('alert').filter({ hasText: '账号或密码错误' }).waitFor()
    await compareOrRefreshGolden(SKILL_SIGN_IN_EXPECTED, await captureStableAria(visitor, 'main', scaffold.workspaceCwd), MODE)
    await form.getByLabel('密码').fill(skillPassword)
    const startResponse = visitor.waitForResponse(response => response.url().endsWith('/visit/start') && response.status() === 200)
    await form.getByRole('button', { name: '登录', exact: true }).click()
    const start = await (await startResponse).text()
    expect(start).not.toContain(skillPasswordToken)
    expect(start).not.toContain(skillPassword)
    const loginTurn = scaffold.whenTurnSettled()
    await ask('登录用户可见订单')
    const loginSessionId = await loginTurn
    const loginSession = scaffold.ctx.agents.get(loginSessionId)?.session
    if (loginSession === undefined) throw new Error('Login turn has no live Session to verify')
    if (!existsSync(recorded) && MODE !== 'replay') await recordFixture(scaffold, loginSessionId, SKILL_LOGIN_SESSION)
    await assertReplaySession([loginSession], await selectedSessionFixture(SKILL_LOGIN_SESSION),
      MODE === 'record' ? 'refresh' : MODE, scaffold.baseUrl, scaffold.harnessHome)
    expect(visitor.url()).toBe(signIn.href)
    expect(await visitor.locator('[data-chat-flow]').getByText('集成账号可见订单', { exact: true }).count()).toBe(0)

    const api = await fetch(new URL('/api/internal/file-assistant/answer', scaffold.baseUrl), {
      method: 'POST', headers: { authorization: 'Bearer service-fixture', 'content-type': 'application/json' },
      body: JSON.stringify({ question, inlineCitations: true, skillReadAccess: {
        skillId: 'ks_orders', projectId: 'project-sales', version: 1, authorizationVersion: skillKeyAuthorization, apiKey: skillAPIKey,
      } }),
    })
    expect(await api.json()).toEqual({ answer: '集成账号可见订单', sourceIds: [] })
    expect(ontology.requests.filter(path => path.endsWith('/ks_orders/native-object'))).toHaveLength(4)
  }, 60_000)

  it.each(['sign-in', 'login'] as const)('renews the Skill %s session on use and reopens it without the source credential', async (entry) => {
    const guest = await browser.newPage({ locale: ZH_BROWSER_LOCALE })
    onTestFinished(async () => { ontology.setSkillLoginClockOffset(0); await guest.close() })
    onTestFailed(() => saveFailureShot(guest, `ontology-skill-${entry}-renewal`))
    const question = '检查 Skill 登录自动续期'
    const answer = '已收到续期测试消息。'
    const dispose = scaffold.ctx.on('llm/stream', async function* (options, next) {
      const prompt = JSON.stringify(options.messages)
      if (!prompt.includes(question)) { yield* next(); return }
      expect(prompt).not.toContain(skillLoginToken)
      expect(prompt).not.toContain(skillPasswordToken)
      expect(prompt).not.toContain(skillHandoffToken)
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: answer } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }, { prepend: true })
    onTestFinished(() => { dispose() })
    const link = new URL(`/api/ontology-skill/v1/skills/ks_orders/${entry}?projectId=project-sales`, scaffold.baseUrl)
    const entryUrl = entry === 'login' ? link.href + '#token=' + skillLoginToken : link.href
    await guest.goto(entryUrl)
    if (entry === 'sign-in') {
      const form = guest.getByRole('form', { name: '订单助手' })
      await form.getByLabel('账号').fill('buyer')
      await form.getByLabel('密码').fill(skillPassword)
      await form.getByRole('button', { name: '登录', exact: true }).click()
    }
    const editor = guest.locator('[data-composer-card] [contenteditable="true"]')
    await editor.waitFor()
    const loginCookie = async () => (await guest.context().cookies(link.href)).find(cookie => cookie.name.startsWith('dsh-skill-'))
    const first = await loginCookie()
    expect(first?.httpOnly).toBe(true)
    expect(first?.expires).toBeGreaterThan((Date.now() + skillLoginWindowMs - 60_000) / 1000)
    expect(await guest.evaluate(() => document.cookie)).not.toContain('dsh-skill-')
    expect(guest.url()).toBe(link.href)

    const afterSixDays = 6 * 24 * 60 * 60_000
    ontology.setSkillLoginClockOffset(afterSixDays)
    const renewPath = 'POST /api/runtime/skill-delivery/v1/skills/ks_orders/native-login'
    const requests = () => ontology.requests.filter(request => request === renewPath).length
    const before = requests()
    // A browser reconnect checks identity but does not count as a new prompt.
    const visit = await guest.locator('meta[name="ontology-skill-visit"]').getAttribute('content')
    const refresh = await guest.request.post(new URL('/api/ontology-skill/v1/visit/refresh', scaffold.baseUrl).href,
      { headers: { 'x-ontology-visit': visit! } })
    expect(refresh.status()).toBe(200)
    expect(requests()).toBe(before)
    await editor.fill(question)
    const renewal = guest.waitForResponse(async response => response.url().endsWith('/visit/rpc') && await response.headerValue('set-cookie') !== null)
    await editor.press('Enter')
    await renewal
    await guest.getByText(answer, { exact: true }).waitFor()
    await guest.locator('[data-turn-tail]').waitFor()
    expect(requests()).toBe(before + 1)
    expect((await loginCookie())?.expires).toBeGreaterThan(first!.expires + afterSixDays / 1000 - 60)

    ontology.setSkillLoginClockOffset(8 * 24 * 60 * 60_000)
    await guest.reload()
    await guest.getByText(answer, { exact: true }).waitFor()
    await editor.waitFor()
    expect(guest.url()).toBe(link.href)
  }, 60_000)

  it('runs a published Skill without enabling knowledge search when its selection is empty', async () => {
    const guest = await browser.newPage({ locale: ZH_BROWSER_LOCALE })
    onTestFinished(() => guest.close())
    onTestFailed(() => saveFailureShot(guest, 'ontology-skill-without-knowledge'))
    const question = '附件助手，你能做什么？'
    const answer = '我可以处理本次会话上传的附件。'
    const calls: Array<{ tools: string[]; prompt: string }> = []
    const dispose = scaffold.ctx.on('llm/stream', async function* (options, next) {
      const prompt = JSON.stringify(options.messages.filter(message => message.role === 'system'))
      if (!prompt.includes('你是附件助手场景')) { yield* next(); return }
      calls.push({ tools: options.tools?.map(tool => tool.name) ?? [], prompt })
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: answer } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }, { prepend: true })
    onTestFinished(() => { dispose() })
    const link = new URL('/api/ontology-skill/v1/skills/ks_no-knowledge/embed', scaffold.baseUrl)
    link.searchParams.set('keyId', embedKeys.get(firstEmbedKey)!)
    link.hash = 'sk=' + firstEmbedKey
    expect((await guest.goto(link.href))?.status()).toBe(200)
    const editor = guest.locator('[data-composer-card] [contenteditable="true"]')
    await editor.fill(question)
    await editor.press('Enter')
    await guest.locator('[data-chat-flow]').getByText(answer, { exact: true }).waitFor()
    expect(calls).toHaveLength(1)
    expect(calls[0]?.tools).toEqual(['read_skill_attachment', 'save_skill_excel', 'save_skill_file'])
    expect(calls[0]?.prompt).not.toContain('ontology_search_knowledge')
    expect(ontology.requests).not.toContain('POST /api/runtime/skill-delivery/v1/skills/ks_no-knowledge/native-search')
  }, 60_000)

  it('retrieves Skill evidence while the model runs only a structured query', async () => {
    const guest = await browser.newPage({ locale: ZH_BROWSER_LOCALE, viewport: { width: 840, height: 900 } })
    onTestFinished(() => guest.close())
    const recorded = await selectedSessionFixture(SKILL_KNOWLEDGE_SESSION, MODE !== 'replay')
    const question = existsSync(recorded) ? fixtureUserPrompts(await readFile(recorded, 'utf8'))[0]! : '移民安置点建设费用 是怎么样的'
    const answer = '建设费用按安置方式和工程内容核算。'
    const dispose = scaffold.ctx.on('llm/stream', async function* (options, next) {
      const request = JSON.stringify(options.messages)
      if (!request.includes(question)) { yield* next(); return }
      expect(request).toContain(constructionHeading)
      if (!options.messages.some(message => message.role === 'tool')) {
        const id = brandString<ToolCallId>('construction-cost-rule')
        const name = 'ontology_run_rule'
        const args = JSON.stringify({ project_id: 'project-unpublished', rule_id: 'construction-cost', inputs: {} })
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: args }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: args } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      expect(request).toContain('安置点项目费用记录')
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: answer } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }, { prepend: true })
    onTestFinished(() => { dispose() })
    const link = new URL('/api/ontology-skill/v1/skills/ks_auto-knowledge/embed', scaffold.baseUrl)
    link.searchParams.set('keyId', embedKeys.get(firstEmbedKey)!)
    link.hash = 'sk=' + firstEmbedKey
    expect((await guest.goto(link.href))?.status()).toBe(200)
    const editor = guest.locator('[data-composer-card] [contenteditable="true"]')
    await editor.fill(question)
    const settled = scaffold.whenTurnSettled()
    await editor.press('Enter')
    const [id] = await Promise.all([settled, guest.getByText(answer, { exact: true }).waitFor()])
    const evidence = guest.locator('[data-ontology-knowledge-evidence]')
    await evidence.getByRole('heading', { name: constructionHeading, exact: true }).waitFor({ timeout: 5_000 })
    expect(await evidence.getByRole('listitem').count()).toBe(2)
    await evidence.getByRole('table').getByRole('columnheader', { name: '费用项' }).waitFor()
    await evidence.getByRole('button', { name: '片段 1', exact: true }).click()
    await guest.getByRole('dialog', { name: '检索结果' }).getByRole('cell', { name: '道路、给水、排水等' }).waitFor()
    const session = scaffold.ctx.agents.get(id)?.session
    if (session === undefined) throw new Error('Skill did not retain the knowledge retrieval')
    if (!existsSync(recorded) && MODE !== 'replay') await recordFixture(scaffold, id, SKILL_KNOWLEDGE_SESSION)
    await assertReplaySession([session], await selectedSessionFixture(SKILL_KNOWLEDGE_SESSION),
      MODE === 'record' ? 'refresh' : MODE, scaffold.baseUrl, scaffold.harnessHome)
    await guest.goto('about:blank')
    await guest.goto(link.href)
    await evidence.getByRole('heading', { name: constructionHeading, exact: true }).waitFor()
    expect(ontology.requests.filter(request => request.endsWith('/ks_auto-knowledge/native-search'))).toHaveLength(1)
  }, 60_000)

  it.each(['iframe', 'Login', 'Token handoff'] as const)('changes a live Skill permission scope in %s and sends the new question without a transport error', async (channel) => {
    const guest = await browser.newPage({ locale: ZH_BROWSER_LOCALE })
    const isEmbed = channel === 'iframe'
    const isHandoff = channel === 'Token handoff'
    const fixture = isEmbed ? SKILL_REFRESH_SESSION : SKILL_LOGIN_REFRESH_SESSION
    const account = isEmbed ? '集成账号' : '登录用户'
    const changeAuthorization = isEmbed ? ontology.changeSkillAuthorization : ontology.changeSkillLoginAuthorization
    const oldQuestion = '查询原授权订单'
    const recorded = await selectedSessionFixture(fixture, MODE !== 'replay')
    const newQuestion = existsSync(recorded) ? fixtureUserPrompts(await readFile(recorded, 'utf8')).at(-1)! : '重新查一下这笔'
    const oldAnswer = '旧权限下的订单结果'
    const newAnswer = '已按最新权限重新查询订单'
    let newPrompts = 0
    const dispose = scaffold.ctx.on('llm/stream', async function* (options, next) {
      const prompt = JSON.stringify(options.messages)
      if (!prompt.includes(oldQuestion) && !prompt.includes(newQuestion)) { yield* next(); return }
      const fresh = prompt.includes(newQuestion)
      if (fresh) {
        expect(prompt).toContain(oldQuestion)
        expect(prompt).not.toContain(oldAnswer)
        expect(prompt).not.toContain(account + '可见订单')
      }
      if (!options.messages.some(message => message.role === 'tool')) {
        if (fresh) newPrompts++
        const id = brandString<ToolCallId>(fresh ? 'scope-after' : 'scope-before')
        const name = 'ontology_query_objects'
        const args = JSON.stringify({ project_id: 'project-sales', object_type_id: 'object-order' })
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: args }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: args } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      expect(JSON.stringify(options.messages.filter(message => message.role === 'tool'))).toContain(account + (fresh ? '新授权可见订单' : '可见订单'))
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: fresh ? newAnswer : oldAnswer } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }, { prepend: true })
    let changed = false
    try {
      const url = new URL(`/api/ontology-skill/v1/skills/ks_orders/${isEmbed ? 'embed' : isHandoff ? 'login' : 'sign-in'}`, scaffold.baseUrl)
      if (isEmbed) url.searchParams.set('keyId', embedKeys.get(firstEmbedKey)!)
      else url.searchParams.set('projectId', 'project-sales')
      const pageUrl = isEmbed ? ontology.baseUrl + '/skill-host?frame=' + encodeURIComponent(url.href) + '#sk=' + firstEmbedKey : url.href
      const chat = isEmbed ? guest.frameLocator('iframe[title="公开 Skill"]') : guest
      const visitPage = () => isEmbed ? guest.frames().find(frame => frame.url().startsWith(url.href))! : guest
      const readVisit = () => visitPage()
        .evaluate(() => (window as Window & { __ONTOLOGY_SKILL_VISIT__?: { sessionId: string } }).__ONTOLOGY_SKILL_VISIT__?.sessionId)
      const editor = chat.locator('[data-composer-card] [contenteditable="true"]')
      const failures: string[] = []
      guest.on('response', (response) => {
        if (new URL(response.url()).pathname.endsWith('/visit/rpc') && response.status() === 403) failures.push(response.url())
      })
      await guest.goto(isHandoff ? pageUrl + '#token=' + skillLoginToken : pageUrl)
      if (!isEmbed && !isHandoff) {
        const form = guest.getByRole('form', { name: '订单助手' })
        await form.getByLabel('账号').fill('buyer')
        await form.getByLabel('密码').fill(skillPassword)
        await form.getByRole('button', { name: '登录', exact: true }).click()
      }
      await editor.fill(oldQuestion)
      const oldSession = await readVisit()
      if (oldSession === undefined) throw new Error('Skill did not open a Session')
      const previousSettled = scaffold.whenTurnSettled()
      await editor.press('Enter')
      await Promise.all([previousSettled, chat.getByText(oldAnswer, { exact: true }).waitFor()])
      changeAuthorization()
      changed = true
      await editor.fill(newQuestion)
      const settled = scaffold.whenTurnSettled(20_000, brandString<SessionId>(oldSession))
      await editor.press('Enter')
      const [sessionId] = await Promise.all([settled, chat.getByText(newAnswer, { exact: true }).waitFor({ timeout: 12_000 })])
      expect(await readVisit()).toBe(oldSession)
      expect(guest.url()).toBe(pageUrl)
      expect(await chat.getByText(oldAnswer, { exact: true }).count()).toBe(1)
      expect(await chat.getByText(/transport failure.*HTTP 403/).count()).toBe(0)
      const notice = chat.locator('[data-ontology-permission-notice]')
      await notice.getByText(/当前仅可访问授权范围/).waitFor()
      const rowLink = notice.getByRole('link', { name: '申请查看全部行' })
      if (isEmbed) {
        expect(await rowLink.count()).toBe(0)
        await notice.getByText('使用个人账号登录后可提交权限申请。').waitFor()
      } else {
        expect(await rowLink.getAttribute('href')).toBe(scaffold.baseUrl + '/permission-requests?projectId=project-sales&objectId=object-order&kind=rows')
      }
      expect(failures).toEqual([])
      expect(newPrompts).toBe(1)
      expect(sessionId).toBe(await readVisit())
      const session = scaffold.ctx.agents.get(sessionId)?.session
      if (session === undefined) throw new Error('Refreshed Skill session did not stay open')
      if (!isHandoff) {
        if (MODE !== 'replay') await recordFixture(scaffold, sessionId, fixture)
        await assertReplaySession([session], await selectedSessionFixture(fixture),
          MODE === 'record' ? 'refresh' : MODE, scaffold.baseUrl, scaffold.harnessHome)
      }
      // Reopening the Session shows the saved transcript across permission changes.
      await guest.reload()
      const history = chat.locator('[data-chat-flow]')
      await history.getByText(newAnswer, { exact: true }).waitFor()
      expect(await readVisit()).toBe(oldSession)
      await history.locator('[data-chat-flow-kind="user"]').filter({ hasText: oldQuestion }).waitFor()
      await history.getByText(oldAnswer, { exact: true }).waitFor()
      const transcript = await visitPage().evaluate(async (id) => {
        const url = new URL('api/session.markdown', document.baseURI)
        url.searchParams.set('sessionId', id)
        return (await fetch(url)).text()
      }, oldSession)
      expect(transcript).toContain(oldQuestion)
      expect(transcript).toContain(oldAnswer)
      expect(transcript).toContain(newAnswer)
    } finally {
      dispose()
      await guest.close()
      if (changed) changeAuthorization()
    }
  }, 60_000)

  it('saves and previews Skill files while hiding unavailable tools', async () => {
    const guest = await browser.newPage({ locale: ZH_BROWSER_LOCALE, viewport: { width: 1420, height: 920 } })
    const other = await browser.newPage({ locale: ZH_BROWSER_LOCALE })
    onTestFinished(async () => { await Promise.all([guest.close(), other.close()]) })
    onTestFailed(() => saveFailureShot(guest, 'ontology-skill-excel'))
    const recorded = await selectedSessionFixture(SKILL_EXPORT_SESSION, MODE !== 'replay')
    const question = existsSync(recorded) ? fixtureUserPrompts(await readFile(recorded, 'utf8'))[0]! : '导出一条示例客户信息到 Excel'
    const fileName = '客户清单.xlsx'
    const finished = '已保存客户清单。'
    const dispose = scaffold.ctx.on('llm/stream', async function* (options, next) {
      if (!JSON.stringify(options.messages).includes(question)) { yield* next(); return }
      const tools = options.tools?.map(tool => tool.name) ?? []
      expect(tools).toEqual(expect.arrayContaining(['save_skill_excel', 'save_skill_file']))
      for (const unavailable of ['pwsh', 'bash', 'write', 'present', 'plugin_manager']) expect(tools).not.toContain(unavailable)
      const result = options.messages.find(message => message.role === 'tool')
      if (result === undefined) {
        const name = 'save_skill_excel'
        const id = brandString<ToolCallId>('skill-excel-save')
        const args = JSON.stringify({ filename: fileName, headers: ['客户名称', '订单数', '备注'], rows: [['客***司', 3, '=1+1']] })
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: args }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: args } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      expect(result.isError).toBe(false)
      expect(JSON.stringify(result.content)).toContain(`exports/${fileName}`)
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: finished } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }, { prepend: true })
    onTestFinished(() => { dispose() })
    const link = (key: string): string => {
      const url = new URL('/api/ontology-skill/v1/skills/ks_no-knowledge/embed', scaffold.baseUrl)
      url.searchParams.set('keyId', embedKeys.get(key)!)
      url.hash = 'sk=' + key
      return url.href
    }
    await guest.goto(link(secondEmbedKey))
    const input = guest.locator('[data-composer-card] [contenteditable="true"]')
    await input.waitFor()
    const toggle = guest.locator('[data-sidebar-right-expand]')
    const guide = guest.locator('[data-sidebar-right-guide]')
    await expect.poll(async () => await toggle.isVisible() || await guide.isVisible()).toBe(true)
    if (await toggle.isVisible()) await toggle.click()
    const addTab = guest.getByRole('button', { name: '新标签页', exact: true })
    await expect.poll(async () => await guide.isVisible() || await addTab.isVisible()).toBe(true)
    if (!(await guide.isVisible())) await addTab.click()
    await guide.locator('[data-sidebar-right-guide-entry="files"]').waitFor()
    expect(await guide.locator('[data-sidebar-right-guide-entry="terminal"]').count()).toBe(0)
    expect(await guide.getByRole('button', { name: '更多工具', exact: true }).count()).toBe(0)

    // Match the spreadsheet prompt's Session while previous Skill tabs are draining.
    const activeSession = await guest.locator('[data-conversation-session]').last().getAttribute('data-conversation-session')
    if (activeSession === null) throw new Error('Excel Skill has no active Session')
    const settled = scaffold.whenTurnSettled(undefined, brandString<SessionId>(activeSession))
    await input.fill(question)
    await input.press('Enter')
    const sessionId = await settled
    const card = guest.locator('[data-presented-file]').filter({ hasText: fileName })
    await card.waitFor()
    await guest.getByText(finished, { exact: true }).waitFor()
    await card.getByRole('button').click()
    await guest.locator('[data-excel-preview] .luckysheet-sheets-item-name').getByText('Data', { exact: true }).waitFor()
    await guest.locator('[data-excel-preview] canvas').first().waitFor({ state: 'visible' })
    await card.getByRole('button').click({ button: 'right' })
    const [download] = await Promise.all([
      guest.waitForEvent('download'), guest.getByRole('menuitem', { name: '下载', exact: true }).click(),
    ])
    expect(download.suggestedFilename()).toBe(fileName)
    const session = scaffold.ctx.agents.get(sessionId)?.session
    if (session?.header.cwd === undefined) throw new Error('Skill export did not leave a workspace')
    const saved = await readFile(join(session.header.cwd, 'exports', fileName))
    expect(await readFile(await download.path())).toEqual(saved)
    expect((await readdir(session.header.cwd, { recursive: true })).map(path => path.replaceAll('\\', '/')).sort())
      .toEqual(['exports', `exports/${fileName}`])
    const expectedDirectory = join(dirname(SKILL_EXPORT_SESSION), 'workspace.expected', 'exports')
    const workbook = unzipSync(saved)
    const expected = unzipSync(await readFile(join(expectedDirectory, fileName)))
    expect(Object.keys(workbook).sort()).toEqual(Object.keys(expected).sort())
    for (const part of Object.keys(expected)) {
      // ZIP timestamps and the workbook's own creation clock vary by export.
      if (part !== 'docProps/core.xml') expect(workbook[part], part).toEqual(expected[part])
    }
    const sheet = strFromU8(workbook['xl/worksheets/sheet1.xml']!)
    const values = strFromU8(workbook['xl/sharedStrings.xml']!)
    expect(values).toContain('客***司')
    expect(values).toContain('=1+1')
    expect(sheet).not.toContain('<f>')
    expect(sheet).toContain('<v>3</v>')

    // The regular file reader still requires this visit's Session and export path.
    async function deniedRead(page: Page, path: string, method = 'workspaceFiles/readBytes'): Promise<boolean> {
      return page.evaluate(async ({ sessionId, path, method }) => {
        const host = window as Window & { __DSH_TRANSPORT__?: { fetch: typeof fetch } }
        const response = await host.__DSH_TRANSPORT__!.fetch(new URL(`api/${method}`, document.baseURI), {
          method: 'POST', body: JSON.stringify({ type: 'client-request', rpcId: 'skill-file-denial', method,
            payload: { args: { workspaceFileScopeId: sessionId, path, ...(method === 'officeKit/render' ? { priority: 'foreground' } : { options: {} }) } } }),
        })
        return response.status === 200 && (await response.json()).result?.error?.code === 'remote-access/denied'
      }, { sessionId, path, method })
    }
    expect(await deniedRead(guest, '../outside.xlsx')).toBe(true)
    expect(await deniedRead(guest, '../outside.docx', 'officeKit/render')).toBe(true)
    await other.goto(link(firstEmbedKey))
    await other.locator('[data-composer-card] [contenteditable="true"]').waitFor()
    expect(await deniedRead(other, `exports/${fileName}`)).toBe(true)

    if (!existsSync(recorded) && MODE !== 'replay') await recordFixture(scaffold, sessionId, SKILL_EXPORT_SESSION)
    await assertReplaySession([session], await selectedSessionFixture(SKILL_EXPORT_SESSION),
      MODE === 'record' ? 'refresh' : MODE, scaffold.baseUrl, scaffold.harnessHome)
    await guest.reload()
    await card.getByRole('button').click()
    await guest.locator('[data-excel-preview] canvas').first().waitFor({ state: 'visible' })
  }, 75_000)

  it('delivers files of different types in the same published Skill turn', async () => {
    const guest = await browser.newPage({ locale: ZH_BROWSER_LOCALE, viewport: { width: 1420, height: 920 } })
    onTestFinished(() => guest.close())
    onTestFailed(() => saveFailureShot(guest, 'ontology-skill-files'))
    const recorded = await selectedSessionFixture(SKILL_FILES_SESSION, MODE !== 'replay')
    const question = existsSync(recorded) ? fixtureUserPrompts(await readFile(recorded, 'utf8'))[0]! : '把示例客户资料分别保存为 Markdown、Word 和 PowerPoint'
    const markdownName = '客户摘要.md'
    const wordName = '客户报告.docx'
    const slideName = '客户简报.pptx'
    const exports = [
      { filename: markdownName, text: '# 客户摘要\n\n客***司有 3 条订单。\n' },
      { filename: wordName, document: { title: '客户报告', paragraphs: ['客***司有 3 条订单。'] } },
      { filename: slideName, slides: [{ title: '客户简报', bullets: ['客***司有 3 条订单。'] }] },
    ]
    const finished = '已生成三份客户资料。'
    const dispose = scaffold.ctx.on('llm/stream', async function* (options, next) {
      if (!JSON.stringify(options.messages).includes(question)) { yield* next(); return }
      expect(options.tools?.map(tool => tool.name)).toContain('save_skill_file')
      const results = options.messages.filter(message => message.role === 'tool')
      if (results.length === 0) {
        for (const [index, file] of exports.entries()) {
          const id = brandString<ToolCallId>(`skill-file-${index + 1}`)
          const name = 'save_skill_file'
          const args = JSON.stringify(file)
          yield { type: 'block-start', index, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index, id, name, argumentsDelta: args }
          yield { type: 'block-end', index, block: { type: 'tool-call', id, name, arguments: args } }
        }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      expect(results.map(result => result.isError)).toEqual([false, false, false])
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: finished } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }, { prepend: true })
    onTestFinished(() => { dispose() })

    const url = new URL('/api/ontology-skill/v1/skills/ks_files/embed', scaffold.baseUrl)
    url.searchParams.set('keyId', embedKeys.get(firstEmbedKey)!)
    url.hash = 'sk=' + firstEmbedKey
    await guest.goto(url.href)
    const input = guest.locator('[data-composer-card] [contenteditable="true"]')
    const settled = scaffold.whenTurnSettled()
    await input.fill(question)
    await input.press('Enter')
    const sessionId = await settled
    const card = (name: string) => guest.locator('[data-presented-file]').filter({ hasText: name }).getByRole('button')
    await guest.getByText(finished, { exact: true }).waitFor()
    await card(markdownName).click()
    await guest.locator('[data-sidebar-right-panel]').getByText('客***司有 3 条订单。', { exact: true }).waitFor()

    const session = scaffold.ctx.agents.get(sessionId)?.session
    if (session?.header.cwd === undefined) throw new Error('Skill export did not leave a workspace')
    expect((await readdir(join(session.header.cwd, 'exports'))).sort()).toEqual(exports.map(file => file.filename).sort())
    const expectedRoot = join(dirname(SKILL_FILES_SESSION), 'workspace.expected', 'exports')
    expect(await readFile(join(session.header.cwd, 'exports', markdownName))).toEqual(await readFile(join(expectedRoot, markdownName)))
    for (const [filename, part] of [[wordName, 'word/document.xml'], [slideName, 'ppt/slides/slide1.xml']] as const) {
      const saved = await readFile(join(session.header.cwd, 'exports', filename))
      const generated = unzipSync(saved)
      const expected = unzipSync(await readFile(join(expectedRoot, filename)))
      expect(Object.keys(generated).sort()).toEqual(Object.keys(expected).sort())
      expect(generated[part]).toEqual(expected[part])
      await card(filename).click()
      await guest.locator('[data-pdf-preview] [data-pdf-page]').first().waitFor()
      await card(filename).click({ button: 'right' })
      const [download] = await Promise.all([
        guest.waitForEvent('download'), guest.getByRole('menuitem', { name: '下载', exact: true }).click(),
      ])
      expect(download.suggestedFilename()).toBe(filename)
      expect(await readFile(await download.path())).toEqual(saved)
    }
    if (!existsSync(recorded) && MODE !== 'replay') await recordFixture(scaffold, sessionId, SKILL_FILES_SESSION)
    await assertReplaySession([session], await selectedSessionFixture(SKILL_FILES_SESSION),
      MODE === 'record' ? 'refresh' : MODE, scaffold.baseUrl, scaffold.harnessHome)
  }, 90_000)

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
    const knowledgeCalls = () => ontology.requests.filter(request => request.endsWith('/ks_shared/native-search')).length
    const searchesBefore = knowledgeCalls()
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
      const input = JSON.stringify(options.messages)
      const resumed = input.includes('重新打开后接着问')
      if (resumed) expect(input).toContain('培训员答复')
      expect(input).toContain(citationSource.text)
      const tool = resumed || texts.includes('附件校验内容') ? undefined : 'read_skill_attachment'
      if (tool) {
        const id = brandString<ToolCallId>('call-' + String(roles.length))
        const args = JSON.stringify({ name: '条件.txt' })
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
      expect(roles).toHaveLength(2)
      expect(received.at(-1)).toContain('附件校验内容')
      expect(knowledgeCalls() - searchesBefore).toBe(1)
      const evidence = frame.locator('[data-ontology-knowledge-evidence]')
      await evidence.getByText(citationSource.text, { exact: true }).waitFor()
      await frame.locator('[data-turn-tail]').waitFor()
      await frame.getByRole('button', { name: '更多操作', exact: true }).click()
      const [download] = await Promise.all([
        guest.waitForEvent('download', { timeout: 12_000 }),
        frame.getByRole('menuitem', { name: '下载 Session 日志', exact: true }).click(),
      ])
      const files = unzipSync(await readFile(await download.path()))
      expect(download.suggestedFilename()).toBe(`dsh-session-${ownSession}.zip`)
      expect(Object.keys(files)).toEqual(['conversation.md'])
      const transcript = strFromU8(files['conversation.md']!)
      expect(transcript).toContain('根据附件和知识库说明分户图用途')
      expect(transcript).toContain('培训员答复')
      expect(transcript).not.toContain('培训员场景')
      expect(transcript).not.toContain('附件校验内容')
      await frame.getByRole('dialog', { name: 'Session 导出已开始下载' }).getByRole('button', { name: '关闭', exact: true }).last().click()

      const markdown = await framePage.evaluate(async (sessionId) => {
        const url = new URL('api/session.markdown', document.baseURI)
        url.searchParams.set('sessionId', sessionId)
        return (await fetch(url)).text()
      }, ownSession!)
      expect(markdown).toBe(transcript)
      const requestExport = (target: Page, sessionId: string) => skillFrame(target).evaluate(async (id) => {
        const url = new URL('api/session.export', document.baseURI)
        url.searchParams.set('sessionId', id)
        return (await fetch(url)).status
      }, sessionId)
      expect(await requestExport(other, ownSession!)).toBe(403)
      expect(await requestExport(other, secondSession!)).toBe(200)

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
      await evidence.getByText(citationSource.text, { exact: true }).waitFor()
      expect(knowledgeCalls() - searchesBefore).toBe(1)
      expect(await skillFrame(guest).evaluate(guestVisit)).toBe(ownSession)
      await other.locator('iframe').evaluate((element: HTMLIFrameElement, href) => { element.src = href }, keyedLink(firstEmbedKey).href)
      await other.frameLocator('iframe').getByText('培训员答复', { exact: true }).waitFor()
      expect(await skillFrame(other).evaluate(guestVisit)).toBe(ownSession)
      await other.goto('about:blank')
      await editor.fill('重新打开后接着问')
      await editor.press('Enter')
      await frame.getByText('已从原会话继续。', { exact: true }).waitFor()
      await expect.poll(() => evidence.count()).toBe(2)
      expect(knowledgeCalls() - searchesBefore).toBe(2)
      await newConversation.click()
      await frame.locator('[data-conversation-content] [contenteditable="true"]').waitFor()
      await expect.poll(() => frame.locator('[data-turn-tail]').count()).toBe(0)
      ontology.disableSkill()
      expect(await requestExport(guest, ownSession!)).toBe(403)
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

  it('automatically retries the authenticated assistant question under current permissions', async () => {
    const scoped = await browser.newPage({ locale: ZH_BROWSER_LOCALE })
    onTestFinished(() => scoped.close())
    onTestFailed(() => saveFailureShot(scoped, 'web-e2e-ontology-object-permissions'))
    const question = '请查一下安置订单'
    const recorded = await selectedSessionFixture(ASSISTANT_REFRESH_SESSION, MODE !== 'replay')
    const retryQuestion = existsSync(recorded) ? fixtureUserPrompts(await readFile(recorded, 'utf8')).at(-1)! : '请重新查一下刚才那笔'
    const answer = 'A 县可见一条订单，手机号为 ***1234。'
    const refreshedAnswer = '当前可查到 B 县的一条安置订单。'
    const path = '/api/runtime/projects/project-sales/objects/object-order/query'
    let modelCalls = 0
    const stopModel = scaffold.ctx.on('llm/stream', async function* (options, next) {
      const messages = JSON.stringify(options.messages)
      const retrying = messages.includes(retryQuestion)
      if (!retrying && !messages.includes(question)) {
        yield* next()
        return
      }
      if (retrying) {
        expect(messages).toContain(question)
        expect(messages).not.toContain('***1234')
        expect(messages).not.toContain('A 县')
      }
      if (++modelCalls % 2 === 1) {
        const id = brandString<ToolCallId>(retrying ? 'call-refreshed-permission' : 'call-object-permission')
        const name = 'ontology_query_objects'
        const args = JSON.stringify({ project_id: 'project-sales', object_type_id: 'object-order' })
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: args }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: args } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      const result = JSON.stringify(options.messages.filter(message => message.role === 'tool'))
      expect(result).toContain(retrying ? 'B 县' : 'A 县')
      if (!retrying) expect(result).toContain('***1234')
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: retrying ? refreshedAnswer : answer } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }, { prepend: true })
    onTestFinished(() => { stopModel() })
    await scoped.goto(`${ontology.baseUrl}/embed?mode=runtime&member=1&harness=${encodeURIComponent(scaffold.authenticatedUrl)}`)
    const frame = scoped.frameLocator('iframe[title="智能助手"]')
    await expect.poll(() => scoped.evaluate(() => Reflect.get(window, 'handoff'))).toMatchObject({ ok: true, projectId: 'project-sales' })
    await frame.getByRole('button', { name: '添加工作区', exact: true }).click()
    const picker = frame.getByRole('dialog', { name: '选择工作区目录' })
    await picker.getByRole('button', { name: '新建文件夹' }).click()
    await frame.getByLabel('文件夹名称').fill('对象权限验证')
    await frame.getByRole('button', { name: '创建', exact: true }).click()
    await picker.getByRole('button', { name: '打开', exact: true }).click()
    await picker.waitFor({ state: 'hidden' })
    const conversation = frame.locator('[data-conversation-session]').last()
    const editor = conversation.locator('[contenteditable="true"]')
    const initial = scaffold.whenTurnSettled()
    await editor.fill(question)
    await editor.press('Enter')
    await initial
    await frame.locator('[data-chat-flow]').getByText(answer, { exact: true }).waitFor()
    await frame.locator('[data-turn-tail]').waitFor()
    const notice = frame.locator('[data-ontology-permission-notice]')
    expect(await notice.locator('code').allTextContents()).toEqual(['***1234'])
    const fieldLink = notice.getByRole('link', { name: '申请查看字段原值' })
    expect(await fieldLink.getAttribute('href')).toBe(ontology.baseUrl + '/permission-requests?projectId=project-sales&objectId=object-order&kind=field&propertyId=phone')
    expect(ontology.requests).toContain(`POST ${path}`)
    ontology.changeObjectAuthorization()
    const previousId = await conversation.getAttribute('data-conversation-session')
    await editor.fill(retryQuestion)
    const settled = scaffold.whenTurnSettled()
    await editor.press('Enter')
    const [sessionId] = await Promise.all([
      settled, frame.locator('[data-chat-flow]').getByText(refreshedAnswer, { exact: true }).waitFor(),
    ])
    expect(await frame.getByText(/ontology\/authorization-changed|transport failure/).count()).toBe(0)
    expect(await conversation.getAttribute('data-conversation-session')).toBe(previousId)
    expect(sessionId).toBe(previousId)
    await frame.locator('[data-chat-flow]').getByText(answer, { exact: true }).waitFor()
    const workspace = scaffold.ctx.workspaceRegistry.list().find(item => item.title === '对象权限验证')
    expect(workspace?.sessionIds).toEqual([previousId])
    expect(ontology.requests.filter(request => request === `POST ${path}`)).toHaveLength(2)
    expect(modelCalls).toBe(4)
    const session = scaffold.ctx.agents.get(sessionId)?.session
    if (session === undefined) throw new Error('The refreshed assistant Session is not available')
    if (MODE !== 'replay') await recordFixture(scaffold, sessionId, ASSISTANT_REFRESH_SESSION)
    await assertReplaySession([session], await selectedSessionFixture(ASSISTANT_REFRESH_SESSION),
      MODE === 'record' ? 'refresh' : MODE, scaffold.baseUrl, scaffold.harnessHome)
    await notice.last().getByRole('link', { name: '申请查看全部行' }).click()
    await scoped.waitForURL(ontology.baseUrl + '/permission-requests?projectId=project-sales&objectId=object-order&kind=rows')
  }, 60_000)

  it.skipIf(MODE === 'record')('keeps the fixture inventory closed', async () => {
    await assertFixtureInventory(SNAPSHOT_DIR, ['login.expected.md', 'modeling.expected.md', 'skill-sign-in.expected.md'])
    await assertFixtureInventory(dirname(ASSISTANT_REFRESH_SESSION), ['session.v4.jsonl', 'system-prompt.expected.md', 'tool-schemas.expected.json'])
    await assertFixtureInventory(dirname(SKILL_LOGIN_SESSION), [
      'session.v4.jsonl', 'system-prompt.expected.md', 'tool-schemas.expected.json',
    ])
    await assertFixtureInventory(dirname(SKILL_REFRESH_SESSION), [
      'session.v4.jsonl', 'system-prompt.expected.md', 'tool-schemas.expected.json',
    ])
    await assertFixtureInventory(dirname(SKILL_LOGIN_REFRESH_SESSION), [
      'session.v4.jsonl', 'system-prompt.expected.md', 'tool-schemas.expected.json',
    ])
    await assertFixtureInventory(dirname(SKILL_EXPORT_SESSION), [
      'session.v4.jsonl', 'system-prompt.expected.md', 'tool-schemas.expected.json', 'workspace.expected',
    ])
    await assertFixtureInventory(dirname(SKILL_FILES_SESSION), [
      'session.v4.jsonl', 'system-prompt.expected.md', 'tool-schemas.expected.json', 'workspace.expected',
    ])
    await assertFixtureInventory(dirname(SKILL_KNOWLEDGE_SESSION), ['session.v4.jsonl', 'system-prompt.expected.md', 'tool-schemas.expected.json'])
  })
})
