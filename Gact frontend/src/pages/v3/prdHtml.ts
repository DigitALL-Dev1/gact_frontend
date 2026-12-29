// Builds the PRD editor HTML in the GREEN document style (GTD), as in the GACT 2.0 PRD: numbered sections, screen
// figures with their BRD and PRD references, requirements with acceptance conditions, and an S.No column on every table.
import type { ExpressIntake } from '../../api/expressBrd'
import type { PrdBlock, PrdDocument } from '../../api/expressPrd'
import type { ScreenSet } from '../../api/expressScreens'
import { esc, table, today, unnumber } from './brdHtml'

export interface PrdMeta { intake: ExpressIntake; set: ScreenSet; author: string; model: string }

/** Ids keep their hyphens together, so they never break across lines. */
const ids = (list: string[]) => esc(list.join(', ')).replace(/-/g, '\u2011')

function block(b: PrdBlock, section: number, n: { table: number; sub: number; figure: number }, images: Map<string, string>, set: ScreenSet): string {
  switch (b.kind) {
    case 'paragraph':
      return b.text.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean).map((p) => `<p>${esc(p)}</p>`).join('')
    case 'bullets':
      return `<ul>${b.items.filter((i) => i.trim()).map((i) => `<li><p>${esc(i.trim())}</p></li>`).join('')}</ul>`
    case 'subheading':
      return `<h3>${section}.${++n.sub} ${esc(unnumber(b.text))}</h3>`
    case 'table':
      return table(`Table ${section}.${++n.table}: ${b.caption.replace(/^table\s*[\d.]*:?\s*/i, '').trim() || 'Details'}`, b.columns, b.rows)
    case 'screen': {
      const image = images.get(b.figure || b.id)
      if (!image) return ''
      const screen = set.screens.find((s) => s.id === b.id)
      const name = `${b.code || screen?.code || ''} ${b.name || screen?.name || ''}`.trim()
      const caption = `Figure ${section}.${++n.figure}: ${esc(name)}: ${esc(b.caption)}${b.refs.length ? ` | ${ids(b.refs)}` : ''}`
      return `<img src="${image}" alt="${esc(`Screen ${name}. ${b.caption}`)}"><p><strong>${caption}</strong></p>${b.text.trim() ? `<p>${esc(b.text.trim())}</p>` : ''}`
    }
    case 'requirement':
      return `<p><strong>${ids([b.id])} (${[b.priority, ...(b.sources.length ? [ids(b.sources)] : [])].join(', ')}):</strong> ${esc(b.text)} <strong>Acceptance:</strong> ${esc(b.acceptance)}</p>`
    default:
      return ''
  }
}

/** The PRD as editor HTML, also while it is still being written. All text is escaped. */
export function prdToHtml(doc: PrdDocument, meta: PrdMeta, images: Map<string, string>): string {
  const { intake, set } = meta
  const planned = set.screens.filter((s) => !s.version_of)
  const title = doc.title || 'Product Requirements Document'
  let html = `<h1>${esc(title)}</h1>`
  if (doc.summary.trim()) html += `<p>${esc(doc.summary.trim())}</p>`
  html += table('Table 0.1: Document identification', ['Field', 'Value'], [
    ['Document', title],
    ['Document type', 'Product Requirements Document (PRD), GACT Express track'],
    ['Source', `Saved BRD for GACT intake ${intake.id}, and its ${planned.length} screens`],
    ['Business owner', intake.business_owner?.trim() || 'To be confirmed'],
    ['Author', meta.author],
    ['Version', '0.1 Draft'],
    ['Date', today()],
    ['Classification', 'D2 Internal'],
    ['Status', 'Draft for review and approval'],
    ['Screen content', 'Names and figures shown on the screens are placeholders.'],
    ['AI drafting', `Drafted by AI (${meta.model}). A person must review and approve it.`],
  ])
  doc.sections.forEach((s, i) => {
    const n = { table: 0, sub: 0, figure: 0 }
    html += `<h2>${i + 1}. ${esc(unnumber(s.heading))}</h2>${s.blocks.map((b) => block(b, i + 1, n, images, set)).join('')}`
  })
  return html
}
