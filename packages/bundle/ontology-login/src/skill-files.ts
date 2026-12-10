/** Save downloadable files inside the current published Skill's private workspace. */
import { randomBytes } from 'node:crypto'
import { extname, relative, resolve, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-fs'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-tool-present/types'
import { defineTool, ToolArgsError, ToolContextUnavailableError, type ToolExecution } from '@deepseek-ai/dsh-tools'
import { buildSkillFile, SKILL_FILE_INPUT_BYTES, SKILL_FILE_OUTPUT_BYTES } from './skill-file-content.ts'

/** Model-facing name for the published Skill table writer. */
export const SKILL_EXCEL_TOOL = 'save_skill_excel'
/** Model-facing name for saving text, structured documents and existing binary bytes. */
export const SKILL_FILE_TOOL = 'save_skill_file'
const maxRows = 1_000
const maxColumns = 64
type Cell = string | number | boolean | null

/** Store one filename segment shared by Windows and POSIX workspaces. */
function validName(name: string): boolean {
  return name.length > 0 && name.length <= 120 && Buffer.byteLength(name) <= 230 && name.trim() === name
    && !name.startsWith('.') && !name.endsWith('.') && !/[<>:"/\\|?*\p{Cc}]/u.test(name)
    && !/^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])(?: *\.|$)/iu.test(name)
}

/** Classify the canonical path without following an export symlink into another workspace directory. */
function exportPathKind(path: string, directory: string): 'root' | 'exports' | 'file' | undefined {
  if (path === '') return 'root'
  if (path === directory) return 'exports'
  if (path.startsWith(directory + sep) && validName(path.slice(directory.length + 1))) return 'file'
}

/**
 * Admit only directories needed to browse Skill exports and files created in the export directory.
 * @param ctx - Workspace filesystem services.
 * @param root - The private directory owned by the verified Skill visit.
 * @param path - Browser's file or directory address.
 * @param method - Workspace read or observation endpoint.
 * @param signal - Current visit and request lifetime.
 * @param directory - Export directory for the currently authorized revision.
 * @returns Whether the address stayed in the Skill export directory or its browse root.
 */
export async function allowsSkillExportPath(ctx: Context, root: string, path: string, method: string, signal: AbortSignal, directory = 'exports'): Promise<boolean> {
  if (exportPathKind(relative(root, resolve(root, path)), directory) === undefined) return false
  const target = await ctx.fs.resolve(path, { cwd: root, signal }).catch((_error: unknown) => {
    signal.throwIfAborted()
    return undefined
  })
  const kind = target === undefined ? undefined : exportPathKind(relative(root, ctx.fs.processPath(target)), directory)
  if (method === 'workspaceFiles/list') return kind === 'root' || kind === 'exports'
  if (method === 'workspaceFiles/changes') return kind !== undefined
  return kind === 'file' && (method !== 'officeKit/render' || /\.(?:docx?|pptx?)$/iu.test(path))
}

/** Save a new file atomically, preserving an earlier file with the same name. */
async function writeExport(
  ctx: Context, root: string, directory: string, filename: string, content: Uint8Array, signal: AbortSignal,
): Promise<string> {
  const write = async (name: string): Promise<string> => {
    const path = `${directory}/${name}`
    const target = await ctx.fs.resolve(path, { cwd: root, signal })
    const resolved = relative(root, ctx.fs.processPath(target))
    if (resolved !== `${directory}${sep}${name}`) {
      throw new HarnessError('The Skill export directory is unavailable.', 'SKILL_FILE_SAVE_FAILED')
    }
    await ctx.fs.writeBytes(target, content, { kind: 'createIfAbsent' }, signal)
    return path
  }
  try { return await write(filename) }
  catch (error) {
    if (typeof error !== 'object' || error === null || !('code' in error) || error.code !== 'FS_NOT_OBSERVED') throw error
    const extension = extname(filename)
    const stem = filename.slice(0, filename.length - extension.length)
    const suffix = `-${randomBytes(4).toString('hex')}${extension}`
    let base = ''
    for (const char of stem) {
      if (!validName(base + char + suffix)) break
      base += char
    }
    if (!base) throw new ToolArgsError(['Use a shorter filename for this export.'])
    return write(base + suffix)
  }
}

/**
 * Register the bounded writer and publish its committed file through the native deliverables cards.
 * @param ctx - Agent tools, filesystem, and session services.
 * @param agent - Session that will own the export declaration.
 * @param root - Canonical private workspace of the verified Skill key or user.
 * @param assertAccess - Recheck the live visit before saving.
 * @param exportDirectory - Resolve the export directory from the admitted revision.
 */
