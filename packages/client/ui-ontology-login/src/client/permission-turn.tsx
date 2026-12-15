/** Show verified Ontology read limits beside the closing reply. */

import type { Context } from '@deepseek-ai/cordis'
import { readOntologyPermissionNotice, type OntologyPermissionNotice } from '@deepseek-ai/dsh-api-ontology-auth-controller/types'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type { ConversationNodeDefinition } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { isAppendSurfaceEvent } from '@deepseek-ai/dsh-session/surface'
import { NS } from './locales.ts'
import css from './permission-turn.module.css'

const key = 'ontology-permission-notices'
const readTools = new Set(['ontology_query_objects', 'ontology_get_object', 'ontology_traverse_link', 'ontology_run_rule'])

interface PermissionTurn {
  readonly turn: number
  readonly callSeqs: ReadonlySet<number>
  readonly notices: readonly OntologyPermissionNotice[]
}

declare module '@deepseek-ai/dsh-client-ui-conversation/client' {
  interface ConversationTurnDataMap {
    'ontology-permission-notices': PermissionTurn
  }
}

const definition: ConversationNodeDefinition<PermissionTurn> = {
  kind: key,
  match(event) {
    if (event.type === 'turn/start') return { id: String(event.data.turn), role: 'start' }
    if (event.type === 'tool/call' && readTools.has(event.data.name)) return { id: String(event.data.turn), role: 'update' }
    if (event.type === 'tool/result' && isAppendSurfaceEvent(event) && event.data.message.isError !== true) {
      const block = event.data.message.content[0]
      if (block?.type === 'text' && /"permissionNotices?":/.test(block.text)) return { id: String(event.data.turn), role: 'update' }
    }
    return null
  },
  start(_context, { event }) {
    if (event.type !== 'turn/start') throw new Error('Ontology permission notice requires turn/start')
    return { turn: event.data.turn, callSeqs: new Set<number>(), notices: [] }
  },
  update({ state }, { event }) {
    if (event.type === 'tool/call') return { ...state, callSeqs: new Set([...state.callSeqs, event.seq]) }
    // Read the actual structured tool result, never the assistant's prose or another tool's output.
    if (event.type !== 'tool/result' || !event.sourceEventSeqs?.some(seq => state.callSeqs.has(seq))) return state
    const block = event.data.message.content[0]
    if (block?.type !== 'text') return state
    let result: unknown
    try {
      result = JSON.parse(block.text)
    } catch (_invalidRecordedResult) {
      // A malformed historical result has no reliable permission notice.
      return state
    }
    if (typeof result !== 'object' || result === null) return state
    const multiple: unknown = Reflect.get(result, 'permissionNotices')
    const notices = [...state.notices]
    for (const raw of Array.isArray(multiple) ? multiple : [Reflect.get(result, 'permissionNotice')]) {
      const notice = readOntologyPermissionNotice(raw)
      if (notice && !notices.some(item => item.projectId === notice.projectId && item.objectId === notice.objectId)) notices.push(notice)
    }
    return notices.length === state.notices.length ? state : { ...state, notices }
  },
  buildLocationData({ state }, scope, previous) {
    if (scope !== 'turn' || state === undefined || state.notices.length === 0) return null
    if (previous?.kind === 'turn' && previous.key === key && previous.value === state) return previous
    return { kind: 'turn', turn: state.turn, key, value: state }
  },
}

interface RequestNavigation { readonly workbench: string; readonly embeddedWorkbench: boolean }

function requestUrl(workbench: string, notice: OntologyPermissionNotice, kind: 'rows' | 'field'): string {
  const url = new URL('/permission-requests', workbench)
  const params = new URLSearchParams({ projectId: notice.projectId, objectId: notice.objectId, kind })
  const field = notice.fields.length === 1 ? notice.fields[0] : undefined
  if (kind === 'field' && field !== undefined) params.set('propertyId', field.id)
  url.search = params.toString()
  return url.href
}

function PermissionNotices({ turn, workbench, embeddedWorkbench, t }: PropsRuntime<'conversation.chat.turnTail'>
  & PropsLocale<typeof NS> & InjectFace<RequestNavigation>) {
  const notices = turn.data.get(key)?.notices
  if (notices === undefined) return null
  const target = embeddedWorkbench ? '_top' : '_blank'
  return (
    <aside className={css.notice} aria-label={t('permissionNoticeTitle')} data-ontology-permission-notice="">
      <strong>{t('permissionNoticeTitle')}</strong>
      {notices.map(notice => (
        <div className={css.object} key={notice.projectId + '/' + notice.objectId}>
          <span>{t('permissionNoticeObject', { object: notice.objectLabel })}</span>
          {notice.rowsRestricted && <div>{t('permissionNoticeRows')}</div>}
          {notice.fields.length > 0 && <div>{t('permissionNoticeFields', { fields: notice.fields.map(field => field.label).join(t('permissionNoticeSeparator')) })}</div>}
          {notice.hiddenFields && <div>{t('permissionNoticeHidden')}</div>}
          {notice.canRequest ? (
            <div className={css.links}>
              {notice.fields.length > 0 && <a href={requestUrl(workbench, notice, 'field')} target={target} rel="noopener noreferrer">{t('permissionNoticeAskFields')}</a>}
              {notice.rowsRestricted && <a href={requestUrl(workbench, notice, 'rows')} target={target} rel="noopener noreferrer">{t('permissionNoticeAskRows')}</a>}
            </div>
          ) : (notice.rowsRestricted || notice.fields.length > 0) && <div>{t('permissionNoticeSignIn')}</div>}
        </div>
      ))}
    </aside>
  )
}

/**
 * Register the permission notice and link to the workbench authorized for this deployment.
 * @param ctx - turn and slot services in the Ontology client.
 * @param parentOrigin - existing management iframe's exact origin when present.
 */
export function installPermissionNotices(ctx: Context, parentOrigin?: string): void {
  const workbench = new URL(parentOrigin ?? window.location.origin)
  // Direct local Harness uses a separate Vite port. Mounted deployments use the public workbench origin.
  if (parentOrigin === undefined && workbench.port === '3080' && new URL(document.baseURI).pathname === '/') workbench.port = '9537'
  ctx.effect(() => ctx.uiConversation.events.register(definition))
  ctx.effect(() => ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
    name: 'conversation.chat.turnTail', id: key, locale: NS,
    inject: () => ({ workbench: workbench.origin, embeddedWorkbench: parentOrigin !== undefined }),
  }, PermissionNotices)))
}
