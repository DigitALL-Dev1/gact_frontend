// Draws an architecture: ELK places the parts in their zones and routes the connections, so any design stays readable.
import { useEffect, useRef, useState } from 'react'
import type { ElkExtendedEdge, ElkNode } from 'elkjs/lib/elk-api'
import type { Component, Connection, Zone } from '../../api/expressArchitecture'

const BOX = { w: 214, h: 74 }
const ZONES: Record<Zone, { name: string; tone: string }> = {
  users: { name: 'People and apps', tone: 'grey' },
  edge: { name: 'Edge', tone: 'amber' },
  production: { name: 'VPS1, production', tone: 'green' },
  recovery: { name: 'VPS2, recovery', tone: 'blue' },
  external: { name: 'Outside services', tone: 'grey' },
}
const GAP = { 'elk.spacing.nodeNode': '24', 'elk.layered.spacing.nodeNodeBetweenLayers': '36', 'elk.spacing.edgeNode': '14', 'elk.layered.spacing.edgeNodeBetweenLayers': '14', 'elk.spacing.edgeEdge': '10', 'elk.layered.spacing.edgeEdgeBetweenLayers': '10' }

interface Line { id: string; source: string; target: string; both: boolean; label: string; background: boolean; path: string; at?: { x: number; y: number } }
interface Drawing { w: number; h: number; zones: { id: Zone; x: number; y: number; w: number; h: number }[]; spots: Map<string, { x: number; y: number }>; lines: Line[] }

let elk: Promise<{ layout: (g: ElkNode) => Promise<ElkNode> }> | null = null
// Loaded only when an architecture is shown, so the rest of the app stays light.
const loadElk = () => (elk ??= import('elkjs/lib/elk.bundled.js').then(({ default: ELK }) => new ELK()))

/** One line for each pair of parts: calls in both directions share it. */
function joined(connections: Connection[], ids: Set<string>): Omit<Line, 'path' | 'at'>[] {
  const out = new Map<string, Omit<Line, 'path' | 'at'>>()
  for (const c of connections) {
    if (!ids.has(c.source) || !ids.has(c.target)) continue
    const back = out.get(`${c.target}>${c.source}`)
    if (back) { back.both = true; back.label = back.label || c.label; continue }
    out.set(`${c.source}>${c.target}`, { id: `${c.source}>${c.target}`, source: c.source, target: c.target, both: false, label: c.label, background: c.in_background })
  }
  return [...out.values()]
}

