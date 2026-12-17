/** Project-only generation shares authenticated file reads and canonical upload IDs. */
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { recordId as id } from './upstream.mjs'

/** Invalid project media input or an inaccessible upload. */
export class ApiError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.status = status
  }
}

/** Shared by project requests and existing image tasks. */
export const requestIdPattern = /^[a-zA-Z0-9-]{8,100}$/u

/** Keep only the file ID. Query parameters and credentials must never reach receipts or the provider. */
function uploadedFileId(raw, platform, tenantId) {
  const url = typeof raw === 'string' && /^(?:https:\/\/|\/api\/file\/)/iu.test(raw) && URL.parse(raw, platform)
  const match = url && /^\/api\/file\/(?:previewImage|dowloadFile)\/([a-f0-9]{24})\/([a-f0-9]{24})$/iu.exec(url.pathname)
  if (!match || url.origin !== new URL(platform).origin || url.username || url.password || match[1] !== tenantId)
    throw new ApiError('参考素材地址必须是当前低代码平台和租户的上传或预览地址。')
  return match[2].toLowerCase()
}

/**
 * @param value - External JSON with project and space IDs.
 * @param action - Only new submissions can allocate a request ID.
 * @returns Validated identifiers and the remaining operation-specific fields.
 */
export function projectRequest(value, action = 'submit') {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !id(value.projectId) || !id(value.spaceId))
    throw new ApiError('请传入有效的项目和空间 ID。')
  const { projectId, spaceId, ...fields } = value
  if (action === 'list') return { scope: { projectId, spaceId }, params: fields }
  const { requestId = action === 'submit' ? randomUUID() : undefined, ...params } = fields
  if (typeof requestId !== 'string' || !requestIdPattern.test(requestId))
    throw new ApiError('请求编号须为 8 至 100 个英文字母、数字或连字符。')
  return { scope: { projectId, spaceId, requestId }, params }
}

/**
 * @param referenceUrls - Fresh low-code upload URLs.
 * @param count - Number of project references before these uploads.
 * @param limit - Selected model's total image allowance.
 * @param platform - Configured JDCloud origin.
 * @param tenantId - Caller tenant.
 * @returns Unique tenant-local file IDs in input order.
 */
export function uploadedImageIds(referenceUrls, count, limit, platform, tenantId) {
  if (!Array.isArray(referenceUrls) || count + referenceUrls.length > limit)
    throw new ApiError(`referenceUrls 须为数组，项目参考图和上传图片合计最多 ${limit} 张。`)
  const referenceFileIds = referenceUrls.map(url => uploadedFileId(url, platform, tenantId))
  if (new Set(referenceFileIds).size !== referenceFileIds.length)
    throw new ApiError('请勿重复传入同一张上传图片。')
  return referenceFileIds
}

/** Normalize typed project uploads before hashing or forwarding any user-supplied addresses.
 * @param content - Text and numbered image, video and audio inputs from video/general.
 * @param platform - Configured JDCloud origin.
 * @param tenantId - Current tenant.
 * @param model - Selected model with its reference limits.
 * @returns Optional text and tenant file IDs in the order of each media type.
 */
export function projectVideoContent(content, platform, tenantId, model) {
  const files = { image_url: [], video_url: [], audio_url: [] }
  if (content === undefined) return files
  if (!Array.isArray(content) || !content.length || content.length > model.maxReferenceAssets + 1)
    throw new ApiError(`content 须为非空数组，最多包括一条文本和 ${model.maxReferenceAssets} 个参考素材。`)
  const roles = { image_url: 'reference_image', video_url: 'reference_video', audio_url: 'reference_audio' }
  for (const item of content) {
    const type = item?.type
    if (type === 'text') {
      if (files.text !== undefined || typeof item.text !== 'string' || !item.text.trim())
        throw new ApiError('content 只允许一条非空文本。')
      files.text = item.text.trim()
      continue
    }
    if (typeof type !== 'string' || !Object.hasOwn(roles, type) || item.role !== roles[type])
      throw new ApiError('请指定匹配的参考图片、视频或音频类型与用途。')
    files[type].push(uploadedFileId(item[type]?.url, platform, tenantId))
  }
  return files
}

/**
 * @param bytes - Image bytes including at least the first 12 bytes.
 * @returns Supported image MIME type or an empty string for unrecognized data.
 */
export function imageMime(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png'
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg'
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
  return ''
}

/**
 * Append authenticated uploads after the resolved project references.
 * @param references - Authorized references, updated in place.
 * @param fileIds - Tenant-local upload IDs.
 * @param transport - Authenticated platform transport.
 * @param platform - Configured JDCloud origin.
 * @param tenant - Current tenant ID.
 */
export async function appendUploadedImages(references, fileIds, transport, platform, tenant) {
  for (const fileId of fileIds) {
    if (references.some(reference => reference.fileId.toLowerCase() === fileId))
      throw new ApiError('项目参考图和上传图片不能重复。')
    const response = await transport(`${platform}/api/file/dowloadFile/${tenant}/${fileId}`, {
      redirect: 'error', signal: AbortSignal.timeout(60_000),
    })
    if (!response.ok || !response.body) {
      await response.body?.cancel()
      throw new ApiError('当前账号无法读取上传的参考图，请检查文件权限。', 403)
    }
    const header = Buffer.alloc(12)
    let length = 0
    for await (const chunk of response.body) {
      if (length < header.length) header.set(chunk.subarray(0, header.length - length), length)
      length += chunk.length
      if (length >= header.length) break
    }
    if (length < header.length || !imageMime(header))
      throw new ApiError('上传的参考图必须是 PNG、JPEG 或 WebP 图片。')
    references.push({ fileId, url: `${platform}/api/file/previewImage/${tenant}/${fileId}` })
  }
}
