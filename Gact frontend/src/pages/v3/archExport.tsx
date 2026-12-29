// Downloads of an architecture: the diagram as an image, and the whole design as a Word report.
import type { Architecture, SavedArchitecture } from '../../api/expressArchitecture'
import { ArchDiagram, arrange } from './ArchDiagram'
import { BAND, GREEN, day, newReport, svgPicture, type Picture } from './wordReport'

/** The diagram on white paper; the page draws it on a dark board. */
const LIGHT = `
  text { font-family: Arial, Helvetica, sans-serif; }
  .aa-zone rect { fill: #f7f9f8; stroke: #9aa5a0; stroke-width: 1.5; stroke-dasharray: 6 5; }
  .aa-zone text { paint-order: stroke; stroke: #ffffff; stroke-width: 6px; stroke-linejoin: round; font-size: 15px; font-weight: 700; letter-spacing: 0.6px; fill: #45514b; }
  .aa-zone-green rect { fill: #f0f8f3; stroke: #${GREEN}; } .aa-zone-green text { fill: #${GREEN}; }
  .aa-zone-blue rect { fill: #f1f6fd; stroke: #2563eb; } .aa-zone-blue text { fill: #1d4ed8; }
  .aa-zone-amber rect { fill: #fdf8ee; stroke: #b7791f; } .aa-zone-amber text { fill: #8a5a10; }
  .aa-edge path { fill: none; stroke: #6b7672; stroke-width: 1.6; }
  .aa-edge.background path { stroke-dasharray: 6 5; }
  .aa-head, .aa-head-on { fill: #6b7672; stroke: none; }
  .aa-comp > rect { fill: #ffffff; stroke: #6b7672; stroke-width: 1.5; }
  .aa-comp .n { font-size: 16px; font-weight: 700; fill: #1c2321; }
  .aa-comp .t { font-size: 13px; fill: #4d5955; }
  .aa-kind-person > rect { fill: #e8f0fc; stroke: #3b6fb5; }
  .aa-kind-app > rect { fill: #e4f4f8; stroke: #22809a; }
  .aa-kind-worker > rect { fill: #f8f3e6; stroke: #94793c; }
  .aa-kind-store > rect { fill: #${BAND}; stroke: #${GREEN}; }
  .aa-kind-edge > rect { fill: #fdf1d9; stroke: #b7791f; }
  .aa-kind-external > rect { fill: #f3f4f5; stroke: #7d858d; stroke-dasharray: 4 3; }
  .aa-comp.off > rect { fill: #fde8e6; stroke: #c62828; }
  .tag.off { fill: #c62828; } .tag-t { font-size: 10px; font-weight: 700; fill: #ffffff; }`

/** The diagram as an image, laid out to fit a portrait page. */
export async function diagramImage(arch: Architecture): Promise<Picture> {
  const drawing = await arrange(arch.components, arch.connections, { w: 1000, h: 1250 })
  return svgPicture(<ArchDiagram drawing={drawing} components={arch.components} selected={null} />, LIGHT, drawing, 24)
}

const KIND: Record<string, string> = { person: 'People', edge: 'Edge', app: 'App', service: 'Service', worker: 'Background worker', store: 'Data store', external: 'Outside service' }

