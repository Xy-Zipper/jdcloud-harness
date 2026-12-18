/** Deterministic authenticated Runtime provider for the Ontology tool snapshot. */

/** Cordis plugin name. */
export const name = 'ontology-runtime-fixture'

/** Replay Project, published type, and Action-preview reads without network credentials. */
export function apply(ctx) {
  // Forward slashes identify the same directory on Windows and keep quoted runtime paths portable.
  ctx.on('agent/created', ({ agent }) => {
    agent.session.append('working-directory/change', { cwd: process.cwd().replaceAll('\\', '/') })
  })
  const draft = {
    dataSources: [{ id: 'source-orders', label: 'Orders', description: '', kind: 'mock', enabled: true, readOnly: false }], objectTypes: [], linkTypes: [], actionTypes: [],
  }
  let updatedAt = '2026-11-12T10:00:00Z'
  const project = () => ({
    id: 'project-sales', name: 'Sales Operations', description: 'Published sales ontology',
    status: 'active', updatedAt, publishedVersion: 1,
  })
  // Published membership is independent of the draft changes below.
  const documentType = {
    id: 'object-document', label: 'Business document', description: '',
    primaryKey: { id: 'documentId', label: 'Document id', type: 'string', sourceField: '_id' },
  }
  const classificationRule = {
    id: 'rule_order_document', label: 'Orders are business documents',
    sourceTypeId: 'object-order', targetTypeId: documentType.id, enabled: true,
  }
  ctx.provide('ontologyAuthController', {
    currentModelingContext: () => Promise.resolve(undefined),
    requestAuthenticated(request) {
      if (request.method === 'GET' && request.path === '/api/runtime/projects/project-sales/workflows') {
        return Promise.resolve({ items: [{ id: 'notify', name: 'Review', description: 'Review requests by area', version: 1, inputs: [{ key: 'area', label: 'Area', type: 'string', required: true }] }] })
      }
      if (request.method === 'POST' && request.path === '/api/runtime/projects/project-sales/workflows/notify/requests'
        && request.body.inputs.area === 'East' && request.body.version === 1 && request.body.idempotencyKey) {
        return Promise.resolve({ id: 'wfrequest_demo', status: 'pending' })
      }
      if (request.method === 'GET' && request.path === '/api/runtime/projects/project-sales/workflow-requests/wfrequest_demo') {
        return Promise.resolve({ id: 'wfrequest_demo', status: 'approved', workflowId: 'notify', version: 1, run: { id: 'run_demo', status: 'queued' } })
      }
      if (request.path === '/api/runtime/projects/project-sales/data-sources/inspect') {
        const resource = { ref: 'orders', label: 'Orders', kind: 'collection', description: '销售订单表' }
        if (request.body.resourceRef === resource.ref) {
          return Promise.resolve({
            dataSourceId: 'source-orders',
            resource,
            fields: [
              { name: '_id', label: '_id', type: 'string', required: true, description: '订单主键' },
              { name: 'status', label: 'status', type: 'string', required: false },
            ],
          })
        }
        return Promise.resolve({
          dataSourceId: 'source-orders',
          resources: [resource],
        })
      }
      if (request.path === '/api/runtime/projects/project-sales/draft') {
        if (request.method === 'GET') return Promise.resolve({ project: project(), draft, executors: [] })
        if (request.method === 'POST') {
          if (request.body.expectedUpdatedAt !== updatedAt) throw new Error('runtime_draft_conflict')
          if (request.body.bindings !== undefined) {
            for (const binding of request.body.bindings) {
              const object = draft.objectTypes.find(item => item.id === binding.objectTypeId)
              if (object === undefined) throw new Error('missing Object')
              object.resourceRef = binding.resourceRef
              object.primaryKey = binding.primaryKey
              for (const property of binding.properties) {
                const existing = object.properties.find(item => item.id === property.propertyId)
                if (existing === undefined) throw new Error('missing Property')
                existing.sourceField = property.sourceField
              }
            }
            updatedAt = '2026-11-12T10:02:00Z'
            return Promise.resolve({
              project: project(), draft, executors: [],
              updated: { objectTypes: 1, properties: 1, linkTypes: 0 },
            })
          }
          const additions = request.body.objectTypes ?? []
          draft.objectTypes.push(...additions)
          updatedAt = '2026-11-12T10:01:00Z'
          return Promise.resolve({
            project: project(), draft, executors: [],
            added: { objectTypes: additions.length, properties: 0, linkTypes: 0, actionTypes: 0 },
          })
        }
      }
      if (request.method === 'GET' && request.path === '/api/runtime/projects') {
        return Promise.resolve({
          projects: [{
            id: 'project-sales',
            name: 'Sales Operations',
            description: 'Published sales ontology',
            releaseVersion: '2026.10.10',
          }],
        })
      }
      if (request.method === 'GET' && request.path === '/api/runtime/projects/project-sales/objects') {
        return Promise.resolve({
          objects: [{
            id: 'object-order', label: 'Order', description: 'Sales order',
            primaryKey: { id: 'orderId', label: 'Order id', type: 'string', sourceField: '_id' },
          }, documentType],
          rules: [classificationRule],
        })
      }
      if (request.method === 'POST' && request.path === '/api/runtime/projects/project-sales/objects/object-order/query') {
        return Promise.resolve({
          records: [{
            objectTypeId: 'object-order', primaryKey: 'order-snapshot', properties: { orderId: 'order-snapshot' },
            inferredTypes: [{
              id: documentType.id, label: documentType.label, sourceTypeId: classificationRule.sourceTypeId,
              ruleId: classificationRule.id, ruleLabel: classificationRule.label,
            }],
          }],
          page: request.body.page, pageSize: request.body.pageSize, total: 1,
        })
      }
      if (request.method === 'GET' && request.path === '/api/runtime/action-invocations/invocation-snapshot') {
        return Promise.resolve({
          invocationId: 'invocation-snapshot',
          projectId: 'project-sales',
          actionTypeId: 'action-update-order',
          actionKind: 'object',
          expiresAt: '2099-10-10T23:00:00Z',
          requiresConfirmation: true, requiresAdminReview: true,
          summary: 'Update order order-snapshot',
          affectedObjects: [{ objectTypeId: 'object-order', primaryKey: 'order-snapshot' }],
          status: 'prepared',
        })
      }
      if (request.method === 'POST' && request.path === '/api/runtime/action-invocations/invocation-snapshot/execute' && request.body === undefined) {
        return Promise.resolve({ invocationId: 'invocation-snapshot', projectId: 'project-sales', status: 'pending', requestId: 'action-snapshot' })
      }
      throw new Error(`ontology-runtime-fixture: unexpected request ${request.method} ${request.path}`)
    },
  })
}
