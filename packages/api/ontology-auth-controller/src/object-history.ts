/** Authorization changes replace the model's history while preserving the user's transcript. */

import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionSeq } from '@deepseek-ai/dsh-session'

/** Match tools whose output depends on the current Object and Action permissions.
 * @param name - registered tool name recorded in history.
 * @returns whether the tool reads protected Object or Action data.
 */
export function isOntologyObjectTool(name: string): boolean {
  return /^ontology_(?:list_objects|describe_object|query_objects|get_object|traverse_link|describe_action|prepare_action|execute_action)$/
    .test(name)
}

/**
 * Shadow prior conversation messages and compacted data without changing the transcript or Session ID.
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
  const summary = 'Ontology data permissions changed. Query current data again before answering.'
  return session.append('user/message', createUserMessage({
    source: { kind: 'ontology-project', form: 'notice', summary },
    content: [{ type: 'text', text: summary }],
  }), { surfaceOp: { op: 'replace', startSeq, endSeq }, sourceEventSeqs: nodes }).seq
}
