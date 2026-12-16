/** Discover and read Skill packages explicitly chosen or dropped in the browser. */

import type { SkillInstallContent } from '@deepseek-ai/dsh-api-session-controller/types'
import type { SkillKey } from './locales.ts'

// Browser preflight mirrors the Host limits. Each package is validated again at installation.
const MAX_FILES = 128
const MAX_FILE_BYTES = 5 * 1024 * 1024
const MAX_TOTAL_BYTES = 20 * 1024 * 1024
const MAX_ZIP_BYTES = 21 * 1024 * 1024

interface FolderFile {
  readonly path: string
  readonly file: File
}

type UploadIssue = { readonly name?: string; readonly key: SkillKey }

/** One file or folder prepared for the Skill upload queue. */
export type SkillUpload =
  | { readonly kind: 'folder'; readonly name: string; readonly files: readonly FolderFile[] }
  | { readonly kind: 'zip'; readonly name: string; readonly archive: File }

/** Files that can be queued and localized refusals for the other picks. */
export interface UploadSelection {
  readonly packages: SkillUpload[]
  readonly issues: UploadIssue[]
}

function addFolder(selection: UploadSelection, name: string, files: readonly FolderFile[]): void {
  if (files.length > MAX_FILES) {
    selection.issues.push({ name, key: 'error.tooManyFiles' })
  } else if (files.some(file => file.file.size > MAX_FILE_BYTES)) {
    selection.issues.push({ name, key: 'error.fileTooLarge' })
  } else if (files.reduce((total, file) => total + file.file.size, 0) > MAX_TOTAL_BYTES) {
    selection.issues.push({ name, key: 'error.folderTooLarge' })
  } else {
    selection.packages.push({ kind: 'folder', name, files })
  }
}

function isZip(name: string): boolean {
  return name.toLowerCase().endsWith('.zip')
}

function addZip(selection: UploadSelection, archive: File): void {
  if (!isZip(archive.name) || archive.size === 0 || archive.size > MAX_ZIP_BYTES) {
    selection.issues.push({ name: archive.name, key: 'error.invalidArchive' })
  } else {
    selection.packages.push({ kind: 'zip', name: archive.name, archive })
  }
}

/**
 * Classify selected archives by file name and size before upload.
 * @param files - Files returned by the multi-file picker.
 * @returns ZIP packages and validation issues for rejected files.
 */
export function selectZipFiles(files: readonly File[]): UploadSelection {
  const selection: UploadSelection = { packages: [], issues: [] }
  for (const archive of files) addZip(selection, archive)
  return selection
}

function filesByDirectory(files: readonly FolderFile[]): Map<string, FolderFile[]> {
  const directories = new Map<string, FolderFile[]>()
  for (const { path, file } of files) {
    const slash = path.indexOf('/')
    if (slash <= 0 || slash === path.length - 1) continue
    const name = path.slice(0, slash)
    const relativeFile = { path: path.slice(slash + 1), file }
    const siblings = directories.get(name)
    if (siblings === undefined) directories.set(name, [relativeFile])
    else siblings.push(relativeFile)
  }
  return directories
}

function hasManifest(files: readonly FolderFile[]): boolean {
  return files.some(file => file.path === 'SKILL.md')
}

function selectDirectory(selection: UploadSelection, root: string, files: readonly FolderFile[]): void {
  if (hasManifest(files)) {
    addFolder(selection, root, files)
    return
  }
  const initialCount = selection.packages.length + selection.issues.length
  const directories = [...filesByDirectory(files)].sort(([left], [right]) => left.localeCompare(right))
  for (const [name, children] of directories) {
    if (hasManifest(children)) addFolder(selection, name, children)
  }
  const archives = files.filter(({ path }) => !path.includes('/') && isZip(path))
    .sort((left, right) => left.path.localeCompare(right.path))
  for (const { file } of archives) addZip(selection, file)
  if (selection.packages.length + selection.issues.length === initialCount) {
    selection.issues.push({ key: 'error.missingSkillFile' })
  }
}

/**
 * Read independent directories in a flat picker result.
 * @param files - Browser files carrying paths rooted at each chosen directory.
 * @returns Skill roots or direct children and ZIPs of a chosen collection folder.
 */
export function selectSkillDirectories(files: readonly File[]): UploadSelection {
  const selection: UploadSelection = { packages: [], issues: [] }
  const directories = filesByDirectory(files.map(file => ({ path: file.webkitRelativePath, file })))
  if (directories.size === 0 && files.length > 0) selection.issues.push({ key: 'error.invalidFolder' })
  for (const [root, children] of directories) selectDirectory(selection, root, children)
  return selection
}

