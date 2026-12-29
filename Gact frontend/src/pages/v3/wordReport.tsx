// Word reports in the GREEN document style (GTD): Arial, green headings and table headers, banded rows, an S.No column,
// and the logo and page numbers on every page. Used by the AI architect and Plan and Go downloads.
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import type { ReactNode } from 'react'
import type { FileChild } from 'docx'

export const GREEN = '007336', BAND = 'eaf5ef'
const RULE = 'bfc7cc', INK = '333333', MUTED = '5b6670'

export interface Picture { blob: Blob; w: number; h: number }

/** Draws one SVG, with its own styles, as a PNG on white at twice its size. */
export async function svgPicture(drawing: ReactNode, css: string, size?: { w: number; h: number }, pad = 0): Promise<Picture> {
  const host = document.createElement('div')
  const root = createRoot(host)
  flushSync(() => root.render(drawing))
  const svg = host.querySelector('svg')!
  const w = Math.ceil(size?.w ?? svg.viewBox.baseVal.width) + pad * 2, h = Math.ceil(size?.h ?? svg.viewBox.baseVal.height) + pad * 2
  svg.setAttribute('viewBox', `${-pad} ${-pad} ${w} ${h}`)
  svg.setAttribute('width', String(w))
  svg.setAttribute('height', String(h))
  const style = document.createElementNS('http://www.w3.org/2000/svg', 'style')
  style.textContent = css
  svg.prepend(style)
  const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(svg)], { type: 'image/svg+xml' }))
  setTimeout(() => root.unmount()) // React does not allow unmounting while it may still be rendering
  try {
    const image = new Image()
    image.src = url
    await image.decode()
    const canvas = document.createElement('canvas')
    canvas.width = w * 2
    canvas.height = h * 2
    const g = canvas.getContext('2d')!
    g.fillStyle = '#ffffff'
    g.fillRect(0, 0, canvas.width, canvas.height)
    g.drawImage(image, 0, 0, canvas.width, canvas.height)
    const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, 'image/png'))
    if (!blob) throw new Error('A drawing could not be turned into an image. Please try again.')
    return { blob, w, h }
  } finally {
    URL.revokeObjectURL(url)
  }
}

export const day = (iso?: string) => (iso ? new Date(iso) : new Date()).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })
/** Ids such as BR-ABC-001 keep their hyphens together, so they never break across lines. */
const whole = (t: string) => t.replace(/\b[A-Z]{2,}(?:-[A-Z0-9]+)+\b/g, (id) => id.replace(/-/g, '\u2011'))

const PAGE = { w: 11906, h: 16838, side: 1000, top: 1300, bottom: 1000 } // A4, in twentieths of a point
const WIDTH = PAGE.w - PAGE.side * 2

export type Report = Awaited<ReturnType<typeof newReport>>

