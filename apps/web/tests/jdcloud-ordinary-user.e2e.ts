// Keyless assembled-browser coverage for the optional JDCloud login bundle:
// an ordinary tenant uses the Host model default and receives no administrator controls.
import type {} from '@deepseek-ai/dsh-agent-default-model'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import { once } from 'node:events'
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { zipSync } from 'fflate'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import type {} from '@deepseek-ai/dsh-client-modules'
import type {} from '@deepseek-ai/dsh-permission-presets'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import {
  assertFixtureInventory, captureStableAria, compareOrRefreshGolden,
  launchWebScaffold, watchConsole, webSnapshotMode, type WebScaffold,
} from './scaffold.ts'
import {
  connectFreshWorkspaceZh,
  saveFailureShot,
  writeComposerDraft,
  ZH_BROWSER_LOCALE,
} from './support.ts'

const SNAPSHOT_DIR = fileURLToPath(new URL('./expected/jdcloud-ordinary-user', import.meta.url))
const ORDINARY_USER_EXPECTED = join(SNAPSHOT_DIR, 'controls.expected.md')
const SESSION_CONTROLS_EXPECTED = join(SNAPSHOT_DIR, 'session-controls.expected.md')
const LOWCODE_ACTIONS_EXPECTED = join(SNAPSHOT_DIR, 'lowcode-actions.expected.md')
const SKILL_MANAGER_EXPECTED = join(SNAPSHOT_DIR, 'skill-manager.expected.md')
const JDCLOUD_PERMISSION_OVERLAY = fileURLToPath(
  new URL('./jdcloud-ordinary-user-permission.overlay.yml', import.meta.url),
)
const JDCLOUD_BUNDLE_MANIFEST = fileURLToPath(
  new URL('../../../packages/bundle/jdcloud-login/package.json', import.meta.url),
)
const JDCLOUD_BUNDLE_PATCH = fileURLToPath(
  new URL('../../../packages/bundle/jdcloud-login/cordis.patch.yml', import.meta.url),
)
const MODE = webSnapshotMode()

interface JdcloudServer {
  readonly server: Server
  readonly baseUrl: string
  setAdministrator(value: boolean): void
  readonly requests: string[]
}

/** Start the deterministic JDCloud endpoints used by the login controller. */
async function startJdcloudServer(): Promise<JdcloudServer> {
  let administrator = false
  const requests: string[] = []
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://jdcloud.test')
    if (request.method === 'GET' && url.pathname.startsWith('/api/file/previewImage/')) {
      response.writeHead(200, { 'content-type': 'image/svg+xml' })
      response.end('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><circle cx="10" cy="10" r="8" fill="#3975f6"/></svg>')
      return
    }
    requests.push(`${request.method ?? 'GET'} ${url.pathname}`)
    const reply = (data: unknown): void => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ code: 200, msg: 'ok', data }))
    }
    if (request.method === 'POST' && url.pathname === '/api/oauth/login') {
      reply({ token: 'ordinary-token' })
      return
    }
    if (request.method === 'GET' && url.pathname === '/api/system/corp/getCorpList') {
      reply({
        corpId: 'corp-ordinary',
        corpList: [{ corpId: 'corp-ordinary', corpName: '普通租户' }],
        joinCorpList: [],
      })
      return
    }
    if (request.method === 'GET' && url.pathname === '/api/oauth/currentUser') {
      reply({
        userInfo: { id: 'ordinary-user-id', userName: 'ordinary-user', corpId: 'corp-ordinary' },
        userPermission: { systemAdministrator: administrator },
        menuList: [
          { id: 'folder-hr', parentId: '-1', fullName: '人事管理', type: 1 },
          {
            id: 'leave', parentId: 'folder-hr', fullName: '请假申请', type: 4,
            icon: 'iconfont   icon-wo',
            agentPermissions: ['addData'],
          },
          {
            id: 'expense', parentId: 'folder-hr', fullName: '报账单', type: 3,
            icon: '/api/file/previewImage/corp-ordinary/expense',
            agentPermissions: ['editData'],
          },
          {
            id: 'onboarding', parentId: 'folder-hr', fullName: '入职申请', type: 4,
            agentPermissions: ['addData'],
          },
          {
            id: 'expense-copy', parentId: 'folder-hr', fullName: '报账单_复制', type: 3,
            agentPermissions: ['addData'],
          },
          { id: 'attendance', parentId: 'folder-hr', fullName: '打卡记录', type: 3 },
          {
            id: 'board', parentId: '-1', fullName: '数据看板', type: 6,
            agentPermissions: ['deleteData'],
          },
        ],
      })
      return
    }
    response.writeHead(404)
    response.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('JDCloud fixture server has no TCP address')
  return { setAdministrator(value) { administrator = value }, server, baseUrl: `http://127.0.0.1:${address.port}`, requests }
}

