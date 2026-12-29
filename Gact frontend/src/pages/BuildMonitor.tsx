import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { Badge, Field, Page, Panel } from '../components/ui'
import { useNewer } from '../api/cache'
import { addWork, assignTask, getBoard, moveTask, removeWork, setStuck, syncBoard, type Board, type BoardTask, type Step } from '../api/expressBuild'
import { currentProject } from '../api/project'
import { useStore } from '../state/store'
import '../styles/build.css'

const STEPS: { step: Step; name: string; hint: string }[] = [
  { step: 'todo', name: 'To do', hint: 'Not started' },
  { step: 'building', name: 'Building', hint: 'Someone is making it' },
  { step: 'testing', name: 'Testing', hint: 'Does it work?' },
  { step: 'checking', name: 'Checking', hint: 'A second person looks' },
  { step: 'done', name: 'Done', hint: 'Finished' },
]
const nameOf = (s: Step) => STEPS.find((x) => x.step === s)!.name
/** The button that takes a task to its next step. */
const FORWARD: Record<Step, { to: Step; label: string } | null> = {
  todo: { to: 'building', label: 'Start' }, building: { to: 'testing', label: 'Built, test it' }, testing: { to: 'checking', label: 'Tests pass' },
  checking: { to: 'done', label: 'Approve' }, done: null,
}
const BACK: Record<Step, { to: Step; label: string } | null> = {
  todo: null, building: { to: 'todo', label: 'Put back to To do' }, testing: { to: 'building', label: 'Tests fail, send back' },
  checking: { to: 'building', label: 'Not good yet, send back' }, done: { to: 'building', label: 'Open it again' },
}
const PRIORITY = { M: 'Must', S: 'Should', C: 'Could' }
const usd = (n: number) => `USD ${Math.round(n).toLocaleString('en-US')}`
const h = (n: number) => `${Number(n.toFixed(1)).toLocaleString('en-US')} h`
const errorText = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong. Please try again.')
const timeText = (iso: string) => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
type Change = () => Promise<Board>

