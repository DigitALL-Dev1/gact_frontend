import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { Badge, Field, Modal, Page, Panel, Sparkle } from '../../components/ui'
import { useNewer } from '../../api/cache'
import { getSavedBrd } from '../../api/expressBrd'
import { getSavedPrd } from '../../api/expressPrd'
import { addTest, changeTest, getTests, makeFix, recordResult, releaseAnyway, removeTest, writeTests, type TestCase, type TestFields, type TestList } from '../../api/expressTests'
import { currentProject } from '../../api/project'
import { useStore } from '../../state/store'
import '../../styles/screens.css'
import '../../styles/build.css'

type State = TestCase['state']
const STATE: Record<State, { name: string; tone: 'grey' | 'green' | 'red' | 'amber' }> = {
  todo: { name: 'To test', tone: 'grey' }, pass: { name: 'Pass', tone: 'green' }, fail: { name: 'Fail', tone: 'red' }, retest: { name: 'Fixed, test again', tone: 'amber' },
}
const PRIORITY = { M: 'Must pass', S: 'Should pass', C: 'Nice to have' }
const DEVICE = { any: 'Any device', phone: 'On a phone', desktop: 'On a computer' }
const BLANK: TestFields = { title: '', area: '', priority: 'M', as_role: '', device: 'any', before: '', steps: [''], expected: '', requirements: [] }
const TESTER = 'gact.tester'
const errorText = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong. Please try again.')
const timeText = (iso: string) => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
type Change = () => Promise<TestList>

