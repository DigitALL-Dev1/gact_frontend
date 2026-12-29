// Charts of S20 Plan and Go: spend over time, cost against time, and the spread of the simulated runs.
import type { Forecast } from '../../data/planModel'

export const usd = (n: number) => `USD ${Math.round(n).toLocaleString('en-US')}`
export const n0 = (n: number) => Math.round(n).toLocaleString('en-US')

/** A round step that splits a range into about `parts`. */
function step(range: number, parts: number) {
  const raw = Math.max(range, 1) / parts
  const power = 10 ** Math.floor(Math.log10(raw))
  return [1, 2, 5, 10].map((m) => m * power).find((s) => s >= raw)!
}
const ticks = (from: number, to: number, parts: number) => { const s = step(to - from, parts); const out: number[] = []; for (let v = Math.ceil(from / s) * s; v <= to + 1e-9; v += s) out.push(v); return out }

export function SpendChart({ f, target }: { f: Forecast; target: number | null }) {
  const W = 620, H = 260, L = 58, R = 104, T = 14, B = 28
  const xMax = Math.max(f.days80 * 1.04, 1), yMax = Math.max(f.p80, target ?? 0) * 1.12
  const sx = (d: number) => L + (d / xMax) * (W - L - R), sy = (c: number) => T + (1 - c / yMax) * (H - T - B)
  // Spending starts slowly, is fastest in the middle and slows down at the end.
  const g = (v: number) => 1 / (1 + Math.exp(-7 * (v - 0.5)))
  const share = (u: number) => (g(Math.min(1, Math.max(0, u))) - g(0)) / (g(1) - g(0))
  const ts = Array.from({ length: 61 }, (_, i) => (i * xMax) / 60)
  const line = (cost: number, days: number) => ts.map((t) => [t, cost * share(t / days)] as const)
  const c20 = line(f.p20, f.days20), c50 = line(f.p50, f.days50), c80 = line(f.p80, f.days80)
  const xy = (p: readonly (readonly [number, number])[]) => p.map(([t, c]) => `${sx(t)},${sy(c)}`)
  const band = [...xy(ts.map((t, i) => [t, Math.max(c20[i][1], c80[i][1])])), ...xy(ts.map((t, i) => [t, Math.min(c20[i][1], c80[i][1])])).reverse()]
  const names = [{ k: 'Safe', v: f.p80 }, { k: 'Likely', v: f.p50 }, { k: 'Best', v: f.p20 }].map((l) => ({ ...l, y: sy(l.v) }))
  for (let i = 1; i < names.length; i++) if (names[i].y - names[i - 1].y < 14) names[i].y = names[i - 1].y + 14
  return (
    <svg className="v3-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Money spent over time. Likely ${usd(f.p50)} in ${Math.round(f.days50)} working days, safe ${usd(f.p80)} in ${Math.round(f.days80)}${target ? `, budget ${usd(target)}` : ''}.`}>
      {ticks(0, yMax, 4).map((v) => <g key={v}><line className="axis" x1={L} x2={W - R} y1={sy(v)} y2={sy(v)} /><text x={L - 6} y={sy(v) + 4} textAnchor="end">{n0(v)}</text></g>)}
      {ticks(0, xMax, 5).map((d) => <text key={d} x={sx(d)} y={H - 8} textAnchor="middle">Day {n0(d)}</text>)}
      <polygon className="band" points={band.join(' ')} />
      <polyline className="p50" points={xy(c50).join(' ')} />
      {target && <><line className="target" x1={L} x2={W - R} y1={sy(target)} y2={sy(target)} /><text className="target-label" x={L + 8} y={sy(target) - 6}>Budget {usd(target)}</text></>}
      {names.map((l) => <text key={l.k} x={W - R + 6} y={l.y + 4} className={l.k === 'Likely' ? 'strong' : ''}>{l.k} {n0(l.v)}</text>)}
    </svg>
  )
}

export interface Point { label: string; days: number; cost: number; current: boolean }

export function TradeChart({ points }: { points: Point[] }) {
  const W = 380, H = 230, L = 52, R = 56, T = 24, B = 28
  const span = (v: number[]) => { const lo = Math.min(...v), hi = Math.max(...v), pad = Math.max((hi - lo) * 0.18, hi * 0.04, 1); return [Math.max(lo - pad, 0), hi + pad] as const }
  const [x0, x1] = span(points.map((p) => p.days)), [y0, y1] = span(points.map((p) => p.cost))
  const sx = (d: number) => L + ((d - x0) / (x1 - x0)) * (W - L - R), sy = (c: number) => T + (1 - (c - y0) / (y1 - y0)) * (H - T - B)
  return (
    <svg className="v3-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Cost against time: ${points.map((p) => `${p.label} ${usd(p.cost)} in ${Math.round(p.days)} days`).join('; ')}.`}>
      {ticks(y0, y1, 4).map((v) => <g key={v}><line className="axis" x1={L} x2={W - R} y1={sy(v)} y2={sy(v)} /><text x={L - 6} y={sy(v) + 4} textAnchor="end">{n0(v)}</text></g>)}
      {ticks(x0, x1, 4).map((d) => <text key={d} x={sx(d)} y={H - 8} textAnchor="middle">{n0(d)} days</text>)}
      {[...points].sort((a, b) => Number(a.current) - Number(b.current)).map((p) => (
        <g key={p.label}>
          <circle cx={sx(p.days)} cy={sy(p.cost)} r={p.current ? 8 : 5.5} fill={p.current ? 'var(--primary)' : '#7d8a84'}><title>{`${p.label}: ${usd(p.cost)}, ${Math.round(p.days)} days`}</title></circle>
          <text x={sx(p.days)} y={sy(p.cost) - 12} textAnchor="middle" className={p.current ? 'strong' : ''}>{p.label}</text>
        </g>
      ))}
    </svg>
  )
}

export function Histogram({ f, target }: { f: Forecast; target: number | null }) {
  const W = 620, H = 150, L = 10, B = 24
  const min = Math.min(...f.costs), max = Math.max(...f.costs), bins = 28, w = (max - min) / bins || 1
  const counts = Array.from({ length: bins }, () => 0)
  f.costs.forEach((c) => { counts[Math.min(bins - 1, Math.floor((c - min) / w))]++ })
  const top = Math.max(...counts), bw = (W - 2 * L) / bins
  const sx = (c: number) => L + ((c - min) / (max - min || 1)) * (W - 2 * L)
  return (
    <svg className="v3-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${n0(f.runs)} simulated builds cost from ${usd(min)} to ${usd(max)}; four in five cost less than ${usd(f.p80)}.`}>
      {counts.map((c, i) => { const h = (c / top) * (H - B - 12); return <rect key={i} x={L + i * bw + 1} y={H - B - h} width={bw - 2} height={h} rx="1" fill={min + (i + 0.5) * w <= (target ?? f.p80) ? 'var(--chart-green)' : '#d97706'}><title>{`${usd(min + i * w)} to ${usd(min + (i + 1) * w)}: ${c} of ${n0(f.runs)}`}</title></rect> })}
      {[{ k: 'Likely', v: f.p50 }, { k: 'Safe', v: f.p80 }].map((p) => <g key={p.k}><line x1={sx(p.v)} x2={sx(p.v)} y1={4} y2={H - B} stroke="var(--text)" strokeDasharray="2 2" /><text x={sx(p.v)} y={H - 7} textAnchor="middle" className="strong">{p.k}</text></g>)}
      {target != null && target >= min && target <= max && <line className="target" x1={sx(target)} x2={sx(target)} y1={0} y2={H - B} />}
    </svg>
  )
}
