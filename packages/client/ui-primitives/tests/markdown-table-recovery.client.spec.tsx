// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { parseGfm, parseGfmWithMath } from '../src/markdown/parse.ts'
import { MarkdownText } from './markdown-test-components.tsx'

afterEach(cleanup)

const header = '| Code | Product | Unit | Qty | Sent | Received | Delta | Photos |'
const delimiter = '|---|---|---|---|---:|---:|---:|---:|---:|'
const row = '| 001 | A | kg | 4 | 4 | 4.5 | +0.5 | 2 |'
const total = '| | **Total** | | 4 | 4 | 4.5 | +0.5 | **2** |'

describe('Markdown table delimiter recovery', () => {
  it('keeps all eight cells through streaming, later blocks and settlement', () => {
    const prefix = [header, delimiter].join('\n')
    const view = render(<MarkdownText streaming text={prefix} />)
    expect(view.container.querySelector('table')).toBeNull()
    let text = prefix + '\n' + row
    view.rerender(<MarkdownText streaming text={text} />)
    expect(view.container.querySelectorAll('th')).toHaveLength(8)
    view.rerender(<MarkdownText streaming text={text + '\n| 002 | B |'} />)
    expect(view.container.querySelector('tbody tr:last-child td')?.textContent).toBe('002')
    text += '\n' + total + '\n\nAfter\n\nNext\n\nLast'
    for (const streaming of [true, false]) {
      view.rerender(<MarkdownText streaming={streaming} text={text} />)
      const table = view.container.querySelector('table')!
      expect(table.querySelectorAll('tbody td')).toHaveLength(16)
      expect(table.querySelector('tbody tr:first-child td:first-child')?.textContent).toBe('001')
      expect(table.querySelector('tbody tr:last-child td:last-child strong')?.textContent).toBe('2')
      expect(view.container.querySelectorAll('p')).toHaveLength(3)
    }
  })

  it.each([parseGfm, parseGfmWithMath])('preserves escaped pipes, alignment and source offsets (%#)', (parse) => {
    const text = 'Intro\r\n\r\n| A | B | C |\r\n|:---|---:|\r\n| x\\|y | 2 | 3 |\r\n\r\nAfter'
    const root = parse(text)
    const table = root.children[1]
    expect(table?.type).toBe('table')
    if (table?.type !== 'table') return
    expect(table.align).toEqual(['left', 'right', null])
    expect(table.children[1]?.children[0]?.children[0]).toMatchObject({ value: 'x|y' })
    expect(root.children[2]?.position?.start.offset).toBe(text.indexOf('After'))
  })

  it('recovers multiple tables without changing the surrounding text or reference links', () => {
    const text = [
      'Name | Count', '--- | ---: | ---', '[item][ref] | 3', '',
      'Next table', '', '| A | B |', '|---|', '| a | b |', '', '[ref]: https://example.com/',
    ].join('\n')
    const { container } = render(<MarkdownText text={text} />)
    expect(container.querySelectorAll('table')).toHaveLength(2)
    expect(container.querySelector('td a')?.textContent).toBe('item')
    expect(container.querySelector('p')?.textContent).toBe('Next table')
  })

  it('leaves literal examples, prose and conflicting row widths alone', () => {
    const bad = [header, delimiter, row].join('\n')
    for (const text of [
      '```md\n' + bad + '\n```',
      '    ' + bad.replaceAll('\n', '\n    '),
      bad + '\n| a | b | c |',
      bad + '\n' + row + ' extra |',
      '| a | b | c | d |\n|-|\n| 1 | 2 | 3 | 4 |',
      bad + '\nThis is a note.',
      '| a | b |\n| -- | not a delimiter | -- |\n| c | d |',
      '| a |\n| --- | --- |\n| b |',
    ]) {
      expect(parseGfm(text).children.some(node => node.type === 'table')).toBe(false)
    }
  })
})