/** The middle of a line's longest stretch, where its label has the most room. */
function labelSpot(points: { x: number; y: number }[]) {
  let best = { length: -1, x: 0, y: 0 }
  for (let i = 1; i < points.length; i++) {
    const [a, b] = [points[i - 1], points[i]]
    const length = Math.abs(a.x - b.x) + Math.abs(a.y - b.y)
    if (length > best.length) best = { length, x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
  }
  return points.length > 1 ? { x: best.x, y: best.y } : undefined
}

/** Lays it out left to right and top to bottom, and keeps the one that shows larger in the given space. */
export async function arrange(components: Component[], connections: Connection[], board: { w: number; h: number }): Promise<Drawing> {
  const [across, down] = await Promise.all([layOut(components, connections, 'RIGHT'), layOut(components, connections, 'DOWN')])
  const scale = (d: Drawing) => Math.min(board.w / d.w, board.h / d.h)
  return scale(down) > scale(across) ? down : across
}

async function layOut(components: Component[], connections: Connection[], direction: 'RIGHT' | 'DOWN'): Promise<Drawing> {
  const lines = joined(connections, new Set(components.map((c) => c.id)))
  const zones = (Object.keys(ZONES) as Zone[]).filter((z) => components.some((c) => c.zone === z))
  const root = await (await loadElk()).layout({
    id: 'root',
    layoutOptions: { 'elk.algorithm': 'layered', 'elk.direction': direction, 'elk.hierarchyHandling': 'INCLUDE_CHILDREN', 'elk.edgeRouting': 'ORTHOGONAL',
      'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX', 'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES', ...GAP, 'elk.spacing.componentComponent': '40' },
    children: zones.map((z) => ({
      id: `zone:${z}`,
      layoutOptions: { 'elk.padding': '[top=42,left=22,bottom=22,right=22]', ...GAP },
      children: components.filter((c) => c.zone === z).map((c) => ({ id: c.id, width: BOX.w, height: BOX.h })),
    })),
    edges: lines.map((l) => ({ id: l.id, sources: [l.source], targets: [l.target] })),
  })
  // Edge points are relative to the box that holds the edge, so keep where each box is.
  const origin = new Map<string, { x: number; y: number }>([['root', { x: 0, y: 0 }]])
  const spots = new Map<string, { x: number; y: number }>()
  const placed: Drawing['zones'] = []
  for (const z of root.children ?? []) {
    origin.set(z.id, { x: z.x!, y: z.y! })
    placed.push({ id: z.id.slice(5) as Zone, x: z.x!, y: z.y!, w: z.width!, h: z.height! })
    for (const c of z.children ?? []) spots.set(c.id, { x: z.x! + c.x!, y: z.y! + c.y! })
  }
  const routed = new Map<string, ElkExtendedEdge & { container?: string }>()
  for (const holder of [root, ...(root.children ?? [])]) for (const e of holder.edges ?? []) routed.set(e.id, e)
  return {
    w: root.width!, h: root.height!, zones: placed, spots,
    lines: lines.map((l) => {
      const e = routed.get(l.id)
      const o = origin.get(e?.container ?? 'root') ?? { x: 0, y: 0 }
      const s = e?.sections?.[0]
      const points = s ? [s.startPoint, ...(s.bendPoints ?? []), s.endPoint].map((p) => ({ x: p.x + o.x, y: p.y + o.y })) : []
      return { ...l, path: points.length ? `M${points.map((p) => `${p.x},${p.y}`).join(' L')}` : '', at: labelSpot(points) }
    }),
  }
}

const cut = (t: string, n: number) => (t.length > n ? `${t.slice(0, n - 1)}…` : t)

/** Lays the architecture out again when its parts change. The last drawing stays until the next one is ready. */
export function useDrawing(components: Component[], connections: Connection[]): Drawing | null {
  const [drawing, setDrawing] = useState<Drawing | null>(null)
  const latest = useRef(0)
  useEffect(() => {
    const turn = ++latest.current
    if (!components.length) { setDrawing(null); return }
    // About the size of the board on the page.
    const board = { w: Math.max(window.innerWidth - 400, 320), h: Math.max(window.innerHeight - 390, 490) }
    arrange(components, connections, board).then((d) => { if (turn === latest.current) setDrawing(d) }, () => { /* keep the last drawing */ })
  }, [components, connections])
  return drawing
}

export function ArchDiagram({ drawing, components, selected, added, changed, problems, flow }: {
  drawing: Drawing
  components: Component[]
  selected: string | null
  /** Parts that are new or different in a proposed change. */
  added?: Set<string>
  changed?: Set<string>
  /** Parts named by a failed check. */
  problems?: Set<string>
  /** The component ids of the user flow being shown, in order. */
  flow?: string[] | null
}) {
  const steps = new Map<string, number[]>()
  flow?.forEach((id, i) => steps.set(id, [...(steps.get(id) ?? []), i + 1]))
  const inFlow = new Set((flow ?? []).slice(1).map((id, i) => [flow![i], id].sort().join('|')))
  const isOn = (l: Line) => l.source === selected || l.target === selected || inFlow.has([l.source, l.target].sort().join('|'))
  return (
    <svg className={`aa-diagram ${flow ? 'showing-flow' : ''}`} width={drawing.w} height={drawing.h} viewBox={`0 0 ${drawing.w} ${drawing.h}`} role="group" aria-label="Architecture diagram">
      <defs>
        {['', '-on'].map((v) => (
          <marker key={v} id={`aa-arrow${v}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" className={`aa-head${v}`} /></marker>
        ))}
      </defs>
      {drawing.zones.map((z) => (
        <g key={z.id} className={`aa-zone aa-zone-${ZONES[z.id].tone}`}>
          <rect x={z.x} y={z.y} width={z.w} height={z.h} rx={16} />
        </g>
      ))}
      {drawing.lines.map((l) => {
        const on = isOn(l)
        const head = `url(#aa-arrow${on ? '-on' : ''})`
        return (
          <g key={l.id} className={`aa-edge ${on ? 'on' : ''} ${l.background ? 'background' : ''}`}>
            <path d={l.path} markerEnd={head} markerStart={l.both ? head : undefined} />
            <title>{l.label}</title>
          </g>
        )
      })}
      {/* Titles go over the lines, with a halo, so a line passing through never hides them. */}
      {drawing.zones.map((z) => <g key={z.id} className={`aa-zone aa-zone-${ZONES[z.id].tone}`}><text x={z.x + 18} y={z.y + 25}>{ZONES[z.id].name}</text></g>)}
      {/* Labels would crowd the drawing, so they show for the part or flow in hand. */}
      {drawing.lines.filter((l) => l.at && l.label && isOn(l)).map((l) => {
        const w = l.label.length * 7.4 + 14
        return <g key={l.id} className="aa-label"><rect x={l.at!.x - w / 2} y={l.at!.y - 11} width={w} height={22} rx={6} /><text x={l.at!.x} y={l.at!.y + 5} textAnchor="middle">{l.label}</text></g>
      })}
      {components.map((c) => {
        const p = drawing.spots.get(c.id)
        if (!p) return null
        const tag = added?.has(c.id) ? 'NEW' : changed?.has(c.id) ? 'CHANGED' : problems?.has(c.id) ? 'CHECK' : c.outside_dx1 ? 'NOT DX1' : ''
        return (
          <g key={c.id} data-part={c.id} transform={`translate(${p.x},${p.y})`} tabIndex={0} role="button" aria-label={`${c.name}, ${c.tech}`}
            className={`aa-comp aa-kind-${c.kind} ${added?.has(c.id) || changed?.has(c.id) ? 'new' : ''} ${selected === c.id ? 'sel' : ''} ${problems?.has(c.id) || c.outside_dx1 ? 'off' : ''} ${flow && !steps.has(c.id) ? 'dim' : ''}`}>
            <title>{`${c.name}: ${c.tech}`}</title>
            <rect width={BOX.w} height={BOX.h} rx={c.kind === 'person' ? 37 : 11} />
            <text x={c.kind === 'person' ? 24 : 14} y={32} className="n">{cut(c.name, 23)}</text>
            <text x={c.kind === 'person' ? 24 : 14} y={53} className="t">{cut(c.tech, c.kind === 'person' ? 25 : 28)}</text>
            {tag && <g transform={`translate(${BOX.w - tag.length * 7 - 20},-9)`}><rect width={tag.length * 7 + 12} height={18} rx={9} className={`tag ${tag === 'NEW' || tag === 'CHANGED' ? '' : 'off'}`} /><text x={(tag.length * 7 + 12) / 2} y={13} textAnchor="middle" className="tag-t">{tag}</text></g>}
            {(steps.get(c.id) ?? []).map((n, i) => <g key={n} transform={`translate(${6 + i * 27},-13)`}><circle cx={12} cy={12} r={12} className="step-dot" /><text x={12} y={16} textAnchor="middle" className="step-n">{n}</text></g>)}
          </g>
        )
      })}
    </svg>
  )
}
