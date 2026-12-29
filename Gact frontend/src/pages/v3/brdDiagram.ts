// Draws a BRD flow (nodes and edges from the AI) as a GREEN-styled flowchart, using Mermaid.
// The result is an SVG data URI, so the diagram is kept inside the saved BRD HTML as an image.
import type { BrdBlock, BrdDocument } from '../../api/expressBrd'

const GREEN = '#007336'
const BAND = '#eaf5ef'
const INK = '#333333'

/** Text inside a quoted Mermaid label: no quotes, hashes or line breaks that would end it early. */
const label = (t: string) => t.replace(/\s+/g, ' ').trim().replace(/#/g, '#35;').replace(/"/g, '#quot;') || ' '

/** Mermaid flowchart source for one flow block. Ids are replaced, so the AI's ids never reach Mermaid. */
export function flowToMermaid(b: Pick<BrdBlock, 'nodes' | 'edges'>): string {
  const ids = new Map(b.nodes.map((n, i) => [n.id, `n${i + 1}`]))
  const lines = ['flowchart TD']
  for (const n of b.nodes) {
    const id = ids.get(n.id)!
    const text = label(n.label)
    lines.push(n.type === 'decision' ? `  ${id}{"${text}"}` : n.type === 'start' || n.type === 'end' ? `  ${id}(["${text}"])` : `  ${id}["${text}"]`)
  }
  for (const e of b.edges) {
    const a = ids.get(e.from), z = ids.get(e.to)
    if (!a || !z) continue
    lines.push(e.label.trim() ? `  ${a} -->|"${label(e.label)}"| ${z}` : `  ${a} --> ${z}`)
  }
  lines.push(
    `  classDef ends fill:${GREEN},stroke:${GREEN},color:#ffffff`,
    `  classDef step fill:${BAND},stroke:${GREEN},color:${INK}`,
    `  classDef decision fill:#ffffff,stroke:${GREEN},color:${INK}`,
  )
  const group = (t: string) => b.nodes.filter((n) => n.type === t).map((n) => ids.get(n.id)!)
  const ends = [...group('start'), ...group('end')]
  if (ends.length) lines.push(`  class ${ends.join(',')} ends`)
  if (group('step').length) lines.push(`  class ${group('step').join(',')} step`)
  if (group('decision').length) lines.push(`  class ${group('decision').join(',')} decision`)
  return lines.join('\n')
}

let ready: Promise<typeof import('mermaid')['default']> | null = null
function loadMermaid() {
  // Loaded only when a BRD is written, so the rest of the app stays light.
  ready ??= import('mermaid').then(({ default: mermaid }) => {
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      theme: 'base',
      htmlLabels: false,
      flowchart: { htmlLabels: false, curve: 'basis', nodeSpacing: 36, rankSpacing: 44, padding: 12 },
      themeVariables: {
        fontFamily: 'Arial, Helvetica, sans-serif', fontSize: '14px',
        primaryColor: BAND, primaryBorderColor: GREEN, primaryTextColor: INK, lineColor: GREEN,
        edgeLabelBackground: '#ffffff', tertiaryColor: '#ffffff',
      },
    })
    return mermaid
  })
  return ready
}

let seq = 0

/** The flow as an SVG data URI sized from its viewBox, or null when it cannot be drawn. */
export async function flowToImage(b: Pick<BrdBlock, 'nodes' | 'edges'>): Promise<string | null> {
  if (b.nodes.length < 2) return null
  try {
    const mermaid = await loadMermaid()
    const { svg } = await mermaid.render(`brd-flow-${Date.now()}-${seq++}`, flowToMermaid(b))
    // Give the image a real size (Mermaid sets width 100%), so it scales down cleanly in the page.
    const el = new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement
    const vb = (el.getAttribute('viewBox') ?? '').split(/\s+/).map(Number)
    if (vb.length === 4 && vb[2] > 0 && vb[3] > 0) {
      el.setAttribute('width', String(Math.ceil(vb[2])))
      el.setAttribute('height', String(Math.ceil(vb[3])))
      el.removeAttribute('style')
    }
    const text = new XMLSerializer().serializeToString(el)
    return `data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(text)))}`
  } catch {
    return null
  }
}

/** Draws every flow in the BRD; the map goes to brdToHtml. A flow that fails is listed as steps instead. */
export async function drawBrdFlows(doc: BrdDocument): Promise<Map<BrdBlock, string>> {
  const out = new Map<BrdBlock, string>()
  for (const s of doc.sections ?? []) {
    for (const b of s.blocks ?? []) {
      if (b.kind !== 'flow' || !b.nodes?.length) continue
      const img = await flowToImage({ nodes: b.nodes, edges: b.edges ?? [] })
      if (img) out.set(b, img)
    }
  }
  return out
}
