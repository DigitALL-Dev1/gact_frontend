import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { Badge, Page, Panel, Sparkle } from '../../components/ui'
import { SecondFactorModal } from '../../components/Decision'
import { PanZoom } from '../../components/PanZoom'
import { useNewer } from '../../api/cache'
import { ApiError } from '../../api/gactAuth'
import { getSavedBrd } from '../../api/expressBrd'
import { currentProject } from '../../api/project'
import {
  approveScreens, generateScreens, getScreens, planScreens, proposeChange, saveRevision, saveScreenList,
  type ChangeProposal, type Device, type El, type Screen, type ScreenInfo, type ScreenSet,
} from '../../api/expressScreens'
import { useStore } from '../../state/store'
import { useUnsaved } from '../../state/unsaved'
import { ScreenRender } from './ScreenRender'
import '../../styles/screens.css'

type View = 'list' | 'canvas' | 'grid'
type Filter = 'All' | Device

const STATUS: Record<Screen['status'], { label: string; tone: 'grey' | 'blue' | 'violet' | 'green' }> = {
  planned: { label: 'Planned', tone: 'grey' }, generated: { label: 'Generated', tone: 'blue' },
  changed: { label: 'Changed', tone: 'violet' }, approved: { label: 'Approved', tone: 'green' },
}
const DEVICE: Record<Device, string> = { phone: 'Phone', web: 'Desktop' }
const MAX_SCREENS = 24
const errorText = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong. Please try again.')
const timeText = (iso: string) => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

/** What the stream has sent so far for the screens being drawn now. */
interface Run { ids: string[]; live: Record<string, El[]>; drawing: string[]; finished: number }

function StatusBadge({ screen, run }: { screen: Screen; run: Run | null }) {
  if (run?.drawing.includes(screen.id)) return <Badge tone="violet">Drawing…</Badge>
  if (screen.outdated) return <Badge tone="amber">Plan changed</Badge>
  return <Badge tone={STATUS[screen.status].tone}>{STATUS[screen.status].label}</Badge>
}

