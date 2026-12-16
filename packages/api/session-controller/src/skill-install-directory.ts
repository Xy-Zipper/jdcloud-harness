/** Serialize Skill folder swaps and recover a previous installation left by an interrupted swap. */

import { lstat, rename, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'

/**
 * Publish a fully written staging directory under its final Skill name.
 * @param staged - Private sibling directory whose files have been validated and written.
 * @param target - Absolute direct child of the authorized canonical Skill directory.
 * @param replaceExisting - Permission to replace the same name.
 * @param signal - Cancellation before the folder swap begins.
 * @param cleanupFailure - Reporter for a retained hidden backup after a successful swap.
 */
export async function publishSkillDirectory(
  staged: string,
  target: string,
  replaceExisting: boolean,
  signal: AbortSignal,
  cleanupFailure: (error: unknown) => void,
): Promise<void> {
  await withFileLock(target, async () => {
    signal.throwIfAborted()
    const previous = backupPath(target)
    const replacing = await recover(target, previous)
    if (replacing && !replaceExisting) {
      const name = basename(target)
      throw new RemoteError('skill/already-exists', 'a skill with this name already exists', { name })
    }
    signal.throwIfAborted()
    if (replacing) await rename(target, previous)
    try {
      await rename(staged, target)
    } catch (error: unknown) {
      if (replacing) {
        try {
          await rename(previous, target)
        } catch (restoreError: unknown) {
          throw new AggregateError([error, restoreError], 'Skill replacement failed and the previous folder is in its backup')
        }
      }
      throw error
    }
    if (replacing) await rm(previous, { recursive: true, force: true }).catch(cleanupFailure)
  }, { signal })
}

/**
 * Remove a named Skill under the same lock used for installation.
 * @param target - Absolute direct child of the authorized canonical Skill directory.
 * @param signal - Cancellation before removing the named Skill.
 * @returns Whether a Skill folder was present and removed.
 */
export function removeSkillDirectory(target: string, signal: AbortSignal): Promise<boolean> {
  return withFileLock(target, async () => {
    signal.throwIfAborted()
    if (!await recover(target, backupPath(target))) return false
    signal.throwIfAborted()
    await rm(target, { recursive: true, force: false })
    return true
  }, { signal })
}

function backupPath(target: string): string {
  return join(dirname(target), '.' + basename(target) + '.previous')
}

async function recover(target: string, previous: string): Promise<boolean> {
  const current = await existsAsDirectory(target)
  if (!await existsAsDirectory(previous)) return current
  if (current) await rm(previous, { recursive: true, force: false })
  else await rename(previous, target)
  return true
}

async function existsAsDirectory(path: string): Promise<boolean> {
  try {
    const info = await lstat(path)
    if (!info.isDirectory()) {
      throw new RemoteError('skill/invalid', 'the Skill target is not a regular directory', { reason: 'path' })
    }
    return true
  } catch (error: unknown) {
    if (error instanceof Error && Reflect.get(error, 'code') === 'ENOENT') return false
    throw error
  }
}
