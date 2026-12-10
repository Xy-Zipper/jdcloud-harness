/** Common export types and filename/content mismatches use real byte representations. */
import { Context } from '@deepseek-ai/cordis'
import { strFromU8, unzipSync } from 'fflate'
import { expect, it, onTestFinished } from 'vitest'
import { buildSkillFile, SKILL_FILE_INPUT_BYTES, SKILL_FILE_OUTPUT_BYTES } from '../src/skill-file-content.ts'

function host(): Context {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  return ctx
}

it('preserves arbitrary UTF-8 names and binary bytes and writes the Excel-compatible CSV marker', async () => {
  const ctx = host()
  const signal = new AbortController().signal
  const prose = '客户摘要，客***司\n'
  expect(await buildSkillFile(ctx, { filename: '报告.txt', text: prose }, signal)).toEqual(Buffer.from(prose))
  expect(await buildSkillFile(ctx, { filename: '订单.csv', text: prose }, signal)).toEqual(Buffer.from('\uFEFF' + prose))
  expect(await buildSkillFile(ctx, { filename: '订单.tsv', text: '\uFEFF' + prose }, signal)).toEqual(Buffer.from('\uFEFF' + prose))
  const binary = Buffer.from([0, 12, 255, 37])
  expect(await buildSkillFile(ctx, { filename: 'custom.extension', bytes_base64: binary.toString('base64') }, signal)).toEqual(binary)
})

it('rejects mismatched, incomplete, and oversized content instead of creating corrupt files', async () => {
  const ctx = host()
  const signal = new AbortController().signal
  for (const input of [
    { filename: '报告.docx', text: 'plain text' },
    { filename: '报告.txt', text: 'plain text', bytes_base64: 'AA==' },
    { filename: '报告.txt' },
    { filename: '报告.txt', text: 'x'.repeat(SKILL_FILE_INPUT_BYTES + 1) },
    { filename: '报告.bin', bytes_base64: 'AA=/' },
    { filename: '报告.bin', bytes_base64: Buffer.alloc(SKILL_FILE_OUTPUT_BYTES + 1).toString('base64') },
    { filename: '报告.pptx', slides: [{ title: ' ', bullets: [] }] },
  ]) await expect(buildSkillFile(ctx, input, signal)).rejects.toMatchObject({ code: 'INVALID_ARGS' })
})

it('builds Unicode Word and PowerPoint content as native Office files', async () => {
  const ctx = host()
  const signal = new AbortController().signal
  const title = '客户与订单 & 作业'
  const docx = await buildSkillFile(ctx, { filename: '报告.docx', document: { title, paragraphs: ['客***司\n第二段'] } }, signal)
  const word = strFromU8(unzipSync(docx)['word/document.xml']!)
  expect(word).toContain('客户与订单 &amp; 作业')
  expect(word).toContain('第二段')
  const pptx = await buildSkillFile(ctx, { filename: '报告.pptx', slides: [{ title, bullets: ['客***司', '保留脱敏数据'] }] }, signal)
  const slide = strFromU8(unzipSync(pptx)['ppt/slides/slide1.xml']!)
  expect(slide).toContain('客户与订单 &amp; 作业')
  expect(slide).toContain('保留脱敏数据')
})
