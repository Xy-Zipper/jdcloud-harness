/** Run the published Skill's read-only Object tools for one authenticated API reply. */

import type { Context } from '@deepseek-ai/cordis'
import type { OntologySkillCredential, OntologySkillReadScope } from '@deepseek-ai/dsh-api-ontology-auth-controller/types'
import { BlockAssembler, createAssistantMessage, createToolResultMessage, HarnessError, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import { executeToolBatch, ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import { createOntologyReadTools } from '@deepseek-ai/dsh-tool-ontology'

/** Credentials carried by the trusted Go-to-Harness answer request. */
export interface SkillReadAccess extends OntologySkillReadScope {
  readonly credential: OntologySkillCredential
}

/**
 * Complete a bounded sequence of model requests using only the selected Skill's read tools.
 * @param ctx - Host services for model routing and structured reads.
 * @param options - Model input with no delivery credentials.
 * @param access - server-only Skill credential and authorization revision.
 * @param signal - lifetime of the complete answer.
 * @returns Complete text of the model's JSON answer.
 */
export async function answerUsingSkillObjects(
  ctx: Context,
  options: GenerateOptions,
  access: SkillReadAccess,
  signal: AbortSignal,
): Promise<string> {
  const tools = createOntologyReadTools((request, toolSignal) =>
    ctx.ontologyAuthController.readSkillObjects(access, '', access.credential, request, toolSignal), { workflows: false })
  const byName = new Map(tools.map(tool => [tool.name, tool]))
  const pipeline = new ToolExecutionPipeline(ctx, { get: name => byName.get(name) })
  const schemas = tools.map(({ name, description, parameters }) => ({ name, description, parameters }))
  const messages = [...options.messages]
  for (let step = 0; step < 7; step++) {
    signal.throwIfAborted()
    const assembler = new BlockAssembler()
    let bytes = 0
    let stopped = false
    let calledTools = false
    for await (const chunk of ctx.llm.stream({ ...options, messages, ...(step < 6 ? { tools: schemas } : {}) })) {
      signal.throwIfAborted()
      if (chunk.type === 'finish') {
        stopped = chunk.reason.kind === 'stop'
        calledTools = chunk.reason.kind === 'tool-calls'
        continue
      }
      bytes += Buffer.byteLength(JSON.stringify(chunk))
      if (bytes > 256 * 1024) throw new HarnessError('Skill model reply exceeded its size limit', 'SKILL_ANSWER_TOO_LARGE')
      assembler.push(chunk)
    }
    const blocks = assembler.blocks()
    const calls = blocks.filter(block => block.type === 'tool-call')
    if (stopped && calls.length === 0) return blocks.map(block => block.type === 'text' ? block.text : '').join('')
    if (!calledTools || calls.length === 0 || calls.length > 4 || step === 6) break
    const result = await executeToolBatch({ calls, signal }, pipeline, () => 1)
    messages.push(createAssistantMessage({ content: blocks, source: { provider: options.provider, model: options.model } }))
    for (const { callId, result: outcome } of result.results) {
      const oversized = Buffer.byteLength(JSON.stringify(outcome.content)) > 64 * 1024
      messages.push(createToolResultMessage({ callId,
        content: oversized ? [{ type: 'text', text: '查询结果过大，请缩小分页或查询条件。' }] : outcome.content,
        isError: oversized || outcome.isError,
      }))
    }
  }
  throw new HarnessError('Skill model reply did not finish within the read budget', 'SKILL_ANSWER_INCOMPLETE')
}