async function* readEntries(directory: FileSystemDirectoryEntry, signal: AbortSignal): AsyncIterable<FileSystemEntry> {
  const reader = directory.createReader()
  for (;;) {
    signal.throwIfAborted()
    const entries = await new Promise<FileSystemEntry[]>((resolve, reject) => { reader.readEntries(resolve, reject) })
    signal.throwIfAborted()
    if (entries.length === 0) return
    yield* entries
  }
}

function readEntry(entry: FileSystemEntry): Promise<File> {
  return new Promise((resolve, reject) => { (entry as FileSystemFileEntry).file(resolve, reject) })
}

async function addDroppedFolder(
  selection: UploadSelection, root: FileSystemDirectoryEntry, signal: AbortSignal,
): Promise<void> {
  const files: FolderFile[] = []
  const directories = [{ path: '', entry: root }]
  for (const { path, entry } of directories) {
    for await (const child of readEntries(entry, signal)) {
      const relative = path + child.name
      if (child.isDirectory) directories.push({ path: relative + '/', entry: child as FileSystemDirectoryEntry })
      if (child.isFile) {
        files.push({ path: relative, file: await readEntry(child) })
        if (files.length > MAX_FILES) {
          selection.issues.push({ name: root.name, key: 'error.tooManyFiles' })
          return
        }
      }
    }
  }
  addFolder(selection, root.name, files)
}

async function inspectDroppedFolder(directory: FileSystemDirectoryEntry, selection: UploadSelection, signal: AbortSignal): Promise<void> {
  const children: FileSystemEntry[] = []
  for await (const child of readEntries(directory, signal)) children.push(child)
  if (children.some(child => child.isFile && child.name === 'SKILL.md')) {
    await addDroppedFolder(selection, directory, signal)
    return
  }
  const initialCount = selection.packages.length + selection.issues.length
  for (const child of children.sort((left, right) => left.name.localeCompare(right.name))) {
    if (child.isFile && isZip(child.name)) {
      try {
        addZip(selection, await readEntry(child))
      } catch (error: unknown) {
        signal.throwIfAborted()
        console.error('[ui-skill] dropped archive could not be read:', error)
        selection.issues.push({ name: child.name, key: 'manager.readFailed' })
      }
    }
    if (child.isDirectory) {
      const folder = child as FileSystemDirectoryEntry
      try {
        for await (const entry of readEntries(folder, signal)) {
          if (!entry.isFile || entry.name !== 'SKILL.md') continue
          await addDroppedFolder(selection, folder, signal)
          break
        }
      } catch (error: unknown) {
        signal.throwIfAborted()
        console.error('[ui-skill] dropped skill folder could not be read:', error)
        selection.issues.push({ name: folder.name, key: 'manager.readFailed' })
      }
    }
  }
  if (selection.packages.length + selection.issues.length === initialCount) {
    selection.issues.push({ key: 'error.missingSkillFile' })
  }
}

/**
 * Capture every dropped file or directory before the browser closes the drag data store.
 * @param data - DataTransfer from the active drop event.
 * @param signal - Cancels enumeration when the manager leaves.
 * @returns Packages and per-item read failures in the order received.
 */
export async function selectDroppedSkills(data: DataTransfer, signal: AbortSignal): Promise<UploadSelection> {
  const items = Array.from(data.items).filter(item => item.kind === 'file')
  if (items.length === 0) return selectZipFiles(Array.from(data.files))
  const picked = items.map((item) => {
    const entry = item.webkitGetAsEntry?.()
    return entry?.isDirectory === true ? entry as FileSystemDirectoryEntry : item.getAsFile()
  })
  const selection: UploadSelection = { packages: [], issues: [] }
  for (const item of picked) {
    signal.throwIfAborted()
    if (item === null) continue
    if (item instanceof File) {
      addZip(selection, item)
      continue
    }
    try {
      await inspectDroppedFolder(item, selection, signal)
    } catch (error: unknown) {
      signal.throwIfAborted()
      console.error('[ui-skill] dropped folder could not be read:', error)
      selection.issues.push({ name: item.name, key: 'manager.readFailed' })
    }
  }
  return selection
}

/** Encode browser file bytes without spreading an unbounded array into one call. */
function encodeBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunkSize = 32 * 1024
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize))
  }
  return btoa(binary)
}

/**
 * Read the selected package as one bounded installer request.
 * @param upload - A single accepted ZIP or Skill folder.
 * @returns Encoded package contents.
 */
export async function readSkillUpload(upload: SkillUpload): Promise<SkillInstallContent> {
  if (upload.kind === 'zip') return { archiveBase64: encodeBase64(new Uint8Array(await upload.archive.arrayBuffer())) }
  return { files: await Promise.all(upload.files.map(async ({ path, file }) => ({
    path,
    contentBase64: encodeBase64(new Uint8Array(await file.arrayBuffer())),
  }))) }
}