/** The parts of a report. Sections, tables and figures are numbered in the order they are made. */
export async function newReport() {
  // Loaded only when someone downloads, so the rest of the app stays light.
  const [d, logo] = await Promise.all([
    import('docx'),
    fetch('/green-digitall-logo.png').then((r) => { if (!r.ok) throw new Error('The logo could not be loaded. Please try again.'); return r.arrayBuffer() }),
  ])
  let section = 0, sub = 0, tables = 0, figures = 0, lists = 0

  const p = (text: string) => new d.Paragraph({ children: [new d.TextRun(whole(text))], spacing: { after: 120 } })
  const bullet = (text: string) => new d.Paragraph({ children: [new d.TextRun(whole(text))], numbering: { reference: 'bullets', level: 0 }, spacing: { after: 60 } })
  /** A numbered list; each item can start with a bold name. */
  const steps = (items: { name: string; text: string }[]) => {
    const instance = lists++
    return items.map((s) => new d.Paragraph({ numbering: { reference: 'steps', level: 0, instance }, spacing: { after: 60 }, children: [new d.TextRun({ text: `${s.name}: `, bold: true }), new d.TextRun(whole(s.text))] }))
  }
  const title = (text: string) => new d.Paragraph({ children: [new d.TextRun({ text, bold: true, color: GREEN, size: 36 })], spacing: { after: 120 } })
  const h1 = (text: string, newPage = false) => { section += 1; sub = 0; tables = 0; figures = 0; return new d.Paragraph({ text: `${section}. ${text}`, heading: d.HeadingLevel.HEADING_1, pageBreakBefore: newPage }) }
  const h2 = (text: string) => new d.Paragraph({ text: `${section}.${++sub} ${text}`, heading: d.HeadingLevel.HEADING_2 })
  const caption = (text: string, keepNext: boolean) => new d.Paragraph({ children: [new d.TextRun({ text, bold: true, color: GREEN, size: 17 })], spacing: { before: 120, after: 60 }, keepNext })

  /** A captioned table. widths are shares of the page width, without the S.No column. */
  const table = (name: string, columns: string[], widths: number[], rows: string[][]): FileChild[] => {
    if (!rows.length) return []
    const serial = 640
    const total = widths.reduce((x, y) => x + y, 0)
    const sizes = [serial, ...widths.map((w) => Math.floor(((WIDTH - serial) * w) / total))]
    sizes[sizes.length - 1] += WIDTH - sizes.reduce((x, y) => x + y, 0)
    const line = { style: d.BorderStyle.SINGLE, size: 4, color: RULE }
    const cell = (text: string, i: number, head: boolean, band: boolean) => new d.TableCell({
      width: { size: sizes[i], type: d.WidthType.DXA },
      margins: { top: 50, bottom: 50, left: 90, right: 90 },
      shading: head || band ? { type: d.ShadingType.CLEAR, color: 'auto', fill: head ? GREEN : BAND } : undefined,
      children: [new d.Paragraph({ children: [new d.TextRun({ text: whole(text), size: 18, bold: head, color: head ? 'ffffff' : INK })] })],
    })
    return [
      caption(`Table ${section}.${++tables}: ${name}`, true),
      new d.Table({
        width: { size: WIDTH, type: d.WidthType.DXA }, columnWidths: sizes, layout: d.TableLayoutType.FIXED,
        borders: { top: line, bottom: line, left: line, right: line, insideHorizontal: line, insideVertical: line },
        rows: [
          new d.TableRow({ tableHeader: true, cantSplit: true, children: ['S.No', ...columns].map((c, i) => cell(c, i, true, false)) }),
          ...rows.map((r, n) => new d.TableRow({ cantSplit: true, children: [String(n + 1), ...r].map((c, i) => cell(c, i, false, n % 2 === 1)) })),
        ],
      }),
      new d.Paragraph({ children: [], spacing: { after: 120 } }),
    ]
  }

  /** A captioned picture that fills the page width, or its height when it is tall. */
  const figure = async (name: string, alt: string, picture: Picture): Promise<FileChild[]> => {
    // Word measures pictures in pixels at 96 an inch.
    const room = { w: (WIDTH / 1440) * 96, h: ((PAGE.h - PAGE.top - PAGE.bottom) / 1440) * 96 - 110 }
    const scale = Math.min(room.w / picture.w, room.h / picture.h, 1)
    return [
      new d.Paragraph({
        alignment: d.AlignmentType.CENTER, keepNext: true,
        children: [new d.ImageRun({ type: 'png', data: await picture.blob.arrayBuffer(), transformation: { width: Math.round(picture.w * scale), height: Math.round(picture.h * scale) }, altText: { name, title: name, description: alt } })],
      }),
      caption(`Figure ${section}.${++figures}: ${name}`, false),
    ]
  }

  const pack = (children: FileChild[], about: { title: string; revision: number; author: string; description: string }) => {
    const heading = (size: number, color: string, before: number) => ({ run: { font: 'Arial', size, bold: true, color }, paragraph: { spacing: { before, after: 100 }, keepNext: true } })
    const small = (text: string) => new d.TextRun({ text, size: 16, color: MUTED })
    const numbers = (reference: string, format: 'BULLET' | 'DECIMAL', text: string) => ({
      reference, levels: [{ level: 0, format: d.LevelFormat[format], text, alignment: d.AlignmentType.LEFT, style: { paragraph: { indent: { left: 460, hanging: 320 } } } }],
    })
    return d.Packer.toBlob(new d.Document({
      title: about.title, creator: about.author, description: about.description,
      styles: { default: { document: { run: { font: 'Arial', size: 20, color: INK } }, heading1: heading(30, INK, 320), heading2: heading(23, GREEN, 200) } },
      numbering: { config: [numbers('bullets', 'BULLET', '•'), numbers('steps', 'DECIMAL', '%1.')] },
      sections: [{
        properties: { page: { size: { width: PAGE.w, height: PAGE.h }, margin: { left: PAGE.side, right: PAGE.side, top: PAGE.top, bottom: PAGE.bottom, header: 400, footer: 400 } } },
        headers: { default: new d.Header({ children: [new d.Paragraph({
          alignment: d.AlignmentType.RIGHT, border: { bottom: { style: d.BorderStyle.SINGLE, size: 8, color: GREEN, space: 6 } },
          children: [new d.ImageRun({ type: 'png', data: logo, transformation: { width: 118, height: 35 }, altText: { name: 'Logo', title: 'GREEN DigitALL', description: 'GREEN DigitALL logo' } })],
        })] }) },
        footers: { default: new d.Footer({ children: [new d.Paragraph({
          border: { top: { style: d.BorderStyle.SINGLE, size: 4, color: RULE, space: 6 } }, tabStops: [{ type: d.TabStopType.CENTER, position: WIDTH / 2 }, { type: d.TabStopType.RIGHT, position: WIDTH }],
          children: [small(`${about.title} R${about.revision}, ${about.author}`), small('\tTechnical, D2 Internal\t'), new d.TextRun({ size: 16, color: MUTED, children: ['Page ', d.PageNumber.CURRENT, ' of ', d.PageNumber.TOTAL_PAGES] })],
        })] }) },
        children,
      }],
    }))
  }
  return { title, p, bullet, steps, h1, h2, table, figure, pack }
}

/** Saves a file from the browser. */
export function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = name.replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim()
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}
