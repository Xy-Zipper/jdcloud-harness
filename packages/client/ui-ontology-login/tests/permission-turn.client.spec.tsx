// @vitest-environment jsdom
import { expect, it } from 'vitest'
import { ConversationNodeAssembler, type ConversationTimelineSnapshot } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session/types'
import { permissionTurn } from '../src/client/permission-turn.tsx'

/** A visible row and its notice must come from the same successful read in the same turn. */
function replay() {
  let current: ConversationTimelineSnapshot | undefined
  const target = 'permissions'
  const assembler = new ConversationNodeAssembler(
    { entries: () => [permissionTurn], fallbackEntry: () => undefined },
    { entries: () => [{ target, create: () => ({
      empty: null,
      replace: ({ timeline }) => { current = timeline; return null },
      apply: ({ timeline }) => { current = timeline; return null },
    }) }] },
  )
  assembler.activateTarget(target)
  const entries: Array<{ type: 'event'; event: SessionEvent }> = []
  function add(type: SessionEvent['type'], data: object, source?: number) {
    const seq = SessionSeq(entries.length + 1)
    entries.push({ type: 'event', event: {
      type, data, time: seq, seq,
      ...(source === undefined ? {} : { surfaceOp: 'append', sourceEventSeqs: [SessionSeq(source)] }),
    } as SessionEvent })
    return seq
  }
  function read(turn: number, properties: object, masked: boolean, tool = 'ontology_query_objects', objectTypeId = 'supplier') {
    if (!entries.some(entry => entry.event.type === 'turn/start' && entry.event.data.turn === turn)) add('turn/start', { turn })
    const call = add('tool/call', { turn, name: tool })
    const record = { objectTypeId, properties }
    const text = JSON.stringify({
      ...(tool === 'ontology_get_object' ? { record } : { records: [record] }),
      permissionNotice: {
        projectId: 'p', objectId: 'supplier', objectLabel: '供应商', rowsRestricted: true, hiddenFields: true, canRequest: true,
        fields: masked ? [
          { id: 'address', label: '地址', level: 'masked' }, { id: 'phone', label: '电话', level: 'masked' },
          { id: 'contact', label: '负责人', level: 'masked' }, { id: 'other', label: '其他', level: 'schema' },
        ] : [],
      },
    })
    add('tool/result', { turn, message: { content: [{ type: 'text', text }] } }, call)

  }
  return {
    read,
    finish: () => {
      assembler.replaceWindow(entries, false)
      assembler.flush()
      return (turn: number) => current?.turns.get(turn)?.data.get('ontology-permission-notices')?.notices[0]?.maskedRows
    },
  }
}

it('restores the exact masked values following grant and revocation, even if the assistant omits them', () => {
  const { read, finish } = replay()
  const partial = { address: '甲***乙', phone: '***1234', other: 'schema only', note: 'private' }
  read(1, partial, true)
  read(1, {}, true, 'ontology_run_rule')
  read(2, { address: 'original address', phone: 'original phone' }, false)
  read(3, partial, true)
  read(4, { phone: '***' }, true, 'ontology_get_object')
  const rows = finish()
  expect(rows(1)).toEqual([[{ id: 'address', label: '地址', value: '甲***乙' }, { id: 'phone', label: '电话', value: '***1234' }]])
  expect(rows(2)).toEqual([])
  expect(rows(3)).toEqual(rows(1))
  expect(rows(4)).toEqual([[{ id: 'phone', label: '电话', value: '***' }]])
})

it('does not extract values from unrelated tools, rule output, or another object', () => {
  const { read, finish } = replay()
  read(1, { phone: 'private' }, true, 'unrelated')
  read(2, { phone: 'private' }, true, 'ontology_run_rule')
  read(3, { phone: 'private' }, true, 'ontology_query_objects', 'school')
  read(4, { phone: null, address: '甲***乙' }, true, 'ontology_traverse_link')
  const rows = finish()
  expect(rows(1)).toBeUndefined()
  expect(rows(2)).toEqual([])
  expect(rows(3)).toEqual([])
  expect(rows(4)).toEqual([[{ id: 'address', label: '地址', value: '甲***乙' }]])
})