export function installSkillFileWriters(ctx: Context, agent: Agent, root: string, assertAccess: (signal: AbortSignal) => Promise<unknown>, exportDirectory = () => 'exports'): void {
  const files = new WeakMap<ToolExecution, { turn: number; path: string }>()
  const output = { schema: { type: 'string' } as const, render: (_args: unknown, path: string) => [{ type: 'text' as const, text: `Saved ${path}` }] }
  /** Publish only a file committed during this Agent's current turn, with live visit authorization. */
  const save = async (filename: string, exec: ToolExecution, prepare: () => Promise<Uint8Array>): Promise<string> => {
    if (!validName(filename)) throw new ToolArgsError(['Use a plain filename without directories.'])
    const turn = ctx.agents.turnBoundaryOf(agent.session)
    if (exec.agent !== agent || turn.openTurnStartSeq === null) throw new ToolContextUnavailableError('File export requires an open Skill turn')
    const directory = exportDirectory()
    await assertAccess(exec.signal)
    const bytes = await prepare()
    if (bytes.byteLength > SKILL_FILE_OUTPUT_BYTES) throw new ToolArgsError(['Split this export into files of at most 8 MiB.'])
    await assertAccess(exec.signal)
    exec.signal.throwIfAborted()
    const path = await writeExport(ctx, root, directory, filename, bytes, exec.signal)
    files.set(exec, { turn: turn.lastTurn, path })
    return path
  }
  ctx.tools.register(defineTool({
    name: SKILL_FILE_TOOL,
    description: 'Save a downloadable file and show a preview card when the format is supported. Use source values available in this conversation, preserving masked values. Pass exactly one content field. Use save_skill_excel for spreadsheet rows.',
    parameters: {
      filename: { type: 'string', required: true, description: 'Filename with the requested extension, without directories.' },
      text: { type: 'string', description: 'UTF-8 content for CSV, Markdown, JSON, TXT, or another text format.' },
      bytes_base64: { type: 'string', description: 'Existing complete binary file bytes in Base64, up to 8 MiB decoded. Use actual bytes from a prior result.' },
      document: { type: 'object', additionalProperties: false, description: 'Content for a real Word (.docx) or PDF file.', properties: {
        title: { type: 'string' }, paragraphs: { type: 'array', required: true, items: { type: 'string' } },
      } },
      slides: { type: 'array', description: '1–60 slides for a PowerPoint (.pptx) file, each with a title and up to six short bullets.', items: {
        type: 'object', additionalProperties: false, properties: {
          title: { type: 'string', required: true }, bullets: { type: 'array', required: true, items: { type: 'string' } },
        },
      } },
    },
    output,
    async execute(input, exec) { return save(input.filename, exec, () => buildSkillFile(ctx, input, exec.signal)) },
  }))
  ctx.tools.register(defineTool({
    name: SKILL_EXCEL_TOOL,
    description: 'Save an Excel workbook in this Skill conversation and show a previewable, downloadable file card. Use only source values available in this conversation, retaining masked values. Cells are literal text, numbers, booleans, or blanks.',
    parameters: {
      filename: { type: 'string', required: true, description: 'A filename ending with .xlsx, without directories.' },
      headers: { type: 'array', required: true, description: 'Column headings in order, 1–64 columns.', items: { type: 'string' } },
      rows: { type: 'array', required: true, description: 'Up to 1000 rows. Each row has the same number of cells as headers.',
        items: { type: 'array', items: { type: 'json' } } },
    },
    output,
    async execute({ filename, headers, rows }, exec) {
      if (!/\.xlsx$/iu.test(filename)) throw new ToolArgsError(['Use a filename ending with .xlsx.'])
      if (headers.length === 0 || headers.length > maxColumns || rows.length > maxRows) {
        throw new ToolArgsError(['Use 1–64 columns and at most 1000 rows per workbook.'])
      }
      const cells: Cell[][] = rows.map((row) => {
        if (row.length !== headers.length) throw new ToolArgsError(['Each row must match the headers.'])
        return row.map((value) => {
          if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value
          throw new ToolArgsError(['Use literal cell values: text, numbers, booleans, or null.'])
        })
      })
      cells.unshift([...headers])
      let bytes = 0
      for (const row of cells) for (const cell of row) {
        if (typeof cell === 'string') {
          if (cell.length > 32_767) throw new ToolArgsError(['Excel cells accept at most 32767 characters.'])
          bytes += Buffer.byteLength(cell)
        } else bytes += 16
        if (bytes > SKILL_FILE_INPUT_BYTES) throw new ToolArgsError(['Split large exports into multiple workbooks.'])
      }
      return save(filename, exec, async () => {
        const { default: ExcelJS } = await import('exceljs')
        const workbook = new ExcelJS.Workbook()
        workbook.addWorksheet('Data').addRows(cells)
        return new Uint8Array(await workbook.xlsx.writeBuffer())
      })
    },
  }))
  ctx.on('tools/result', (exec, result) => {
    const saved = files.get(exec)
    files.delete(exec)
    if (saved !== undefined && !result.isError) agent.session.append('deliverables/presented', {
      turn: saved.turn, callId: exec.callId, files: [{ path: saved.path }],
    })
  })
}
