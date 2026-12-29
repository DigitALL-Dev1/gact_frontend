// Draws a generated screen from its building blocks, in the GREEN style.
import { Fragment } from 'react'
import type { Device, El, Screen, ScreenSet } from '../../api/expressScreens'

const WIDE: El['t'][] = ['header', 'search', 'filters', 'stats', 'table', 'steps', 'banner', 'text', 'actions']

function Chart({ el }: { el: Extract<El, { t: 'chart' }> }) {
  const max = Math.max(...el.points.map((p) => p.value), 1)
  if (el.kind === 'line') {
    const at = el.points.map((p, i) => `${el.points.length > 1 ? (i / (el.points.length - 1)) * 100 : 50},${46 - (Math.max(p.value, 0) / max) * 40}`)
    return (
      <>
        <svg className="sr-line-chart" viewBox="0 0 100 48" preserveAspectRatio="none" aria-hidden="true"><polyline points={at.join(' ')} vectorEffect="non-scaling-stroke" /></svg>
        <div className="sr-axis">{el.points.map((p, i) => <span key={i}>{p.label}<b>{p.value}</b></span>)}</div>
      </>
    )
  }
  return (
    <div className="sr-bars">
      {el.points.map((p, i) => <Fragment key={i}><div><b>{p.value}</b><span style={{ height: `calc((100% - 22px) * ${Math.max(p.value, 0) / max})` }} /></div><em>{p.label}</em></Fragment>)}
    </div>
  )
}

function Block({ el }: { el: El }) {
  switch (el.t) {
    case 'header': return (
      <div className="sr-header">
        {el.back && <span className="sr-back">‹</span>}
        <div><strong>{el.title}</strong>{el.subtitle && <span className="sr-sub">{el.subtitle}</span>}</div>
      </div>
    )
    case 'search': return <div className="sr-search">⌕ {el.placeholder}</div>
    case 'filters': return <div className="sr-filters">{el.items.map((f, i) => <span key={i} className={i === 0 ? 'on' : ''}>{f}</span>)}</div>
    case 'stats': return <div className="sr-stats">{el.items.map((s, i) => <div key={i} className="sr-stat"><span>{s.label}</span><strong>{s.value}</strong></div>)}</div>
    case 'list': return (
      <div className="sr-card">
        {el.title && <div className="sr-card-title">{el.title}</div>}
        {el.rows.map((r, i) => (
          <div key={i} className="sr-row">
            <span className="sr-row-text">{r.title}{r.detail && <small>{r.detail}</small>}</span>
            {r.status && <span className={`sr-badge ${r.tone}`}>{r.status}</span>}
            <span className="sr-chev">›</span>
          </div>
        ))}
      </div>
    )
    case 'table': return (
      <div className="sr-card sr-table">
        {el.title && <div className="sr-card-title">{el.title}</div>}
        <table>
          <thead><tr>{el.columns.map((c, i) => <th key={i}>{c}</th>)}</tr></thead>
          <tbody>{el.rows.map((r, i) => <tr key={i}>{r.map((c, j) => <td key={j}>{c}</td>)}</tr>)}</tbody>
        </table>
      </div>
    )
    case 'form': return (
      <div className="sr-card">
        {el.title && <div className="sr-card-title">{el.title}</div>}
        {el.fields.map((f, i) => f.type === 'checkbox'
          ? <div key={i} className="sr-check"><i className={f.value ? 'on' : ''}>{f.value ? '✓' : ''}</i>{f.label}</div>
          : (
            <div key={i} className="sr-field">
              <span>{f.label}{f.required && <b> *</b>}</span>
              <div className={`sr-input ${f.type}`}>
                <span>{f.type === 'password' && f.value ? '••••••••' : f.value}</span>
                {f.type === 'select' && <i>▾</i>}{(f.type === 'date' || f.type === 'time') && <i>{f.type === 'date' ? '▦' : '◷'}</i>}
              </div>
            </div>
          ))}
      </div>
    )
    case 'detail': return (
      <div className="sr-card">
        {el.title && <div className="sr-card-title">{el.title}</div>}
        {el.rows.map((r, i) => <div key={i} className="sr-row"><span className="sr-muted">{r.label}</span><strong className="sr-value">{r.value}</strong></div>)}
      </div>
    )
    case 'steps': return (
      <div className="sr-steps">{el.items.map((s, i) => <div key={i} className={i + 1 < el.current ? 'done' : i + 1 === el.current ? 'now' : ''}><i>{i + 1 < el.current ? '✓' : i + 1}</i>{s}</div>)}</div>
    )
    case 'map': return (
      <div className="sr-map">
        <svg viewBox="0 0 200 110" preserveAspectRatio="none" aria-hidden="true"><path d="M10 60 L45 25 L90 32 L120 55 L160 48 L190 80 L150 100 L80 96 L30 88 Z" fill="#dcebe0" stroke="#9cc3a6" strokeWidth="1.5" /></svg>
        {Array.from({ length: el.pins }, (_, i) => <span key={i} className="sr-pin" style={{ left: `${18 + ((i * 37) % 64)}%`, top: `${30 + ((i * 23) % 45)}%` }} />)}
        {el.title && <span className="sr-map-title">{el.title}</span>}
      </div>
    )
    case 'chart': return <div className="sr-card">{el.title && <div className="sr-card-title">{el.title}</div>}<Chart el={el} /></div>
    case 'photo': return (
      <div className="sr-card">
        <div className="sr-card-title">{el.label}</div>
        <div className="sr-photos">{Array.from({ length: el.count }, (_, i) => <span key={i}>▣</span>)}<span className="add">+</span></div>
      </div>
    )
    case 'voice': return (
      <div className="sr-voice">
        <span className="sr-mic">🎤</span>
        <div className="sr-wave">{Array.from({ length: 16 }, (_, i) => <i key={i} style={{ height: `${20 + ((i * 47) % 70)}%` }} />)}</div>
        <strong>{el.label}</strong>{el.sample && <span className="sr-muted">“{el.sample}”</span>}
      </div>
    )
    case 'banner': return <div className={`sr-banner ${el.tone}`}>{el.text}</div>
    case 'text': return <p className="sr-text">{el.text}</p>
    case 'actions': return <div className="sr-actions">{el.items.map((a, i) => <div key={i} className={`sr-button ${a.style}`}>{a.label}</div>)}</div>
    default: return null // a block type this version cannot draw yet
  }
}

