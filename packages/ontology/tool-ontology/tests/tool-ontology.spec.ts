import { Context } from '@deepseek-ai/cordis'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { ToolExecutionFailure, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as ontologyTool from '../src/index.ts'

const contexts: Context[] = []

afterEach(async () => {
  await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
})

interface FixtureOptions {
  readonly requiresConfirmation?: boolean
  readonly invocationStatus?: 'prepared' | 'executing' | 'succeeded' | 'failed'
  readonly invocationResponse?: unknown
  readonly approvalPolicy?: 'never' | 'ask'
  readonly legacy?: boolean
  readonly wrongReceipt?: boolean
  readonly expired?: boolean
  readonly requestId?: string
  readonly executeError?: Error
  readonly actionResponse?: unknown
  readonly modelingProjectId?: string
  readonly knowledgeResponse?: unknown
  readonly hiddenObjectKey?: boolean
  readonly agentRules?: unknown
  readonly workflowResponse?: unknown
}

/** Mount the real tool and approval services with a Host-only Runtime request recorder. */
async function fixture(options: FixtureOptions = {}) {
  const ctx = new Context()
  contexts.push(ctx)
  let invocationStatus = options.invocationStatus ?? 'prepared'
  const primaryKey = options.hiddenObjectKey ? null : { id: 'property-order-id', label: '订单 ID', type: 'string', sourceField: '_id' }
  const requestAuthenticated = vi.fn(async (request: {
    readonly method: string
    readonly path: string
    readonly body?: unknown
  }) => {
    if (request.path === '/api/runtime/projects') {
      return { projects: [{ id: 'project-sales', name: '销售', description: '销售本体', releaseVersion: 'release-1' }] }
    }
    if (request.path === '/api/runtime/projects/project-sales/rules/by-order/run') return { outputNodeId: 'end', output: [{ count: 4 }], entityReads: 1, stepsExecuted: 3 }
    if (request.path.includes('/workflow') && 'workflowResponse' in options) return options.workflowResponse
    if (request.path === '/api/runtime/projects/project-sales/workflows') {
      return { items: [{ id: 'report', name: '核查提醒', description: '按区域生成核查提醒', version: 2, inputs: [{ key: 'area', type: 'string', label: '范围', required: true }] }] }
    }
    if (request.path === '/api/runtime/projects/project-sales/workflows/report/requests') return { id: 'ticket', status: 'pending' }
    if (request.path === '/api/runtime/projects/project-sales/workflow-requests/ticket') {
      return { id: 'ticket', status: 'approved', workflowId: 'report', version: 2, run: { id: 'run', status: 'failed', error: '通知失败' } }
    }
    if (request.path === '/api/runtime/projects/project-sales/objects') {
      return {
        objects: [{
          id: 'object-order', label: '订单', description: '销售订单',
          primaryKey,
        }],
        rules: [{
          id: 'rule_order_document', label: '订单是业务单据', sourceTypeId: 'object-order', targetTypeId: 'object-document',
          condition: { propertyId: 'property-order-id', equals: 'order-1' }, enabled: true,
        }],
        ...(options.agentRules === undefined ? {} : { agentRules: options.agentRules }),
      }
    }
    if (request.path === '/api/runtime/projects/project-sales/objects/object-order') {
      return {
        id: 'object-order', label: '订单', description: '销售订单',
        primaryKey,
        properties: [...options.hiddenObjectKey ? [] : [{
          id: 'property-order-id', label: '订单 ID', description: '主键', type: 'string',
          sourceField: '_id', required: true,
        }], {
          id: 'property-creator-time', label: '创建时间', description: '订单创建时间', type: 'number',
          sourceField: 'creatorTime', required: false,
        }],
        links: [{
          id: 'link-order-customer', label: '所属客户', description: '订单客户',
          sourceType: 'object-order', targetType: 'object-customer', cardinality: 'many-to-one',
          sourceProperty: 'property-customer-id', targetProperty: 'property-customer-id',
        }],
        actions: [{
          id: 'action-update-order', label: '更新订单', description: '更新订单状态', kind: 'object',
          operation: 'update', effect: 'write', targetType: 'object-order', requiresConfirmation: true,
        }],
      }
    }
    if (request.path === '/api/runtime/projects/project-sales/actions/action-update-order') {
      if ('actionResponse' in options) return options.actionResponse
      return {
        id: 'action-update-order', label: '更新订单', description: '更新订单状态', kind: 'object',
        operation: 'update', effect: 'write', targetType: 'object-order', requiresConfirmation: true,
        mappings: [
          { targetProperty: 'property-order-id', source: 'parameter', inputName: 'orderId', required: true },
          { targetProperty: 'property-creator-time', source: 'parameter', inputName: 'creatorTime', required: false },
          { targetProperty: 'property-order-id', source: 'constant', inputName: '', required: false },
        ],
      }
    }
    if (request.path.endsWith('/query')) {
      if (options.hiddenObjectKey) return {
        records: [{ objectTypeId: 'object-order', primaryKey: null, properties: { 'property-customer': '张***司' } }],
        page: 1, pageSize: 20, total: 1,
      }
      return {
        records: [{
          objectTypeId: 'object-order', primaryKey: 'order-1', properties: { 'property-order-id': 'order-1' },
          inferredTypes: [{
            id: 'object-document', label: '业务单据', sourceTypeId: 'object-order',
            ruleId: 'rule_order_document', ruleLabel: '订单是业务单据',
          }],
        }],
        page: 1, pageSize: 20, total: 1,
      }
    }
    if (request.path.endsWith('/get')) {
      return { record: { objectTypeId: 'object-order', primaryKey: 'order-1', properties: { 'property-order-id': 'order-1' } } }
    }
    if (request.path.endsWith('/traverse')) {
      return {
        linkTypeId: 'link-order-customer', direction: 'outgoing', objectTypeId: 'object-customer',
        records: [], page: 1, pageSize: 20, total: 0,
      }
    }
    if (request.path.endsWith('/prepare')) {
      return {
        invocationId: 'invocation-1', expiresAt: '2026-10-10T12:05:00Z',
        requiresConfirmation: options.requiresConfirmation ?? true,
        summary: '更新订单 order-1', affectedObjects: [{ objectTypeId: 'object-order', primaryKey: 'order-1' }],
      }
    }
    if (request.path === '/api/runtime/action-invocations/invocation-1') {
      if ('invocationResponse' in options) return options.invocationResponse
      return {
        invocationId: 'invocation-1', projectId: 'project-sales', actionTypeId: 'action-update-order',
        actionKind: 'object', releaseVersion: 'release-1', authorizationVersion: '1',
        expiresAt: options.expired ? '2020-01-01T00:00:00Z' : '2099-01-01T00:00:00Z', requiresConfirmation: options.requiresConfirmation ?? true,
        summary: '更新订单 order-1', affectedObjects: [{ objectTypeId: 'object-order', primaryKey: 'order-1' }],
        ...options.legacy ? {} : { requiresAdminReview: options.requiresConfirmation ?? true },
        requestId: options.requestId, status: invocationStatus,
      }
    }
    if (request.path.endsWith('/execute')) {
      if (options.executeError !== undefined) throw options.executeError
      if (options.requiresConfirmation !== false) return {
        invocationId: 'invocation-1', status: 'pending', requestId: 'action-demo', projectId: options.wrongReceipt ? 'other' : 'project-sales',
      }
      invocationStatus = 'succeeded'
      return { invocationId: 'invocation-1', status: 'succeeded', result: { operation: 'update' } }
    }
    throw new Error(`unexpected Runtime path: ${request.path}`)
  })
  const searchKnowledge = vi.fn(async (_question: string) => options.knowledgeResponse ?? { sources: [] })
  ctx.provide('ontologyAuthController', {
    requestAuthenticated,
    searchKnowledge,
    currentModelingContext: async () => options.modelingProjectId === undefined
      ? undefined : { projectId: options.modelingProjectId, projectName: '销售', mode: 'modeling' },
  } as never)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(ApprovalService, { policy: options.approvalPolicy ?? 'never' })
  const technicalApproval = vi.fn(async () => 'rejected' as const)
  ctx.on('approval/request', technicalApproval)
  const fiber = await ctx.plugin(ontologyTool)
  const session = Session.create(SessionId('ontology-tool-approval'))
  session.append('turn/start', { turn: 1 })
  const agent = { session } as never
  let call = 0
  const execute = (name: string, argumentsValue: unknown) => executeToolFixture(ctx, {
    name,
    arguments: argumentsValue,
    callId: ToolCallId(`ontology-call-${String(++call)}`),
    agent,
    signal: new AbortController().signal,
  })
  return { technicalApproval, ctx, execute, fiber, requestAuthenticated, searchKnowledge, session }
}

function value(result: ToolExecutionResult) {
  if (result.isError) throw new Error(result.content.map(block => block.type === 'text' ? block.text : '').join('\n'))
  return result.value
}

function failure(result: ToolExecutionResult): ToolExecutionFailure {
  if (!result.isError) throw new Error('expected a failed tool execution')
  return result
}

describe('Ontology tools', () => {
  it('registers the published and draft tools and removes them with the plugin fiber', async () => {
    const { ctx, fiber } = await fixture()
    expect(ctx.tools.schemas().map(schema => schema.name)).toEqual([
      'ontology_search_knowledge',
      'ontology_list_projects',
      'ontology_list_objects',
      'ontology_describe_object',
      'ontology_describe_action',
      'ontology_query_objects',
      'ontology_get_object',
      'ontology_traverse_link',
      'ontology_run_rule',
      'ontology_list_workflows',
      'ontology_request_workflow',
      'ontology_get_workflow_request',
      'ontology_prepare_action',
      'ontology_execute_action',
      'ontology_get_draft',
      'ontology_add_draft_resources',
      'ontology_inspect_data_source',
      'ontology_update_draft_bindings',
    ])
    await fiber.dispose()
    expect(ctx.tools.schemas()).toEqual([])
  })

  it('submits a single workflow ticket and distinguishes approval from execution', async () => {
    const { execute, requestAuthenticated } = await fixture()
    const scope = { project_id: 'project-sales' }
    expect(value(await execute('ontology_list_workflows', scope))).toMatchObject({
      items: [{ id: 'report', description: '按区域生成核查提醒', version: 2 }],
    })
    const args = { ...scope, workflow_id: 'report', version: 2, reason: '复核', inputs: { area: '西区' } }
    expect(value(await execute('ontology_request_workflow', args))).toEqual({ id: 'ticket', status: 'pending' })
    const submitted = requestAuthenticated.mock.calls.at(-1)?.[0]
    expect(submitted).toMatchObject({
      method: 'POST', path: '/api/runtime/projects/project-sales/workflows/report/requests',
      body: { reason: '复核', version: 2, inputs: args.inputs },
    })
    expect(submitted).toHaveProperty('body.idempotencyKey', expect.any(String))
    expect(value(await execute('ontology_get_workflow_request', { ...scope, request_id: 'ticket' }))).toMatchObject({
      status: 'approved', run: { status: 'failed', error: '通知失败' },
    })
    for (const patch of [{ reason: '  ' }, { version: 1.5 }, { workflow_id: '..' }]) {
      expect((await execute('ontology_request_workflow', { ...args, ...patch })).isError).toBe(true)
    }
    expect(requestAuthenticated).toHaveBeenCalledTimes(3)
  })

  it('rejects invalid workflow metadata and mismatched receipts', async () => {
    const { execute } = await fixture({ workflowResponse: { id: 'wrong', status: 'approved' } })
    expect((await execute('ontology_list_workflows', { project_id: 'project-sales' })).isError).toBe(true)
    expect((await execute('ontology_get_workflow_request', { project_id: 'project-sales', request_id: 'ticket' })).isError).toBe(true)
  })

  it('offers matching published workflows during object discovery with a domain-neutral routing rule', async () => {
    const { execute } = await fixture()
    const result = value(await execute('ontology_list_objects', { project_id: 'project-sales' }))
    expect(result).toMatchObject({
      objects: [{ id: 'object-order' }],
      agentWorkflows: [{
        id: 'report', name: '核查提醒', description: '按区域生成核查提醒', version: 2,
        inputs: [{ key: 'area', label: '范围', type: 'string', required: true }],
      }],
    })
    expect(result).toHaveProperty('workflowGuidance', expect.stringContaining('agentWorkflows'))
    expect(result).not.toHaveProperty('agentRuleGuidance')
  })

  it('keeps object discovery compact when no Agent workflows are published', async () => {
    const { execute } = await fixture({ workflowResponse: { items: [] } })
    const result = value(await execute('ontology_list_objects', { project_id: 'project-sales' }))
    expect(result).not.toHaveProperty('agentWorkflows')
    expect(result).not.toHaveProperty('workflowGuidance')
  })

  it('accepts date and datetime workflow inputs during discovery', async () => {
    const { execute } = await fixture({
      workflowResponse: {
        items: [{
          id: 'daily', name: '日报', version: 1,
          inputs: [
            { key: 'day', label: '日期', type: 'date', required: true },
            { key: 'at', label: '时间', type: 'datetime', required: false },
          ],
        }],
      },
    })
    const result = value(await execute('ontology_list_workflows', { project_id: 'project-sales' }))
    expect(result).toMatchObject({
      items: [{
        id: 'daily',
        inputs: [
          { key: 'day', type: 'date' },
          { key: 'at', type: 'datetime' },
        ],
      }],
    })
  })

  it('presents exact RAGFlow citations and valid Ontology join keys from the signed-in search', async () => {
    const source = {
      citationId: 'R-0102030405', projectId: 'project-sales', fileId: 'file-manual', fileName: '培训.pdf',
      knowledgeBaseId: 'kb-manuals', documentId: 'doc-chunk-one', chunkId: 'ragflow-chunk-one',
      mediaType: 'application/pdf', page: 2, nodeIds: ['0000'], text: '请使用确认后的订单编号。',
      'ontology-file-path': '/业务规范/培训.pdf',
    }
    const { ctx, execute, searchKnowledge } = await fixture({
      knowledgeResponse: { sources: [{ ...source, sourceUrl: 'https://untrusted.example' }] },
    })
    ctx.tools.setExecutor({
      describe: () => ({ schemas: ctx.tools.schemas() }),
      execute: async () => { throw new Error('prompt assembly does not execute tools') },
    })
    const prompt = await ctx.systemPrompt.assemble()
    expect(prompt.sections.find(section => section.name === 'tool:ontology-knowledge')?.text)
      .toContain('with the exact citationId value in brackets, for example [R-0123456789].')
    const result = await execute('ontology_search_knowledge', { question: '  查找订单操作说明  ' })
    expect(searchKnowledge).toHaveBeenCalledWith('查找订单操作说明', expect.any(AbortSignal))
    expect(value(result)).toEqual([source])
    expect(result.meta).toEqual({ knowledgeSources: [source] })
    expect(result.content).toEqual([{ type: 'text', text: JSON.stringify([{
      citationId: source.citationId, projectId: source.projectId, fileId: source.fileId, fileName: source.fileName,
      text: source.text, knowledgeBaseId: source.knowledgeBaseId, documentId: source.documentId,
      'ontology-file-path': source['ontology-file-path'],
    }]) }])
    expect(failure(await execute('ontology_search_knowledge', { question: '  ' })).error.info?.code).toBe('INVALID_ARGS')
    expect(searchKnowledge).toHaveBeenCalledOnce()
  })

  it('discovers readable fields, narrows retrieval and passes attributed evidence to the model', async () => {
    const field = { field: 'metadata.area', label: 'area', type: 'text' }
    const { execute, searchKnowledge } = await fixture({ knowledgeResponse: { fields: [{ ...field, value: 'not public before search' }] } })
    const request = { question: '湖南的 A 政策' }
    const discovery = await execute('ontology_search_knowledge', { ...request, describe: true })
    expect(value(discovery)).toEqual({ fields: [field] })
    expect(discovery.content).toEqual([{ type: 'text', text: JSON.stringify({ fields: [field] }) }])
    expect(searchKnowledge).toHaveBeenCalledWith(request.question, expect.any(AbortSignal), { describe: true })
    const filters = [{ field: 'metadata.area', operator: 'eq', value: '湖南省' }]
    const attributes = [{ field: field.field, label: 'area', value: '湖南省' }, { field: 'property.p.docs.code', label: '文件 · 文号', value: '0007' }]
    const source = { citationId: 'R-1234567890', projectId: 'p', fileId: 'f', fileName: 'A.pdf', knowledgeBaseId: 'kb', documentId: 'doc',
      chunkId: 'chunk', mediaType: 'application/pdf', nodeIds: [], text: '适用范围', attributes }
    searchKnowledge.mockResolvedValueOnce({ sources: [source] })
    const result = await execute('ontology_search_knowledge', { ...request, filters })
    expect(searchKnowledge).toHaveBeenLastCalledWith(request.question, expect.any(AbortSignal), { filters })
    expect(value(result)).toEqual([source])
    const block = result.content[0]
    expect(block?.type === 'text' && block.text).toContain(JSON.stringify(attributes))
    expect(failure(await execute('ontology_search_knowledge', { ...request, describe: true, filters })).error.info?.code).toBe('INVALID_ARGS')
    expect(searchKnowledge).toHaveBeenCalledTimes(2)
  })

  it('describes required and optional Action parameters before preparation', async () => {
    const { execute, requestAuthenticated } = await fixture()

    expect(value(await execute('ontology_describe_action', {
      project_id: 'project-sales', action_type_id: 'action-update-order',
    }))).toEqual({
      id: 'action-update-order', label: '更新订单', description: '更新订单状态', kind: 'object',
      operation: 'update', effect: 'write', targetType: 'object-order', requiresConfirmation: true,
      parameters: [{
        label: '订单 ID', inputName: 'orderId', required: true,
        description: '主键', type: 'string', targetProperty: 'property-order-id',
      }, {
        label: '创建时间', inputName: 'creatorTime', required: false,
        description: '订单创建时间', type: 'number', targetProperty: 'property-creator-time',
      }],
    })
    expect(requestAuthenticated.mock.calls.map(call => call[0].path)).toEqual([
      '/api/runtime/projects/project-sales/actions/action-update-order',
      '/api/runtime/projects/project-sales/objects/object-order',
    ])
  })

  it('rejects an Action parameter whose target Property is absent', async () => {
    const { execute } = await fixture({
      actionResponse: {
        id: 'action-update-order', label: '更新订单', description: '更新订单状态', kind: 'object',
        operation: 'update', effect: 'write', targetType: 'object-order', requiresConfirmation: true,
        mappings: [{
          targetProperty: 'property-missing', source: 'parameter', inputName: 'missing', required: false,
        }],
      },
    })

    const result = await execute('ontology_describe_action', {
      project_id: 'project-sales', action_type_id: 'action-update-order',
    })

    expect(failure(result).error.info?.code).toBe('ONTOLOGY_RUNTIME_INVALID_RESPONSE')
    expect(JSON.stringify(result.content)).toContain('property-missing')
  })

  it('rejects an unnamed published Action parameter', async () => {
    const { execute } = await fixture({
      actionResponse: {
        id: 'action-update-order', label: '更新订单', description: '更新订单状态', kind: 'object',
        operation: 'update', effect: 'write', targetType: 'object-order', requiresConfirmation: true,
        mappings: [{
          targetProperty: 'property-order-id', source: 'parameter', inputName: '', required: false,
        }],
      },
    })

    const result = await execute('ontology_describe_action', {
      project_id: 'project-sales', action_type_id: 'action-update-order',
    })

    expect(failure(result).error.info?.code).toBe('ONTOLOGY_RUNTIME_INVALID_RESPONSE')
    expect(JSON.stringify(result.content)).toContain('has no name')
  })

  it('returns masked object data even when the account cannot see the object key', async () => {
    const { execute } = await fixture({ hiddenObjectKey: true })
    expect(value(await execute('ontology_list_objects', { project_id: 'project-sales' }))).toMatchObject({
      objects: [{ id: 'object-order', primaryKey: null }],
    })
    expect(value(await execute('ontology_describe_object', {
      project_id: 'project-sales', object_type_id: 'object-order',
    }))).toMatchObject({ primaryKey: null, properties: [{ id: 'property-creator-time' }] })
    expect(value(await execute('ontology_query_objects', {
      project_id: 'project-sales', object_type_id: 'object-order',
    }))).toMatchObject({ records: [{ primaryKey: null, properties: { 'property-customer': '张***司' } }], total: 1 })
  })

  it('gives the model published query procedures from the authorized project', async () => {
    const agentRules = [{
      id: 'orders', label: '查询订单', entryNodeId: 'start',
      steps: [
        { id: 'start', kind: 'trigger', instruction: '识别订单查询', next: [{ target: 'query' }] },
        { id: 'query', kind: 'entity', objectTypeIds: ['object-order'], entity: { mode: 'list' }, next: [{ target: 'loop' }] },
        { id: 'loop', kind: 'loop', loop: { collection: { source: 'step', nodeId: 'query' }, itemName: 'order' },
          next: [{ target: 'variable', branch: 'each' }, { target: 'output', branch: 'done' }] },
        { id: 'variable', kind: 'variable', variable: { name: 'id', value: { source: 'step', nodeId: 'loop', propertyId: 'property-order-id' } },
          next: [{ target: 'output' }] },
        { id: 'output', kind: 'output', instruction: '返回订单编号' },
      ],
    }]
    const { execute } = await fixture({ agentRules })
    const result = value(await execute('ontology_list_objects', { project_id: 'project-sales' }))
    expect(result).toMatchObject({ agentRules })
    expect(result).toHaveProperty('agentRuleGuidance', expect.stringContaining('up to the done target'))
  })

  it('runs a discovered server rule with one authorized read request', async () => {
    const { execute, requestAuthenticated } = await fixture()
    expect(value(await execute('ontology_run_rule', { project_id: 'project-sales', rule_id: 'by-order', inputs: { region: 'north' } })))
      .toMatchObject({ outputNodeId: 'end', output: [{ count: 4 }] })
    expect(requestAuthenticated.mock.calls.at(-1)?.[0]).toEqual({ method: 'POST', path: '/api/runtime/projects/project-sales/rules/by-order/run', body: { inputs: { region: 'north' } } })
  })

  it('discovers published ids before querying and traversing records', async () => {
    const { execute, requestAuthenticated } = await fixture()
    expect(value(await execute('ontology_list_projects', {}))).toMatchObject({
      projects: [{ id: 'project-sales', releaseVersion: 'release-1' }],
    })
    expect(value(await execute('ontology_list_objects', { project_id: 'project-sales' }))).toMatchObject({
      objects: [{ id: 'object-order', primaryKey: { id: 'property-order-id' } }],
      rules: [{
        id: 'rule_order_document', sourceTypeId: 'object-order', targetTypeId: 'object-document',
        condition: { propertyId: 'property-order-id', equals: 'order-1' },
      }],
    })
    expect(value(await execute('ontology_describe_object', {
      project_id: 'project-sales', object_type_id: 'object-order',
    }))).toMatchObject({
      id: 'object-order', links: [{ id: 'link-order-customer' }], actions: [{ id: 'action-update-order' }],
    })
    expect(value(await execute('ontology_query_objects', {
      project_id: 'project-sales', object_type_id: 'object-order',
      filters: [{ property_id: 'property-order-id', value: 'order-1' }],
    }))).toMatchObject({
      records: [{
        primaryKey: 'order-1',
        inferredTypes: [{ id: 'object-document', label: '业务单据', ruleId: 'rule_order_document', ruleLabel: '订单是业务单据' }],
      }],
      total: 1,
    })
    expect(value(await execute('ontology_get_object', {
      project_id: 'project-sales', object_type_id: 'object-order', primary_key: 'order-1',
    }))).toMatchObject({ record: { primaryKey: 'order-1' } })
    expect(value(await execute('ontology_traverse_link', {
      project_id: 'project-sales', link_type_id: 'link-order-customer',
      direction: 'outgoing', source_primary_key: 'order-1',
    }))).toMatchObject({ linkTypeId: 'link-order-customer', direction: 'outgoing' })
    expect(requestAuthenticated).toHaveBeenCalledTimes(7)
    expect(requestAuthenticated.mock.calls[4]?.[0]).toMatchObject({
      body: {
        page: 1, pageSize: 20,
        filters: [{ propertyId: 'property-order-id', operator: 'eq', value: 'order-1' }],
      },
    })
  })

  it.each(['never', 'ask'] as const)('submits one administrator ticket under %s without a technical approval prompt', async (approvalPolicy) => {
    const { technicalApproval, execute, requestAuthenticated } = await fixture({ approvalPolicy })
    expect(value(await execute('ontology_prepare_action', {
      project_id: 'project-sales', action_type_id: 'action-update-order',
      parameters: { orderId: 'order-1', status: 'approved' },
    }))).toMatchObject({
      invocationId: 'invocation-1', requiresConfirmation: true,
      affectedObjects: [{ objectTypeId: 'object-order', primaryKey: 'order-1' }],
    })
    const prepare = requestAuthenticated.mock.calls[0]?.[0]
    expect(prepare).toMatchObject({
      path: '/api/runtime/projects/project-sales/actions/action-update-order/prepare',
      body: { parameters: { orderId: 'order-1', status: 'approved' } },
    })
    expect((prepare?.body as { idempotencyKey?: string } | undefined)?.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/)

    expect(value(await execute('ontology_execute_action', { invocation_id: 'invocation-1' }))).toEqual({
      invocationId: 'invocation-1', status: 'pending', requestId: 'action-demo', projectId: 'project-sales',
    })
    expect(requestAuthenticated.mock.calls[1]?.[0]).toEqual({
      method: 'GET', path: '/api/runtime/action-invocations/invocation-1',
    })
    expect(requestAuthenticated.mock.calls[2]?.[0]).toEqual({
      method: 'POST', path: '/api/runtime/action-invocations/invocation-1/execute',
    })
    expect(technicalApproval).not.toHaveBeenCalled()
  })

  it('executes an Action without prompting when Runtime marks confirmation unnecessary', async () => {
    const { technicalApproval, execute, requestAuthenticated } = await fixture({ requiresConfirmation: false })

    expect(value(await execute('ontology_execute_action', { invocation_id: 'invocation-1' }))).toMatchObject({
      invocationId: 'invocation-1', status: 'succeeded',
    })
    expect(requestAuthenticated.mock.calls.map(call => call[0].method)).toEqual(['GET', 'POST'])
    expect(technicalApproval).not.toHaveBeenCalled()
  })

  it('stops before submitting a review to an older server', async () => {
    const { execute, requestAuthenticated } = await fixture({ legacy: true })
    const result = await execute('ontology_execute_action', { invocation_id: 'invocation-1' })
    expect(failure(result).error.info?.code).toBe('ONTOLOGY_REVIEW_UNAVAILABLE')
    expect(requestAuthenticated.mock.calls.map(call => call[0].method)).toEqual(['GET'])
  })

  it('rejects a receipt from a different project', async () => {
    const { execute } = await fixture({ wrongReceipt: true })
    const result = await execute('ontology_execute_action', { invocation_id: 'invocation-1' })
    expect(failure(result).error.info?.code).toBe('ONTOLOGY_RUNTIME_INVALID_RESPONSE')
  })

  it('recovers a pending ticket after the submission deadline without sending another request', async () => {
    const { execute, requestAuthenticated } = await fixture({ expired: true, requestId: 'action-existing' })
    const result = await execute('ontology_execute_action', { invocation_id: 'invocation-1' })
    expect(value(result)).toMatchObject({ status: 'pending', requestId: 'action-existing' })
    expect(requestAuthenticated.mock.calls.map(call => call[0].method)).toEqual(['GET'])
  })

  it('does not present or run an expired action', async () => {
    const { technicalApproval, execute, requestAuthenticated } = await fixture({ expired: true })
    const result = await execute('ontology_execute_action', { invocation_id: 'invocation-1' })
    expect(failure(result).error.info?.code).toBe('ONTOLOGY_ACTION_EXPIRED')
    expect(technicalApproval).not.toHaveBeenCalled()
    expect(requestAuthenticated.mock.calls.map(call => call[0].method)).toEqual(['GET'])
  })

  it('fails closed before approval when an Invocation is no longer prepared', async () => {
    const { technicalApproval, execute, requestAuthenticated } = await fixture({ invocationStatus: 'succeeded' })

    const result = await execute('ontology_execute_action', { invocation_id: 'invocation-1' })

    expect(failure(result).error.info?.code).toBe('ONTOLOGY_ACTION_NOT_PREPARED')
    expect(technicalApproval).not.toHaveBeenCalled()
    expect(requestAuthenticated.mock.calls.map(call => call[0].method)).toEqual(['GET'])
  })

  it('rechecks Invocation state and rejects a sequential duplicate without another write', async () => {
    const { execute, requestAuthenticated } = await fixture({ requiresConfirmation: false })

    expect((await execute('ontology_execute_action', { invocation_id: 'invocation-1' })).isError).toBe(false)
    const duplicate = await execute('ontology_execute_action', { invocation_id: 'invocation-1' })

    expect(failure(duplicate).error.info?.code).toBe('ONTOLOGY_ACTION_NOT_PREPARED')
    expect(requestAuthenticated.mock.calls.map(call => call[0].method)).toEqual(['GET', 'POST', 'GET'])
  })

  it('shows the Runtime rejection when authorization changes before submission', async () => {
    const { technicalApproval, execute, requestAuthenticated } = await fixture({
      executeError: new Error('Project access was revoked'),
    })

    const result = await execute('ontology_execute_action', { invocation_id: 'invocation-1' })

    expect(technicalApproval).not.toHaveBeenCalled()
    expect(failure(result).error.info?.code).toBe('ONTOLOGY_RUNTIME_REQUEST_FAILED')
    expect(JSON.stringify(result.content)).toContain('Project access was revoked')
    expect(requestAuthenticated.mock.calls.map(call => call[0].method)).toEqual(['GET', 'POST'])
  })

  it('fails closed on a malformed Invocation preview', async () => {
    const { technicalApproval, execute, requestAuthenticated } = await fixture({
      invocationResponse: {
        invocationId: 'invocation-1', expiresAt: '2099-01-01T00:00:00Z', requiresConfirmation: true,
        summary: 'bad preview', affectedObjects: [], status: 'prepared',
      },
    })

    const result = await execute('ontology_execute_action', { invocation_id: 'invocation-1' })

    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain('Ontology Invocation Project id is invalid')
    expect(technicalApproval).not.toHaveBeenCalled()
    expect(requestAuthenticated.mock.calls.map(call => call[0].method)).toEqual(['GET'])
  })

  it('rejects invalid pagination before issuing a Runtime request', async () => {
    const { execute, requestAuthenticated } = await fixture()
    const result = await execute('ontology_query_objects', {
      project_id: 'project-sales', object_type_id: 'object-order', page: 0, page_size: 101,
    })
    expect(result.isError).toBe(true)
    expect(result.error?.info?.code).toBe('ONTOLOGY_TOOL_INVALID_ARGUMENT')
    expect(requestAuthenticated).not.toHaveBeenCalled()
  })

  it('rejects malformed Runtime responses instead of projecting untrusted fields', async () => {
    const { execute, requestAuthenticated } = await fixture()
    requestAuthenticated.mockResolvedValueOnce({ projects: [{ id: '', name: 'bad' }] })
    const result = await execute('ontology_list_projects', {})
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result.content)).toContain('Ontology Project id is invalid')
  })

  it('reads unpublished draft metadata while omitting connection references and executor internals', async () => {
    const { execute, requestAuthenticated } = await fixture()
    requestAuthenticated.mockResolvedValueOnce(draftResponse('many-to-many'))

    const result = value(await execute('ontology_get_draft', { project_id: 'project-sales' }))

    expect(result).toMatchObject({
      project: { id: 'project-sales', updatedAt: '2026-11-12T10:00:00Z', publishedVersion: 0 },
      draft: {
        dataSources: [{ id: 'source-1' }],
        objectTypes: [{ id: 'object-order' }],
        linkTypes: [{ id: 'link-orders', cardinality: 'many-to-many' }],
      },
      executors: [{ key: 'sales.order.check' }],
    })
    expect(JSON.stringify(result)).not.toContain('connectionRef')
    expect(JSON.stringify(result)).not.toContain('private-token')
    expect(requestAuthenticated).toHaveBeenCalledWith({
      method: 'GET', path: '/api/runtime/projects/project-sales/draft',
    }, expect.any(AbortSignal))
  })

  it('adds all four resource categories with the exact draft revision in one request', async () => {
    const { execute, requestAuthenticated } = await fixture()
    const response = draftResponse()
    requestAuthenticated.mockResolvedValueOnce({
      ...response, added: { objectTypes: 1, properties: 1, linkTypes: 1, actionTypes: 1 },
    })
    const resources = {
      object_types: [response.draft.objectTypes[0]],
      properties: [{ objectTypeId: 'object-order', property: response.draft.objectTypes[0]!.properties[0] }],
      link_types: [response.draft.linkTypes[0]],
      action_types: [response.draft.actionTypes[0]],
    }

    expect(value(await execute('ontology_add_draft_resources', {
      project_id: 'project-sales',
      expected_updated_at: response.project.updatedAt,
      ...resources,
    }))).toMatchObject({ added: { objectTypes: 1, properties: 1, linkTypes: 1, actionTypes: 1 } })
    expect(requestAuthenticated).toHaveBeenCalledWith({
      method: 'POST',
      path: '/api/runtime/projects/project-sales/draft',
      body: {
        expectedUpdatedAt: response.project.updatedAt,
        objectTypes: resources.object_types,
        properties: resources.properties,
        linkTypes: resources.link_types,
        actionTypes: resources.action_types,
      },
    }, expect.any(AbortSignal))
  })

  it('passes revision conflicts back as tool failures without retrying a write', async () => {
    const { execute, requestAuthenticated } = await fixture()
    requestAuthenticated.mockRejectedValueOnce(new Error('runtime_draft_conflict: draft changed'))
    const result = await execute('ontology_add_draft_resources', {
      project_id: 'project-sales', expected_updated_at: '2026-11-12T10:00:00Z',
      object_types: [{ id: 'object-new', label: '新增对象' }],
    })

    expect(failure(result).error.info?.code).toBe('ONTOLOGY_RUNTIME_REQUEST_FAILED')
    expect(JSON.stringify(result.content)).toContain('runtime_draft_conflict')
    expect(requestAuthenticated).toHaveBeenCalledOnce()
  })

  it('rejects an empty addition or another embedded Project before contacting Runtime', async () => {
    const { execute, requestAuthenticated } = await fixture({ modelingProjectId: 'project-sales' })
    expect(failure(await execute('ontology_add_draft_resources', {
      project_id: 'project-sales', expected_updated_at: '2026-11-12T10:00:00Z',
    })).error.info?.code).toBe('ONTOLOGY_TOOL_INVALID_ARGUMENT')
    expect(failure(await execute('ontology_get_draft', {
      project_id: 'project-other',
    })).error.info?.code).toBe('ONTOLOGY_TOOL_INVALID_ARGUMENT')
    expect(requestAuthenticated).not.toHaveBeenCalled()
  })

  it.each([
    ['Project id', { project: { ...draftResponse().project, id: 'other-project' } }],
    ['revision', { project: { ...draftResponse().project, updatedAt: 'bad' } }],
    ['objectTypes', { draft: { ...draftResponse().draft, objectTypes: null } }],
    ['enabled', { draft: { ...draftResponse().draft, dataSources: [{ ...draftResponse().draft.dataSources[0], enabled: 'yes' }] } }],
    ['cardinality', { draft: draftResponse('invalid-cardinality').draft }],
  ])('rejects malformed draft %s', async (_field, changes) => {
    const { execute, requestAuthenticated } = await fixture()
    requestAuthenticated.mockResolvedValueOnce({ ...draftResponse(), ...changes })
    expect(failure(await execute('ontology_get_draft', {
      project_id: 'project-sales',
    })).error.info?.code).toBe('ONTOLOGY_RUNTIME_INVALID_RESPONSE')
  })

  it('exposes table and column descriptions with their physical names', async () => {
    const { execute, requestAuthenticated } = await fixture()
    const table = { ref: 'dbo.Meeting_Attend', label: 'Meeting_Attend', kind: 'table', description: '会议考勤表' }
    const unnamed = { ref: 'dbo.Other', label: 'Other', kind: 'table' }
    const field = { name: 'onsite_status', label: 'onsite_status', type: 'boolean', description: '是否在现场，1 在现场，0 不在现场', required: false }
    const id = { name: 'id', label: 'id', type: 'string', required: true }
    requestAuthenticated.mockResolvedValueOnce({
      dataSourceId: 'source-1', resources: [table, unnamed],
      token: 'private-token',
    })
    const resources = await execute('ontology_inspect_data_source', {
      project_id: 'project-sales', data_source_id: 'source-1',
    })
    const catalog = { dataSourceId: 'source-1', resources: [table, unnamed] }
    expect(value(resources)).toEqual(catalog)
    requestAuthenticated.mockResolvedValueOnce({
      dataSourceId: 'source-1', resource: { ...table, connectionRef: 'private-reference' },
      fields: [{ ...field, secret: 'private-value' }, id],
    })
    const inspection = await execute('ontology_inspect_data_source', {
      project_id: 'project-sales', data_source_id: 'source-1', resource_ref: table.ref,
    })
    const expected = { dataSourceId: 'source-1', resource: table, fields: [field, id] }
    expect(value(inspection)).toEqual(expected)
    expect(inspection.content).toEqual([{ type: 'text', text: JSON.stringify(expected) }])
    expect(requestAuthenticated).toHaveBeenLastCalledWith({
      method: 'POST', path: '/api/runtime/projects/project-sales/data-sources/inspect',
      body: { dataSourceId: 'source-1', resourceRef: table.ref },
    }, expect.any(AbortSignal))
  })

  it('updates existing bindings using the latest revision and preserves the confirmed update counts', async () => {
    const { execute, requestAuthenticated } = await fixture()
    const response = draftResponse()
    const bindings = [{
      objectTypeId: 'object-order', resourceRef: 'orders', primaryKey: '_id',
      properties: [{ propertyId: 'property-id', sourceField: '_id' }],
    }]
    requestAuthenticated.mockResolvedValueOnce({ ...response, updated: { objectTypes: 1, properties: 1, linkTypes: 0 } })
    expect(value(await execute('ontology_update_draft_bindings', {
      project_id: 'project-sales', expected_updated_at: response.project.updatedAt, bindings,
    }))).toMatchObject({ updated: { objectTypes: 1, properties: 1 } })
    expect(requestAuthenticated).toHaveBeenCalledWith({
      method: 'POST', path: '/api/runtime/projects/project-sales/draft',
      body: { expectedUpdatedAt: response.project.updatedAt, bindings },
    }, expect.any(AbortSignal))
  })

  it('rejects empty binding writes and discovery responses for a different resource', async () => {
    const { execute, requestAuthenticated } = await fixture({ modelingProjectId: 'project-sales' })
    expect(failure(await execute('ontology_update_draft_bindings', {
      project_id: 'project-sales', expected_updated_at: '2026-11-12T10:00:00Z', bindings: [],
    })).error.info?.code).toBe('ONTOLOGY_TOOL_INVALID_ARGUMENT')
    expect(requestAuthenticated).not.toHaveBeenCalled()
    requestAuthenticated.mockResolvedValueOnce({ dataSourceId: 'other-source', resources: [] })
    expect(failure(await execute('ontology_inspect_data_source', {
      project_id: 'project-sales', data_source_id: 'source-1',
    })).error.info?.code).toBe('ONTOLOGY_RUNTIME_INVALID_RESPONSE')
  })

  it('registers the packaged modeling Skill and removes it with its owning plugin', async () => {
    const { ctx, fiber } = await fixture()
    await ctx.plugin(SkillRegistry)
    const skill = await ctx.skills.get('ontology-modeler')
    const raw = await readFile(fileURLToPath(new URL('../assets/ontology-modeler/SKILL.md', import.meta.url)), 'utf8')
    expect(skill).toMatchObject({
      name: 'ontology-modeler', provider: 'ontology-modeler-bundled', source: 'bundled',
      invocation: { modelInvocable: true, userInvocable: true },
    })
    expect(skill?.content).toBe(raw.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/u, '').trim())
    await fiber.dispose()
    expect(await ctx.skills.get('ontology-modeler')).toBeUndefined()
  })
})

