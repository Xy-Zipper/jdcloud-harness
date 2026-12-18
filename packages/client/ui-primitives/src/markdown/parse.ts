/**
 * The markdown renderer's two mdast grammars, one per rendering arm. Each
 * arm is internally consistent — the incremental tail parses, the one-shot
 * parses, and the plain-text projection of a given grammar always agree on
 * where blocks start and end — and the settled grammar is the streaming one
 * plus the math extensions, so the arms differ only where TeX delimiters
 * begin a math construct (a `$$` block is a paragraph while streaming and a
 * math block once settled, by design).
 */

import type { Root, RootContent } from 'mdast'
import { recoverLocalImages } from './local-image-syntax.ts'
import { fromMarkdown, type Options } from 'mdast-util-from-markdown'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { mathFromMarkdown } from 'mdast-util-math'
import { gfm } from 'micromark-extension-gfm'
import { math } from 'micromark-extension-math'
import { cjkFriendlyStrong } from './cjkFriendlyStrong.ts'
import { mathCompatibility } from './mathCompatibility.ts'
import { windowsPathDestinations } from './windows-path-destinations.ts'

/** GFM strikethrough requires `~~`; a single `~` stays literal, as in ranges such as `10~20`. */
const gfmOptions = { singleTilde: false }

/** Paired backslashes escape each other before an unescaped pipe splits the row. */
function rowWidth(line: string): number {
  return line.trim().replace(/\\[\\|]/gu, 'x').replace(/^\||\|$/gu, '').split('|').length
}

/** Retry only rejected table paragraphs whose header and body agree on the width. */
function parseMarkdown(text: string, options: Options, streaming = false): Root {
  const root = fromMarkdown(text, options)
  const parts: string[] = []
  let cursor = 0
  for (const block of root.children) {
    if (block.type !== 'paragraph' || block.position?.start.offset === undefined) continue
    const { start, end } = block.position
    if (end.line - start.line < 2) continue
    const source = text.slice(start.offset, end.offset)
    const match = /^([^\r\n]*(?:\r\n?|\n))([ |:\t-]+)(?:\r\n?|\n)/u.exec(source) as [string, string, string] | null
    if (match === null) continue
    const [prefix, header, separator] = match
    const cells = separator.trim().replace(/^\||\|$/gu, '').split('|').map(cell => cell.trim())
    if (!separator.includes('|') || !cells.every(cell => /^:?-+:?$/u.test(cell))) continue
    const width = rowWidth(header)
    if (width < 2 || width === cells.length) continue
    const rows = source.slice(prefix.length).split(/\r\n?|\n/u)
    const growing = streaming && end.offset === text.length
    if (rows.some((row, index) => {
      const count = rowWidth(row)
      // A new row can still be arriving after a complete first row established the table.
      const partial = growing && index > 0 && index === rows.length - 1 && row.trimStart().startsWith('|')
      return count !== width && !(partial && count < width)
    })) continue

    // Keep offsets stable for the streaming parser. One dash per cell is valid GFM.
    const fixed = cells.slice(0, width).map(cell => cell.replace(/-+/u, '-')).join('|')
      + '|-'.repeat(Math.max(0, width - cells.length))
    if (fixed.length > separator.length) continue
    const offset = block.position.start.offset + header.length
    parts.push(text.slice(cursor, offset), fixed.padEnd(separator.length))
    cursor = offset + separator.length
  }
  const parsed = parts.length ? fromMarkdown(parts.join('') + text.slice(cursor), options) : root
  return recoverLocalImages(parsed, text)
}

/**
 * Parse GFM markdown (the streaming arm's grammar: no math, so incomplete
 * TeX never flashes KaTeX errors mid-stream).
 * @param text - Markdown source.
 * @param streaming - Allow the last body row of an established table to still be incomplete.
 * @returns The mdast root.
 */
export function parseGfm(text: string, streaming = false): Root {
  return parseMarkdown(text, {
    extensions: [gfm(gfmOptions), cjkFriendlyStrong()],
    mdastExtensions: [gfmFromMarkdown(), windowsPathDestinations()],
  }, streaming)
}

/**
 * Parse GFM markdown plus TeX math with the compatibility delimiters
 * (the settled arm's grammar).
 * @param text - Markdown source.
 * @returns The mdast root.
 */
export function parseGfmWithMath(text: string): Root {
  return parseMarkdown(text, {
    extensions: [gfm(gfmOptions), cjkFriendlyStrong(), mathCompatibility(), math()],
    mdastExtensions: [gfmFromMarkdown(), mathFromMarkdown(), windowsPathDestinations()],
  })
}

/**
 * Read settled body text runs in display order for an inline decoration's numbering.
 * @param text - One Markdown message block.
 * @returns Runs eligible for decoration, excluding links, code, and the footnote section.
 */
export function markdownProseRuns(text: string): Iterable<string> {
  return proseRuns(parseGfmWithMath(text))
}

function* proseRuns(node: Root | RootContent): Iterable<string> {
  if (node.type === 'text') yield node.value
  else if ('children' in node && node.type !== 'link' && node.type !== 'linkReference' && node.type !== 'footnoteDefinition') {
    for (const child of node.children) yield* proseRuns(child)
  }
}
