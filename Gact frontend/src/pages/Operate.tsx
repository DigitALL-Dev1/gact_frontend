import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { Badge, Field, Modal, Page, Panel, Sparkle } from '../components/ui'
import {
  addGoal, addNumber, changeGoal, decideReview, draftGoals, getValue, removeGoal, removeNumber, reportProblem, solveProblem,
  type Effect, type Goal, type GoalFields, type Problem, type ReviewChoice, type ValueCheck,
} from '../api/expressValue'
import { useNewer } from '../api/cache'
import { getSavedBrd } from '../api/expressBrd'
import { currentProject } from '../api/project'
import { useStore } from '../state/store'
import '../styles/build.css'

const REVIEW: Record<ReviewChoice, { name: string; what: string; tone: 'green' | 'blue' | 'amber' | 'red' }> = {
  continue: { name: 'Keep going', what: 'It helps. Go on as it is.', tone: 'green' },
  scale: { name: 'Use it more', what: 'It helps a lot. Give it to more people or places.', tone: 'blue' },
  fix: { name: 'Improve it', what: 'It could help more. Change something first.', tone: 'amber' },
  retire: { name: 'Stop it', what: 'It does not help enough. Take it out of use.', tone: 'red' },
}
const EFFECT: Record<Effect, { name: string; tone: 'red' | 'amber' | 'grey' }> = {
  stops: { name: 'People cannot work', tone: 'red' }, hinders: { name: 'It makes work harder', tone: 'amber' }, small: { name: 'Small thing', tone: 'grey' },
}
const BLANK: GoalFields = { name: '', unit: '', better: 'higher', baseline: null, target: null, by_when: '', how: '' }
const errorText = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong. Please try again.')
const dayText = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })
const num = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 2 })
const withUnit = (n: number | null, unit: string) => (n == null ? 'Not known yet' : `${num(n)}${unit && ` ${unit}`}`)
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` }

function stateOf(g: Goal): { name: string; tone: 'green' | 'blue' | 'amber' | 'red' | 'grey' } {
  switch (g.state) {
    case 'reached': return { name: 'Reached', tone: 'green' }
    case 'better': return { name: 'Getting better', tone: 'blue' }
    case 'worse': return { name: 'Worse than before', tone: 'red' }
    case 'same': return { name: g.baseline == null ? 'Not reached yet' : 'No change yet', tone: 'amber' }
    case 'no-target': return { name: 'Set a goal number', tone: 'amber' }
    default: return { name: 'No number yet', tone: 'grey' }
  }
}

type Dialog = { kind: 'goal'; goal: Goal | null } | { kind: 'number'; id: string } | { kind: 'problem' } | { kind: 'solve'; problem: Problem } | { kind: 'review' }

/** S43 Operate and value (FR-VAL-01): goals from the BRD with real numbers, problems in use, and the CEO's review. */
export default function Operate() {
  const { can, user, log, toast, addDecision } = useStore()
  const [loading, setLoading] = useState(true)
  const [data, setData] = useState<ValueCheck | null>(null)
  const [hasBrd, setHasBrd] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<'goals' | 'other' | null>(null)
  const [dialog, setDialog] = useState<Dialog | null>(null)
  const [showSolved, setShowSolved] = useState(false)

  const newer = useNewer(!!busy || !!dialog)
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const project = await currentProject()
        if (project) {
          const [value, brd] = await Promise.all([getValue(project.id), getSavedBrd(project.id)])
          if (!cancelled) { setData(value); setHasBrd(!!brd) }
        }
      } catch (e) { if (!cancelled) setError(errorText(e)) }
      if (!cancelled) setLoading(false)
    })()
    return () => { cancelled = true }
  }, [newer])

  async function apply(change: () => Promise<ValueCheck>, done: string, kind: 'goals' | 'other' = 'other') {
    setBusy(kind); setError(null)
    try {
      const next = await change()
      setData(next)
      log('Operate and value', `${next.product}: ${done}`)
      toast(done, kind === 'goals' ? 'violet' : 'green')
      return next
    } catch (e) {
      setError(errorText(e))
      return null
    } finally { setBusy(null) }
  }
  const open = (d: Dialog) => { setError(null); setDialog(d) }
  const close = () => setDialog(null)

  const crumbs = [{ label: 'Operate and value' }, ...(data ? [{ label: data.product }] : [])]
  const alert = error && <p role="alert" className="field-error">{error}</p>
  if (!data) {
    return (
      <Page code="S43" title="Operate and value" crumbs={crumbs}>
        {alert}
        {loading ? <p className="muted late" role="status">Loading…</p> : !error && (
          <Panel title="Start with a project" sub="This page follows a finished product"><p>You have no project yet. Describe the problem first.</p><Link className="btn btn-primary" to="/prove/intake">Go to the intake</Link></Panel>
        )}
      </Page>
    )
  }

  const id = data.intake_id
  const editable = can('edit') && !busy
  const ceo = can('approve')
  const problems = data.problems.filter((p) => showSolved || !p.solved)
  const last = data.decisions[0]
  const measured = data.goals.filter((g) => g.latest).length

  return (
    <Page
      code="S43"
      title={`Operate and value, ${data.product}`}
      crumbs={crumbs}
      actions={{
        primary: { label: 'Report a problem', onClick: () => open({ kind: 'problem' }), disabled: !editable },
        secondary: [{ label: 'Review it now', onClick: () => open({ kind: 'review' }), disabled: !ceo || !data.online_since || !!busy, reason: !ceo ? `Only the CEO reviews. You are signed in as ${user.role}.` : 'The product has not been online yet.' }],
      }}
    >
      {!dialog && alert}

      {!data.live && <p className="plan-gate" role="status"><strong>{data.online_since ? 'No version is online now.' : 'The product is not online yet.'}</strong> {last?.decision === 'retire' ? 'The CEO decided to stop it.' : <>You can set the goals and write down the numbers from before it now. <Link to="/release">Open the Release record</Link></>}</p>}
      {data.review_due && <p className="plan-gate" role="status"><strong>It is time for the review.</strong> {ceo ? 'Look at the goals and problems, then press “Review it now”.' : 'The CEO looks at this page and decides whether the product goes on.'}</p>}

      <section className="bm-top" aria-label="Summary">
        <div className="card bm-stat"><span>Goals reached</span><strong>{data.reached} of {data.goals.length}</strong><small>{measured < data.goals.length ? `${data.goals.length - measured} without a number yet` : 'Every goal has a number'}</small></div>
        <div className="card bm-stat"><span>Online</span><strong>{data.live ? `Version ${data.live.version}` : 'Not now'}</strong><small>{data.live ? <>Since {dayText(data.live.since)}{data.live.url && <>, <a href={data.live.url} target="_blank" rel="noreferrer">open it</a></>}</> : 'See the Release record'}{can('seeCosts') && data.spent != null && ` · USD ${Math.round(data.spent).toLocaleString('en-US')} spent on building`}</small></div>
        <div className={`card bm-stat ${data.open_problems ? 'bad' : ''}`}><span>Open problems</span><strong>{data.open_problems}</strong><small>{data.open_problems ? 'Reported by people' : 'Nothing is reported'}</small></div>
        <div className="card bm-stat"><span>Next review</span><strong>{data.review_due ? 'Now' : data.review_on ? dayText(data.review_on) : 'None'}</strong><small>{data.review_on ? 'Every 3 months, by the CEO' : last?.decision === 'retire' ? 'The product was stopped' : 'Starts when it is online'}</small></div>
      </section>

      <section className="card rr-card ov-card" aria-label="Goals">
        <div className="row between"><h2>Did it help?</h2><div className="row">
          {hasBrd && <button className="btn btn-ai btn-sm" disabled={!editable} onClick={() => { const had = data.goals.length; void apply(() => draftGoals(id), 'The AI read the goals from your documents.', 'goals').then((n) => { if (n && n.goals.length === had) toast('No new goals were found.', 'blue') }) }}><Sparkle /> {busy === 'goals' ? 'Reading…' : data.goals.length ? 'Look for more goals' : 'Get the goals from the BRD'}</button>}
          <button className="btn btn-secondary btn-sm" disabled={!editable} onClick={() => open({ kind: 'goal', goal: null })}>Add a goal</button>
        </div></div>
        {data.goals.length ? <div className="ov-goals">{data.goals.map((g) => <GoalCard key={g.id} goal={g} editable={editable} onNumber={() => open({ kind: 'number', id: g.id })} onEdit={() => open({ kind: 'goal', goal: g })}
          onRemoveNumber={(n) => { if (window.confirm('Remove this number?')) void apply(() => removeNumber(id, g.id, n), 'Number removed.') }} />)}</div>
          : <p className="muted">There are no goals yet. A goal is a number you want to change, such as “days until a report reaches head office: from 15 to 3”.</p>}
      </section>

      <section className="card rr-card ov-card" aria-label="Problems">
        <div className="row between"><h2>Problems people report</h2>{data.problems.length > data.open_problems && <label className="bm-tick small"><input type="checkbox" checked={showSolved} onChange={(e) => setShowSolved(e.target.checked)} /> Show solved ones too</label>}</div>
        {problems.length ? <ul className="rr-checks">{problems.map((p) => (
          <li key={p.id}>
            <span className={`tc-mark ${p.solved ? 'pass' : p.fix_done ? 'retest' : 'fail'}`} aria-label={p.solved ? 'Solved' : 'Open'}>{p.solved ? '✓' : '!'}</span>
            <span className="tc-text"><strong>{p.title}</strong> <Badge tone={EFFECT[p.effect].tone}>{EFFECT[p.effect].name}</Badge>
              <small className="bm-detail">{p.detail && `${p.detail}\n`}{p.id}, reported by {p.person} on {dayText(p.at)}{p.solved ? `. Solved on ${dayText(p.solved_at!)} by ${p.solved_by}: ${p.solved}` : ''}</small>
              {!p.solved && p.fix_task && <small>{p.fix_done ? 'The fix is done. Check it, then press “It is solved”.' : <>Being fixed: task {p.fix_task} on the <Link to="/build">Build monitor</Link>.</>}</small>}
            </span>
            {!p.solved && <button className="btn btn-secondary btn-sm" disabled={!editable} onClick={() => open({ kind: 'solve', problem: p })}>It is solved</button>}
          </li>
        ))}</ul> : <p className="muted">No open problems.</p>}
      </section>

      <section className="card rr-card rr-history" aria-label="Reviews">
        <h2>Reviews by the CEO</h2>
        {data.decisions.length ? <ul className="rr-checks">{data.decisions.map((d) => <li key={d.at}><span className="tc-text"><Badge tone={REVIEW[d.decision].tone}>{REVIEW[d.decision].name}</Badge> <strong>{d.by}</strong>, {dayText(d.at)}<small>{d.reason} ({d.reached} of {d.goals} goals reached then)</small></span></li>)}</ul>
          : <p className="muted">No review yet. Every 3 months the CEO decides: keep going, use it more, improve it, or stop it.</p>}
        {last?.decision === 'fix' && <p className="small">To improve it, <Link to="/prove/intake">describe what must change as a new project</Link>, or open <Link to="/invest">Plan and Go</Link> for a Pivot.</p>}
      </section>

      <Modal open={dialog?.kind === 'goal'} title={dialog?.kind === 'goal' && dialog.goal ? 'Change the goal' : 'Add a goal'} onClose={close}>
        {dialog?.kind === 'goal' && <GoalForm goal={dialog.goal} busy={!!busy} error={error} onCancel={close}
          onRemove={async () => { if (window.confirm(`Remove "${dialog.goal!.name}" and its numbers?`) && await apply(() => removeGoal(id, dialog.goal!.id), 'Goal removed.')) close() }}
          onSave={async (g) => { if (await apply(() => (dialog.goal ? changeGoal(id, dialog.goal.id, g) : addGoal(id, g)), 'Goal saved.')) close() }} />}
      </Modal>
      <Modal open={dialog?.kind === 'number'} title="Add today's number" onClose={close}>
        {dialog?.kind === 'number' && <NumberForm goal={data.goals.find((g) => g.id === dialog.id)!} name={user.name} busy={!!busy} error={error} onCancel={close}
          onSave={async (n) => { if (await apply(() => addNumber(id, dialog.id, n), 'Number saved.')) close() }} />}
      </Modal>
      <Modal open={dialog?.kind === 'problem'} title="Report a problem" onClose={close}>
        {dialog?.kind === 'problem' && <ProblemForm name={user.name} hasBoard={data.has_board} busy={!!busy} error={error} onCancel={close}
          onSave={async (p) => { const n = await apply(() => reportProblem(id, p), 'Problem saved.'); if (n) { close(); if (n.problems[0].fix_task) toast(`Task ${n.problems[0].fix_task} is on the Build monitor.`, 'blue') } }} />}
      </Modal>
      <Modal open={dialog?.kind === 'solve'} title="How was it solved?" onClose={close}>
        {dialog?.kind === 'solve' && <ReasonForm label={dialog.problem.title} button="It is solved" placeholder="What did you do?" busy={!!busy} error={error} onCancel={close}
          onSave={async (how) => { if (await apply(() => solveProblem(id, dialog.problem.id, how), 'Problem closed.')) close() }} />}
      </Modal>
      <Modal open={dialog?.kind === 'review'} title={`Review ${data.product}`} onClose={close}>
        {dialog?.kind === 'review' && <ReviewForm data={data} busy={!!busy} error={error} onCancel={close}
          onSave={async (choice, reason) => { if (await apply(() => decideReview(id, choice, reason), `Review saved: ${REVIEW[choice].name}.`)) { close(); addDecision({ decision: `${REVIEW[choice].name}: ${data.product}. ${reason}`, options: Object.values(REVIEW).map((r) => r.name).join(', '), review: 'In 3 months' }) } }} />}
      </Modal>
    </Page>
  )
}

function GoalCard({ goal: g, editable, onNumber, onEdit, onRemoveNumber }: { goal: Goal; editable: boolean; onNumber: () => void; onEdit: () => void; onRemoveNumber: (id: string) => void }) {
  const s = stateOf(g)
  return (
    <article className="ov-goal">
      <div className="row between"><strong>{g.name}</strong><Badge tone={s.tone}>{s.name}</Badge></div>
      <dl><div><dt>Before</dt><dd>{withUnit(g.baseline, g.unit)}</dd></div><div className="now"><dt>Now</dt><dd>{g.latest ? withUnit(g.latest.value, g.unit) : '–'}</dd></div><div><dt>Goal</dt><dd>{withUnit(g.target, g.unit)}</dd></div></dl>
      {g.progress != null && <div className="bm-bar" role="img" aria-label={`${Math.round(g.progress * 100)}% of the way to the goal`}><i style={{ width: `${Math.min(Math.max(g.progress, 0), 1) * 100}%` }} /></div>}
      {g.numbers.length > 1 && <Trend goal={g} />}
      <p className="small muted">{g.better === 'higher' ? 'Higher is better' : 'Lower is better'}{g.by_when && ` · by ${g.by_when}`}{g.latest && ` · measured ${dayText(g.latest.on)} by ${g.latest.person}`}{g.how && <><br />{g.how}</>}</p>
      <div className="btn-row"><button className="btn btn-primary btn-sm" disabled={!editable} onClick={onNumber}>Add a number</button><button className="btn btn-secondary btn-sm" disabled={!editable} onClick={onEdit}>Change goal</button></div>
      {g.numbers.length > 0 && <details className="small"><summary>All numbers ({g.numbers.length})</summary><ul className="list-plain">{[...g.numbers].reverse().map((n) => <li key={n.id} className="list-row"><span><strong>{withUnit(n.value, g.unit)}</strong> on {dayText(n.on)}, {n.person}{n.note && `: ${n.note}`}</span><button className="link-btn" disabled={!editable} aria-label={`Remove ${num(n.value)} of ${dayText(n.on)}`} onClick={() => onRemoveNumber(n.id)}>Remove</button></li>)}</ul></details>}
    </article>
  )
}

/** The measured numbers over time, with the goal as a dashed line. */
function Trend({ goal: g }: { goal: Goal }) {
  const W = 320, H = 84, L = 6, R = 44, T = 10, B = 10
  const days = g.numbers.map((n) => new Date(n.on).getTime())
  const values = [...g.numbers.map((n) => n.value), ...(g.target != null ? [g.target] : [])]
  const lo = Math.min(...values), hi = Math.max(...values), first = Math.min(...days), span = Math.max(...days) - first
  const x = (i: number) => L + (span ? (days[i] - first) / span : i / (days.length - 1)) * (W - L - R)
  const y = (v: number) => (hi === lo ? H / 2 : T + (1 - (v - lo) / (hi - lo)) * (H - T - B))
  const end = g.numbers.length - 1
  return (
    <svg className="ov-trend" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`From ${num(g.numbers[0].value)} on ${dayText(g.numbers[0].on)} to ${num(g.numbers[end].value)} on ${dayText(g.numbers[end].on)}`}>
      {g.target != null && <><line x1={L} x2={W - R} y1={y(g.target)} y2={y(g.target)} /><text x={W - R + 6} y={y(g.target) + 4}>Goal</text></>}
      <polyline points={g.numbers.map((n, i) => `${x(i)},${y(n.value)}`).join(' ')} />
      {g.numbers.map((n, i) => <circle key={n.id} cx={x(i)} cy={y(n.value)} r={i === end ? 5 : 3}><title>{`${withUnit(n.value, g.unit)}, ${dayText(n.on)}`}</title></circle>)}
    </svg>
  )
}

const Buttons = ({ busy, ok, label = 'Save', onCancel }: { busy: boolean; ok: boolean; label?: string; onCancel: () => void }) => (
  <div className="btn-row"><button className="btn btn-primary" disabled={busy || !ok}>{busy ? 'Saving…' : label}</button><button type="button" className="btn btn-secondary" onClick={onCancel}>Cancel</button></div>
)
const Problems = ({ error }: { error: string | null }) => (error ? <p role="alert" className="field-error">{error}</p> : null)
const parse = (t: string) => (t.trim() === '' ? null : Number(t.replace(/[,\s]/g, '')))

function GoalForm({ goal, busy, error, onSave, onRemove, onCancel }: { goal: Goal | null; busy: boolean; error: string | null; onSave: (g: GoalFields) => void; onRemove: () => void; onCancel: () => void }) {
  const [g, setG] = useState<GoalFields>(() => (goal ? { name: goal.name, unit: goal.unit, better: goal.better, baseline: goal.baseline, target: goal.target, by_when: goal.by_when, how: goal.how } : BLANK))
  const [before, setBefore] = useState(goal?.baseline?.toString() ?? '')
  const [target, setTarget] = useState(goal?.target?.toString() ?? '')
  const b = parse(before), t = parse(target)
  const bad = Number.isNaN(b) || Number.isNaN(t) ? 'Write numbers only, for example 15.' : b != null && t != null && (g.better === 'higher' ? t <= b : t >= b) ? `${g.better === 'higher' ? 'Higher' : 'Lower'} is better, so the goal must be ${g.better} than the number before.` : undefined
  const set = (p: Partial<GoalFields>) => setG((x) => ({ ...x, ...p }))
  return (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); onSave({ ...g, baseline: b, target: t }) }}>
      <Problems error={error} />
      <Field label="What do you measure?" htmlFor="gf-name"><input id="gf-name" className="input" maxLength={160} placeholder="Days until a report reaches head office" value={g.name} onChange={(e) => set({ name: e.target.value })} /></Field>
      <div className="tc-form-row">
        <Field label="Counted in" htmlFor="gf-unit"><input id="gf-unit" className="input" maxLength={30} placeholder="days" value={g.unit} onChange={(e) => set({ unit: e.target.value })} /></Field>
        <Field label="What is better?" htmlFor="gf-better"><select id="gf-better" className="input" value={g.better} onChange={(e) => set({ better: e.target.value as GoalFields['better'] })}><option value="higher">A higher number</option><option value="lower">A lower number</option></select></Field>
      </div>
      <div className="tc-form-row">
        <Field label="Number before the product" htmlFor="gf-base"><input id="gf-base" className="input" inputMode="decimal" placeholder="Not known yet" value={before} onChange={(e) => setBefore(e.target.value)} /></Field>
        <Field label="Goal" htmlFor="gf-target" error={bad}><input id="gf-target" className="input" inputMode="decimal" placeholder="Not known yet" value={target} onChange={(e) => setTarget(e.target.value)} /></Field>
      </div>
      <Field label="By when (optional)" htmlFor="gf-when"><input id="gf-when" className="input" maxLength={80} value={g.by_when} onChange={(e) => set({ by_when: e.target.value })} /></Field>
      <Field label="How do you find the number? (optional)" htmlFor="gf-how"><textarea id="gf-how" className="input" rows={2} maxLength={500} value={g.how} onChange={(e) => set({ how: e.target.value })} /></Field>
      <div className="row between"><Buttons busy={busy} ok={!!g.name.trim() && !bad} onCancel={onCancel} />{goal && <button type="button" className="link-btn" disabled={busy} onClick={onRemove}>Remove goal</button>}</div>
    </form>
  )
}

function NumberForm({ goal: g, name, busy, error, onSave, onCancel }: { goal: Goal; name: string; busy: boolean; error: string | null; onSave: (n: { value: number; on: string; person: string; note: string }) => void; onCancel: () => void }) {
  const [value, setValue] = useState('')
  const [on, setOn] = useState(today)
  const [person, setPerson] = useState(name)
  const [note, setNote] = useState('')
  const v = parse(value)
  return (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); onSave({ value: v!, on, person: person.trim(), note: note.trim() }) }}>
      <Problems error={error} />
      <p><strong>{g.name}</strong><br /><span className="small muted">Before {withUnit(g.baseline, g.unit)}, goal {withUnit(g.target, g.unit)}.{g.how && ` ${g.how}`}</span></p>
      <div className="tc-form-row">
        <Field label={`Number${g.unit && `, in ${g.unit}`}`} htmlFor="nf-value" error={Number.isNaN(v) ? 'Write a number, for example 9.' : undefined}><input id="nf-value" className="input" inputMode="decimal" value={value} onChange={(e) => setValue(e.target.value)} autoFocus /></Field>
        <Field label="Measured on" htmlFor="nf-on"><input id="nf-on" className="input" type="date" max={today()} value={on} onChange={(e) => setOn(e.target.value)} /></Field>
      </div>
      <Field label="Who measured it" htmlFor="nf-person"><input id="nf-person" className="input" maxLength={80} value={person} onChange={(e) => setPerson(e.target.value)} /></Field>
      <Field label="Note (optional)" htmlFor="nf-note"><input id="nf-note" className="input" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
      <Buttons busy={busy} ok={v != null && !Number.isNaN(v) && !!on && !!person.trim()} onCancel={onCancel} />
    </form>
  )
}

function ProblemForm({ name, hasBoard, busy, error, onSave, onCancel }: { name: string; hasBoard: boolean; busy: boolean; error: string | null; onSave: (p: { title: string; detail: string; effect: Effect; person: string; make_task: boolean }) => void; onCancel: () => void }) {
  const [p, setP] = useState({ title: '', detail: '', effect: 'hinders' as Effect, person: name, make_task: hasBoard })
  return (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); onSave({ ...p, title: p.title.trim(), detail: p.detail.trim(), person: p.person.trim() }) }}>
      <Problems error={error} />
      <Field label="What is wrong?" htmlFor="pf-title"><input id="pf-title" className="input" maxLength={160} placeholder="The map stays empty" value={p.title} onChange={(e) => setP({ ...p, title: e.target.value })} autoFocus /></Field>
      <Field label="Tell more (optional)" htmlFor="pf-detail"><textarea id="pf-detail" className="input" rows={3} maxLength={2000} placeholder="Where, when, and what you did before it" value={p.detail} onChange={(e) => setP({ ...p, detail: e.target.value })} /></Field>
      <div className="tc-form-row">
        <Field label="How bad is it?" htmlFor="pf-effect"><select id="pf-effect" className="input" value={p.effect} onChange={(e) => setP({ ...p, effect: e.target.value as Effect })}>{Object.entries(EFFECT).map(([k, v]) => <option key={k} value={k}>{v.name}</option>)}</select></Field>
        <Field label="Who reported it" htmlFor="pf-person"><input id="pf-person" className="input" maxLength={80} value={p.person} onChange={(e) => setP({ ...p, person: e.target.value })} /></Field>
      </div>
      {hasBoard && <label className="bm-tick"><input type="checkbox" checked={p.make_task} onChange={(e) => setP({ ...p, make_task: e.target.checked })} /> Make a “fix this” task on the Build monitor</label>}
      <Buttons busy={busy} ok={!!p.title.trim() && !!p.person.trim()} onCancel={onCancel} />
    </form>
  )
}

function ReasonForm({ label, button, placeholder, busy, error, onSave, onCancel }: { label: string; button: string; placeholder: string; busy: boolean; error: string | null; onSave: (text: string) => void; onCancel: () => void }) {
  const [text, setText] = useState('')
  return (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); onSave(text.trim()) }}>
      <Problems error={error} />
      <Field label={label} htmlFor="sf-how"><textarea id="sf-how" className="input" rows={3} maxLength={1000} placeholder={placeholder} value={text} onChange={(e) => setText(e.target.value)} autoFocus /></Field>
      <Buttons busy={busy} ok={!!text.trim()} label={button} onCancel={onCancel} />
    </form>
  )
}

function ReviewForm({ data, busy, error, onSave, onCancel }: { data: ValueCheck; busy: boolean; error: string | null; onSave: (c: ReviewChoice, reason: string) => void; onCancel: () => void }) {
  const [choice, setChoice] = useState<ReviewChoice | null>(null)
  const [reason, setReason] = useState('')
  return (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); onSave(choice!, reason.trim()) }}>
      <Problems error={error} />
      <p>{data.reached} of {data.goals.length} goals are reached, and {data.open_problems} {data.open_problems === 1 ? 'problem is' : 'problems are'} open.</p>
      <div className="ov-choices" role="radiogroup" aria-label="Your decision">{(Object.keys(REVIEW) as ReviewChoice[]).map((k) => (
        <label key={k} className={choice === k ? 'on' : ''}><input type="radio" name="ov-choice" checked={choice === k} onChange={() => setChoice(k)} /><span><strong>{REVIEW[k].name}</strong><small>{REVIEW[k].what}</small></span></label>
      ))}</div>
      <Field label="Why?" htmlFor="rf-why"><textarea id="rf-why" className="input" rows={3} maxLength={2000} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
      <p className="small muted">The app keeps your decision. It does not switch anything on or off.</p>
      <Buttons busy={busy} ok={!!choice && !!reason.trim()} label="Save the decision" onCancel={onCancel} />
    </form>
  )
}
