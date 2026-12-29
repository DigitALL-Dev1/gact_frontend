// Turns generated screens into images for a document. Each one is a self-contained SVG with the screen's own markup and
// styles, so it stays sharp, is small, and keeps showing the screen as it was when the document was written.
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import type { Screen, ScreenSet } from '../../api/expressScreens'
import { ScreenRender } from './ScreenRender'
import '../../styles/screens.css'

/** The rules that draw a screen, from the loaded stylesheets. */
function screenCss(): string {
  const rules: string[] = []
  for (const sheet of Array.from(document.styleSheets)) {
    let list: CSSRuleList
    try { list = sheet.cssRules } catch { continue } // a stylesheet from another site cannot be read
    for (const r of Array.from(list)) if (r instanceof CSSStyleRule && /\.sr-(?!only)/.test(r.selectorText)) rules.push(r.cssText)
  }
  return `*{box-sizing:border-box}${rules.join('')}`
}

function draw(screen: Screen, set: ScreenSet, css: string): string {
  const host = document.createElement('div')
  host.style.cssText = 'position:absolute;left:-20000px;top:0'
  document.body.append(host)
  const root = createRoot(host)
  try {
    flushSync(() => root.render(<ScreenRender screen={screen} set={set} />))
    const frame = host.firstElementChild as HTMLElement
    // An image cannot load the app's web font, so measure and draw with one every computer has.
    frame.style.fontFamily = 'Arial, Helvetica, sans-serif'
    const { offsetWidth: w, offsetHeight: h } = frame
    const markup = new XMLSerializer().serializeToString(frame)
    const style = css.replace(/&/g, '&amp;').replace(/</g, '&lt;')
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><foreignObject width="100%" height="100%"><div xmlns="http://www.w3.org/1999/xhtml"><style>${style}</style>${markup}</div></foreignObject></svg>`
    return `data:image/svg+xml;base64,${btoa(Array.from(new TextEncoder().encode(svg), (b) => String.fromCharCode(b)).join(''))}`
  } finally {
    // React does not allow unmounting while it may still be rendering.
    setTimeout(() => { root.unmount(); host.remove() })
  }
}

/**
 * An image of every planned screen, by screen id: the desktop version when it is drawn, otherwise the phone one.
 * The desktop version's own id finds the same image.
 */
export function drawScreenFigures(set: ScreenSet): Map<string, string> {
  const css = screenCss()
  const out = new Map<string, string>()
  for (const s of set.screens.filter((x) => !x.version_of)) {
    const desktop = set.screens.find((x) => x.version_of === s.id && x.elements.length)
    const shown = desktop ?? (s.elements.length ? s : null)
    if (!shown) continue
    const image = draw(shown, set, css)
    out.set(s.id, image)
    out.set(shown.id, image)
  }
  return out
}