/* ---------- Page ---------- */
/** S18 Screen designer: screens planned from the saved BRD, drawn by the AI as a stream, then changed and approved (FR-DEF-03, 06 to 08). */
export default function ScreenStudio() {
  const { log, toast, can, user, addDecision } = useStore()
  const [loading, setLoading] = useState(true)
  const [intakeId, setIntakeId] = useState<string | null>(null)
  const [hasBrd, setHasBrd] = useState(false)
  const [set, setSet] = useState<ScreenSet | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [planning, setPlanning] = useState(false)
  const [run, setRun] = useState<Run | null>(null)
  const [failures, setFailures] = useState<Record<string, string>>({})
  const [view, setView] = useState<View>('list')
  const [filter, setFilter] = useState<Filter>('All')
  const [listDirty, setListDirty] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [openId, setOpenId] = useState<string | null>(null)
  const [twoFactor, setTwoFactor] = useState(false)
  const abort = useRef<AbortController | null>(null)
  const closePanel = useCallback(() => setOpenId(null), [])

  const newer = useNewer(planning || !!run || listDirty || !!openId || twoFactor)
  useUnsaved(listDirty && 'Your changes to the screen list are not saved.')
  // The newest intake of this account, its BRD and its screens, as on the BRD page.
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const intake = await currentProject()
        if (!intake) { if (!cancelled) setLoading(false); return }
        const [brd, screens] = await Promise.all([getSavedBrd(intake.id), getScreens(intake.id)])
        if (cancelled) return
        setIntakeId(intake.id)
        setHasBrd(!!brd)
        setSet(screens)
        if (screens?.screens.some((s) => s.elements.length)) setView('canvas')
      } catch (e) {
        if (!cancelled) setError(errorText(e))
      }
      if (!cancelled) setLoading(false)
    })()
    return () => { cancelled = true; abort.current?.abort() }
  }, [newer])

  async function plan() {
    if (!intakeId) return
    setPlanning(true); setError(null)
    try {
      const next = await planScreens(intakeId)
      setSet(next)
      setFailures({})
      setListDirty(false)
      setView('list')
      log('Planned screens from the BRD', `${next.screens.length} screens, ${next.product}`)
      toast(`${next.screens.length} screens planned from the BRD.`, 'violet')
    } catch (e) {
      setError(errorText(e))
    }
    setPlanning(false)
  }

  async function generate(ids?: string[]) {
    if (!intakeId || !set || run) return
    const controller = new AbortController()
    abort.current = controller
    setError(null)
    setFailures((f) => (ids ? Object.fromEntries(Object.entries(f).filter(([id]) => !ids.includes(id))) : {}))
    setRun({ ids: ids ?? [], live: {}, drawing: [], finished: 0 })
    if (view === 'list') setView('canvas')
    try {
      await generateScreens(intakeId, (e) => {
        const drop = (r: Run, id: string): Run => {
          const { [id]: _, ...live } = r.live
          return { ...r, live, drawing: r.drawing.filter((d) => d !== id), finished: r.finished + 1 }
        }
        switch (e.type) {
          case 'start': setRun((r) => r && { ...r, ids: e.ids }); break
          case 'screen_start': setRun((r) => r && { ...r, drawing: [...r.drawing, e.id], live: { ...r.live, [e.id]: [] } }); break
          case 'element': setRun((r) => r && { ...r, live: { ...r.live, [e.id]: [...(r.live[e.id] ?? []), e.element] } }); break
          case 'screen_done':
            setSet((s) => s && { ...s, status: 'draft', screens: s.screens.map((x) => (x.id === e.id ? { ...x, elements: e.elements, revision: e.revision, status: 'generated', outdated: false } : x)) })
            setRun((r) => r && drop(r, e.id))
            break
          case 'screen_error':
            setFailures((f) => ({ ...f, [e.id]: e.message }))
            setRun((r) => r && drop(r, e.id))
            break
          case 'failed': setError(e.message); break
          case 'done':
            log('Generated screens', `${e.done} screens, ${set.product}`)
            toast(e.failed ? `${e.done} screens generated, ${e.failed} failed. Try the failed ones again.` : `${e.done} screen${e.done === 1 ? '' : 's'} generated.`, e.failed ? 'red' : 'green')
        }
      }, controller.signal, ids)
    } catch (e) {
      if (!controller.signal.aborted) setError(errorText(e))
    }
    abort.current = null
    setRun(null)
    // Take the stored set, with its revision history. After Stop, finished screens are kept.
    try { const next = await getScreens(intakeId); if (next) setSet(next) } catch { /* what is on screen is still right */ }
  }

  /** Gives every phone screen a desktop version and draws the new ones. What is already drawn stays. */
  async function addDesktop() {
    if (!set) return
    setError(null)
    try {
      const next = await saveScreenList(set.intake_id, set.screens.filter((s) => !s.version_of).map((s) => ({ ...s, desktop: true })))
      setSet(next)
      log('Added desktop screens', `${next.screens.filter((s) => s.version_of).length} screens, ${next.product}`)
      await generate(next.screens.filter((s) => s.version_of && !s.elements.length).map((s) => s.id))
    } catch (e) {
      setError(errorText(e))
    }
  }

  async function approve() {
    if (!intakeId || !set) return
    try {
      setSet(await approveScreens(intakeId))
      log('Approved screen set', `${set.screens.length} screens, ${set.product}`)
      addDecision({ decision: `Approve ${set.product} screen set, ${set.screens.length} screens`, options: 'Approve, return', review: 'PRD' })
      toast('Screen set approved. It is now the design baseline.', 'green')
    } catch (e) {
      setError(errorText(e))
    }
  }

  const crumbs = [{ label: 'Prove and define', to: '/prove' }, { label: 'BRD', to: '/define/brd' }, { label: 'Screens' }]
  const alert = error && <p role="alert" className="studio-error">{error}</p>

  if (!set) {
    return (
      <Page code="S18" crumbs={crumbs} title="Screen designer" hideShare>
        {alert}
        {loading ? <p className="muted late" role="status">Loading your screens…</p>
          : planning ? <Planning />
          : !hasBrd ? (
            <Panel title="Write the BRD first" sub="The screens are made from it">
              <p>There is no saved BRD for your intake yet. Generate or write it, save it, then come back here.</p>
              <Link className="btn btn-primary" to="/define/brd">Go to the BRD</Link>
            </Panel>
          ) : (
            <Panel title="Plan the screens from your BRD" sub="The AI reads your saved BRD and lists the screens it needs">
              <p>You review the list before any screen is drawn.</p>
              <button className="btn btn-primary" onClick={plan}>Plan the screens</button>
            </Panel>
          )}
      </Page>
    )
  }

  const screens = set.screens
  const todo = screens.filter((s) => s.status === 'planned' || s.outdated)
  const drawn = screens.filter((s) => s.elements.length)
  const approved = set.status === 'approved'
  const planned = screens.filter((s) => !s.version_of)
  const phoneOnly = planned.filter((s) => s.device === 'phone' && !screens.some((x) => x.version_of === s.id))
  // A screen and its desktop version count as one when checking that something leads to it.
  const baseOf = new Map(screens.map((s) => [s.id, s.version_of || s.id]))
  const reachable = new Set(screens.flatMap((s) => [...s.links.map((l) => baseOf.get(l)), ...(s.nav_label ? [s.id] : [])]))
  const orphans = planned.slice(1).filter((s) => !reachable.has(s.id))
  const visible = screens.filter((s) => filter === 'All' || s.device === filter)
  const open = screens.find((s) => s.id === openId) ?? null
  const busy = !!run || planning
  const covered = set.requirements.length - set.uncovered.length
  const approveBlock = approved ? 'Already approved.' : !can('approve') ? `Only the CEO approves the set. You are ${user.role}.` : ''

  return (
    <Page
      code="S18"
      crumbs={crumbs}
      title={`Screen designer, ${set.product}`}
      actions={{
        primary: run ? { label: `Drawing ${Math.min(run.finished + 1, run.ids.length || 1)} of ${run.ids.length || todo.length}…`, disabled: true }
          : todo.length ? { label: drawn.length ? `Generate ${todo.length} remaining` : `Generate ${todo.length} screens`, onClick: () => generate(), disabled: busy || listDirty, reason: listDirty ? 'Save the screen list first.' : undefined }
          : { label: 'Approve screen set', onClick: () => setTwoFactor(true), disabled: busy || !!approveBlock, reason: approveBlock },
        secondary: [{ label: planning ? 'Planning…' : 'Plan again from BRD', onClick: plan, disabled: busy || listDirty, reason: listDirty ? 'Save the screen list first.' : undefined }],
      }}
      keyFigures={[
        { label: 'Screens planned', value: screens.length, tone: 'blue' },
        { label: 'Generated', value: `${drawn.length} of ${screens.length}`, tone: drawn.length === screens.length ? 'green' : 'amber' },
        ...(set.requirements.length ? [{ label: 'BRD requirements covered', value: `${covered} of ${set.requirements.length}`, tone: set.uncovered.length ? 'amber' as const : 'green' as const }] : []),
      ]}
    >
      {alert}
      {planning && <Planning />}

      <section className="card brd-source">
        <div className="brd-source-head">
          <div>
            <h2 className="card-title">Made from your saved BRD: {set.product}</h2>
            <p className="muted small">Last updated {timeText(set.updated_at)}. Drawn by {set.model}. Sample names and figures on the screens are placeholders.</p>
          </div>
          {set.brd_changed
            ? <span className="badge badge-amber">The BRD changed. Plan again to update the screens.</span>
            : <span className="badge badge-green">In sync with the BRD</span>}
          <Link to="/define/brd" className="link-btn">Open BRD</Link>
        </div>
        {(set.uncovered.length > 0 || orphans.length > 0) && (
          <ul className="screen-checks small">
            {set.uncovered.length > 0 && <li><strong>No screen covers:</strong> {set.uncovered.join(', ')}</li>}
            {orphans.length > 0 && <li><strong>No link leads to:</strong> {orphans.map((s) => s.name).join(', ')}</li>}
          </ul>
        )}
      </section>

      {phoneOnly.length > 0 && !run && !planning && view !== 'list' && (
        <div className="desktop-offer">
          <span><strong>{phoneOnly.length === planned.length ? 'These screens are for phones only.' : `${phoneOnly.length} of the screens are for phones only.`}</strong> The AI can make a desktop version from each phone screen.</span>
          <button className="btn btn-primary btn-sm" onClick={addDesktop}>Generate desktop screens</button>
        </div>
      )}

      {run && (
        <div className="gen-progress">
          <div className="row between">
            <span role="status" aria-live="polite"><Sparkle /> {run.drawing.length ? <>Drawing <strong>{run.drawing.map((id) => screens.find((s) => s.id === id)?.name).join(', ')}</strong></> : 'Reading the BRD…'}</span>
            <button className="btn btn-ghost btn-sm" onClick={() => abort.current?.abort()}>Stop</button>
          </div>
          <div className="ready-bar"><span style={{ width: `${run.ids.length ? (run.finished / run.ids.length) * 100 : 0}%` }} /></div>
        </div>
      )}

      {Object.keys(failures).length > 0 && !run && (
        <div className="screen-failures" role="alert">
          {Object.entries(failures).map(([id, message]) => {
            const s = screens.find((x) => x.id === id)
            return s && <div key={id} className="row between"><span><strong>{s.name}:</strong> {message}</span><button className="btn btn-secondary btn-sm" onClick={() => generate([id])}>Try again</button></div>
          })}
        </div>
      )}

      <div className="gallery-head">
        <div className="seg static" role="tablist" aria-label="View">
          {([['list', 'Screen list'], ['canvas', 'Canvas'], ['grid', 'Grid']] as const).map(([v, label]) => (
            <button key={v} role="tab" aria-selected={view === v} className={view === v ? 'on' : ''} disabled={v !== 'list' && listDirty} onClick={() => setView(v)}>{label}</button>
          ))}
        </div>
        {view !== 'list' && (
          <div className="seg static" role="tablist" aria-label="Filter screens">
            {(['All', 'phone', 'web'] as const).map((f) => (
              <button key={f} role="tab" aria-selected={filter === f} className={filter === f ? 'on' : ''} onClick={() => setFilter(f)}>
                {f === 'All' ? 'All' : DEVICE[f]} <span className="muted">{f === 'All' ? screens.length : screens.filter((s) => s.device === f).length}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      {view === 'list' && <ListEditor key={set.updated_at} set={set} disabled={busy} onDirty={setListDirty}
        onSave={async (list) => {
          setError(null)
          try { setSet(await saveScreenList(set.intake_id, list)); setListDirty(false); log('Saved screen list', `${list.length} screens, ${set.product}`); toast('Screen list saved.', 'green') } catch (e) { setError(errorText(e)) }
        }} />}

      {view === 'canvas' && <ScreenCanvas set={set} screens={visible} run={run} selectedId={selectedId} onSelect={setSelectedId} onOpen={setOpenId} />}

      {view === 'grid' && (
        <div className="gallery">
          {visible.map((s) => {
            const elements = run?.live[s.id] ?? s.elements
            return (
              <button key={s.id} className="screen-card" onClick={() => setOpenId(s.id)} disabled={!s.elements.length || !!run} aria-label={`${s.code} ${s.name}, ${STATUS[s.status].label}`}>
                <div className="screen-card-thumb">
                  {elements.length || run?.drawing.includes(s.id)
                    ? <div className={`thumb ${s.device}`}><div className="thumb-inner"><ScreenRender screen={s} set={set} elements={elements} drawing={run?.drawing.includes(s.id)} /></div></div>
                    : <div className="thumb-empty"><span>Not generated yet</span></div>}
                </div>
                <div className="screen-card-meta">
                  <div className="row between"><span className="code">{s.code}</span><StatusBadge screen={s} run={run} /></div>
                  <strong>{s.name}</strong>
                  <span className="muted small">{DEVICE[s.device]}{s.revision ? ` · R${s.revision}` : ''}</span>
                  <span className="muted small src">{s.used_by.join(', ')}</span>
                </div>
              </button>
            )
          })}
        </div>
      )}

      {open && !!open.elements.length && !run && (
        <ScreenPanel key={open.id} screen={open} set={set} onClose={closePanel} onOpen={setOpenId} onSet={setSet}
          onRegenerate={() => { setOpenId(null); generate([open.id]) }} />
      )}

      <SecondFactorModal open={twoFactor} action={`Approve the ${set.product} screen set, ${screens.length} screens`} onClose={() => setTwoFactor(false)} onVerified={() => { setTwoFactor(false); approve() }} />
    </Page>
  )
}

function Planning() {
  return (
    <div className="gen-progress">
      <span role="status" aria-live="polite"><Sparkle /> The AI is reading your BRD and working out the screens. This can take a minute.</span>
    </div>
  )
}

/* ---------- The screen list: reviewed by a person before anything is drawn ---------- */
const splitList = (t: string) => t.split(',').map((x) => x.trim()).filter(Boolean)

function ListEditor({ set, disabled, onDirty, onSave }: { set: ScreenSet; disabled: boolean; onDirty: (dirty: boolean) => void; onSave: (list: ScreenInfo[]) => Promise<void> }) {
  // Lists are edited as plain text, so commas can be typed freely.
  const [rows, setRows] = useState(() => set.screens.filter((s) => !s.version_of).map((s, i) => ({ key: i, info: s as ScreenInfo, who: s.used_by.join(', '), actions: s.actions.join(', '), data: s.data.join(', ') })))
  const nextKey = useRef(set.screens.length)
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const update = (next: typeof rows) => { setRows(next); setDirty(true); onDirty(true) }
  const edit = (key: number, patch: Partial<(typeof rows)[number]>, info?: Partial<ScreenInfo>) =>
    update(rows.map((r) => (r.key === key ? { ...r, ...patch, info: { ...r.info, ...info } } : r)))
  const move = (i: number, by: -1 | 1) => { const next = [...rows]; [next[i], next[i + by]] = [next[i + by], next[i]]; update(next) }
  const blank = rows.some((r) => !r.info.name.trim())

  useEffect(() => () => onDirty(false), [onDirty])

  async function save() {
    setSaving(true)
    await onSave(rows.map((r) => ({ ...r.info, used_by: splitList(r.who), actions: splitList(r.actions), data: splitList(r.data) })))
    setSaving(false)
  }

  return (
    <section className="card screen-list" aria-label="Screen list">
      <p className="muted small">Check the list before you generate: rename, add, remove or reorder screens, and say what each one is for. Separate items with commas.</p>
      <fieldset disabled={disabled || saving}>
        <ol className="list-plain">
          {rows.map((r, i) => {
            const n = i + 1
            return (
              <li key={r.key}>
                <span className="code">P{String(n).padStart(2, '0')}</span>
                <div className="screen-list-fields">
                  <div className="screen-list-top">
                    <input className="input" aria-label={`Screen ${n} name`} placeholder="Screen name" maxLength={100} value={r.info.name} onChange={(e) => edit(r.key, {}, { name: e.target.value })} />
                    <select className="input" aria-label={`Screen ${n} device`} value={r.info.device === 'web' ? 'web' : r.info.desktop ? 'both' : 'phone'}
                      onChange={(e) => edit(r.key, {}, { device: e.target.value === 'web' ? 'web' : 'phone', desktop: e.target.value !== 'phone' })}>
                      <option value="both">Phone and desktop</option><option value="phone">Phone only</option><option value="web">Desktop only</option>
                    </select>
                    <button type="button" className="btn btn-secondary btn-sm" aria-label={`Move screen ${n} up`} disabled={i === 0} onClick={() => move(i, -1)}>↑</button>
                    <button type="button" className="btn btn-secondary btn-sm" aria-label={`Move screen ${n} down`} disabled={i === rows.length - 1} onClick={() => move(i, 1)}>↓</button>
                    <button type="button" className="btn btn-secondary btn-sm" aria-label={`Remove screen ${n}`} disabled={rows.length === 1} onClick={() => update(rows.filter((x) => x.key !== r.key))}>Remove</button>
                  </div>
                  <input className="input" aria-label={`Screen ${n} purpose`} placeholder="What it is for" maxLength={600} value={r.info.purpose} onChange={(e) => edit(r.key, {}, { purpose: e.target.value })} />
                  <div className="screen-list-more">
                    <label>Used by<input className="input" value={r.who} onChange={(e) => edit(r.key, { who: e.target.value })} /></label>
                    <label>Actions<input className="input" value={r.actions} onChange={(e) => edit(r.key, { actions: e.target.value })} /></label>
                    <label>Data shown<input className="input" value={r.data} onChange={(e) => edit(r.key, { data: e.target.value })} /></label>
                  </div>
                  {r.info.requirements.length > 0 && <span className="muted small">Covers {r.info.requirements.join(', ')}</span>}
                </div>
              </li>
            )
          })}
        </ol>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <button type="button" className="btn btn-secondary btn-sm" disabled={rows.length >= MAX_SCREENS} onClick={() => update([...rows, {
            key: nextKey.current++, who: '', actions: '', data: '',
            info: { id: '', name: '', purpose: '', device: rows[rows.length - 1].info.device, used_by: [], actions: [], data: [], requirements: [], links: [], nav_label: '', show_nav: true, desktop: true },
          }])}>+ Add screen</button>
          <button type="button" className="btn btn-primary btn-sm" disabled={!dirty || blank || saving} title={blank ? 'Give every screen a name.' : undefined} onClick={save}>{saving ? 'Saving…' : 'Save list'}</button>
        </div>
      </fieldset>
    </section>
  )
}

/* ---------- Canvas: every screen at full size on a pannable, zoomable board ---------- */
function ScreenCanvas({ set, screens, run, selectedId, onSelect, onOpen }: { set: ScreenSet; screens: Screen[]; run: Run | null; selectedId: string | null; onSelect: (id: string | null) => void; onOpen: (id: string) => void }) {
  const rows = useMemo(() => (['phone', 'web'] as const).map((d) => screens.filter((s) => s.device === d)).filter((r) => r.length), [screens])
  const hitOf = (target: HTMLElement) => target.closest<HTMLElement>('[data-screen]')
  return (
    <PanZoom
      label="Screens canvas"
      title={<>☰ {set.product} screens</>}
      hint="Drag to move · scroll to zoom · double-click a screen to open it"
      // Fit when the set of screens changes and when drawing ends, not on every block that arrives.
      fitKey={`${screens.map((s) => s.id + s.device).join()}|${!run}`}
      onTap={(t) => onSelect(hitOf(t)?.dataset.screen ?? null)}
      onDoubleTap={(t) => { const hit = hitOf(t); if (hit?.dataset.ready === '1') onOpen(hit.dataset.screen!) }}
    >
      {(view) => rows.map((row) => (
        <div key={row[0].device} className={`cv-lane ${row[0].device}`}>
          {row.map((s) => {
            const drawing = !!run?.drawing.includes(s.id)
            const elements = run?.live[s.id] ?? s.elements
            const ready = !!s.elements.length && !run
            return (
              <div key={s.id} className={`cv-item ${s.device}`} data-screen={s.id} data-ready={ready ? '1' : '0'}>
                <div className="cv-label" style={{ fontSize: Math.min(40, Math.max(20, 11 / view.z)) }}>
                  <span className="cv-icon">{s.device === 'phone' ? '▯' : '▭'}</span>
                  <span className="cv-name">{s.code} {s.name}</span>
                  {selectedId === s.id && ready && <button className="cv-open" style={{ fontSize: 'inherit' }} onPointerDown={(e) => e.stopPropagation()} onClick={() => onOpen(s.id)}>Open ›</button>}
                </div>
                <div className={`cv-frame ${selectedId === s.id ? 'selected' : ''} ${drawing ? 'drawing' : ''} ${elements.length || drawing ? '' : 'pending'}`}>
                  {elements.length || drawing ? <ScreenRender screen={s} set={set} elements={elements} drawing={drawing} /> : <div className="cv-pending"><span>Not generated yet</span></div>}
                </div>
              </div>
            )
          })}
        </div>
      ))}
    </PanZoom>
  )
}

/* ---------- One screen: preview, details and AI changes ---------- */
const CHANGE_IDEAS = ['Add a search bar', 'Add a map', 'Add a notice about working offline', 'Add a button called Export', 'Make it simpler']

function ScreenPanel({ screen, set, onClose, onOpen, onSet, onRegenerate }: { screen: Screen; set: ScreenSet; onClose: () => void; onOpen: (id: string) => void; onSet: (s: ScreenSet) => void; onRegenerate: () => void }) {
  const { log, toast } = useStore()
  const device = screen.device
  const other = set.screens.find((s) => (screen.version_of ? s.id === screen.version_of : s.version_of === screen.id))
  const versions = other?.elements.length ? [screen, other].sort((a) => (a.device === 'phone' ? -1 : 1)) : []
  const [prompt, setPrompt] = useState('')
  const [proposal, setProposal] = useState<ChangeProposal | null>(null)
  const [working, setWorking] = useState<'ask' | 'save' | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  async function ask(text: string) {
    if (!text.trim() || working) return
    setWorking('ask'); setError(null); setProposal(null)
    try { setProposal(await proposeChange(set.intake_id, screen.id, text)) } catch (e) { setError(errorText(e)) }
    setWorking(null)
  }

  async function store(elements: El[], note: string, revision: number) {
    setWorking('save'); setError(null)
    try {
      onSet(await saveRevision(set.intake_id, screen.id, elements, note, revision))
      log('Changed screen', `${screen.code} ${screen.name} R${revision + 1}: ${note}`)
      toast(`${screen.name} updated to R${revision + 1}.`, 'violet')
      setProposal(null); setPrompt('')
    } catch (e) {
      setError(e instanceof ApiError ? e.message : errorText(e))
    }
    setWorking(null)
  }

  const changed = !!proposal?.changes.length
  return (
    <div className="panel-overlay" onClick={onClose}>
      <aside className="screen-panel" role="dialog" aria-label={`${screen.code} ${screen.name}`} onClick={(e) => e.stopPropagation()}>
        <header className="sp-head">
          <div>
            <span className="code dark">{screen.code}</span> <strong className="sp-title">{screen.name}</strong> <StatusBadge screen={screen} run={null} />
            <p className="muted small">R{screen.revision}{screen.purpose && ` · ${screen.purpose}`}</p>
          </div>
          <div className="row">
            {versions.length > 0 && (
              <div className="seg static" role="tablist" aria-label="Device">
                {versions.map((v) => <button key={v.id} role="tab" aria-selected={v.id === screen.id} className={v.id === screen.id ? 'on' : ''} onClick={() => onOpen(v.id)}>{DEVICE[v.device]}</button>)}
              </div>
            )}
            <button className="tool" aria-label="Close" onClick={onClose}>×</button>
          </div>
        </header>

        <div className="sp-body">
          <div className="sp-preview">
            {proposal && changed ? (
              <div className="before-after">
                <div><span className="ba-label">Before, R{screen.revision}</span><div className={`ba-frame ${device}`}><ScreenRender screen={screen} set={set} /></div></div>
                <div><span className="ba-label violet">After, AI proposal</span><div className={`ba-frame ${device} proposed`}><ScreenRender screen={screen} set={set} elements={proposal.elements} /></div></div>
              </div>
            ) : (
              <div className={`big-frame ${device}`}><ScreenRender screen={screen} set={set} /></div>
            )}
          </div>

          <div className="sp-side">
            <section className="ai-panel">
              <h3 className="ai-title"><Sparkle /> Change with AI</h3>
              <form onSubmit={(e) => { e.preventDefault(); ask(prompt) }}>
                <label htmlFor="ai-change" className="sr-only">Describe the change</label>
                <textarea id="ai-change" className="input" rows={3} maxLength={2000} placeholder="Describe the change, for example: add a filter by province" value={prompt} onChange={(e) => setPrompt(e.target.value)} />
                <div className="chips idea-chips">
                  {CHANGE_IDEAS.map((c) => <button type="button" key={c} className="badge badge-violet chip" onClick={() => setPrompt(c)}>{c}</button>)}
                </div>
                <button className="btn btn-ai btn-sm" type="submit" disabled={!!working || !prompt.trim()}>{working === 'ask' ? 'Working…' : 'Apply with AI'}</button>
              </form>
              {error && <p role="alert" className="small studio-error">{error}</p>}
              {proposal && (
                <div className="proposal">
                  {changed && <><p className="small"><strong>Proposed changes</strong></p><ul className="small">{proposal.changes.map((c, i) => <li key={i}>{c}</li>)}</ul></>}
                  {proposal.not_done && <p className="small proposal-unknown">Not done: {proposal.not_done}</p>}
                  <div className="row" style={{ gap: 8 }}>
                    {changed && <button className="btn btn-ai btn-sm" disabled={!!working} onClick={() => store(proposal.elements, proposal.changes.join(' '), proposal.revision)}>{working === 'save' ? 'Saving…' : `Accept, make R${proposal.revision + 1}`}</button>}
                    <button className="btn btn-ghost btn-sm" onClick={() => setProposal(null)}>Discard</button>
                  </div>
                </div>
              )}
              <p className="muted small">Nothing changes until you accept.</p>
            </section>

            <section className="card sp-card">
              <h3 className="card-title">From the BRD</h3>
              <ul className="list-plain small">
                {([['Used by', screen.used_by], ['Actions', screen.actions], ['Data', screen.data], ['Requirements', screen.requirements], ['Goes to', screen.links.map((l) => set.screens.find((s) => s.id === l)?.name ?? l)]] as const)
                  .filter(([, v]) => v.length).map(([k, v]) => <li key={k} className="list-row"><span className="muted">{k}</span><span>{v.join(', ')}</span></li>)}
              </ul>
              <button className="btn btn-secondary btn-sm" disabled={!!working} onClick={onRegenerate}>Generate this screen again</button>
            </section>

            <section className="card sp-card">
              <h3 className="card-title">Revisions</h3>
              <ul className="list-plain small">
                {[...screen.history].reverse().map((h) => (
                  <li key={h.r} className="list-row">
                    <span><strong>R{h.r}</strong> {h.note}<br /><span className="muted">{timeText(h.at)}</span></span>
                    {h.r !== screen.revision && <button className="link-btn" disabled={!!working} onClick={() => store(h.elements, `Restored R${h.r}`, screen.revision)}>Restore</button>}
                  </li>
                ))}
              </ul>
            </section>
          </div>
        </div>
      </aside>
    </div>
  )
}