/** S21 Build monitor (FR-BLD-03, 04, FR-INV-04): the approved tasks on a board, who does them, and money against the cap. */
export default function BuildMonitor() {
  const { can, log, toast } = useStore()
  const [loading, setLoading] = useState(true)
  const [intakeId, setIntakeId] = useState<string | null>(null)
  const [board, setBoard] = useState<Board | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [openId, setOpenId] = useState<string | null>(null)
  const [person, setPerson] = useState('')
  const [onlyStuck, setOnlyStuck] = useState(false)

  const newer = useNewer(busy || !!openId)
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const project = await currentProject()
        if (project) {
          let b = await getBoard(project.id)
          // The first time after a Go, the approved tasks go on the board by themselves.
          if (b?.needs_sync && !b.has_board) b = await syncBoard(project.id)
          if (cancelled) return
          setIntakeId(project.id)
          setBoard(b)
        }
      } catch (e) { if (!cancelled) setError(errorText(e)) }
      if (!cancelled) setLoading(false)
    })()
    return () => { cancelled = true }
  }, [newer])

  /** Sends one change and shows the board as it is afterwards. */
  const apply = useCallback(async (change: Change, what: string) => {
    setBusy(true); setError(null)
    try {
      const next = await change()
      setBoard(next)
      log('Build board', `${next.product}: ${what}`)
      return true
    } catch (e) {
      setError(errorText(e))
      return false
    } finally { setBusy(false) }
  }, [log])

  const costs = can('seeCosts')
  const tasks = useMemo(() => board?.tasks ?? [], [board])
  const byId = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks])
  const close = useCallback(() => setOpenId(null), [])
  const crumbs = [{ label: 'Build monitor' }, ...(board ? [{ label: board.product }] : [])]
  const alert = error && <p role="alert" className="field-error">{error}</p>

  if (!board || (!board.open && !board.has_board)) {
    return (
      <Page code="S21" title={board ? `Build monitor, ${board.product}` : 'Build monitor'} crumbs={crumbs}>
        {alert}
        {loading ? <p className="muted late" role="status">Loading the board…</p> : error && !board ? null : !board ? (
          <Panel title="Plan the work first" sub="The tasks come from Plan and Go">
            <p>There is no plan for this project yet. Estimate the work in Plan and Go, then the CEO decides.</p>
            <Link className="btn btn-primary" to="/invest">Open Plan and Go</Link>
          </Panel>
        ) : (
          <Panel title="Building is locked" sub="It opens when the CEO gives a Go">
            <p>{board.gate ? `${board.gate.by} recorded ${board.gate.decision} on ${timeText(board.gate.at)}${board.gate.reason ? `: ${board.gate.reason}` : '.'}` : 'The CEO has not decided yet.'} After a Go, the approved tasks appear here by themselves.</p>
            <Link className="btn btn-primary" to="/invest">Open Plan and Go</Link>
          </Panel>
        )}
      </Page>
    )
  }

  const totals = board.totals!
  const editable = board.open && !board.needs_sync && can('edit')
  const open = openId ? byId.get(openId) : undefined
  const shown = tasks.filter((t) => (!person || t.person === person) && (!onlyStuck || t.stuck))
  const doing = [...new Set(tasks.map((t) => t.person).filter(Boolean))].sort()
  const waitsFor = (t: BoardTask) => t.waits_for.map((id) => byId.get(id)).filter((w): w is BoardTask => !!w && w.step !== 'done' && !w.dropped)
  const dearer = tasks.filter((t) => t.step !== 'done' && !t.dropped && !t.fix_for && t.cost > t.planned_cost)
  const warnings = [
    ...(costs && totals.spent >= totals.cap ? [`The spending cap of ${usd(totals.cap)} is reached. No new task can start until the CEO approves a new plan.`]
      : costs && totals.expected > totals.cap ? [`At this pace the build ends at about ${usd(totals.expected)}, which is ${usd(totals.expected - totals.cap)} over the cap.`]
      : costs && totals.spent > totals.cap * 0.8 ? [`${Math.round((totals.spent / totals.cap) * 100)}% of the spending cap is used.`] : []),
    ...(totals.stuck ? [`${totals.stuck} ${totals.stuck === 1 ? 'task is' : 'tasks are'} stuck.`] : []),
    ...(costs && dearer.length ? [`Costing more than planned: ${dearer.map((t) => t.title).join(', ')}.`] : []),
    ...(totals.day > totals.days && totals.done < totals.tasks ? [`The plan allowed ${Math.round(totals.days)} working days; this is day ${totals.day}.`] : []),
  ]
  const forward = (t: BoardTask) => {
    const next = FORWARD[t.step]!
    // A person, a checker or a stuck reason is needed first: that happens in the task's own panel.
    if (t.stuck || (t.step === 'todo' && !t.person) || next.to === 'done') { setOpenId(t.id); return }
    void apply(() => moveTask(board.intake_id, t.id, { at: t.step, to: next.to }), `${t.title}: ${nameOf(next.to)}`)
  }

  return (
    <Page code="S21" title={`Build monitor, ${board.product}`} crumbs={crumbs}>
      {!openId && alert}
      {!board.open && <p className="plan-gate" role="status"><strong>Building is locked.</strong> {board.gate?.by} recorded {board.gate?.decision}{board.gate?.reason && `: ${board.gate.reason}`}. You can still record hours and costs. <Link to="/invest">Open Plan and Go</Link></p>}
      {board.open && board.needs_sync && (
        <p className="plan-gate" role="status"><strong>The CEO approved a newer plan.</strong> Update the board to use it. People, steps and costs are kept.{' '}
          <button className="btn btn-primary btn-sm" disabled={busy || !can('edit')} onClick={async () => { if (intakeId && await apply(() => syncBoard(intakeId), 'updated from the new plan')) toast('The board uses the new plan now.', 'green') }}>Update the board</button></p>
      )}

      <section className="bm-top" aria-label="Summary">
        <div className="card bm-stat"><span>Tasks done</span><strong>{totals.done} of {totals.tasks}</strong><div className="bm-bar"><i style={{ width: `${totals.progress * 100}%` }} /></div><small>{Math.round(totals.progress * 100)}% of the planned work</small></div>
        {costs && (
          <div className="card bm-stat wide">
            <span>Money</span><strong>{usd(totals.spent)} spent</strong>
            <Money spent={totals.spent} expected={totals.expected} cap={totals.cap} />
            <small>About {usd(totals.expected)} expected at the end · limit {usd(totals.cap)}</small>
          </div>
        )}
        <div className="card bm-stat"><span>Time</span><strong>Day {totals.day}</strong><small>of about {Math.round(totals.days)} working days · {h(totals.hours)} worked</small></div>
        <div className={`card bm-stat ${totals.stuck ? 'bad' : ''}`}><span>Stuck</span><strong>{totals.stuck}</strong><small>{totals.stuck ? 'Needs someone to help' : 'Nothing is stuck'}</small></div>
      </section>

      {warnings.length > 0 && <ul className="bm-warnings">{warnings.map((w) => <li key={w}>{w}</li>)}</ul>}

      <div className="bm-filters">
        <label>Show <select className="input" value={person} onChange={(e) => setPerson(e.target.value)}><option value="">everyone</option>{doing.map((p) => <option key={p}>{p}</option>)}</select></label>
        <label className="bm-tick"><input type="checkbox" checked={onlyStuck} onChange={(e) => setOnlyStuck(e.target.checked)} /> Only stuck tasks</label>
        <span className="muted small">Click a task to give it to someone, record hours or see its history.</span>
      </div>

      <div className="bm-board">
        {STEPS.map(({ step, name, hint }) => {
          const list = shown.filter((t) => t.step === step)
          return (
            <section key={step} className={`bm-col ${step}`} aria-label={`${name}, ${list.length} tasks`}>
              <header><strong>{name}</strong><span>{list.length}</span><small>{hint}</small></header>
              {list.map((t) => {
                const waits = waitsFor(t)
                const next = FORWARD[t.step]
                return (
                  <article key={t.id} className={`bm-card ${t.stuck ? 'stuck' : ''} ${t.dropped ? 'dropped' : ''}`}>
                    <button className="bm-open" onClick={() => { setError(null); setOpenId(t.id) }}>
                      <span className="bm-id">{t.id} · {PRIORITY[t.priority]}</span>
                      <strong>{t.title}</strong>
                      <span className={t.person ? 'bm-person' : 'bm-person none'}>{t.person || 'Nobody yet'}</span>
                      {t.fix_for && <span className={`bm-note ${t.fix_for.startsWith('EM') ? '' : 'bad'}`}>{t.fix_for.startsWith('EM') ? 'Asked for in an email' : `${t.fix_for.startsWith('PB') ? 'Repairs reported problem' : 'Repairs failed test'} ${t.fix_for}`}</span>}
                      {costs && t.cost > 0 && <span className={`bm-cost ${!t.fix_for && t.cost > t.planned_cost ? 'over' : ''}`}>{usd(t.cost)}{!t.fix_for && ` of ${usd(t.planned_cost)}`}</span>}
                      {t.stuck && <span className="bm-note bad">Stuck: {t.stuck}</span>}
                      {t.dropped && <span className="bm-note">Not in the approved plan now</span>}
                      {step === 'todo' && !t.stuck && waits.length > 0 && <span className="bm-note">Better after: {waits.map((w) => w.title).join(', ')}</span>}
                      {step === 'done' && t.checker && <span className="bm-note">Checked by {t.checker}</span>}
                    </button>
                    {next && !t.stuck && !t.dropped && <button className="btn btn-secondary btn-sm" disabled={busy || !editable} onClick={() => forward(t)}>{next.label}</button>}
                  </article>
                )
              })}
              {!list.length && <p className="muted small bm-empty">Nothing here</p>}
            </section>
          )
        })}
      </div>

      {open && <TaskPanel key={open.id} task={open} board={board} waits={waitsFor(open)} editable={editable} costs={costs} canRecord={can('edit')} busy={busy} error={error} apply={apply} onClose={close} />}
    </Page>
  )
}

