import { AsyncLocalStorage } from 'node:async_hooks'
/** 图片和视频生成在 Harness 的已认证 Host 中执行，模型与浏览器只接收平台引用。 */
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createImageService, parseProjectImage } from './images.mjs'
import { createSeedanceService, parseProjectVideo } from './seedance.mjs'
import { generatedImagePending, imageGenerationSource, imageReferenceCount, mediaReceiptIdentity } from './image-generation.mjs'
import { createWhiteBackgroundService } from './white-background.mjs'
import { createProviderAccountPool } from './provider-accounts.mjs'
import { DEFAULT_IMAGE_MODEL, SEEDREAM_MODELS } from './seedream.mjs'
import { calculateShadowCharge } from './billing-price.mjs'
import { SEEDANCE_MODEL, SEEDANCE_MODELS } from './seedance-request.mjs'
import { assertSpacePoints } from './project-points.mjs'
import { createOriginalImageReader } from './original-images.mjs'
import { createRemakeClipEditor, readRemakeVideoBytes } from './remake-clips.mjs'

const projectVideoRoutes = new Map([['video/general', 'submit'], ['video/general/refresh', 'refresh'], ['video/general/list', 'list']])
const MATERIAL = '6ad81c871f280486bb45ac43'
const RELATION = '6ad81c871f280486bb45ac45'
function materialPlacement(kind, input) {
  if (input.imageScope === 'project') return { category: '参考图片', purpose: '参考图' }
  if (kind === 'image') return { category: '镜头图片', purpose: '分镜图' }
  if (input.planId === undefined && input.videoScope !== 'project') return { category: '后期成片', purpose: '成片' }
  return { category: '镜头视频', purpose: '镜头视频' }
}

const recordId = value => typeof value === 'string' && /^[a-f0-9]{24}$/iu.test(value)