/** The whole design as a Word document. */
export async function architectureDocument(saved: SavedArchitecture, author: string): Promise<Blob> {
  const [w, picture] = await Promise.all([newReport(), diagramImage(saved.architecture)])
  const a = saved.architecture
  const nameOf = (id: string) => a.components.find((c) => c.id === id)?.name ?? id

  const title = `${saved.product} Architecture`
  const passed = saved.checks.filter((c) => c.ok).length
  const status = saved.status === 'approved' ? `Approved by ${saved.approved_by} on ${day(saved.approved_at ?? undefined)}` : 'Draft for review and approval'

  const children = [
    w.title(title),
    w.p(`This document describes the software architecture of ${saved.product}, designed from its ${saved.sources.join(', ')}. ${a.summary}`),
    ...w.table('Document identification', ['Field', 'Value'], [1, 3], [
      ['Document', title],
      ['Source', `Saved ${saved.sources.join(', ')} for GACT intake ${saved.intake_id}`],
      ['Revision', `R${saved.revision}, ${day(saved.updated_at)}`],
      ['Status', status],
      ['Checks', `${passed} of ${saved.checks.length} passed`],
      ...(saved.outdated ? [['Note', 'The BRD or PRD changed after this architecture was designed.']] : []),
      ['Author', author],
      ['Exported', day()],
      ['Classification', 'D2 Internal'],
      ['AI drafting', `Designed by AI (${saved.model}). A person must review and approve it.`],
    ]),
    w.h1('What shapes the design'),
    ...w.table('Needs that shape the design', ['Need', 'What it means', 'From'], [2, 4, 1.4], a.drivers.map((x) => [x.name, x.need, x.source])),
    ...w.table('Options considered', ['Option', 'What it is', 'Good', 'Weak'], [1.6, 3, 2.4, 2.4], a.options.map((x) => [x.chosen ? `${x.name} (chosen)` : x.name, x.summary, x.strengths, x.weaknesses])),
    w.h1('Architecture diagram', true),
    ...await w.figure(`${saved.product} architecture. Dashed lines run in the background.`, `Parts: ${a.components.map((c) => c.name).join(', ')}.`, picture),
    w.h1('Parts', true),
    ...w.table('Parts of the architecture', ['Part', 'Technology', 'What it does', 'Why it is there', 'Delivers'], [1.5, 1.4, 2.6, 2.6, 1.5],
      a.components.map((c) => [`${c.name} (${KIND[c.kind]})`, c.outside_dx1 ? `${c.tech} (outside DX1)` : c.tech, c.purpose, c.why, c.requirements.join(', ')])),
    w.h1('Connections'),
    ...w.table('What passes between the parts', ['From', 'To', 'What passes', 'Details'], [1.6, 1.6, 1.5, 3.6],
      a.connections.map((c) => [nameOf(c.source), nameOf(c.target), c.label, c.in_background ? `${c.detail.replace(/[.\s]*$/, '')}. Runs in the background.` : c.detail])),
    w.h1('BRD requirements'),
    ...(saved.requirements.length ? w.table('Parts that deliver each requirement', ['BRD requirement', 'Parts'], [1, 4],
      saved.requirements.map((r) => [r, a.components.filter((c) => c.requirements.includes(r)).map((c) => c.name).join(', ') || 'None yet'])) : [w.p('The BRD has no numbered requirements to trace.')]),
    w.h1('User flows'),
    ...a.flows.flatMap((f) => [w.h2(f.name), ...w.steps(f.steps.map((x) => ({ name: nameOf(x.component), text: x.action })))]),
    w.h1('Data'),
    ...w.table('Data and how it is protected', ['Data', 'What it holds', 'Kept in', 'Sensitivity', 'Kept for', 'Recovery'], [1.5, 2.4, 1.3, 1.25, 1.4, 2.2], a.data.map((x) => [x.name, x.contents, nameOf(x.store), x.sensitivity, x.retention, x.recovery])),
    w.h1('Security'),
    ...w.table('Threats and controls', ['Part', 'Threat', 'Control'], [1.4, 3, 3.6], a.security.map((x) => [nameOf(x.component), x.threat, x.control])),
    w.h1('When something fails'),
    ...w.table('Failures and responses', ['If this fails', 'People notice', 'What the design does'], [1.4, 3, 3.6], a.failures.map((x) => [nameOf(x.component), x.effect, x.response])),
    w.h1('Decisions'),
    ...w.table('Decisions that are costly to change later', ['Decision', 'Choice', 'Instead of', 'Why', 'Given up'], [1.3, 2.2, 1.8, 2.2, 1.8], a.decisions.map((x) => [x.decision, x.choice, x.alternatives, x.reason, x.tradeoff])),
    w.h1('Checks'),
    ...w.table('Rules the design was checked against', ['Rule', 'Result', 'Finding'], [3, 0.9, 3.6], saved.checks.map((c) => [c.name, c.ok ? 'Pass' : c.must ? 'Fail' : 'Look at', c.detail])),
    ...(a.open_questions.length ? [w.h1('Open questions'), ...a.open_questions.map(w.bullet)] : []),
  ]

  return w.pack(children, { title, revision: saved.revision, author, description: `Architecture of ${saved.product}, R${saved.revision}` })
}
