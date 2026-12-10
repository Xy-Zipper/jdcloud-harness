/** Convert literal Skill output into downloadable bytes without running model-written code. */
import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { OfficeSourceKey } from '@deepseek-ai/dsh-office-kit'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { ToolArgsError } from '@deepseek-ai/dsh-tools'

/** Maximum literal content one export tool call accepts (512 KiB). */
export const SKILL_FILE_INPUT_BYTES = 512 * 1024
/** Maximum complete file size supported by Skill preview and download (8 MiB). */
export const SKILL_FILE_OUTPUT_BYTES = 8 * 1024 * 1024
const binaryDocument = /\.(?:docx?|pdf|pptx?|xlsx?|od[tsp]|png|webp|jpe?g|gif|avif|ico|bmp|zip|gz|7z|rar|mp[34]|wav|mov|woff2?|exe|dll)$/iu
const spreadsheetText = /\.(?:csv|tsv)$/iu

type WordContent = { title?: string; paragraphs: string[] }
type SlideContent = { title: string; bullets: string[] }
type ContentInputs = { filename: string; text?: string; bytes_base64?: string; document?: WordContent; slides?: SlideContent[] }

/** Build real Word bytes, also used as the source for Unicode PDF conversion. */
async function wordDocument(input: WordContent): Promise<Uint8Array> {
  const { Document, HeadingLevel, Packer, Paragraph } = await import('docx')
  const paragraphs = input.paragraphs.flatMap(value => value.split(/\r?\n/u)).map(text => new Paragraph(text))
  if (input.title !== undefined) paragraphs.unshift(new Paragraph({ text: input.title, heading: HeadingLevel.TITLE }))
  return Packer.toBuffer(new Document({ sections: [{ children: paragraphs }] }))
}

/** Build a presentation from explicit slides with bounded text and native bullets. */
async function presentation(slides: SlideContent[]): Promise<Uint8Array> {
  const { default: PptxGenJS } = await import('pptxgenjs')
  const deck = new PptxGenJS()
  deck.layout = 'LAYOUT_WIDE'
  deck.title = slides[0]?.title ?? ''
  for (const { title, bullets } of slides) {
    const slide = deck.addSlide()
    slide.addText(title, { x: 0.75, y: 0.55, w: 11.8, h: 0.9, fontSize: 30, fit: 'shrink' })
    if (bullets.length) slide.addText(
      bullets.map((text, index) => ({ text, options: { bullet: true, breakLine: index < bullets.length - 1 } })),
      { x: 0.9, y: 1.8, w: 11.3, h: 4.9, valign: 'top', fontSize: 19, paraSpaceAfter: 10, fit: 'shrink' },
    )
  }
  const bytes = await deck.write({ outputType: 'nodebuffer', compression: true })
  if (!(bytes instanceof Uint8Array)) throw new HarnessError('The PowerPoint writer did not return a file.', 'SKILL_FILE_GENERATION_FAILED')
  return bytes
}

/**
 * Build one file from UTF-8 text, existing binary data, or structured Office content.
 * @param ctx - Host context with the existing Office converter when PDF is requested.
 * @param input - A filename and exactly one content representation.
 * @param signal - Tool cancellation and Skill visit lifetime.
 * @returns The complete file bytes ready for an atomic private-workspace write.
 */
export async function buildSkillFile(ctx: Context, input: ContentInputs, signal: AbortSignal): Promise<Uint8Array> {
  const { filename, text, bytes_base64: base64, document, slides } = input
  if ([text, base64, document, slides].filter(value => value !== undefined).length !== 1) {
    throw new ToolArgsError(['Provide exactly one of text, bytes_base64, document, or slides.'])
  }
  signal.throwIfAborted()
  const name = filename.toLowerCase()
  if (text !== undefined) {
    if (binaryDocument.test(name)) throw new ToolArgsError(['For binary formats, supply document, slides, or actual file bytes. Use save_skill_excel to build a workbook from rows.'])
    if (Buffer.byteLength(text) > SKILL_FILE_INPUT_BYTES) throw new ToolArgsError(['Text content must be at most 512 KiB.'])
    // Excel can infer UTF-8 reliably when a delimited spreadsheet includes its BOM.
    return Buffer.from(spreadsheetText.test(name) && !text.startsWith('\uFEFF') ? '\uFEFF' + text : text, 'utf8')
  }
  if (base64 !== undefined) {
    if (!base64 || base64.length > Math.ceil(SKILL_FILE_OUTPUT_BYTES / 3) * 4 || /[^a-z0-9+/=]/iu.test(base64)) {
      throw new ToolArgsError(['Provide valid Base64 for a file of at most 8 MiB.'])
    }
    const bytes = Buffer.from(base64, 'base64')
    if (bytes.length > SKILL_FILE_OUTPUT_BYTES || bytes.toString('base64') !== base64) throw new ToolArgsError(['Provide valid Base64 for a file of at most 8 MiB.'])
    return bytes
  }
  if (document !== undefined) {
    if (document.paragraphs.length > 1_000) throw new ToolArgsError(['Use at most 1000 document paragraphs.'])
    const prose = document.paragraphs.join('\n')
    if ((!name.endsWith('.docx') && !name.endsWith('.pdf')) || prose.split(/\r?\n/u).length > 1_000
      || Buffer.byteLength(document.title ?? '') + Buffer.byteLength(prose) > SKILL_FILE_INPUT_BYTES) {
      throw new ToolArgsError(['Use document for a .docx or .pdf file of at most 1000 lines and 512 KiB of text.'])
    }
    const bytes = await wordDocument(document)
    if (name.endsWith('.docx')) return bytes
    const kit = ctx.get('officeKit')
    if (kit === undefined) throw new HarnessError('PDF generation requires the configured Office converter.', 'SKILL_PDF_UNAVAILABLE')
    const version = createHash('sha256').update(bytes).digest('hex')
    const result = await kit.convert({ extension: 'docx', priority: 'foreground', source: {
      key: OfficeSourceKey(`skill-export:${version}`), version, bytes: bytes.length,
      read: async (readSignal) => { readSignal.throwIfAborted(); return { bytes, version } },
    } }, signal).catch((error: unknown) => {
      signal.throwIfAborted()
      throw new HarnessError('PDF conversion failed. Retry or save the document as Word.', 'SKILL_PDF_GENERATION_FAILED', { cause: error })
    })
    return result.pdf
  }
  if (slides === undefined || !name.endsWith('.pptx') || slides.length === 0 || slides.length > 60 || slides.some(slide =>
    !slide.title.trim() || slide.title.length > 120 || /[\r\n]/u.test(slide.title)
    || slide.bullets.length > 6 || slide.bullets.some(bullet => bullet.length > 120 || /[\r\n]/u.test(bullet)))) {
    throw new ToolArgsError(['Use slides for .pptx with 1–60 slides and at most 6 bullets per slide. Titles and bullets can each contain up to 120 characters.'])
  }
  return presentation(slides)
}