/** 已成功的文件、素材与引用 ID 逐步落盘，失败后继续原步骤，不重新付费生成。 */
export function createHarnessMediaRuntime(config, auth, keys, inspectImage, fetcher = fetch, billing) {
  const active = new Map()
  const owners = new AsyncLocalStorage()
  let closing = false
  const platform = config.platformURL.replace(/\/$/u, '')
  const defaultImageModel = config.imageModel || DEFAULT_IMAGE_MODEL
  const accounts = createProviderAccountPool(config, auth, keys, fetcher)
  const originalImage = createOriginalImageReader(config)
  const imageJobs = new Map()
  const jobKey = input => JSON.stringify(mediaReceiptIdentity(config.tenantId, input))
  /** Background generation remains owned until its receipt is durable, including during plugin disposal. */
  const imageBackground = {
    authorize: input => authorizeWrites(input, input.planId !== undefined),
    start(input, operation) {
      const key = jobKey(input)
      const job = Promise.resolve().then(operation)
        .catch(error => { console.warn('即梦后台任务保存失败（%s），请查询原请求并核对供应商记录。', error.code || error.name) })
        .finally(() => imageJobs.delete(key))
      imageJobs.set(key, job)
      return job
    },
    has: input => imageJobs.has(jobKey(input)),
    wait: input => imageJobs.get(jobKey(input)),
  }
  const whiteBackground = createWhiteBackgroundService(config, auth, keys, billing, fetcher, accounts)
  async function transport(url, init = {}) {
    if (await auth.currentScopeKey() !== owners.getStore())
      throw new Error('媒体执行期间账号已变化，已停止后续请求和写入；已生成结果可用原编号恢复。')
    if (!url.startsWith(`${platform}/api/`))
      return fetcher(url, init)
    const path = url.slice(platform.length)
    const signal = init.signal ?? AbortSignal.timeout(180_000)
    const file = /^\/api\/file\/dowloadFile\/([^/]+)\/([a-f0-9]{24})$/iu.exec(path)
    if (file) {
      if (file[1] !== config.tenantId)
        throw new Error('文件不属于当前租户。')
      return auth.downloadFileAuthenticated(file[2], signal)
    }
    const upload = init.body instanceof FormData ? init.body.get('file') : null
    const data = await auth.requestAuthenticated({
      path,
      method: init.method || 'GET',
      ...(upload
        ? { multipartFile: { name: upload.name, mediaType: upload.type, data: new Uint8Array(await upload.arrayBuffer()) } }
        : init.body === undefined ? {} : { body: JSON.parse(init.body) }),
    }, signal)
    return Response.json({ code: 200, data })
  }
  async function platformCall(path, data) {
    return (await (await transport(`${platform}${path}`, { method: 'POST', body: JSON.stringify(data) })).json()).data
  }
  const detail = (menuId, _id) => platformCall('/api/visualdev/form/info', { menuId, _id })
  async function create(menuId, data) {
    const id = await platformCall('/api/visualdev/form/create', { menuId, data: JSON.stringify(data) })
    if (!recordId(id))
      throw new Error('平台创建接口未返回有效记录 ID。')
    return id
  }
  async function authorizeWrites(input, planRequired = true) {
    // 空间角色由生成服务核对，表写权限由 Host 菜单快照和平台接口共同检查。
    const status = await auth.status()
    if (!status.authenticated || status.corpId !== config.tenantId || status.baseUrl.replace(/\/$/u, '') !== platform)
      throw new Error('当前登录服务或租户与媒体插件配置不一致。')
    const menus = await auth.writableMenus(AbortSignal.timeout(30_000))
    for (const menuId of [MATERIAL, RELATION]) {
      if (!menus.menus.some(menu => menu.menuId === menuId && menu.agentPermissions.includes('addData')))
        throw new Error('当前账号没有创建项目素材或引用的权限。')
    }
    if (![input.projectId, input.spaceId].every(recordId) || (planRequired && !recordId(input.planId)))
      throw new Error('项目、方案或空间 ID 无效。')
  }
  async function persist(path, data) {
    await writeFile(`${path}.tmp`, JSON.stringify(data), { mode: 0o600 })
    await rename(`${path}.tmp`, path)
  }
  async function uploadFile(bytes, mime, name) {
    const body = new FormData()
    body.set('file', new Blob([bytes], { type: mime }), name)
    const uploaded = await (await transport(`${platform}/api/file/uploader`, { method: 'POST', body })).json()
    const url = new URL(uploaded.data?.url, platform)
    const match = /^\/api\/file\/(?:previewImage|dowloadFile)\/([a-f0-9]{24})\/([a-f0-9]{24})$/iu.exec(url.pathname)
    if (url.origin !== new URL(platform).origin || !match || match[1] !== config.tenantId)
      throw new Error('上传结果不是当前平台的有效文件引用。')
    return match[2]
  }
  const clips = createRemakeClipEditor(config, transport)
  const uploadPath = (input, kind) => join(config.stateDirectory, 'uploads', `${createHash('sha256').update(JSON.stringify([...mediaReceiptIdentity(config.tenantId, input), input.videoScope === 'project' ? 'project-video' : kind])).digest('hex')}.json`)
  async function saveResult(input, kind, source, getBytes) {
    const directory = join(config.stateDirectory, 'uploads')
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const path = uploadPath(input, kind)
    let progress = {}
    try {
      progress = JSON.parse(await readFile(path, 'utf8'))
    }
    catch (error) {
      if (error.code !== 'ENOENT')
        throw error
    }
    if (progress.result) {
      const relation = await detail(RELATION, progress.relationId)
      const material = await detail(MATERIAL, progress.materialId)
      if (relation?.projectId !== input.projectId || relation.spaceId !== input.spaceId
        || relation.materialId !== progress.materialId || material?.spaceId !== input.spaceId) {
        throw new Error('已保存的生成素材引用已失效，请核对后处理。')
      }
      return kind === 'image'
        ? { ...progress.result, generation: imageGenerationSource(material.sourceDescription), needsConfirmation: generatedImagePending(material.sourceKind, material.sourceDescription) }
        : progress.result
    }
    if (!progress.fileId) {
      const { bytes, mime, dimensions } = await getBytes()
      const name = `${kind === 'image' ? 'AI' : 'Seedance'}-${input.requestId}.${kind === 'image' ? mime === 'image/jpeg' ? 'jpg' : mime === 'image/webp' ? 'webp' : 'png' : 'mp4'}`
      const fileId = await uploadFile(bytes, mime, name)
      Object.assign(progress, { fileId, name, mime, bytes: bytes.length, ...dimensions })
      await persist(path, progress)
    }
    const { category, purpose } = materialPlacement(kind, input)
    const data = { name: progress.name, spaceId: input.spaceId, library: 'project', category, sourceKind: 'generated', authorization: '自有', fileId: progress.fileId, originalName: progress.name, mime: progress.mime, sizeBytes: progress.bytes, width: progress.width, height: progress.height, durationSeconds: kind === 'image' ? 0 : source.duration, revision: 1, sourceDescription: JSON.stringify(kind === 'image' ? { generatedImage: source } : { generatedVideo: source }) }
    if (!progress.materialId) {
      progress.materialId = await create(MATERIAL, data)
      await persist(path, progress)
    }
    if (!progress.relationId) {
      progress.relationId = await create(RELATION, { spaceId: input.spaceId, projectId: input.projectId, materialId: progress.materialId, purpose, sourceRevision: 1, usageSnapshot: JSON.stringify(data) })
      await persist(path, progress)
    }
    progress.result = { relationId: progress.relationId, materialId: progress.materialId, fileId: progress.fileId, sourceRevision: 1, name: progress.name, mime: progress.mime, width: progress.width || 0, height: progress.height || 0, authorization: '自有', ...(kind === 'image' ? { origin: 'generated', generation: source, needsConfirmation: true } : {}) }
    await persist(path, progress)
    return progress.result
  }
  /** 原始图片下载独立于付费生成；同步入口和异步上传共用同一恢复路径。 */
  async function imageBytes(result) {
    let bytes
    if (result.url) {
      const response = await transport(result.url, { redirect: 'error', signal: AbortSignal.timeout(60_000) })
      if (!response.ok || !response.body || response.headers.get('content-type')?.includes('text/html'))
        throw new Error('原始图片尚未下载成功，请用原任务继续上传。')
      const chunks = []
      let size = 0
      for await (const chunk of response.body) {
        size += chunk.length
        if (size > 50 * 1024 * 1024) throw new Error('原始图片超过50MB。')
        chunks.push(chunk)
      }
      bytes = Buffer.concat(chunks)
    }
    else bytes = Buffer.from(result.b64, 'base64')
    return { bytes, mime: result.mime, dimensions: await inspectImage(bytes, result.mime) }
  }
  /** 对外只投影任务状态和平台引用，密钥和 Base64 留在 Host。 */
  async function imageTaskView(task, input, upload) {
    const source = task.source ?? task.result?.source
    const view = { requestId: task.requestId ?? input.requestId,
      provider: task.provider || 'gpt-image', model: task.model || source?.model,
      ...(source?.referenceIds ? { imageInputCount: source.referenceIds.length } : {}),
      ...(task.providerAccountRef ? { providerAccountRef: task.providerAccountRef } : {}),
      status: task.status === 'submitting' ? 'unknown' : task.status,
      ...(task.taskId === undefined ? {} : { taskId: task.taskId }),
      ...(task.fingerprint === undefined ? {} : { fingerprint: task.fingerprint }),
      ...(source?.createdAt === undefined ? {} : { createdAt: source.createdAt }),
      ...(task.error === undefined ? {} : { error: task.error }) }
    if (billing?.consumption) {
      const consumption = await billing.consumption({ ...input, requestId: view.requestId }, 'image')
      if (consumption) view.consumption = consumption
    }
    if (task.errorCode !== undefined)
      view.errorCode = task.errorCode
    if (task.retryCount !== undefined)
      view.retryCount = task.retryCount
    if (task.status === 'submitting')
      view.error = '图片提交回执尚未确认，请稍后用原请求查询；不会重新付费提交。'
    if (task.status !== 'succeeded') return view
    view.status = 'upload_pending'
    let progress
    try { progress = JSON.parse(await readFile(uploadPath(input, 'image'), 'utf8')) }
    catch (error) { if (error.code !== 'ENOENT') throw error }
    if (!upload && !progress?.result) return view
    try {
      if (upload) await authorizeWrites(input, input.planId !== undefined)
      const result = await saveResult(input, 'image', task.result.source, () => imageBytes(task.result))
      return { ...view, status: 'succeeded', result, billingParameters: { imageOperation: source.referenceIds?.length ? 'edit' : 'generation',
        imageSize: `${result.width}x${result.height}`, imagePixels: result.width * result.height } }
    }
    catch (error) {
      return { ...view, status: 'upload_failed', error: `图片已生成但上传未完成：${error.message} 请用原请求继续上传，不要重新生成。` }
    }
  }
  async function mediaConfiguration() {
    const readAccounts = async provider => {
      try {
        return await accounts.configuredModels(provider)
      }
      catch (error) {
        if (typeof error.code !== 'string' || !error.code.startsWith('accounts/')) throw error
        return { image: [], video: [], message: error.message }
      }
    }
    const [ark, malanshan] = await Promise.all([readAccounts('ark'), readAccounts('malanshan')])
    const seedance25Provider = !ark.video.includes(SEEDANCE_MODEL) && malanshan.video.includes(SEEDANCE_MODEL) ? 'malanshan' : 'ark'
    const availability = Object.fromEntries(SEEDANCE_MODELS.map(({ value, label }) => {
      const state = value === SEEDANCE_MODEL && seedance25Provider === 'malanshan' ? malanshan : ark
      const configured = state.video.includes(value)
      return [value, configured ? { configured } : {
        configured, message: state.message || (value === SEEDANCE_MODEL && malanshan.message) || `账号池没有启用支持 ${label} 的视频账号。`,
      }]
    }))
    const image = { configured: SEEDREAM_MODELS.some(model => ark.image.includes(model)), model: defaultImageModel, models: SEEDREAM_MODELS }
    return {
      image,
      whiteBackground: image,
      video: {
        configured: Object.values(availability).some(model => model.configured),
        model: SEEDANCE_MODEL,
        models: SEEDANCE_MODELS.map(model => model.value),
        providers: { [SEEDANCE_MODEL]: seedance25Provider },
        // Report only the modes with enabled accounts for each model.
        availableProviders: Object.fromEntries(SEEDANCE_MODELS.map(({ value }) => [value, [
          ...(ark.video.includes(value) ? ['ark'] : []),
          ...(malanshan.video.includes(value) ? ['malanshan'] : []),
        ]])),
        availability,
        referenceVideoAvailability: Object.fromEntries(SEEDANCE_MODELS.map(({ value, label }) => [
          value, ark.video.includes(value) ? { configured: true }
            : { configured: false, message: ark.message || `视频参考需要启用支持 ${label} 的火山方舟账号。` },
        ])),
      },
    }
  }
  function deliveredVideo(input, task, saved) {
    return { ...task, videoUrl: `${platform}/api/file/dowloadFile/${config.tenantId}/${saved.fileId}`,
      videoRefId: saved.relationId, videoFileId: saved.fileId,
      ...(input.videoScope === 'project' && { materialId: saved.materialId, relationId: saved.relationId, fileId: saved.fileId }) }
  }
  async function videoTaskView(input, task) {
    if (task.status !== 'succeeded') return task
    let saved
    try {
      saved = JSON.parse(await readFile(uploadPath({ ...input, requestId: task.requestId }, 'video'), 'utf8')).result
    }
    catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
    return saved ? deliveredVideo(input, task, saved)
      : { ...task, videoUrl: '', status: 'upload_pending', error: '视频生成完成，请刷新任务继续上传到项目素材。' }
  }
  async function execute(operation, input, beforeCreate) {
    // 白底图可在需求阶段运行，不要求已创建方案；拥有独立的项目、角色与素材校验。
    if (operation.startsWith('white-background/')) return whiteBackground.run(operation.slice('white-background/'.length), input)
    const env = { CREATION_STUDIO_PLATFORM_URL: platform, CREATION_STUDIO_TENANT_ID: config.tenantId, CREATION_STUDIO_IMAGE_STATE_DIR: join(config.stateDirectory, 'images'), CREATION_STUDIO_IMAGE_RETRY_LIMIT: config.imageRetryLimit, CREATION_STUDIO_VIDEO_STATE_DIR: join(config.stateDirectory, input.videoScope === 'project' ? 'project-videos' : 'seedance'), GPT_IMAGE_API_KEY: await keys(config.imageKeyRef || 'GPT_IMAGE_API_KEY'), ARK_API_KEY: await keys(config.arkKeyRef || 'ARK_API_KEY'), SEEDREAM_MODEL: defaultImageModel, PROVIDER_ACCOUNTS: accounts, IMAGE_BACKGROUND: imageBackground }
    if (operation === 'config') return mediaConfiguration()
    if (operation === 'billing/list') return billing ? billing.list(input) : { mode: 'metered', rows: [], total: 0 }
    if (operation === 'billing/sync') return billing ? billing.reconcile(input) : { mode: 'metered', processed: 0 }
    const images = createImageService({ ...env, BEFORE_IMAGE_CREATE: beforeCreate,
      CHECK_POINTS: spaceId => assertSpacePoints(auth, spaceId) }, transport)
    const videos = createSeedanceService({ ...env, BEFORE_VIDEO_CREATE: beforeCreate, ORIGINAL_IMAGE: originalImage, PUBLIC_MEDIA_FETCH: fetcher, REMAKE_CLIPS: clips,
      CHECK_POINTS: spaceId => assertSpacePoints(auth, spaceId) }, transport)
    if (operation === 'images/quote') {
      const request = await images.quote('host-authenticated', input)
      const binding = billing ? await billing.beginMedia(input) : undefined
      const [width, height] = request.size.split('x').map(Number)
      const fee = calculateShadowCharge({ scenario: 'image', provider: 'ark', modelKey: request.model, payer: 'customer',
        status: 'succeeded', usageStatus: 'reported', delivered: true, occurredAt: Date.now(), imageCount: 1, imageInputCount: request.referenceCount,
        parameters: { imagePixels: width * height, imageSize: request.size, imageOperation: request.referenceCount ? 'edit' : 'generation' } }, binding?.prices || [])
      return { ...request, ...(fee.customerCharge === undefined ? {} : { estimatedCredits: fee.customerCharge }),
        ...(fee.priceVersionId === undefined ? {} : { priceVersionId: fee.priceVersionId }), reason: fee.reason, estimated: true }
    }
    if (operation === 'images/tasks') {
      await authorizeWrites(input, input.planId !== undefined)
      return imageTaskView(await images.submit('host-authenticated', input), input, true)
    }
    if (operation === 'images/refresh') {
      /** 批量入口先核对全部任务归属，再复用单任务锁；各图下载和上传独立完成。 */
      if (input.taskIds !== undefined) {
        if (!Array.isArray(input.taskIds) || !input.taskIds.length
          || input.taskIds.some(taskId => typeof taskId !== 'string' || !taskId.trim())
          || new Set(input.taskIds).size !== input.taskIds.length) {
          throw new Error('请传入非空且不重复的 taskIds 数组。')
        }
        await authorizeWrites(input, input.planId !== undefined)
        const saved = await images.list('host-authenticated', input)
        const tasks = input.taskIds.map(taskId => saved.find(task => task.taskId === taskId || task.previousTaskIds?.includes(taskId)))
        if (tasks.some(task => !task) || new Set(tasks.map(task => task?.requestId)).size !== tasks.length)
          throw new Error('图片任务不属于当前项目、方案或空间，或重复引用了同一任务。')
        return Promise.all(tasks.map(async task => {
          const request = { projectId: input.projectId, ...(input.planId === undefined ? {} : { planId: input.planId }), spaceId: input.spaceId, requestId: task.requestId }
          try { return await runtime.run(operation, request) }
          catch (error) {
            return { requestId: task.requestId, taskId: task.taskId, status: 'refresh_failed',
              errorCode: error.code || 'image/refresh-failed', error: error.message }
          }
        }))
      }
      // 查询可能触发供应商明确失败后的受控重提，仍需当前素材及引用写权限。
      await authorizeWrites(input, input.planId !== undefined)
      return imageTaskView(await images.refresh('host-authenticated', input), input, true)
    }
    if (operation === 'images/list') {
      const tasks = await images.list('host-authenticated', input)
      return Promise.all(tasks.map(task => imageTaskView(task, { ...input, requestId: task.requestId }, false)))
    }
    if (operation === 'images/generate') {
      await authorizeWrites(input, input.imageScope !== 'project')
      const result = await images.generate('host-authenticated', input)
      const saved = await saveResult(input, 'image', result.source, () => imageBytes(result))
      if (input.imageScope !== 'project') return saved
      return { ...saved, requestId: input.requestId, imageUrl: `${platform}/api/file/previewImage/${config.tenantId}/${saved.fileId}` }
    }
    if (operation === 'video/tasks') {
      await authorizeWrites(input, input.planId !== undefined)
      const task = await videos.submit('host-authenticated', input)
      return input.videoScope === 'project' ? videoTaskView(input, task) : task
    }
    if (operation === 'video/remake-transcript')
      return videos.transcript('host-authenticated', input)
    if (operation === 'video/list') {
      const tasks = await videos.list('host-authenticated', input)
      return Promise.all(tasks.map(async (task) => {
        if (billing?.consumption) {
          const consumption = await billing.consumption({ ...input, requestId: task.requestId }, 'video')
          if (consumption) task = { ...task, consumption }
        }
        return videoTaskView(input, task)
      }))
    }
    if (operation === 'video/refresh') {
      const { remakeClip, remakeMusic, remakeCaptions, ...result } = await videos.refresh('host-authenticated', input)
      if (result.status !== 'succeeded')
        return result
      try {
        await authorizeWrites(input, input.planId !== undefined)
        const saved = await saveResult(input, 'video', { requestId: result.requestId, taskId: result.id, duration: result.duration, model: result.model, createdAt: result.createdAt, confirmedAt: '' }, async () => {
          const url = new URL(result.videoUrl)
          if (url.protocol !== 'https:' || !['.volces.com', '.volccdn.com', '.volcengine.com'].some(domain => url.hostname.endsWith(domain)))
            throw new Error('方舟结果地址不在受信任的视频存储域名中。')
          const response = await fetcher(url.href, { redirect: 'error', signal: AbortSignal.timeout(180_000) })
          let bytes = await readRemakeVideoBytes(response, (remakeClip || remakeMusic || remakeCaptions ? 120 : 250) * 1024 * 1024, '生成视频下载失败或文件格式、大小无效。')
          // Only receipts that already pinned a local assembly plan require the worker.
          if (remakeClip) {
            if (!clips) throw new Error('原片剪辑服务未配置，请恢复 Worker 后查询原任务。')
            bytes = await clips.merge(remakeClip, bytes)
          }
          if (remakeMusic) {
            if (!clips) throw new Error('背景音乐剪辑服务未配置，请恢复 Worker 后查询原任务。')
            bytes = await clips.mixMusic(remakeMusic, bytes)
          }
          if (remakeCaptions) {
            if (!clips) throw new Error('字幕同步服务未配置，请恢复剪辑 Worker 后查询原任务。')
            bytes = await clips.syncCaptions(remakeCaptions, bytes)
          }
          return { bytes, mime: 'video/mp4', dimensions: {} }
        })
        return deliveredVideo(input, result, saved)
      }
      catch (error) { return { ...result, videoUrl: '', status: 'upload_failed', error: `视频已生成但上传未完成：${error.message} 请刷新任务继续上传，不要重新生成。` } }
    }
    throw new Error('媒体操作不存在。')
  }
  const runtime = {
    /** 同一项目请求在进程内串行复用，落盘记录负责重启后的付费请求和上传恢复。 */
    async run(route, body = {}) {
      if (closing)
        throw new Error('Harness 媒体插件正在停止，请稍后重试。')
      const scope = await auth.currentScopeKey()
      if (closing)
        throw new Error('Harness 媒体插件正在停止，请稍后重试。')
      if (!scope)
        throw new Error('请先登录 Harness。')
      // Only the dedicated route can select project-only authorization.
      if (body?.imageScope !== undefined) throw new Error('生图范围由接口决定，请移除 imageScope。')
      if (body?.referenceFileIds !== undefined) throw new Error('请使用 referenceUrls 传入低代码上传地址。')
      if (body?.videoScope !== undefined) throw new Error('视频范围由接口决定，请移除 videoScope。')
      const projectVideo = projectVideoRoutes.get(route)
      const general = route === 'images/general' || Boolean(projectVideo)
      if (!general && route.startsWith('images/') && body?.referenceUrls !== undefined)
        throw new Error('仅通用生图 images/general 支持 referenceUrls。')
      const input = projectVideo ? parseProjectVideo(body, projectVideo, platform, config.tenantId)
        : general ? parseProjectImage(body, defaultImageModel, platform, config.tenantId) : body
      const operation = projectVideo ? (projectVideo === 'submit' ? 'video/tasks' : 'video/' + projectVideo)
        : general ? 'images/generate' : route
      const key = JSON.stringify([scope, route, input.projectId, input.planId, input.spaceId, input.requestId, input.taskIds, ...(['images/generate', 'images/tasks'].includes(operation) ? [input.prompt, input.size, input.referenceIds, input.referenceFileIds, input.model] : []), ...(operation === 'video/tasks' ? [input.batchId, projectVideo ? input.fingerprint : undefined] : []), ...(operation.startsWith('white-background/') ? [input.materialId, input.prompt] : [])])
      if (!active.has(key)) {
        active.set(key, owners.run(scope, async () => {
          const scenario = operation.startsWith('images/') ? 'image' : 'video'
          const metered = billing && ['images/generate', 'images/tasks', 'images/refresh', 'video/tasks', 'video/refresh'].includes(operation) && !input.taskIds
          const binding = metered ? await billing.beginMedia(input) : undefined
          const parameters = scenario === 'image'
            ? { ...(Array.isArray(input.referenceIds) ? { imageOperation: imageReferenceCount(input) ? 'edit' : 'generation' } : {}),
                ...(input.size ? { imageSize: input.size } : {}) } : {}
          const recordSubmission = async task => {
            if (binding) await billing.media(input, binding, scenario, { status: 'submitting',
              ...(task && { model: task.model, provider: task.provider }),
              ...(scenario === 'image' ? { provider: 'ark', model: input.model || defaultImageModel } : {}) }, parameters)
          }
          // Project-only submissions pin the first caller and price after checking project and reference access.
          if (!general && ['images/tasks', 'images/generate', 'video/tasks'].includes(operation))
            await recordSubmission()
          let result
          try { result = await execute(operation, input, general ? recordSubmission : undefined) }
          catch (error) {
            if (general && error instanceof Error) error.requestId = input.requestId
            if (binding && error.task) await billing.media(input, binding, scenario, error.task, parameters)
            throw error
          }
          if (binding) {
            const billingParameters = result.billingParameters ?? parameters
            // 同步生图返回的是已上传素材引用，转为与异步图片一致的完成回执再计量。
            const task = operation === 'images/generate'
              ? { status: 'succeeded', provider: result.generation?.model?.startsWith('gpt-image-') ? 'gpt-image' : 'ark', model: result.generation?.model,
                  imageInputCount: imageReferenceCount(result.generation),
                  providerAccountRef: result.generation?.providerAccountRef, createdAt: result.generation?.createdAt, result } : result
            const actualParameters = operation === 'images/generate'
              ? { ...billingParameters, imagePixels: result.width * result.height, imageSize: `${result.width}x${result.height}` } : billingParameters
            try {
              const fee = await billing.media(input, binding, scenario, task, actualParameters)
              // 费用待回执时省略金额；undefined 会使 Agent 工具的严格 JSON 投影失败。
              if (fee) result = { ...result, consumption: { ...(fee.customerCharge === undefined ? {} : { credits: fee.customerCharge }), status: fee.chargeStatus, reason: fee.reason } }
            }
            catch (error) { return { ...result, billingWarning: `生成状态已保存，但用量记录待恢复：${error.message}` } }
          }
          return result
        }).finally(() => active.delete(key)))
      }
      return active.get(key)
    },
    /** 卸载先拒绝新操作，再等待在途生成和上传落盘，不把未完成回执丢成成功。 */
    async close() {
      closing = true
      accounts.stopQueue()
      await Promise.allSettled([...active.values()])
      await Promise.allSettled([...imageJobs.values()])
    },
  }
  return runtime
}