export interface MenuItem { id: string; label: string }

/** The menu the app adds to every screen for one device, from the plan: at most five on a phone. */
export function menuFor(set: ScreenSet, device: Device): MenuItem[] {
  const items = set.screens.filter((s) => s.device === device && s.nav_label).map((s) => ({ id: s.id, label: s.nav_label }))
  return device === 'phone' ? items.slice(0, 5) : items
}

export function ScreenRender({ screen, set, elements = screen.elements, device = screen.device, drawing = false }: {
  screen: Screen; set: ScreenSet; elements?: El[]; device?: Device; drawing?: boolean
}) {
  const menu = screen.show_nav ? menuFor(set, screen.device) : []
  const blocks = elements.map((el, i) => <div key={i} className={`sr-block ${WIDE.includes(el.t) ? 'wide' : ''}`}><Block el={el} /></div>)
  const waiting = drawing && <div className="sr-block wide sr-skeleton" aria-hidden="true"><i /><i /><i /></div>
  const items = menu.map((m) => <span key={m.id} className={m.id === screen.id ? 'on' : ''}>{m.label}</span>)
  if (device === 'web') {
    return (
      <div className="sr-frame web">
        {menu.length > 0 && <div className="sr-side"><div className="sr-logo">{set.product}</div>{items}</div>}
        <div className={`sr-desk-body ${menu.length ? '' : 'alone'}`}>{menu.length === 0 && <div className="sr-logo wide">{set.product}</div>}{blocks}{waiting}</div>
      </div>
    )
  }
  return (
    <div className="sr-frame phone">
      <div className="sr-statusbar"><span>9:41</span><span>▮▮▮ 4G</span></div>
      <div className="sr-body">{!screen.show_nav && <div className="sr-logo">{set.product}</div>}{blocks}{waiting}</div>
      {items.length > 1 && <div className="sr-tabs">{items}</div>}
    </div>
  )
}