/** S33 Test centre (FR-TST-01, 09): the AI writes the checklist, people do the tests, and failures go to the Build monitor. */
export default function TestCentre() {
  const { can, log, toast, addDecision } = useStore()
  const [loading, setLoading] = useState(true)
  const [intakeId, setIntakeId] = useState<string | null>(null)
  const [has, setHas] = useState({ brd: false, prd: false })
  const [list, setList] = useState<TestList | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [arriving, setArriving] = useState<{ title: string; area: string }[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [show, setShow] = useState<State | 'all'>('all')
  const [openId, setOpenId] = useState<string | null>(null)
  const [editing, setEditing] = useState<{ id: string | null; fields: TestFields } | null>(null)
  const [waiving, setWaiving] = useState(false)
  const [reason, setReason] = useState('')
  const abort = useRef<AbortController | null>(null)

  const newer = useNewer(busy || !!arriving || !!openId || !!editing || waiving)
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const project = await currentProject()
        if (project) {
          const [brd, prd, tests] = await Promise.all([getSavedBrd(project.id), getSavedPrd(project.id), getTests(project.id)])
          if (cancelled) return
          setIntakeId(project.id)
          setHas({ brd: !!brd, prd: !!prd })
          setList(tests)
        }
      } catch (e) { if (!cancelled) setError(errorText(e)) }
      if (!cancelled) setLoading(false)
    })()
    return () => { cancelled = true; abort.current?.abort() }
  }, [newer])

  async function write() {
    if (!intakeId || arriving) return
    if (list && !window.confirm('Write the checklist again from your documents? Tests that stay the same keep their results. Tests that changed must be done again.')) return
    const controller = new AbortController()
    abort.current = controller
    setError(null); setOpenId(null); setArriving([])
    try {
      const next = await writeTests(intakeId, (t) => setArriving((a) => [...(a ?? []), ...t]), controller.signal)
      setList(next)
      setShow('all')
      log('Wrote the test checklist', `${next.product}: ${next.tests.length} tests from the ${next.sources.join(', ')}`)
      toast(`${next.tests.length} tests written.`, 'violet')
    } catch (e) { if (!controller.signal.aborted) setError(errorText(e)) }
    abort.current = null
    setArriving(null)
  }

  const apply = useCallback(async (change: Change, what: string) => {
    setBusy(true); setError(null)
    try {
      const next = await change()
      setList(next)
      log('Test centre', `${next.product}: ${what}`)
      return next
    } catch (e) {
      setError(errorText(e))
      return null
    } finally { setBusy(false) }
  }, [log])

  const tests = useMemo(() => list?.tests ?? [], [list])
  const count = (s: State) => tests.filter((t) => t.state === s).length
  const close = useCallback(() => setOpenId(null), [])
  const editable = can('edit') && !arriving
  const crumbs = [{ label: 'Test centre' }, ...(list ? [{ label: list.product }] : [])]
  const alert = error && <p role="alert" className="field-error">{error}</p>
  const progress = arriving && (
    <>
      <div className="gen-progress"><div className="row between">
        <span role="status" aria-live="polite"><Sparkle /> {arriving.length ? `Writing the checklist: ${arriving.length} tests so far…` : 'Reading your project documents…'}</span>
        <button className="btn btn-ghost btn-sm" onClick={() => abort.current?.abort()}>Stop</button>
      </div></div>
      {arriving.length > 0 && <Panel title="Tests so far"><ol className="tc-arriving">{arriving.map((t, i) => <li key={i}>{t.title} <span className="muted small">{t.area}</span></li>)}</ol></Panel>}
    </>
  )

  if (!list) {
    return (
      <Page code="S33" title="Test centre" crumbs={crumbs}>
        {alert}
        {progress || (loading ? <p className="muted late" role="status">Loading your tests…</p> : !has.brd ? (
          <Panel title="Write the BRD first" sub="The tests are made from your documents"><p>There is no saved BRD for this project yet.</p><Link className="btn btn-primary" to="/define/brd">Go to the BRD</Link></Panel>
        ) : (
          <Panel title="Does the software work?" sub="The AI writes the checklist, people do the tests">
            <p>The AI reads your documents and writes a list of tests in simple steps. A person does each test in the finished software and presses Pass or Fail.</p>
            {!has.prd && <p className="disabled-reason">There is no saved PRD yet. You can continue, but the tests will be better with it.</p>}
            <button className="btn btn-primary" onClick={write} disabled={!can('edit')}>Write the checklist</button>
          </Panel>
        ))}
      </Page>
    )
  }

  const open = tests.find((t) => t.id === openId)
  const shown = tests.filter((t) => show === 'all' || t.state === show)
  const areas = [...new Set(shown.map((t) => t.area || 'Other'))]
  const passed = count('pass'), failed = count('fail'), todo = count('todo'), again = count('retest')
  // The next test to do, starting after the one that is open.
  const nextAfter = (id: string) => { const at = tests.findIndex((t) => t.id === id); return [...tests.slice(at + 1), ...tests.slice(0, at)].find((t) => t.state === 'todo' || t.state === 'retest') }
  const first = tests.find((t) => t.state === 'todo' || t.state === 'retest')

  return (
    <Page
      code="S33"
      title={`Test centre, ${list.product}`}
      crumbs={crumbs}
      actions={{
        primary: { label: first ? 'Do the next test' : 'All tests are done', onClick: () => { setError(null); setOpenId(first!.id) }, disabled: !first || !editable },
        secondary: [
          { label: 'Add a test', onClick: () => { setError(null); setEditing({ id: null, fields: BLANK }) }, disabled: !editable || busy },
          { label: 'Write again with AI', onClick: write, disabled: !editable || busy },
        ],
        escalate: { label: 'Release anyway', onClick: () => { setError(null); setWaiving(true) }, disabled: !can('approve') || list.ready || busy, reason: !can('approve') ? 'Only the CEO can release with open tests.' : 'Nothing blocks the release.' },
      }}
    >
      {!openId && !editing && !waiving && alert}
      {progress || (
        <>
          <section className={`tc-ready ${list.ready ? 'yes' : ''}`} role="status">
            <strong>{list.ready ? 'Ready to release' : 'Not ready to release yet'}</strong>
            <span>{list.ready ? (list.waiver && tests.some((t) => t.priority === 'M' && t.state !== 'pass') ? `${list.waiver.by} accepted the open tests on ${timeText(list.waiver.at)}: ${list.waiver.reason}` : 'Every test that must pass has passed.')
              : `${list.blocking.length} ${list.blocking.length === 1 ? 'test that must pass is' : 'tests that must pass are'} still open${failed ? `, and ${failed} ${failed === 1 ? 'test has' : 'tests have'} failed` : ''}.`}</span>
          </section>
          {list.outdated && <div className="desktop-offer"><span><strong>Your BRD or PRD changed after these tests were written.</strong> Write them again to bring them up to date.</span></div>}

          <div className="tc-bar" role="img" aria-label={`${passed} passed, ${failed} failed, ${again} to test again, ${todo} to test`}>
            {([['pass', passed], ['retest', again], ['fail', failed]] as const).map(([s, n]) => <i key={s} className={s} style={{ width: `${(n / tests.length) * 100}%` }} />)}
          </div>
          <div className="tc-tabs" role="tablist" aria-label="Show tests">
            {([['all', 'All', tests.length], ['todo', 'To test', todo], ['fail', 'Failed', failed], ['retest', 'Fixed, test again', again], ['pass', 'Passed', passed]] as const).map(([s, label, n]) => (
              <button key={s} role="tab" aria-selected={show === s} className={show === s ? 'on' : ''} onClick={() => setShow(s)}>{label} <span>{n}</span></button>
            ))}
          </div>

          {list.before_you_start.length > 0 && <details className="tc-before"><summary>Before you start testing</summary><ul>{list.before_you_start.map((b, i) => <li key={i}>{b}</li>)}</ul></details>}

          {areas.map((area) => (
            <section key={area} className="card tc-area" aria-label={area}>
              <h2>{area}</h2>
              <ul className="list-plain">
                {shown.filter((t) => (t.area || 'Other') === area).map((t) => (
                  <li key={t.id}><button className="tc-row" onClick={() => { setError(null); setOpenId(t.id) }}>
                    <span className={`tc-mark ${t.state}`} aria-hidden="true">{t.state === 'pass' ? '✓' : t.state === 'fail' ? '✕' : t.state === 'retest' ? '↻' : ''}</span>
                    <span className="tc-text"><strong>{t.title}</strong><small>{t.id} · {PRIORITY[t.priority]}{t.as_role && ` · as ${t.as_role}`}{t.device !== 'any' && ` · ${DEVICE[t.device].toLowerCase()}`}{t.runs.length > 0 && ` · last by ${t.runs[t.runs.length - 1].tester}, ${timeText(t.runs[t.runs.length - 1].at)}`}</small></span>
                    <Badge tone={STATE[t.state].tone}>{STATE[t.state].name}</Badge>
                  </button></li>
                ))}
              </ul>
            </section>
          ))}
          {!shown.length && <p className="muted">No tests here.</p>}
          {list.uncovered.length > 0 && <p className="disabled-reason">No test checks {list.uncovered.join(', ')}. Add a test, or write the checklist again.</p>}
          <p className="small muted tc-end">Written by {list.model} from the {list.sources.join(', ')}. The AI only writes the tests: a person gives every result.</p>
        </>
      )}

      {open && <TestPanel key={open.id} test={open} list={list} editable={editable} busy={busy} error={error} apply={apply} onClose={close}
        next={nextAfter(open.id)} onNext={(id) => { setError(null); setOpenId(id) }} onEdit={() => { const { title, area, priority, as_role, device, before, steps, expected, requirements } = open; setError(null); setOpenId(null); setEditing({ id: open.id, fields: { title, area, priority, as_role, device, before, steps, expected, requirements } }) }}
        onRemove={async () => { if (window.confirm(`Remove "${open.title}" and its results?`) && await apply(() => removeTest(list.intake_id, open.id), `removed ${open.title}`)) setOpenId(null) }} />}

      <Modal open={editing !== null} title={editing?.id ? 'Change the test' : 'Add a test'} onClose={() => setEditing(null)}>
        {editing && <TestForm fields={editing.fields} areas={[...new Set(tests.map((t) => t.area).filter(Boolean))]} known={list.requirements} busy={busy} error={error} changing={!!editing.id} onCancel={() => setEditing(null)}
          onSave={async (f) => { if (await apply(() => (editing.id ? changeTest(list.intake_id, editing.id, f) : addTest(list.intake_id, f)), `${editing.id ? 'changed' : 'added'} ${f.title}`)) { setEditing(null); toast('Test saved.', 'green') } }} />}
      </Modal>

      <Modal open={waiving} title="Release with open tests?" onClose={() => setWaiving(false)}>
        <form className="stack" onSubmit={async (e) => {
          e.preventDefault()
          const next = await apply(() => releaseAnyway(list.intake_id, reason.trim()), 'released with open tests')
          if (next) { setWaiving(false); setReason(''); addDecision({ decision: `Release ${next.product} with ${list.blocking.length} open tests: ${next.waiver!.reason}`, options: 'Release, fix first', review: 'Release' }) }
        }}>
          {error && <p role="alert" className="field-error">{error}</p>}
          <p>{list.blocking.length} {list.blocking.length === 1 ? 'test that must pass has' : 'tests that must pass have'} not passed:</p>
          <ul className="tc-open">{tests.filter((t) => list.blocking.includes(t.id)).map((t) => <li key={t.id}>{t.title} <span className="muted">({STATE[t.state].name})</span></li>)}</ul>
          <Field label="Why release anyway?" htmlFor="tc-reason"><textarea id="tc-reason" className="input" rows={3} maxLength={2000} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
          <p className="small muted">Your name, the time and this reason are kept. A test that fails later blocks the release again.</p>
          <div className="btn-row"><button className="btn btn-primary" disabled={!reason.trim() || busy}>Release anyway</button><button type="button" className="btn btn-secondary" onClick={() => setWaiving(false)}>Cancel</button></div>
        </form>
      </Modal>
    </Page>
  )
}

