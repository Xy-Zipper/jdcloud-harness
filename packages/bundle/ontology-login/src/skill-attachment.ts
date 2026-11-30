/** Read only verbatim attachments admitted to the current published conversation. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { FileAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { unzipSync, strFromU8 } from 'fflate'

/** Extract the requested upload without granting the Agent filesystem or process access. */
async function readText(ctx: Context, file: FileAttachmentRef, signal: AbortSignal): Promise<string> {
  const chunks: Uint8Array[] = []
  for await (const chunk of ctx.attachments.readFileStream(file, signal)) chunks.push(chunk)
  const bytes = Buffer.concat(chunks)
  if (bytes.subarray(0, 5).toString() === '%PDF-') {
    const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs')
    const task = getDocument({ data: Uint8Array.from(bytes), useSystemFonts: false })
    const pdf = await task.promise
    try {
      const pages: string[] = []
      for (let page = 1; page <= pdf.numPages; page++) {
        signal.throwIfAborted()
        const content = await (await pdf.getPage(page)).getTextContent()
        pages.push(content.items.flatMap(item => 'str' in item ? [item.str] : []).join(' '))
      }
      return pages.join('\n')
    } finally { await task.destroy() }
  }
  if (/\.docx$/iu.test(file.name)) {
    const part = unzipSync(bytes, { filter: entry => entry.name === 'word/document.xml' && entry.originalSize <= 20 * 1024 * 1024 })['word/document.xml']
    if (!part) throw new Error('无法读取此 Word 文档。')
    return strFromU8(part).replace(/<\/w:p>/gu, '\n').replace(/<[^>]+>/gu, '')
      .replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&apos;', "'").replaceAll('&amp;', '&')
  }
  if (bytes.includes(0)) throw new Error('此附件无法提取文本。')
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
}

/** Make attachment content available by the exact name shown in the native user message. */
export function installSkillAttachmentReader(ctx: Context, agent: Agent): void {
  ctx.tools.register(defineTool({
    name: 'read_skill_attachment',
    description: 'Read text from an uploaded text, CSV, DOCX, or text PDF in this conversation. Use offset to continue long documents.',
    parameters: { name: { type: 'string', required: true, description: 'Exact uploaded filename' },
      offset: { type: 'number', description: 'Character offset, starting at zero' } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute({ name, offset = 0 }, { signal }) {
      const nodes = agent.session.surface.nodes
      for (let i = nodes.length - 1; i >= 0; i--) {
        const seq = nodes[i]
        if (seq === undefined) continue
        const event = agent.session.eventAt(seq)
        if (event?.type !== 'user/message') continue
        const file = event.data.content.find(part => part.type === 'file' && part.attachment.name === name)
        if (file?.type !== 'file') continue
        const text = await readText(ctx, file.attachment, signal)
        const start = Math.max(0, Math.floor(offset))
        return text.slice(start, start + 16000) || '此位置没有可读文本。'
      }
      throw new Error('当前会话没有此附件。')
    },
  }))
}
