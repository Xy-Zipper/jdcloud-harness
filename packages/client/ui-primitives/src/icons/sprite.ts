/** Browser-local sprite for the native UI icons. */
import { ICON_SYMBOLS, type IconSymbolId } from './artwork.ts'

const SVG_NS = 'http://www.w3.org/2000/svg'
const DROPPED_ATTRIBUTES = new Set(['width', 'height', 'xmlns', 'class', 'aria-hidden'])

function toSymbol(id: string, markup: string): SVGSymbolElement {
  const root = new DOMParser().parseFromString(markup, 'image/svg+xml').documentElement
  const symbol = document.createElementNS(SVG_NS, 'symbol')
  for (const { name, value } of root.attributes) if (!DROPPED_ATTRIBUTES.has(name)) symbol.setAttribute(name, value)
  symbol.id = id
  symbol.append(...[...root.childNodes].map(node => document.importNode(node, true)))
  return symbol
}

/** Create the document's native icon sprite and update it from the selected theme. */
export function createProductIconSprite() {
  const sprite = document.createElementNS(SVG_NS, 'svg')
  sprite.setAttribute('aria-hidden', 'true')
  sprite.setAttribute('data-dsh-icon-sprite', '')
  sprite.style.cssText = 'position: absolute; width: 0; height: 0; overflow: hidden'
  const rendered = new Map<string, SVGSymbolElement>()
  const markups = new Map<string, string>()
  const apply = (replacements: Readonly<Partial<Record<IconSymbolId, string>>> = {}): void => {
    for (const [id, fallback] of Object.entries(ICON_SYMBOLS) as [IconSymbolId, string][]) {
      const markup = replacements[id] ?? fallback
      if (markups.get(id) === markup) continue
      const symbol = toSymbol(id, markup)
      const previous = rendered.get(id)
      if (previous === undefined) sprite.append(symbol)
      else previous.replaceWith(symbol)
      rendered.set(id, symbol)
      markups.set(id, markup)
    }
  }
  return { sprite, apply }
}