/** One test: what to do, what should happen, and the person's answer. */
function TestPanel({ test: t, list, editable, busy, error, apply, onClose, next, onNext, onEdit, onRemove }: {
  test: TestCase; list: TestList; editable: boolean; busy: boolean; error: string | null; apply: (c: Change, what: string) => Promise<TestList | null>
  onClose: () => void; next: TestCase | undefined; onNext: (id: string) => void; onEdit: () => void; onRemove: () => void
}) {
  const { user, toast } = useStore()
  const [tester, setTester] = useState(() => localStorage.getItem(TESTER) || user.name)
  const [failing, setFailing] = useState(false)
  const [note, setNote] = useState('')
  const [answered, setAnswered] = useState(false)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const answer = async (result: 'pass' | 'fail') => {
    const who = tester.trim()
    const after = await apply(() => recordResult(list.intake_id, t.id, { result, tester: who, note: result === 'fail' ? note.trim() : '' }), `${t.title}: ${result}`)
    if (!after) return
    localStorage.setItem(TESTER, who)
    setAnswered(true); setFailing(false); setNote('')
    const fix = after.tests.find((x) => x.id === t.id)?.fix_task
    if (result === 'fail') toast(fix ? `Fail saved. Task ${fix} is on the Build monitor.` : 'Fail saved. There is no build board yet, so no fix task was made.', fix ? 'red' : 'blue')
  }

  return (
    <div className="bm-overlay" onClick={onClose}>
      <aside className="bm-panel tc-panel" role="dialog" aria-label={t.title} onClick={(e) => e.stopPropagation()}>
        <header>
          <div><span className="bm-id">{t.id} · {PRIORITY[t.priority]} · {t.area}</span><h2>{t.title}</h2><Badge tone={STATE[t.state].tone}>{STATE[t.state].name}</Badge></div>
          <button className="icon-btn" aria-label="Close" onClick={onClose}>×</button>
        </header>
        {error && <p role="alert" className="field-error">{error}</p>}
        <p className="small"><strong>{t.as_role ? `Sign in as: ${t.as_role}` : 'Any user'}</strong> · {DEVICE[t.device]}</p>
        {t.before && <p className="small"><strong>First:</strong> {t.before}</p>}
        <section><h3>Do this</h3><ol className="tc-steps">{t.steps.map((s, i) => <li key={i}>{s}</li>)}</ol></section>
        <div className="tc-expected"><h3>This should happen</h3><p>{t.expected}</p></div>

        <section>
          <h3>{answered ? 'Saved' : 'Did that happen?'}</h3>
          {!answered && (
            <>
              <Field label="Your name" htmlFor="tc-tester"><input id="tc-tester" className="input" maxLength={80} value={tester} disabled={!editable} onChange={(e) => setTester(e.target.value)} /></Field>
              {failing ? (
                <form className="stack" onSubmit={(e) => { e.preventDefault(); void answer('fail') }}>
                  <Field label="What went wrong?" htmlFor="tc-note"><textarea id="tc-note" className="input" rows={3} maxLength={1000} placeholder="What did you see instead?" value={note} onChange={(e) => setNote(e.target.value)} autoFocus /></Field>
                  <div className="btn-row"><button className="btn tc-fail" disabled={!note.trim() || !tester.trim() || busy}>Save Fail</button><button type="button" className="btn btn-secondary" onClick={() => setFailing(false)}>Cancel</button></div>
                </form>
              ) : (
                <div className="tc-answer">
                  <button className="btn btn-primary" disabled={!editable || busy || !tester.trim()} onClick={() => answer('pass')}>✓ Pass</button>
                  <button className="btn tc-fail" disabled={!editable || busy || !tester.trim()} onClick={() => setFailing(true)}>✕ Fail</button>
                </div>
              )}
              {!editable && <p className="small muted">Your role can look, but not give results.</p>}
            </>
          )}
          {answered && <div className="btn-row">{next && <button className="btn btn-primary" onClick={() => onNext(next.id)}>Next test →</button>}<button className="btn btn-secondary" onClick={() => setAnswered(false)}>Test it again</button></div>}
          {(t.state === 'fail' || t.state === 'retest') && (t.fix_task
            ? <p className="small">{t.state === 'retest' ? 'The fix is done:' : 'Being fixed:'} task {t.fix_task} on the <Link to="/build">Build monitor</Link>.</p>
            : list.has_board ? <button className="btn btn-secondary btn-sm" disabled={!editable || busy} onClick={() => apply(() => makeFix(list.intake_id, t.id), `fix task for ${t.title}`)}>Make a fix task</button>
              : <p className="small muted">There is no build board yet, so no fix task was made. The board appears after the CEO's Go.</p>)}
        </section>

        {t.runs.length > 0 && <section><h3>Results so far</h3><ul className="list-plain small">{[...t.runs].reverse().map((r, i) => <li key={i} className="list-row"><span><Badge tone={r.result === 'pass' ? 'green' : 'red'}>{r.result === 'pass' ? 'Pass' : 'Fail'}</Badge> <strong>{r.tester}</strong>{r.note && `: ${r.note}`}<br /><span className="muted">{timeText(r.at)}{r.by !== r.tester && `, saved by ${r.by}`}</span></span></li>)}</ul></section>}
        <footer className="row between"><span className="small muted">{t.requirements.length ? `Checks ${t.requirements.join(', ')}` : t.by_hand ? 'Added by hand' : ''}</span>
          <span className="row"><button className="link-btn" disabled={!editable || busy} onClick={onEdit}>Change</button><button className="link-btn" disabled={!editable || busy || list.tests.length === 1} onClick={onRemove}>Remove</button></span></footer>
      </aside>
    </div>
  )
}

function TestForm({ fields, areas, known, busy, error, changing, onSave, onCancel }: {
  fields: TestFields; areas: string[]; known: string[]; busy: boolean; error: string | null; changing: boolean; onSave: (f: TestFields) => void; onCancel: () => void
}) {
  const [f, setF] = useState(fields)
  const [steps, setSteps] = useState(fields.steps.join('\n'))
  const [reqs, setReqs] = useState(fields.requirements.join(', '))
  const list = steps.split('\n').map((s) => s.trim()).filter(Boolean)
  const set = (p: Partial<TestFields>) => setF((x) => ({ ...x, ...p }))
  return (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); onSave({ ...f, steps: list, requirements: reqs.split(',').map((r) => r.trim().toUpperCase()).filter(Boolean) }) }}>
      {error && <p role="alert" className="field-error">{error}</p>}
      <Field label="What is checked" htmlFor="tf-title"><input id="tf-title" className="input" maxLength={160} value={f.title} onChange={(e) => set({ title: e.target.value })} /></Field>
      <div className="tc-form-row">
        <Field label="Part of the product" htmlFor="tf-area"><input id="tf-area" className="input" list="tf-areas" maxLength={80} value={f.area} onChange={(e) => set({ area: e.target.value })} /></Field>
        <datalist id="tf-areas">{areas.map((a) => <option key={a} value={a} />)}</datalist>
        <Field label="Importance" htmlFor="tf-pri"><select id="tf-pri" className="input" value={f.priority} onChange={(e) => set({ priority: e.target.value as TestFields['priority'] })}>{Object.entries(PRIORITY).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></Field>
      </div>
      <div className="tc-form-row">
        <Field label="Sign in as" htmlFor="tf-role"><input id="tf-role" className="input" maxLength={80} value={f.as_role} onChange={(e) => set({ as_role: e.target.value })} /></Field>
        <Field label="Device" htmlFor="tf-dev"><select id="tf-dev" className="input" value={f.device} onChange={(e) => set({ device: e.target.value as TestFields['device'] })}>{Object.entries(DEVICE).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></Field>
      </div>
      <Field label="What must be ready first (optional)" htmlFor="tf-before"><input id="tf-before" className="input" maxLength={500} value={f.before} onChange={(e) => set({ before: e.target.value })} /></Field>
      <Field label="Steps, one on each line" htmlFor="tf-steps" error={list.length > 15 ? 'Use at most 15 steps.' : undefined}><textarea id="tf-steps" className="input" rows={5} value={steps} onChange={(e) => setSteps(e.target.value)} /></Field>
      <Field label="What should happen" htmlFor="tf-exp"><textarea id="tf-exp" className="input" rows={2} maxLength={1000} value={f.expected} onChange={(e) => set({ expected: e.target.value })} /></Field>
      <Field label="Requirements it checks (optional)" htmlFor="tf-req"><input id="tf-req" className="input" placeholder={known.slice(0, 2).join(', ')} value={reqs} onChange={(e) => setReqs(e.target.value)} /></Field>
      {changing && <p className="small muted">If you change the steps or what should happen, the test must be done again.</p>}
      <div className="btn-row"><button className="btn btn-primary" disabled={busy || !f.title.trim() || !list.length || list.length > 15 || !f.expected.trim()}>{busy ? 'Saving…' : 'Save'}</button><button type="button" className="btn btn-secondary" onClick={onCancel}>Cancel</button></div>
    </form>
  )
}