/** Spent and expected money against the limit, on one bar. */
function Money({ spent, expected, cap }: { spent: number; expected: number; cap: number }) {
  const full = Math.max(cap, expected, spent) || 1
  return (
    <div className="bm-bar money" role="img" aria-label={`${usd(spent)} spent, about ${usd(expected)} expected, limit ${usd(cap)}`}>
      <i className="expected" style={{ width: `${(expected / full) * 100}%` }} /><i className={spent > cap ? 'over' : ''} style={{ width: `${(spent / full) * 100}%` }} /><b style={{ left: `${(cap / full) * 100}%` }} />
    </div>
  )
}

/** One task: who does it, its next step, hours and costs, and what happened so far. */
function TaskPanel({ task: t, board, waits, editable, costs, canRecord, busy, error, apply, onClose }: {
  task: BoardTask; board: Board; waits: BoardTask[]; editable: boolean; costs: boolean; canRecord: boolean; busy: boolean; error: string | null
  apply: (c: Change, what: string) => Promise<boolean>; onClose: () => void
}) {
  const id = board.intake_id
  const [person, setPerson] = useState(t.person)
  const [checker, setChecker] = useState('')
  const [reason, setReason] = useState('')
  const [asking, setAsking] = useState<'back' | 'stuck' | null>(null)
  const [work, setWork] = useState({ person: t.person, hours: '', other: '', note: '' })
  const next = FORWARD[t.step], back = BACK[t.step]
  const live = editable && !t.dropped
  const samePerson = !!checker.trim() && checker.trim().toLowerCase() === t.person.toLowerCase()

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const give = async () => {
    const name = person.trim()
    if (await apply(() => assignTask(id, t.id, name), `${t.title} given to ${name || 'nobody'}`)) setWork((w) => ({ ...w, person: w.person || name }))
  }
  const go = (to: Step, more: { checker?: string; reason?: string } = {}) => apply(() => moveTask(id, t.id, { at: t.step, to, ...more }), `${t.title}: ${nameOf(to)}`).then((ok) => { if (ok) { setAsking(null); setReason(''); setChecker('') } })
  const hours = Number(work.hours) || 0, other = Number(work.other) || 0

  return (
    <div className="bm-overlay" onClick={onClose}>
      <aside className="bm-panel" role="dialog" aria-label={t.title} onClick={(e) => e.stopPropagation()}>
        <header>
          <div><span className="bm-id">{t.id} · {PRIORITY[t.priority]} · {t.area}</span><h2>{t.title}</h2><Badge tone={t.stuck ? 'red' : t.step === 'done' ? 'green' : t.step === 'todo' ? 'grey' : 'blue'}>{t.stuck ? 'Stuck' : nameOf(t.step)}</Badge></div>
          <button className="icon-btn" aria-label="Close" onClick={onClose}>×</button>
        </header>
        {error && <p role="alert" className="field-error">{error}</p>}
        {t.detail && <p className="bm-detail">{t.detail}</p>}
        {t.fix_for && <p className="small muted">{t.fix_for.startsWith('EM') ? <>Made from an email in the <Link to="/gcom/inbox">Inbox</Link>.</> : t.fix_for.startsWith('PB') ? <>Made because people reported problem {t.fix_for}. When it is done, close the problem in <Link to="/operate">Operate and value</Link>.</> : <>Made by the <Link to="/test">Test centre</Link> because test {t.fix_for} failed. When it is done, test it again there.</>}</p>}
        {t.requirements.length > 0 && <p className="small muted">For {t.requirements.join(', ')}</p>}
        {t.dropped && <p className="bm-note">The approved plan no longer has this task. Its hours and costs still count.</p>}

        <datalist id="bm-people">{board.people.map((p) => <option key={p} value={p} />)}</datalist>
        {t.step !== 'done' && (
          <form className="bm-line" onSubmit={(e) => { e.preventDefault(); void give() }}>
            <Field label="Who does it" htmlFor="bm-person"><input id="bm-person" className="input" list="bm-people" maxLength={80} placeholder="Name" value={person} disabled={!live} onChange={(e) => setPerson(e.target.value)} /></Field>
            <button className="btn btn-secondary" disabled={!live || busy || person.trim() === t.person || (!person.trim() && t.step !== 'todo')}>Save</button>
          </form>
        )}

        <section>
          <h3>Next step</h3>
          {!editable && <p className="small muted">{board.open ? (board.needs_sync ? 'Update the board to the new plan first.' : 'Your role can look, but not change the board.') : 'Building is locked, so tasks cannot move.'}</p>}
          {t.stuck ? (
            <><p className="bm-note bad">Stuck: {t.stuck}</p><button className="btn btn-primary" disabled={!live || busy} onClick={() => apply(() => setStuck(id, t.id, ''), `${t.title} no longer stuck`)}>It is solved</button></>
          ) : (
            <>
              {t.step === 'todo' && waits.length > 0 && <p className="small muted">It is better to finish these first: {waits.map((w) => w.title).join(', ')}.</p>}
              {t.step === 'todo' && !t.person && <p className="small muted">Say who does it, then you can start it.</p>}
              {t.step === 'checking' && <Field label="Who checked it" htmlFor="bm-checker" error={samePerson ? `${t.person} built it, so someone else must check it.` : undefined}><input id="bm-checker" className="input" list="bm-people" maxLength={80} placeholder={`Anyone but ${t.person}`} value={checker} disabled={!live} onChange={(e) => setChecker(e.target.value)} /></Field>}
              {t.step === 'done' && <p>Built by {t.person}, checked by {t.checker}.</p>}
              <div className="btn-row">
                {next && <button className="btn btn-primary" disabled={!live || busy || (t.step === 'todo' && !t.person) || (t.step === 'checking' && (!checker.trim() || samePerson))} onClick={() => go(next.to, { checker: checker.trim() })}>{next.label}</button>}
                {back && <button className="btn btn-secondary" disabled={!live || busy} onClick={() => setAsking(asking === 'back' ? null : 'back')}>{back.label}</button>}
                {t.step !== 'done' && <button className="btn btn-ghost" disabled={!live || busy} onClick={() => setAsking(asking === 'stuck' ? null : 'stuck')}>It is stuck</button>}
              </div>
            </>
          )}
          {asking && !t.stuck && (
            <form className="stack" onSubmit={(e) => {
              e.preventDefault()
              if (asking === 'back') void go(back!.to, { reason: reason.trim() })
              else void apply(() => setStuck(id, t.id, reason.trim()), `${t.title} is stuck`).then((ok) => { if (ok) { setAsking(null); setReason('') } })
            }}>
              <Field label={asking === 'back' ? 'Why does it go back?' : 'What is stopping it?'} htmlFor="bm-reason"><textarea id="bm-reason" className="input" rows={2} maxLength={1000} value={reason} onChange={(e) => setReason(e.target.value)} autoFocus /></Field>
              <button className="btn btn-primary btn-sm" disabled={!reason.trim() || busy}>{asking === 'back' ? back!.label : 'Mark as stuck'}</button>
            </form>
          )}
        </section>

        <section>
          <h3>Hours{costs && ' and money'}</h3>
          <p className="small">{h(t.hours)} worked{costs && <>, <strong className={!t.fix_for && t.cost > t.planned_cost && !t.dropped ? 'bm-over' : ''}>{usd(t.cost)}</strong>{!t.fix_for && ` of ${usd(t.planned_cost)} planned`}</>}. {t.fix_for ? 'Repairs are not in the plan, but they count towards the spending limit.' : `The plan's ${h(t.planned_hours)} are without AI help.`}</p>
          <form className="bm-work" onSubmit={(e) => {
            e.preventDefault()
            void apply(() => addWork(id, t.id, { person: work.person.trim(), hours, other, note: work.note.trim() }), `${t.title}: work recorded`).then((ok) => { if (ok) setWork((w) => ({ ...w, hours: '', other: '', note: '' })) })
          }}>
            <Field label="Who" htmlFor="bm-w1"><input id="bm-w1" className="input" list="bm-people" maxLength={80} value={work.person} onChange={(e) => setWork({ ...work, person: e.target.value })} /></Field>
            <Field label="Hours" htmlFor="bm-w2"><input id="bm-w2" className="input" type="number" min={0} max={1000} step={0.25} value={work.hours} onChange={(e) => setWork({ ...work, hours: e.target.value })} /></Field>
            <Field label="Other cost, USD" htmlFor="bm-w3"><input id="bm-w3" className="input" type="number" min={0} step={0.01} value={work.other} onChange={(e) => setWork({ ...work, other: e.target.value })} /></Field>
            <Field label="Note (optional)" htmlFor="bm-w4"><input id="bm-w4" className="input" maxLength={500} value={work.note} onChange={(e) => setWork({ ...work, note: e.target.value })} /></Field>
            <button className="btn btn-secondary btn-sm" disabled={!canRecord || busy || !work.person.trim() || (!hours && !other)}>Add</button>
          </form>
          {costs && <p className="small muted">Hours count at USD {board.rate} an hour, the rate in the approved plan.</p>}
          {t.work.length > 0 && <ul className="list-plain small">{[...t.work].reverse().map((w) => (
            <li key={w.id} className="list-row"><span><strong>{w.person}</strong>: {[w.hours > 0 && h(w.hours), w.other > 0 && costs && `${usd(w.other)} other cost`, w.note].filter(Boolean).join(', ')}<br /><span className="muted">{timeText(w.at)}, by {w.by}</span></span>
              <button className="link-btn" disabled={!canRecord || busy} aria-label={`Remove the entry of ${w.person}`} onClick={() => apply(() => removeWork(id, t.id, w.id), `${t.title}: entry removed`)}>Remove</button></li>
          ))}</ul>}
        </section>

        {t.history.length > 0 && <section><h3>What happened</h3><ul className="list-plain small">{[...t.history].reverse().map((x, i) => <li key={i} className="list-row"><span>{x.text}<br /><span className="muted">{timeText(x.at)}, by {x.by}</span></span></li>)}</ul></section>}
      </aside>
    </div>
  )
}