describe('web e2e: JDCloud ordinary-user controls', () => {
  let jdcloud: JdcloudServer
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  beforeAll(async () => {
    jdcloud = await startJdcloudServer()
    scaffold = await launchWebScaffold({
      extraOverlayPath: [JDCLOUD_BUNDLE_PATCH, JDCLOUD_PERMISSION_OVERLAY],
      extraInstallAnchors: [JDCLOUD_BUNDLE_MANIFEST],
    })
    expect(scaffold.ctx.clientModules.graph().entries.map(entry => entry.id)).toContain(
      '@deepseek-ai/dsh-client-ui-jdcloud-lowcode-actions',
    )
    browser = await chromium.launch()
    page = await browser.newPage({ viewport: { width: 1680, height: 1000 }, locale: ZH_BROWSER_LOCALE })
    tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.getByRole('heading', { name: '欢迎登录' }).waitFor({ timeout: 30_000 })
    await page.getByLabel('服务地址').fill(jdcloud.baseUrl)
    await page.getByLabel('账号').fill('ordinary-user')
    await page.getByLabel('密码').fill('secret')
    await page.getByRole('button', { name: '登录' }).click()
    await page.getByRole('textbox', { name: '选择工作区' }).waitFor({ timeout: 30_000 })
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
    if (jdcloud !== undefined) {
      await new Promise<void>((resolve, reject) => {
        jdcloud.server.close((error) => {
          if (error === undefined) resolve()
          else reject(error)
        })
      })
    }
  })

  it('keeps the tenant menu opaque in light and dark themes', async () => {
    const backgrounds: string[] = []
    try {
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme })
        await page.getByTestId('jdcloud-sidebar-account-trigger').click()
        const menu = page.getByRole('menu')
        await menu.waitFor()
        // The shared menu paints its material separately from the tenant rows.
        const material = menu.locator(':scope > [aria-hidden="true"]')
        await expect.poll(() => material.evaluate(element => getComputedStyle(element).backgroundColor))
          .toMatch(/^rgb\(/)
        backgrounds.push(await material.evaluate(element => getComputedStyle(element).backgroundColor))
        await menu.getByRole('menuitem', { name: '退出登录' }).waitFor()
        await page.keyboard.press('Escape')
        await menu.waitFor({ state: 'hidden' })
      }
      expect(backgrounds[0]).not.toBe(backgrounds[1])
    } finally {
      await page.keyboard.press('Escape')
      await page.emulateMedia({ colorScheme: null })
    }
  })

  it('hides administrator controls and offers single-select writable low-code functions', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-jdcloud-ordinary-user'))
    await page.getByRole('button', {
      name: '当前账号 ordinary-user，租户 普通租户', exact: true,
    }).waitFor({ timeout: 10_000 })
    expect(await page.getByRole('button', { name: '设置', exact: true }).count()).toBe(0)
    expect(await page.getByRole('button', { name: /标准模式/ }).count()).toBe(0)

    const snapshot = await captureStableAria(page, 'body', scaffold.workspaceCwd)
    await compareOrRefreshGolden(ORDINARY_USER_EXPECTED, snapshot, MODE)

    const serverDefault = scaffold.ctx.agentDefaultModel.currentSelection()
    // Opening the picker lazily creates the authenticated account's private root.
    await page.getByRole('button', { name: '添加工作区', exact: true }).click()
    await page.getByRole('dialog', { name: '选择工作区目录' }).waitFor()
    await page.keyboard.press('Escape')
    const accountDirectories = await readdir(join(scaffold.workspaceCwd, '.jdcloud-users'), { withFileTypes: true })
    const accountDirectory = accountDirectories.find(entry => entry.isDirectory() && entry.name !== '.dsh')
    if (accountDirectory === undefined) throw new Error('JDCloud account workspace directory was not created')
    await connectFreshWorkspaceZh(page, join(scaffold.workspaceCwd, '.jdcloud-users', accountDirectory.name))
    expect(await page.getByRole('button', { name: /^选择模型/ }).count()).toBe(0)
    expect(await page.locator('button[aria-label^="访问模式"]').count()).toBe(0)
    const sessionControls = await captureStableAria(page, '[data-composer-card]', scaffold.workspaceCwd)
    await compareOrRefreshGolden(SESSION_CONTROLS_EXPECTED, sessionControls, MODE)
    expect(tripwire.pageErrors).toEqual([])
    await expect.poll(() => jdcloud.requests.slice(), { timeout: 10_000 }).toEqual([
      'POST /api/oauth/login',
      'GET /api/system/corp/getCorpList',
      'GET /api/oauth/currentUser',
      'GET /api/oauth/currentUser',
      'GET /api/oauth/currentUser',
    ])

    const panel = page.getByRole('region', { name: '可用的低代码功能' })
    await panel.waitFor({ timeout: 10_000 })
    const actionsSnapshot = await captureStableAria(
      page,
      '[data-jdcloud-lowcode-actions]',
      scaffold.workspaceCwd,
    )
    await compareOrRefreshGolden(LOWCODE_ACTIONS_EXPECTED, actionsSnapshot, MODE)
    const actions = panel.getByRole('button')
    expect(await actions.count()).toBe(4)
    expect(await panel.getByRole('button', { name: /打卡记录/ }).count()).toBe(0)
    expect(await panel.getByRole('button', { name: /数据看板/ }).count()).toBe(0)
    const [panelBox, composerBox] = await Promise.all([
      panel.boundingBox(),
      page.locator('[data-composer-card]').first().boundingBox(),
    ])
    expect(panelBox).not.toBeNull()
    expect(composerBox).not.toBeNull()
    expect(Math.abs((panelBox?.width ?? 0) - (composerBox?.width ?? 0))).toBeLessThanOrEqual(1)
    const actionBoxes = await actions.evaluateAll(buttons => buttons.map((button) => {
      const box = button.getBoundingClientRect()
      return { x: box.x, width: box.width, height: box.height }
    }))
    expect(actionBoxes.every(box => Math.abs(box.width - actionBoxes[0]!.width) <= 1)).toBe(true)
    expect(Math.abs(actionBoxes[3]!.x - actionBoxes[0]!.x)).toBeLessThanOrEqual(1)
    expect(actionBoxes[0]!.width).toBeGreaterThanOrEqual(250)
    expect(actionBoxes[0]!.height).toBeGreaterThanOrEqual(96)

    const iconfont = panel.locator('.iconfont.icon-wo')
    await iconfont.waitFor()
    expect(await iconfont.evaluate(element => getComputedStyle(element).fontFamily))
      .toContain('jdcloud-lowcode-iconfont')
    expect(await iconfont.evaluate(element => getComputedStyle(element, '::before').content)).not.toBe('none')
    await expect.poll(() => page.evaluate(() => document.fonts.check('20px jdcloud-lowcode-iconfont'))).toBe(true)
    const customIcon = panel.locator(`img[src="${jdcloud.baseUrl}/api/file/previewImage/corp-ordinary/expense"]`)
    await expect.poll(() => customIcon.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)

    await panel.getByRole('button', { name: /请假申请/ }).click()
    expect(await page.getByRole('region', { name: '可用的低代码功能' }).count()).toBe(0)
    const input = page.locator('[data-composer-input]').first()
    const chip = input.locator('[data-composer-chip="jdcloud-lowcode-function"]')
    await expect.poll(() => chip.count()).toBe(1)
    await expect.poll(() => chip.textContent()).toBe('@请假申请')

    await writeComposerDraft(page, input, '')
    await expect.poll(() => chip.count()).toBe(0)
    await page.getByRole('region', { name: '可用的低代码功能' }).waitFor()
    await writeComposerDraft(page, input, '@请假')
    const suggestions = page.getByRole('listbox', { name: '触发候选建议' })
    await suggestions.getByRole('option', { name: /请假申请/ }).click()
    await expect.poll(() => chip.count()).toBe(1)
    await expect.poll(() => chip.textContent()).toBe('@请假申请')

    const agent = scaffold.ctx.agents.list()[0]
    if (agent === undefined) throw new Error('connected JDCloud workspace did not create an Agent')
    expect(scaffold.ctx.sessionProjections.snapshot(agent.session).values.permissions)
      .toMatchObject({ currentValue: 'danger-full-access' })
    const events = agent.session.snapshotEvents()
    expect(events.some(event => event.type === 'permission/preset' && event.data.preset === 'danger-full-access')).toBe(true)
    expect(events.some(event => event.type === 'permission/preset' && event.data.preset === 'workspace-write')).toBe(false)
    expect(events.some(event => event.type === 'command/run' && event.data.name === 'permission')).toBe(false)
    expect(agent.session.snapshotEvents().some(event => event.type === 'model/selection')).toBe(false)
    expect(
      scaffold.ctx.sessionProjections.snapshot(agent.session).values.modelSelection?.next
        ?? scaffold.ctx.agentDefaultModel.currentSelection(),
    ).toEqual(serverDefault)
    const selection = await page.evaluate(async (args) => {
      const response = await fetch('api/session/selectModel', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId: 'jdcloud-model-denied', method: 'session/selectModel', payload: { args: { request: args } } }),
      })
      return response.json() as Promise<unknown>
    }, {
      sessionId: agent.id,
      provider: serverDefault.provider,
      model: serverDefault.model,
    })
    expect(selection).toMatchObject({ result: { ok: false, error: { code: 'jdcloud/administrator-required' } } })
    expect(tripwire.pageErrors).toEqual([])
    expect(jdcloud.requests).toEqual([
      'POST /api/oauth/login',
      'GET /api/system/corp/getCorpList',
      'GET /api/oauth/currentUser',
      'GET /api/oauth/currentUser',
      'GET /api/oauth/currentUser',
    ])
  }, 60_000)

  it('keeps Chat and Trajectory reachable without the customization menu for ordinary accounts', async () => {
    const agent = scaffold.ctx.agents.list()[0]
    if (agent === undefined) throw new Error('connected JDCloud workspace did not create an Agent')
    agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: '检查会话视图' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    await page.getByRole('tab', { name: '轨迹', exact: true }).waitFor()
    expect(await page.getByRole('button', { name: '更多会话视图', exact: true }).count()).toBe(0)
    const tabs = '[data-conversation-tabs]'
    await compareOrRefreshGolden(join(SNAPSHOT_DIR, 'view-actions.expected.md'),
      await captureStableAria(page, tabs, scaffold.workspaceCwd), MODE)
    await page.screenshot({ path: '.artifacts/jdcloud-ordinary-view-actions.png' })
    await page.setViewportSize({ width: 430, height: 900 })
    await page.getByRole('tab', { name: '轨迹', exact: true }).click()
    await page.getByRole('tab', { name: '对话', exact: true }).click()
    expect(await page.getByRole('button', { name: '更多会话视图', exact: true }).count()).toBe(0)
    await page.setViewportSize({ width: 1680, height: 1000 })
  })

  it('serves a decodable JDCloud tab icon in light and dark themes', async () => {
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme })
      const icon = await page.evaluate(async () => {
        const link = [...document.querySelectorAll<HTMLLinkElement>('link[rel="icon"]')]
          .find(candidate => matchMedia(candidate.media).matches)
        if (link === undefined) throw new Error('active favicon is missing')
        const source = await (await fetch(link.href)).text()
        const image = new Image()
        image.src = link.href
        await image.decode()
        return { source, width: image.naturalWidth }
      })
      expect(icon.source).toContain('data-jdcloud-brand-mark="true"')
      expect(icon.width).toBeGreaterThan(0)
    }
    await page.emulateMedia({ colorScheme: null })
  })

  it('keeps Settings as a single bottom button for administrators', async () => {
    jdcloud.setAdministrator(true)
    const adminPage = await browser.newPage({ viewport: { width: 1440, height: 900 }, locale: ZH_BROWSER_LOCALE })
    try {
      await adminPage.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
      await adminPage.getByLabel('服务地址').fill(jdcloud.baseUrl)
      await adminPage.getByLabel('账号').fill('administrator')
      await adminPage.getByLabel('密码').fill('secret')
      await adminPage.getByRole('button', { name: '登录', exact: true }).click()
      const settings = adminPage.getByRole('button', { name: '设置', exact: true })
      await settings.waitFor({ timeout: 30_000 })
      expect(await settings.count()).toBe(1)
      const position = await settings.boundingBox()
      expect(position?.y).toBeGreaterThan(800)
      expect(await adminPage.getByRole('button', { name: /账户与设置/ }).count()).toBe(0)
      await adminPage.getByRole('button', { name: '添加工作区', exact: true }).click()
      await adminPage.getByRole('dialog', { name: '选择工作区目录' }).waitFor()
      await adminPage.keyboard.press('Escape')
      const directories = await readdir(join(scaffold.workspaceCwd, '.jdcloud-users'), { withFileTypes: true })
      const directory = directories.find(entry => entry.isDirectory() && entry.name !== '.dsh')
      if (directory === undefined) throw new Error('administrator workspace root is missing')
      const root = join(scaffold.workspaceCwd, '.jdcloud-users', directory.name)
      await connectFreshWorkspaceZh(adminPage, root, 'administrator-workspace')
      const agent = scaffold.ctx.agents.list().find(candidate => candidate.session.header.cwd === join(root, 'administrator-workspace'))
      if (agent === undefined) throw new Error('administrator Session was not created')
      agent.session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: '检查管理员会话菜单' }], source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      const more = adminPage.getByRole('button', { name: '更多会话视图', exact: true })
      await more.waitFor()
      await more.click()
      await adminPage.getByRole('menuitem', { name: '创建你的插件', exact: true }).waitFor()
      await adminPage.screenshot({ path: '.artifacts/jdcloud-administrator-view-actions.png' })
      await adminPage.keyboard.press('Escape')
      await adminPage.getByRole('menu').waitFor({ state: 'hidden' })
      await settings.click()
      await adminPage.getByRole('dialog').waitFor()
      await adminPage.screenshot({ path: '.artifacts/jdcloud-settings-button.png' })
      await adminPage.keyboard.press('Escape')
      await adminPage.getByRole('dialog').waitFor({ state: 'hidden' })
    } finally {
      await adminPage.close()
      jdcloud.setAdministrator(false)
    }
  }, 60_000)

  it('manages the account Skills before selecting a Session and replaces existing packages in one upload', async () => {
    jdcloud.setAdministrator(true)
    const adminPage = await browser.newPage({ viewport: { width: 1280, height: 620 }, locale: ZH_BROWSER_LOCALE })
    try {
      await adminPage.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
      await adminPage.getByLabel('服务地址').fill(jdcloud.baseUrl)
      await adminPage.getByLabel('账号').fill('administrator')
      await adminPage.getByLabel('密码').fill('secret')
      await adminPage.getByRole('button', { name: '登录', exact: true }).click()
      await adminPage.getByRole('textbox', { name: '选择工作区' }).waitFor()
      const initialSessions = scaffold.ctx.agents.list().length
      const skillName = 'replacement-demo'
      const sharedDir = join(scaffold.workspaceCwd, '.jdcloud-users', '.dsh', 'skills')
      const describeSkill = (name: string, description: string) => `---\nname: ${name}\ndescription: ${description}\n---\n`
      for (const name of [skillName, ...Array.from({ length: 10 }, (_, index) => `seed-${index}`)]) {
        const directory = join(sharedDir, name)
        await mkdir(directory, { recursive: true })
        await writeFile(join(directory, 'SKILL.md'), describeSkill(name, '旧版测试技能说明'))
      }
      await writeFile(join(sharedDir, skillName, 'old.txt'), '旧文件')
      await adminPage.getByRole('button', { name: '设置', exact: true }).click()
      const settings = adminPage.getByRole('dialog', { name: '设置', exact: true })
      await settings.getByRole('button', { name: '技能', exact: true }).click()
      await settings.getByRole('button', { name: '管理技能', exact: true }).click()
      const manager = adminPage.getByRole('dialog', { name: '技能管理', exact: true })
      await manager.getByRole('tab', { name: '内置技能', exact: true }).click()
      const installed = manager.getByRole('region', { name: '已安装技能', exact: true }).locator('[tabindex="0"]')
      const last = installed.getByRole('button', { name: '删除 seed-9', exact: true })
      for (const viewport of [{ width: 1280, height: 620 }, { width: 390, height: 660 }]) {
        await adminPage.setViewportSize(viewport)
        expect(await installed.evaluate(list => list.scrollHeight > list.clientHeight)).toBe(true)
        await last.scrollIntoViewIfNeeded()
        expect(await installed.evaluate(list => list.scrollTop)).toBeGreaterThan(0)
        for (const name of ['选择 ZIP 包', '导入技能']) {
          const button = await manager.getByRole('button', { name, exact: true }).boundingBox()
          expect(button).not.toBeNull()
          expect(button!.y + button!.height).toBeLessThan(viewport.height)
        }
      }

      const archive = (name: string, description: string) => ({
        name: `${name}.zip`, mimeType: 'application/zip',
        buffer: Buffer.from(zipSync({ [`${name}/SKILL.md`]: Buffer.from(describeSkill(name, description)) })),
      })
      const dropRoot = join(scaffold.workspaceCwd, 'dropped-skills')
      const dropped: string[] = []
      for (const name of ['dropped-one', 'dropped-two']) {
        const folder = join(dropRoot, name)
        await mkdir(folder, { recursive: true })
        await writeFile(join(folder, 'SKILL.md'), describeSkill(name, '拖入的技能文件夹'))
        dropped.push(folder)
      }
      const droppedZip = archive('dropped-archive', '拖入的 ZIP 包')
      const droppedArchive = join(dropRoot, droppedZip.name)
      await writeFile(droppedArchive, droppedZip.buffer)
      const dropPrompt = manager.getByText('拖入多个技能文件夹或 ZIP 包', { exact: true })
      await dropPrompt.scrollIntoViewIfNeeded()
      const point = await dropPrompt.evaluate((element) => {
        const box = element.getBoundingClientRect()
        const x = Math.round(box.left + box.width / 2)
        const y = Math.round(box.top + box.height / 2)
        return { x, y, hit: element.contains(document.elementFromPoint(x, y)) }
      })
      expect(point.hit).toBe(true)
      const dragSession = await adminPage.context().newCDPSession(adminPage)
      const data = { items: [], files: [...dropped, droppedArchive], dragOperationsMask: 1 }
      for (const type of ['dragEnter', 'dragOver', 'drop'] as const) {
        await dragSession.send('Input.dispatchDragEvent', { type, x: point.x, y: point.y, data })
      }
      await expect.poll(() => manager.innerText(), { timeout: 10_000 }).toContain('已选 3 个技能包')

      const batch = join(scaffold.workspaceCwd, 'incoming-skills')
      for (const name of ['folder-one', 'folder-two', 'skip-this-folder']) {
        const folder = join(batch, name)
        await mkdir(folder, { recursive: true })
        await writeFile(join(folder, 'SKILL.md'), describeSkill(name, '从上级文件夹发现的技能'))
      }
      const discoveredZip = archive('collected-archive', '和文件夹放在一起的 ZIP 包')
      await writeFile(join(batch, discoveredZip.name), discoveredZip.buffer)
      const [folderChooser] = await Promise.all([
        adminPage.waitForEvent('filechooser'),
        manager.getByRole('button', { name: '选择文件夹', exact: true }).click(),
      ])
      await folderChooser.setFiles(batch)
      await manager.getByRole('checkbox', { name: 'skip-this-folder', exact: true }).uncheck()
      await manager.getByText('已选 6 个技能包', { exact: true }).waitFor()

      const [zipChooser] = await Promise.all([
        adminPage.waitForEvent('filechooser'),
        manager.getByRole('button', { name: '选择 ZIP 包', exact: true }).click(),
      ])
      expect(zipChooser.isMultiple()).toBe(true)
      await zipChooser.setFiles([
        archive(skillName, '新版测试技能说明'),
        archive('second-skill', '批量安装的另一个技能'),
      ])
      await manager.getByText('已选 8 个技能包', { exact: true }).waitFor()
      await adminPage.screenshot({ path: '.artifacts/jdcloud-skill-manager.png' })
      const snapshot = await captureStableAria(adminPage, '[role="dialog"][aria-label="技能管理"]', scaffold.workspaceCwd)
      await compareOrRefreshGolden(SKILL_MANAGER_EXPECTED, snapshot, MODE)
      await manager.getByRole('button', { name: '导入技能', exact: true }).click()
      await manager.waitFor({ state: 'hidden' })
      expect(await readFile(join(sharedDir, skillName, 'SKILL.md'), 'utf8')).toContain('新版测试技能说明')
      expect(await readdir(join(sharedDir, skillName))).toEqual(['SKILL.md'])
      expect(await readFile(join(sharedDir, 'second-skill', 'SKILL.md'), 'utf8')).toContain('批量安装的另一个技能')
      for (const name of ['folder-one', 'folder-two', 'collected-archive', 'dropped-one', 'dropped-two', 'dropped-archive']) {
        expect(await readFile(join(sharedDir, name, 'SKILL.md'), 'utf8')).toContain(`name: ${name}`)
      }
      await expect(stat(join(sharedDir, 'skip-this-folder'))).rejects.toMatchObject({ code: 'ENOENT' })
      expect(scaffold.ctx.agents.list()).toHaveLength(initialSessions)
    } finally {
      await adminPage.close()
      jdcloud.setAdministrator(false)
    }
  }, 60_000)

  it.skipIf(MODE === 'record')('keeps the fixture inventory closed', async () => {
    await assertFixtureInventory(SNAPSHOT_DIR, [
      'controls.expected.md',
      'lowcode-actions.expected.md',
      'session-controls.expected.md',
      'skill-manager.expected.md',
      'view-actions.expected.md',
    ])
  })
})
