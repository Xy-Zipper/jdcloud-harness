/** Browser-safe request and result vocabulary for Ontology Runtime authentication. */

import type { UserMessage } from '@deepseek-ai/dsh-llm'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    'ontology/auth-required': { readonly reason: 'missing' | 'expired' }
    'ontology/auth-failed': { readonly code: string | null; readonly status: number | null }
    'ontology/session-import-failed': { readonly code: string | null; readonly status: number | null }
    'ontology/validation-failed': { readonly code: string | null; readonly status: number | null }
    'ontology/logout-failed': { readonly code: string | null; readonly status: number | null }
    'ontology/administrator-required': { readonly capability: 'danger-full-access' }
    'ontology/external-project-forbidden': { readonly projectId: string }
    'ontology/authorization-changed': { readonly resolution: 'retry' }
  }
}

/** Account kinds returned by the Ontology Runtime identity API. */
export type OntologyAccountType = 'admin' | 'member'

/** Stable Ontology identity resolved from one Runtime Session. */
export interface OntologyRuntimeIdentity {
  readonly userId: string
  readonly username: string
  readonly displayName: string
  readonly accountType: OntologyAccountType
  readonly authorizationVersion: string
}

/** Password-login request sent from the browser to the Host. */
export interface OntologyLoginRequest {
  readonly username: string
  readonly password: string
}

/** Project selected by an authenticated management page for draft modeling. */
export interface OntologyModelingContext {
  readonly projectId: string
  readonly projectName: string
  readonly mode: 'modeling'
}

/** Project selected for published business queries in the full assistant. */
export interface OntologyRuntimeContext {
  readonly projectId: string
  readonly projectName: string
  readonly mode: 'runtime'
}

/** Management selection shared by the full assistant and draft-modeling assistant. */
export type OntologyProjectContext = OntologyModelingContext | OntologyRuntimeContext

/** Runtime tokens transferred from an authenticated Ontology management page. */
export interface OntologyRuntimeSessionTransfer {
  readonly accessToken: string
  readonly accessTokenExpiresAt: string
  readonly refreshToken: string
  readonly refreshTokenExpiresAt: string
  readonly user: OntologyRuntimeIdentity
  readonly context?: OntologyProjectContext
}

/** Host-only request to one fixed Ontology Runtime endpoint. */
export interface OntologyAuthenticatedRequest {
  readonly method: 'GET' | 'POST' | 'DELETE'
  readonly path: `/api/runtime/${string}`
  readonly body?: Readonly<Record<string, unknown>>
}

/** Server-only credentials for one published Skill entry. */
export interface OntologySkillCredential {
  readonly key?: string
  readonly keyId?: string
  readonly apiKey?: string
  readonly login?: { readonly projectId: string; readonly sessionToken?: string; readonly standalone?: boolean }
}

/** Release and authorization revision checked on each structured Skill read. */
export interface OntologySkillReadScope {
  readonly skillId: string
  readonly projectId: string
  readonly version: number
  readonly authorizationVersion: string
}

/** Redacted authentication state returned to the browser. */
export type OntologyAuthStatus =
  | {
    readonly authenticated: false
    readonly baseUrl: string
  }
  | {
    readonly authenticated: true
    readonly baseUrl: string
    readonly user: OntologyRuntimeIdentity
    readonly context?: OntologyProjectContext
  }

/** A validated import can keep the browser's selected conversation within its previous scope. */
export type OntologyRuntimeSessionImport = Extract<OntologyAuthStatus, { readonly authenticated: true }> & {
  readonly preserveSelection: boolean
}

/** Wire name for the Ontology RAGFlow search tool and its durable citation presentation. */
export const ONTOLOGY_KNOWLEDGE_TOOL = 'ontology_search_knowledge'
/** Maximum question length in Unicode code points accepted by Runtime knowledge search. */
export const ONTOLOGY_KNOWLEDGE_QUESTION_LIMIT = 2000

/** Optional controls for a signed-in user's project search. The server owns the project scope. */
export interface OntologyKnowledgeOptions {
  readonly describe?: boolean
  readonly filters?: readonly { field: string; operator: string; value: string }[]
}

/** A file or authorized object value associated with this precise source. */
export interface OntologyKnowledgeAttribute {
  readonly field: string
  readonly label: string
  readonly value: string
}

