/** 实际用量计费回执与低代码同步；积分由数据助手处理，不把账单送给模型。 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { VideoRemakeError } from '@deepseek-ai/dsh-creation-studio-video-remake'
import { calculateShadowCharge, normalizeAgentUsage } from './billing-price.mjs'
import { assertSpacePoints } from './project-points.mjs'

const PRICE = '6ad81c871f280486bb45ac59'
const USAGE = '6ad81c871f280486bb45ac5b'
const SPACE = '6adb0fbec3ca9f3dcdaf499a'
const MEMBER = '6adb0fbec3ca9f3dcdaf499d'
const PROJECT = '6ad81c131f280486bb45ac3f'
const LEDGER = '6ad81c871f280486bb45ac5f'
const id = value => typeof value === 'string' && /^[a-f0-9]{24}$/iu.test(value)
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
function mediaEventKey(input, scenario) {
  if (input.videoScope === 'project') return `project-video:${input.spaceId}:${input.projectId}:${input.requestId}`
  if (input.imageScope === 'project') return `project-image:${input.spaceId}:${input.projectId}:${input.requestId}`
  return `${scenario}:${input.spaceId}:${input.projectId}:${input.planId}:${input.requestId}`
}
const filter = (enCode, value) => ({ enCode, method: 'eq', type: 'custom', value })
const remakeFailure = (status, code, message) => new VideoRemakeError(status, code, message)
function pointMicros(value) {
  const raw = typeof value === 'number' && Number.isFinite(value) ? String(value) : value
  if (typeof raw !== 'string' || !/^-?\d{1,12}(?:\.\d{1,6})?$/u.test(raw)) return undefined
  const [integer, fraction = ''] = raw.replace(/^-/, '').split('.')
  return BigInt(integer + fraction.padEnd(6, '0')) * (raw.startsWith('-') ? -1n : 1n)
}
function logJSON(value) {
  if (typeof value !== 'string') return value
  try { return JSON.parse(value) }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    return undefined
  }
}
const read = async path => {
  try {
    const value = JSON.parse(await readFile(path, 'utf8'))
    // 历史回执按原金额转换，不用当前价格重算，也不重新触发已同步记录的扣分。
    if (value.row?.schemaVersion === 'shadow-billing-1') {
      for (const [oldField, field] of [['customerChargeMicros', 'customerCharge'], ['gatewayCostMicros', 'gatewayCost']]) {
        if (value.row[oldField] !== undefined && value.row[oldField] !== null && value.row[oldField] !== '') {
          const raw = BigInt(value.row[oldField])
          const cents = ((raw < 0n ? -raw : raw) + 5_000n) / 10_000n
          value.row[field] = `${raw < 0n ? '-' : ''}${cents / 100n}.${(cents % 100n).toString().padStart(2, '0')}`
        }
        delete value.row[oldField]
      }
      value.row.schemaVersion = 'usage-decimal-2'
    }
    // 缺少模式的旧回执保留历史标识，不通过补同步迁移已结算账单。
    if (value.row && !value.row.billingMode) value.row.billingMode = 'shadow'
    return value
  }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error }
}

/** 单 Host 状态目录串行去重；平台创建回执未知时只查原事件，不盲目再次创建。 */
export function createBillingRecorder(config, auth, keys, fetcher = fetch) {
  const directory = join(config.stateDirectory, 'billing')
  const active = new Map()
  const bindings = new Map()
  const observed = new Set()
  let stopping = false
  async function persist(name, data) {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const path = join(directory, name)
    const temporary = `${path}.${randomUUID()}.tmp`
    await writeFile(temporary, JSON.stringify(data), { mode: 0o600 })
    await rename(temporary, path)
  }
  async function platform(path, body, method = body === undefined ? 'GET' : 'POST') {
    return auth.requestAuthenticated({ path, method, ...(body === undefined ? {} : { body }) }, AbortSignal.timeout(30_000))
  }
  async function rows(menuId, filters, sort) {
    const result = []
    for (let page = 1; page <= 20; page++) {
      const data = await platform('/api/visualdev/form/list', { menuId, currentPage: page, pageSize: 200, connect: 'and', filter: filters,
        association: false, userInfoConvert: false, ...(sort && { sort }) })
      if (!Array.isArray(data?.list)) throw new Error('影子计费列表返回异常。')
      result.push(...data.list)
      const total = Number(data.pagination?.total)
      if (Number.isSafeInteger(total) && total >= 0 ? result.length >= total : data.list.length < 200) return result
      if (data.list.length === 0) break
    }
    throw new Error('影子计费配置超过读取上限。')
  }
  async function identity(input, editing = false) {
    if (!id(input.spaceId)) throw new Error('计费记录缺少团队空间。')
    const status = await auth.status()
    if (!status.authenticated || status.corpId !== config.tenantId || status.baseUrl.replace(/\/$/u, '') !== config.platformURL.replace(/\/$/u, ''))
      throw new Error('计费服务租户或服务地址不匹配。')
    const user = (await platform('/api/oauth/currentUser')).userInfo
    if (!user?.id || user.corpId !== config.tenantId) throw new Error('计费操作人身份无效。')
    const scopeKey = await auth.currentScopeKey()
    const space = await platform('/api/visualdev/form/info', { menuId: SPACE, _id: input.spaceId })
    if (space?._id !== input.spaceId || space.status === 'inactive') {
      if (editing) throw remakeFailure(403, 'space-forbidden', '当前空间不可用或没有拆解权限。')
      throw new Error('计费空间不可用。')
    }
    if (space.ownerUserId !== user.id) {
      const members = await rows(MEMBER, [filter('spaceId', input.spaceId), filter('userId', user.id)])
      if (!members.some(member => member.spaceId === input.spaceId && member.userId === user.id && member.status === 'active'
        && (!editing || ['admin', 'editor'].includes(member.role)))) {
        if (editing) throw remakeFailure(403, 'space-forbidden', '当前空间不可用或没有拆解权限。')
        throw new Error('不能访问其他团队空间的计费记录。')
      }
    }
    if (input.projectId) {
      if (!id(input.projectId)) throw new Error('计费项目编号无效。')
      const project = await platform('/api/visualdev/form/info', { menuId: PROJECT, _id: input.projectId })
      if (project?._id !== input.projectId || project.spaceId !== input.spaceId) throw new Error('计费项目不属于当前空间。')
    }
    return { scopeKey, initiatedByUserId: user.id, spaceId: input.spaceId, projectId: input.projectId || '' }
  }
  async function prices() {
    return rows(PRICE, [filter('pricingStatus', 'published')])
  }
  async function serialize(key, operation) {
    const previous = active.get(key) ?? Promise.resolve()
    // 上次失败已由调用方报告；新操作仍可沿同一持久回执恢复。
    const pending = previous.catch(() => undefined).then(operation)
    active.set(key, pending)
    try { return await pending }
    finally { if (active.get(key) === pending) active.delete(key) }
  }
  async function sync(record, file = `${record.key}.json`) {
    let creating = false
    try {
      const token = config.billingWriterKeyRef ? await keys(config.billingWriterKeyRef) : ''
      const scopeKey = token ? undefined : await auth.currentScopeKey()
      // 没有服务凭据时只借用原发起人的当前请求授权，不落盘 Token，也不扩大低代码权限。
      if (!token) {
        const status = await auth.status()
        if (!scopeKey || !status.authenticated || status.corpId !== config.tenantId
          || status.baseUrl.replace(/\/$/u, '') !== config.platformURL.replace(/\/$/u, ''))
          throw new Error('用量回执已保存，请原发起人登录后自动补同步，或配置计量服务凭据。')
      }
      async function call(path, body, method = body === undefined ? 'GET' : 'POST') {
        if (!token) {
          if (scopeKey !== await auth.currentScopeKey())
            throw Object.assign(new Error('用量同步期间账号已变化，回执保留待原账号补同步。'), { code: 'billing/account-changed' })
          return platform(path, body, method)
        }
        const response = await fetcher(`${config.platformURL.replace(/\/$/u, '')}${path}`, {
          method, headers: { Authorization: token, 'Content-Type': 'application/json' },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }), redirect: 'error', signal: AbortSignal.timeout(30_000),
        })
        const value = await response.json()
        if (!response.ok || value.code !== 200)
          throw Object.assign(new Error('低代码用量同步失败，请检查计量服务凭据和表权限。'), { code: response.ok ? value.code : response.status })
        return value.data
      }
      const writer = await call('/api/oauth/currentUser')
      if (writer.userInfo?.corpId !== config.tenantId) throw new Error('计量服务写入凭据的租户不匹配。')
      if (!token && writer.userInfo?.id !== record.row.initiatedByUserId)
        throw new Error('当前账号不是原发起人，回执保留待原账号或计量服务补同步。')
      const found = await call('/api/visualdev/form/list', { menuId: USAGE, currentPage: 1, pageSize: 2, connect: 'and',
        filter: [filter('usageEventKey', record.row.usageEventKey), filter('spaceId', record.row.spaceId)], association: false, userInfoConvert: false })
      if (!Array.isArray(found?.list) || found.list.length > 1) throw new Error('用量唯一键出现重复，请人工核对。')
      let remoteId = found.list[0]?._id
      if (!remoteId && record.syncStatus === 'unknown')
        return { ...record, syncMessage: '原创建回执未知且尚未查到记录，请核对平台，不自动再次创建。' }
      const { parameters, delivered, ...syncRow } = record.row
      // 已核算费用入库为已结算；本地 ready 回执及执行状态保持原语义。
      const payload = { ...syncRow, requestParameters: JSON.stringify(parameters),
        chargeStatus: syncRow.chargeStatus === 'ready' ? 'settled' : syncRow.chargeStatus,
        deliveryStatus: delivered ? 'delivered' : 'pending' }
      // 平台更新已结算记录会触发扣分；原回执确认存在后不重复写入或修改已结算金额。
      const existing = found.list[0]
      const finalHistory = record.row.billingMode === 'shadow' && record.syncStatus === 'synced' && existing?.chargeStatus === 'ready'
      if (existing?.chargeStatus === 'settled' || finalHistory) {
        if (!id(remoteId) || String(existing.customerCharge) !== String(payload.customerCharge)
          || existing.payer !== payload.payer || existing.initiatedByUserId !== payload.initiatedByUserId
          || (existing.providerRequestId && payload.providerRequestId && existing.providerRequestId !== payload.providerRequestId))
          throw new Error('已结算回执与当前费用或供应商任务编号不一致，请人工核对；未重复更新扣分。')
        return { ...record, remoteId, syncStatus: 'synced', syncMessage: '' }
      }
      if (existing && record.row.usageSource === 'harness-video-remake')
        return { ...record, syncStatus: 'unknown', syncMessage: '已有拆解用量的结算状态待核对。' }
      const data = JSON.stringify(payload)
      if (remoteId) await call('/api/visualdev/form/update', { menuId: USAGE, _id: remoteId, data }, 'PUT')
      else {
        record = { ...record, syncStatus: 'unknown' }
        await persist(file, record)
        creating = true
        remoteId = await call('/api/visualdev/form/create', { menuId: USAGE, data })
      }
      if (!id(remoteId)) throw new Error('用量写入没有返回有效记录编号。')
      return { ...record, remoteId, syncStatus: 'synced', syncMessage: '' }
    } catch (error) {
      // 明确的登录/权限拒绝可安全补写；网络中断等创建结果未知的情况仍只查原事件键。
      const rejected = creating && [401, 403, 'jdcloud/auth-required', 'billing/account-changed'].includes(error.code)
      return { ...record, syncStatus: record.syncStatus === 'unknown' && !rejected ? 'unknown' : 'pending', syncMessage: error.message }
    }
  }
  async function save(row, priceRows, parameters = {}) {
    const key = hash([config.tenantId, row.usageEventKey])
    return serialize(key, async () => {
      const previous = await read(join(directory, `${key}.json`))
      // Runtime preflight has no routed provider or task ID. Keep a previous attempt's receipt when retrying.
      if (previous && row.scenario === 'video' && row.status === 'submitting' && !row.providerRequestId) return previous.row
      if (previous?.row.delivered && row.scenario !== 'agent' && !row.delivered) return previous.row
      // Keep finalized receipts from before Seedance 2.5 shared the Ark price table.
      if (previous?.row.scenario === 'video' && previous.row.provider === 'malanshan'
        && previous.row.chargeStatus === 'ready' && logJSON(previous.row.priceSnapshot)?.provider === 'malanshan') {
        if (previous.syncStatus === 'synced') return previous.row
        const synced = await sync(previous)
        await persist(`${key}.json`, synced)
        return synced.row
      }
      const pinned = previous?.prices ?? priceRows
      // 操作人由首次合法提交固定；他人查询/恢复不能把账单改为自己的消费。
      const normalized = { ...previous?.row, ...row, ...(previous ? { initiatedByUserId: previous.row.initiatedByUserId, occurredAt: previous.row.occurredAt } : {}),
        billingMode: previous?.row.billingMode ?? 'metered',
        parameters: { ...previous?.row.parameters, ...parameters } }
      const fee = calculateShadowCharge(normalized, pinned)
      const record = { key, prices: pinned, row: { ...normalized, ...fee, priceSnapshot: fee.priceSnapshot || '',
        usage: JSON.stringify(Object.fromEntries(['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'totalTokens', 'reasoningTokens', 'videoOutputTokens', 'imageCount']
          .filter(key => normalized[key] !== undefined).map(key => [key, normalized[key]]))), receipt: '', schemaVersion: 'usage-decimal-2' },
        syncStatus: previous?.syncStatus === 'synced' ? 'synced' : previous?.syncStatus ?? 'pending' }
      await persist(`${key}.json`, record)
      const synced = await sync(record)
      await persist(`${key}.json`, synced)
      return synced.row
    })
  }
  function contextOf(message) {
    if (message.source?.kind !== 'user') return undefined
    const text = message.content?.filter(part => part.type === 'text').map(part => part.text).join('\n') ?? ''
    const start = text.indexOf('{')
    if (start < 0) return undefined
    const skillNames = [...text.slice(0, start).matchAll(/\/(creation-studio-[a-z-]+)/gu)].map(match => match[1])
    try {
      const end = text.lastIndexOf('}')
      const value = JSON.parse(text.slice(start, end + 1))
      if (value.context?.tenantId !== config.tenantId || !id(value.context.spaceId)) return undefined
      // 阶段推荐与阶段对话均按提交用户计量，错误尝试仍在采集时由平台承担。
      return { ...value.context, skillNames, payer: 'customer' }
    } catch { return undefined }
  }
  const sessionKey = session => hash([session.id, session.header.createdAt])
  function remakeEventKey(owner, requestId) {
    return `video-remake:${owner.spaceId}:${owner.initiatedByUserId}:${requestId}`
  }
  async function findBalanceDebit(record, spaceId, expected) {
    const assistant = config.videoRemake?.balanceDebitAssistant
    if (!assistant?.id || !assistant.nodeId) return undefined
    let receiptId
    for (let currentPage = 1; currentPage <= 10; currentPage++) {
      const data = await platform(`/api/visualdev/dataAssistant/log/${assistant.id}`, {
        currentPage, pageSize: 50, dateRange: [], result: '', triggerUser: '',
      })
      if (!Array.isArray(data?.list)) throw new Error('Invalid data assistant log page.')
      for (const run of data.list) {
        const trigger = logJSON(run.triggerData)
        if (trigger?._id !== record.remoteId || run.result !== 'success') continue
        const nodes = logJSON(run.nodeLogs)
        if (!Array.isArray(nodes)) continue
        const debits = nodes.filter(node => node.triggerNodeId === assistant.nodeId && node.result === 'success')
        if (!debits.length) continue
        const spaces = logJSON(debits[0].dataInfos)
        if (receiptId || debits.length !== 1 || !id(run.id) || run.triggerType !== 'add'
          || trigger.spaceId !== spaceId || trigger.chargeStatus !== 'settled' || pointMicros(trigger.customerCharge) !== expected
          || !Array.isArray(spaces) || spaces.length !== 1 || spaces[0]?._id !== spaceId
          || pointMicros(spaces[0].points) === undefined)
          throw remakeFailure(409, 'settlement-conflict', '原任务的扣分执行记录不一致，请联系管理员核对。')
        receiptId = run.id
      }
      // The platform lists newest logs first. Keep the adjacent executions to detect repeated debits.
      if (data.list.length < 50 || (receiptId && Number(data.list.at(-1)?.triggerTime) < record.row.occurredAt))
        return receiptId
    }
    return undefined
  }
  async function verifyRemake(record, spaceId, file) {
    if (record.syncStatus !== 'synced')
      throw remakeFailure(503, 'settlement-sync-pending', '拆解结果已保存，用量单仍待确认。请重试原任务。')

    const linked = row => row.callId === record.remoteId && row.spaceId === spaceId && row.kind === 'settle'
    const scope = filter('spaceId', spaceId)
    const sort = { creatorTime: 'desc' }
    let charges
    try {
      // Some ledger views only support the same space filter that Studio uses.
      const exact = await rows(LEDGER, [scope, filter('callId', record.remoteId)], sort).catch(() => [])
      charges = exact.filter(linked)
      if (!charges.length) charges = (await rows(LEDGER, [scope], sort)).filter(linked)
    } catch {
      throw remakeFailure(503, 'settlement-check-unavailable', '暂时无法读取当前空间的积分流水。请查询原任务的扣费回执。')
    }
    const debits = charges.map(row => pointMicros(row.pointsDelta))
    const expected = BigInt(record.result.cents) * 10_000n
    if (charges.some(row => !id(row._id)) || new Set(charges.map(row => row._id)).size !== charges.length
      || debits.some(amount => amount === undefined || amount >= 0n))
      throw remakeFailure(409, 'settlement-conflict', '原任务的扣费流水有异常，请联系管理员核对。')
    const deducted = debits.reduce((total, amount) => total - amount, 0n)
    if (deducted > expected)
      throw remakeFailure(409, 'settlement-conflict', '原任务的实际扣费超过确认金额，请联系管理员核对。')
    if (deducted === 0n) {
      if (id(record.balanceDebitRunId)) return record.result
      let receiptId
      try { receiptId = await findBalanceDebit(record, spaceId, expected) }
      catch (error) {
        if (error instanceof VideoRemakeError) throw error
        throw remakeFailure(503, 'settlement-check-unavailable', '暂时无法读取扣分助手的执行记录。请查询原任务的扣费回执。')
      }
      if (receiptId) {
        await persist(file, { ...record, balanceDebitRunId: receiptId })
        return record.result
      }
    }
    if (deducted < expected)
      throw remakeFailure(503, 'settlement-pending', '拆解已完成，积分账本尚未返回足额扣款回执。请查询原任务。')
    return record.result
  }
  /** 只重算未完成的影子账，逐条串行恢复；不会调用模型或重新生成媒体。 */
  async function reconcile(input) {
    await identity(input)
    const priceRows = await prices()
    let files
    try { files = await readdir(directory) }
    catch (error) { if (error.code === 'ENOENT') return { mode: 'metered', processed: 0 }; throw error }
    let processed = 0
    for (const file of files.filter(name => /^[a-f0-9]{64}\.json$/u.test(name))) {
      if (processed >= 50) break
      await serialize(file.slice(0, -5), async () => {
        let record = await read(join(directory, file))
        if (record.row.spaceId !== input.spaceId || (input.projectId && record.row.projectId !== input.projectId)
          || (record.syncStatus === 'synced' && record.row.chargeStatus !== 'pending')) return
        if (record.row.chargeStatus === 'pending') {
          const fee = calculateShadowCharge(record.row, priceRows)
          record = { ...record, prices: priceRows, row: { ...record.row, ...fee } }
        }
        record = await sync(record)
        await persist(file, record)
        processed++
      })
    }
    return { mode: 'metered', processed }
  }
  return {
    /** 保存测量结果再写入结算单，账本回执未确认时仍可查询同一操作。 */
    async remake(input, perform) {
      const owner = await identity(input, true)
      if (stopping) throw remakeFailure(503, 'unavailable', '拆解服务正在重启，请稍后重试。')
      const eventKey = remakeEventKey(owner, input.requestId)
      const key = hash([config.tenantId, eventKey])
      const file = `${key}.remake.json`
      const checkBalance = async (cents) => {
        const space = await platform('/api/visualdev/form/info', { menuId: SPACE, _id: owner.spaceId })
        const balance = pointMicros(space?.points)
        if (space?._id !== owner.spaceId || space.status === 'inactive' || balance === undefined)
          throw remakeFailure(503, 'balance-unavailable', '当前空间积分暂时无法核实，请重试。')
        if (balance < BigInt(cents) * 10_000n)
          throw remakeFailure(402, 'insufficient-points', '当前空间积分不足，请充值后重试。')
      }
      return serialize(key, async () => {
        let record = await read(join(directory, file))
        if (record) {
          if (record.digest !== input.digest || record.result.cents > input.maxCents)
            throw remakeFailure(409, 'receipt-conflict', '上传文件或已确认金额与原拆解任务不一致。')
        } else {
          const occurredAt = Date.now()
          const result = await perform(checkBalance)
          const { duration, bytes, cents, rates } = result
          record = { key, digest: input.digest, result, syncStatus: 'pending', row: {
            spaceId: owner.spaceId, initiatedByUserId: owner.initiatedByUserId, requestId: input.requestId,
            usageEventKey: eventKey, scenario: 'video', modelKey: 'rea-video', provider: 'harness',
            billingMode: 'metered', payer: 'customer', status: 'succeeded', usageStatus: 'reported',
            chargeStatus: 'ready', customerCharge: (cents / 100).toFixed(2), delivered: true,
            usage: JSON.stringify({ duration, bytes }), parameters: { duration, bytes },
            priceSnapshot: JSON.stringify({ currency: 'CNY', versionCode: 'video-remake-by-size-duration', ...rates }),
            occurredAt, completedAt: Date.now(), usageSource: 'harness-video-remake',
            schemaVersion: 'usage-decimal-2', reason: '参考视频拆解',
          } }
          await persist(file, record)
        }
        if (record.syncStatus !== 'synced') {
          if (record.syncStatus === 'pending') await checkBalance(record.result.cents)
          record = await sync(record, file)
          await persist(file, record)
        }
        return verifyRemake(record, owner.spaceId, file)
      })
    },
    /** Open the original receipt for the same authenticated account and space. */
    async checkRemake(input) {
      const owner = await identity(input, true)
      if (stopping) throw remakeFailure(503, 'unavailable', '拆解服务正在重启，请稍后重试。')
      const key = hash([config.tenantId, remakeEventKey(owner, input.requestId)])
      return serialize(key, async () => {
        const file = `${key}.remake.json`
        const record = await read(join(directory, file))
        if (!record) throw remakeFailure(404, 'task-not-found', '当前账号和空间下没有找到原拆解任务。')
        if (input.digest !== undefined && record.digest !== input.digest)
          throw remakeFailure(409, 'receipt-conflict', '参考视频与原拆解任务不一致，请重新选择原文件。')
        if (record.result.cents > input.maxCents)
          throw remakeFailure(409, 'receipt-conflict', '已确认金额与原拆解任务不一致。')
        return verifyRemake(record, owner.spaceId, file)
      })
    },
    /** 已核验的空间绑定也随会话落盘；普通 Harness 会话没有绑定，不套用造物片场积分。 */
    async checkPoints(session, signal) {
      const history = bindings.get(sessionKey(session)) ?? await read(join(directory, `${sessionKey(session)}.bindings.json`))
      const binding = history?.at(-1)
      if (!binding) return
      if (binding.scopeKey !== await auth.currentScopeKey()) {
        throw Object.assign(new Error('账号已变化，已停止本次调用，请重新登录后重试。'),
          { code: 'creation-studio/points-unavailable' })
      }
      await assertSpacePoints(auth, binding.spaceId, signal)
    },
    /** 在模型运行前固定真实用户/空间和价格；不将采集结果写入消息。 */
    async bind(session, messages, parent, turn) {
      const contexts = messages.map(contextOf).filter(Boolean)
      if (!contexts.length) {
        if (!parent || session.header.origin !== 'subagent' || session.header.parentSession !== parent.id) return
        const key = sessionKey(session)
        const existing = bindings.get(key) ?? await read(join(directory, `${key}.bindings.json`))
        if (existing?.length) return
        const parentBindings = bindings.get(sessionKey(parent)) ?? await read(join(directory, `${sessionKey(parent)}.bindings.json`))
        const inherited = parentBindings?.at(-1)
        if (!inherited) return
        const history = [{ ...inherited, turnNumber: turn, sessionId: session.id, sessionCreatedAt: session.header.createdAt, startSeq: session.snapshotEvents().length }]
        bindings.set(key, history)
        await persist(`${key}.bindings.json`, history)
        return
      }
      const context = contexts.at(-1)
      const owner = await identity(context)
      if (!await auth.owns('session', session.id, owner.scopeKey)) throw new Error('计量会话不属于当前账号。')
      const value = { ...owner, payer: contexts.length > 1 ? 'platform' : context.payer,
        reason: contexts.length > 1 ? '同一步接纳多条用户消息，归属待核对，本次由平台承担。' : '',
        requestId: context.billingRequestId || `session-${session.id}-${session.snapshotEvents().length}`,
        skillNames: context.skillNames, startSeq: session.snapshotEvents().length,
        prices: await prices(), turnNumber: turn, sessionId: session.id, sessionCreatedAt: session.header.createdAt }
      const key = sessionKey(session)
      const history = bindings.get(key) ?? await read(join(directory, `${key}.bindings.json`)) ?? []
      history.push(value)
      bindings.set(key, history)
      await persist(`${key}.bindings.json`, history)
    },
    /** 只记录本 Host 已核验绑定之后的新事件；恢复时事件号固定去重。 */
    async capture(session, event) {
      if (stopping || !['assistant/message', 'assistant/attempt'].includes(event.type)) return
      const observedKey = `${sessionKey(session)}:${event.seq}`
      if (observed.has(observedKey)) return
      const history = bindings.get(sessionKey(session)) ?? await read(join(directory, `${sessionKey(session)}.bindings.json`)) ?? []
      const binding = history.findLast(item => item.startSeq <= event.seq)
      if (!binding) return
      const events = session.snapshotEvents()
      const header = events.findLast(item => item.seq < event.seq && item.type === 'request/header')?.data.header
      const source = event.data.message?.source
      const usage = event.data.usage ?? event.data.stream?.findLast(item => item.type === 'chunk' && item.chunk.type === 'usage')?.chunk.usage
      const finish = event.data.stream?.findLast(item => item.type === 'chunk' && item.chunk.type === 'finish')?.chunk.reason
      // 积分准入拒绝发生在供应商调用之前，不生成虚构的模型用量记录。
      if (['creation-studio/insufficient-points', 'creation-studio/points-unavailable'].includes(finish?.failure?.code)) return
      const failed = event.type === 'assistant/attempt' && finish?.kind !== 'aborted'
      const background = binding.turnNumber !== undefined && binding.turnNumber !== event.data.turn
      const normalized = normalizeAgentUsage(usage)
      await save({ spaceId: binding.spaceId, projectId: binding.projectId, initiatedByUserId: binding.initiatedByUserId,
        requestId: background ? `background:${session.id}:${event.data.turn}` : binding.requestId, sessionId: session.id, scenario: 'agent', payer: failed || background ? 'platform' : binding.payer,
        reason: failed ? '平台故障或供应商错误尝试，由平台承担。' : background ? '没有本轮用户主动授权的后台调用，由平台承担。' : binding.reason,
        usageEventKey: `agent:${session.id}:${binding.sessionCreatedAt}:${event.seq}`, eventSeq: event.seq,
        turnNumber: event.data.turn, stepNumber: event.data.step,
        provider: source?.provider || header?.config?.provider || '', modelKey: source?.model || header?.config?.model || '',
        skillNames: JSON.stringify(binding.skillNames), ...normalized, status: failed ? 'failed' : event.data.interrupted || finish?.kind === 'aborted' ? 'cancelled' : 'succeeded',
        occurredAt: event.time, completedAt: event.time, usageSource: 'harness-provider-event' }, binding.prices)
      observed.add(observedKey)
    },
    async beginMedia(input) {
      const owner = await identity(input)
      return { ...owner, prices: await prices() }
    },
    /** 已授权任务列表读取原请求的本地费用回执，页面刷新不丢失实际积分。 */
    async consumption(input, scenario) {
      const eventKey = mediaEventKey(input, scenario)
      const record = await read(join(directory, `${hash([config.tenantId, eventKey])}.json`))
      return record ? { ...(record.row.customerCharge === undefined ? {} : { credits: record.row.customerCharge }),
        status: record.row.chargeStatus, reason: record.row.reason } : undefined
    },
    async media(input, binding, scenario, task, parameters) {
      if (!binding) return
      const failure = ['failed', 'expired', 'cancelled'].includes(task.status)
      const usage = task.usage
      const provider = task.provider || 'ark'
      const validVideo = Number.isSafeInteger(usage?.completion_tokens) && usage.completion_tokens >= 0
        && (usage.total_tokens === undefined || usage.total_tokens === usage.completion_tokens)
      // 视频保存供应商返回的 cgt 编号；缺少新编号的中间状态不能清空原回执。
      const providerRequestId = task.id || task.taskId
      return save({ spaceId: binding.spaceId, projectId: input.projectId, initiatedByUserId: binding.initiatedByUserId,
        requestId: input.requestId, scenario, provider,
        ...(task.providerAccountRef ? { providerAccountRef: task.providerAccountRef } : {}),
        modelKey: task.model || (scenario === 'image' ? input.model || 'doubao-seedream-5-0-pro-260628' : 'doubao-seedance-2-5-260628'),
        usageEventKey: mediaEventKey(input, scenario),
        ...(providerRequestId ? { providerRequestId } : {}), status: failure ? 'failed' : task.status,
        usageStatus: scenario === 'image' ? (task.result ? 'reported' : 'pending') : validVideo ? 'reported' : 'pending',
        ...(scenario === 'image' && task.result ? { imageCount: 1 } : {}),
        ...(scenario === 'image' && task.imageInputCount !== undefined ? { imageInputCount: task.imageInputCount } : {}),
        ...(validVideo ? { videoOutputTokens: usage.completion_tokens, totalTokens: usage.total_tokens } : {}),
        delivered: Boolean(task.result?.relationId || task.videoRefId), occurredAt: Date.parse(task.createdAt) || Date.now(),
        completedAt: Date.now(), usageSource: scenario === 'video' ? `${provider}-task-usage` : 'platform-image-result',
        payer: 'customer' }, binding.prices, parameters)
    },
    reconcile,
    /** 本轮结束时在原账号范围内补同步，其他账号不能替代原发起人写入。 */
    async recover(session) {
      if (stopping) return
      const history = bindings.get(sessionKey(session)) ?? await read(join(directory, `${sessionKey(session)}.bindings.json`))
      const binding = history?.at(-1)
      if (!binding || binding.scopeKey !== await auth.currentScopeKey()) return
      return reconcile({ spaceId: binding.spaceId, projectId: binding.projectId })
    },
    async list(input) {
      // 打开用量页即可恢复已保存回执，用户不需要先点一次手工同步。
      await reconcile(input)
      let files
      try { files = await readdir(directory) }
      catch (error) { if (error.code === 'ENOENT') return { mode: 'metered', rows: [], total: 0, page: 1 }; throw error }
      const records = []
      for (const file of files.filter(name => /^[a-f0-9]{64}\.json$/u.test(name))) {
        const record = await read(join(directory, file))
        if (record.row.spaceId !== input.spaceId || (input.projectId && record.row.projectId !== input.projectId)) continue
        records.push({ ...record.row, priceSnapshot: undefined, receipt: undefined,
          syncStatus: record.syncStatus, syncMessage: record.syncMessage })
      }
      records.sort((a, b) => b.occurredAt - a.occurredAt)
      const page = Number.isSafeInteger(input.page) && input.page > 0 ? input.page : 1
      return { mode: 'metered', rows: records.slice((page - 1) * 50, page * 50), total: records.length, page }
    },
    async close() {
      stopping = true
      await Promise.allSettled([...active.values()])
    },
  }
}
