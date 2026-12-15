/** Rebuilds model context after authorization changes so follow-ups can resolve earlier user references. */

import { createUserMessage, type TextBlock } from '@deepseek-ai/dsh-llm'
import type { Session, SessionSeq } from '@deepseek-ai/dsh-session'

const permissionChangeSummary = 'Ontology data permissions changed. Query current data again before answering.'
const permissionChangeInstruction = [
  permissionChangeSummary,
  'Use the earlier user messages below to resolve references in follow-up questions.',
  'Re-read the referenced record under current permissions and report if it is unavailable.',
].join(' ')

/** Match tools whose output depends on the current Object and Action permissions.
 * @param name - registered tool name recorded in history.
 * @returns whether the tool reads protected Object or Action data.
 */
export function isOntologyObjectTool(name: string): boolean {
  return /^ontology_(?:list_objects|describe_object|query_objects|get_object|traverse_link|run_rule)$/.test(name)
    || /^ontology_(?:describe_action|prepare_action|execute_action|list_workflows|request_workflow|get_workflow_request)$/.test(name)
}

/**
 * Retain user text for follow-ups and replace earlier results in the model context.
 * @param session - attached agent Session while its driver is quiescent.
 * @returns the sequence of the replacement when the Session had earlier context.
 */
export function resetOntologyObjectHistory(session: Session): SessionSeq | undefined {
  const nodes = [...session.surface.nodes]
  // oxlint-disable-next-line typescript/no-deprecated -- Read only the surviving head to preserve the system prompt.
  if (nodes[0] !== undefined && session.eventAt(nodes[0])?.type === 'system/message') nodes.shift()
  const startSeq = nodes[0]
  const endSeq = nodes.at(-1)
  if (startSeq === undefined || endSeq === undefined) return undefined
  const content: TextBlock[] = [{ type: 'text', text: permissionChangeInstruction }]
  for (const message of session.deriveMessages()) {
    if (message.role !== 'user') continue
    const { source } = message
    let blocks = message.content
    if (source.kind !== 'user') {
      if (source.kind !== 'ontology-project' || source.form !== 'notice' || source.summary !== permissionChangeSummary) continue
      // The first block is the instruction. The following blocks hold retained user text.
      blocks = blocks.slice(1)
    }
    for (const block of blocks) {
      if (block.type === 'text') content.push({ type: 'text', text: block.text })
    }
  }
  return session.append('user/message', createUserMessage({
    source: { kind: 'ontology-project', form: 'notice', summary: permissionChangeSummary },
    content,
  }), { surfaceOp: { op: 'replace', startSeq, endSeq }, sourceEventSeqs: nodes }).seq
}