function draftResponse(cardinality = 'one-to-many') {
  return {
    project: {
      id: 'project-sales', name: '销售', description: '销售草稿', status: 'active',
      updatedAt: '2026-11-12T10:00:00Z', publishedVersion: 0,
    },
    draft: {
      dataSources: [{
        id: 'source-1', label: '测试数据源', description: '', kind: 'mock',
        connectionRef: 'private-token', enabled: true, readOnly: false,
      }],
      objectTypes: [{
        id: 'object-order', label: '订单', description: '销售订单', dataSourceId: '',
        resourceKind: 'table', resourceRef: '', primaryKey: '', versionProperty: '',
        properties: [{ id: 'property-id', label: '订单 ID', description: '', type: 'string', sourceField: '', required: true }],
      }],
      linkTypes: [{
        id: 'link-orders', label: '订单关联', description: '', sourceType: 'object-order',
        targetType: 'object-order', sourceProperty: 'property-id', targetProperty: 'property-id',
        cardinality,
      }],
      actionTypes: [{
        id: 'action-check', label: '检查订单', description: '', kind: 'function', operation: 'invoke',
        effect: 'read', targetType: 'object-order', executorRef: 'sales.order.check',
        mappings: [{ targetProperty: 'property-id', source: 'parameter', inputName: 'orderId', required: true }],
        requiresConfirmation: false,
      }],
    },
    executors: [{
      key: 'sales.order.check', label: '检查订单', description: '', kind: 'builtin', effect: 'read',
      privateToken: 'private-token',
    }],
  }
}
