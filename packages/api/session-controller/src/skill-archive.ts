/** Bounded ZIP expansion for Skill installations. */

import { unzipSync } from 'fflate'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import {
  SKILL_INSTALL_MAX_ARCHIVE_BYTES, SKILL_INSTALL_MAX_FILES, SKILL_INSTALL_MAX_FILE_BYTES, SKILL_INSTALL_MAX_TOTAL_BYTES,
  type SkillInstallFile,
} from './types.ts'

/**
 * Expand one bounded Skill ZIP and remove its optional wrapping directory.
 * @param archive - Exact compressed bytes.
 * @returns Encoded paths relative to the directory containing SKILL.md.
 * @throws RemoteError when the archive is invalid, ambiguous, or exceeds a limit.
 */
export function skillFilesFromZip(archive: Uint8Array): readonly SkillInstallFile[] {
  if (archive.byteLength === 0 || archive.byteLength > SKILL_INSTALL_MAX_ARCHIVE_BYTES) {
    throw invalidArchive('the Skill ZIP is empty or exceeds the compressed size limit')
  }
  const names = new Set<string>()
  let declaredBytes = 0
  let expanded: Record<string, Uint8Array>
  try {
    expanded = unzipSync(archive, {
      filter: (file) => {
        if (file.name.endsWith('/')) return false
        if (!isArchiveFilePath(file.name)) throw invalidArchive('the Skill ZIP contains an invalid path')
        if (file.name.startsWith('__MACOSX/') || file.name.split('/').at(-1) === '.DS_Store') return false
        const key = file.name.toLowerCase()
        if (names.has(key)) throw invalidArchive('the Skill ZIP contains repeated paths')
        names.add(key)
        declaredBytes += file.originalSize
        if (names.size > SKILL_INSTALL_MAX_FILES || file.originalSize > SKILL_INSTALL_MAX_FILE_BYTES
          || declaredBytes > SKILL_INSTALL_MAX_TOTAL_BYTES) {
          throw invalidArchive('the Skill ZIP exceeds the expanded file limits')
        }
        return true
      },
    })
  } catch (error: unknown) {
    if (error instanceof RemoteError) throw error
    throw invalidArchive('the Skill file must contain a valid ZIP archive', error)
  }
  const entries = Object.entries(expanded)
  const skillPaths = entries.filter(([path]) => path === 'SKILL.md' || path.endsWith('/SKILL.md'))
  const skillPath = skillPaths[0]?.[0]
  if (skillPaths.length !== 1 || skillPath === undefined) {
    throw invalidArchive('the Skill ZIP must contain exactly one SKILL.md')
  }
  const root = skillPath.slice(0, -'SKILL.md'.length)
  let expandedBytes = 0
  return entries.map(([path, content]) => {
    if (!path.startsWith(root)) throw invalidArchive('every ZIP file must be inside the Skill folder')
    expandedBytes += content.byteLength
    if (content.byteLength > SKILL_INSTALL_MAX_FILE_BYTES || expandedBytes > SKILL_INSTALL_MAX_TOTAL_BYTES) {
      throw invalidArchive('the Skill ZIP exceeds the expanded file limits')
    }
    return { path: path.slice(root.length), contentBase64: Buffer.from(content).toString('base64') }
  }).sort((left, right) => left.path.localeCompare(right.path))
}

function invalidArchive(message: string, cause?: unknown): RemoteError {
  return new RemoteError('skill/invalid', message, { reason: 'invalid-archive' }, { cause })
}

function isArchiveFilePath(path: string): boolean {
  return !path.includes('\\') && !path.includes('\0')
    && path.split('/').every(segment => segment.length > 0 && segment !== '.' && segment !== '..')
}