function readSourceAttributes(input: unknown): OntologyKnowledgeAttribute[] | undefined {
  if (!Array.isArray(input) || input.length > 64) return undefined
  const values: OntologyKnowledgeAttribute[] = []
  for (const item of input) {
    const attribute: unknown = item
    if (!attribute || typeof attribute !== 'object') return undefined
    const field = Reflect.get(attribute, 'field')
    const label = Reflect.get(attribute, 'label')
    const value = Reflect.get(attribute, 'value')
    if (typeof field !== 'string' || !field || typeof label !== 'string' || typeof value !== 'string') return undefined
    values.push({ field, label, value })
  }
  return values
}

/** An authorized excerpt with the same dataset and document keys used in Ontology slice datasets. */
export interface OntologyKnowledgeSource {
  readonly citationId: string
  readonly projectId: string
  readonly fileId: string
  readonly fileName: string
  readonly attributes?: readonly OntologyKnowledgeAttribute[]
  /** Original's location within Ontology. */
  readonly 'ontology-file-path'?: string
  readonly knowledgeBaseId: string
  readonly documentId: string
  readonly chunkId: string
  readonly mediaType: string
  readonly nodeIds: readonly string[]
  readonly text: string
  readonly page?: number
}

const retrievalNoticePrefix = 'RAGFlow retrieval for turn '

/** @param turn - The turn owning the automatic search. @returns The recorded Ontology notice summary. */
export function ontologyKnowledgeNotice(turn: number): string { return retrievalNoticePrefix + String(turn) }

/**
 * Read the owning turn without decoding the stored excerpts.
 * @param source - Message attribution from the conversation log.
 * @returns The turn when the attribution is an automatic retrieval notice.
 */
export function ontologyKnowledgeTurn(source: UserMessage['source']): number | undefined {
  if (source.kind !== 'ontology-project' || source.form !== 'notice' || !source.summary.startsWith(retrievalNoticePrefix)) return undefined
  const turn = Number(source.summary.slice(retrievalNoticePrefix.length))
  return Number.isSafeInteger(turn) && turn >= 1 && source.summary === ontologyKnowledgeNotice(turn) ? turn : undefined
}

/**
 * Recover verified citations stored in an automatic retrieval notice.
 * @param message - An appended message from the conversation log.
 * @returns The recorded citations when the notice and evidence are valid.
 */
export function readOntologyKnowledgeContext({ source, content }: UserMessage): OntologyKnowledgeSource[] | undefined {
  const payload = content[1]
  if (ontologyKnowledgeTurn(source) === undefined || payload?.type !== 'text') return undefined
  let value: unknown
  try { value = JSON.parse(payload.text) } catch (_invalidJson) { return undefined }
  return readOntologyKnowledgeSources(value)
}

/**
 * Validate a source array from Runtime or stored tool presentation data.
 * @param value - Untrusted JSON array.
 * @returns Parsed citations, or undefined when the payload cannot be interpreted.
 */
export function readOntologyKnowledgeSources(value: unknown): OntologyKnowledgeSource[] | undefined {
  if (!Array.isArray(value) || value.length > 8) return undefined
  const sources: OntologyKnowledgeSource[] = []
  const id = (text: unknown): text is string => typeof text === 'string' && /^[a-zA-Z0-9_-]{1,128}$/u.test(text)
  for (const item of value) {
    const source: unknown = item
    if (typeof source !== 'object' || source === null || Array.isArray(source)) return undefined
    const { citationId, projectId, fileId, fileName, knowledgeBaseId, documentId, chunkId, mediaType, nodeIds, text, page } =
      source as Record<string, unknown>
    const originalPath = Reflect.get(source, 'ontology-file-path')
    const rawAttributes = Reflect.get(source, 'attributes')
    const attributes = readSourceAttributes(rawAttributes)
    if (rawAttributes !== undefined && attributes === undefined) return undefined
    if (!id(citationId) || !/^R-[a-f0-9]{10}$/u.test(citationId)
      || !id(projectId) || !id(fileId) || !id(knowledgeBaseId) || !id(documentId)
      || typeof chunkId !== 'string' || chunkId === ''
      || typeof fileName !== 'string' || typeof mediaType !== 'string' || typeof text !== 'string'
      || !Array.isArray(nodeIds) || !nodeIds.every(id)
      || (page !== undefined && (typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1))) return undefined
    sources.push({ citationId, projectId, fileId, fileName, knowledgeBaseId, documentId, chunkId, mediaType, nodeIds, text,
      ...(attributes === undefined ? {} : { attributes }),
      ...(typeof originalPath === 'string' && originalPath.startsWith('/') ? { 'ontology-file-path': originalPath } : {}),
      ...(page === undefined ? {} : { page }) })
  }
  return sources
}
export { readOntologyPermissionNotice } from './permission-notice.ts'
export type { OntologyPermissionNotice } from './permission-notice.ts'
