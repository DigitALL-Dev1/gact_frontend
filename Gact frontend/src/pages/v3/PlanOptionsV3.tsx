import { useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { Badge, DataTable, Field, Modal, Page, Panel, Sparkle } from '../../components/ui'
import { SecondFactorModal } from '../../components/Decision'
import { useNewer } from '../../api/cache'
import { tellApprovals } from '../../api/approvals'
import { getArchitecture } from '../../api/expressArchitecture'
import { getSavedBrd } from '../../api/expressBrd'
import {
  decide, estimateWork, getPlan, saveSettings, saveTasks, sendToCeo, takeBack,
  type Plan, type PlanDecision, type PlanParams, type PlanSettings, type Scenario, type Task, type TaskPreview,
} from '../../api/expressPlan'
import { getSavedPrd } from '../../api/expressPrd'
import { currentProject } from '../../api/project'
import { DEFAULT_PARAMS, PARAMS, PLANS, RECOMMENDED, SCOPES, UPWORK, inScope, planParams, simulate, waysToMeet, type Way } from '../../data/planModel'
import { useStore } from '../../state/store'
import { useUnsaved } from '../../state/unsaved'
import { Histogram, SpendChart, TradeChart, n0, usd } from './PlanCharts'
import { assumptions, planDocument } from './planExport'
import { download } from './wordReport'
import '../../styles/design.css'
import '../../styles/screens.css'

const errorText = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong. Please try again.')
const dayText = (iso: string) => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
const same = (a: PlanParams, b: PlanParams) => (Object.keys(a) as (keyof PlanParams)[]).every((k) => a[k] === b[k])
const PRIORITY = { M: 'Must', S: 'Should', C: 'Could' }
const FIT = { high: 'Mostly', medium: 'Partly', low: 'Hardly' }
const TONE: Record<PlanDecision['decision'], 'green' | 'red' | 'amber'> = { Go: 'green', 'No-go': 'red', Pivot: 'amber' }
const OWN = 'Your own settings'

/** S20 Plan and Go (FR-INV-01 to 07): the work estimated from the project, three plans, a forecast, and the CEO's decision. */
export default function PlanOptionsV3() {
  const { can, user, account, log, toast, addDecision } = useStore()
  const [loading, setLoading] = useState(true)
  const [intakeId, setIntakeId] = useState<string | null>(null)
  const [hasBrd, setHasBrd] = useState(false)
  const [missing, setMissing] = useState<string[]>([])
  const [plan, setPlan] = useState<Plan | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [arriving, setArriving] = useState<TaskPreview[] | null>(null)
  const [params, setParams] = useState<PlanParams>(DEFAULT_PARAMS)
  const [targetText, setTargetText] = useState('')
  const [scenarios, setScenarios] = useState<Scenario[]>([])
  const [draft, setDraft] = useState<Task[] | null>(null)
  const [saving, setSaving] = useState(false)
  const [ways, setWays] = useState<{ target: number; ways: Way[]; closest: number } | null>(null)
  const [naming, setNaming] = useState<string | null>(null)
  const [twoFactor, setTwoFactor] = useState(false)
  const [asking, setAsking] = useState<'No-go' | 'Pivot' | null>(null)
  const [reason, setReason] = useState('')
  const [sending, setSending] = useState(false)
  const [note, setNote] = useState('')
  const [exporting, setExporting] = useState(false)
  const abort = useRef<AbortController | null>(null)
  const touched = useRef(false)

  const show = (p: Plan | null) => {
    setPlan(p)
    setDraft(null)
    const s = p?.settings
    if (s) { setParams(s.params); setTargetText(s.target ? String(s.target) : ''); setScenarios(s.scenarios) }
    if (p?.request && can('approve')) setParams(p.request.params) // what the CEO is asked to approve
    if (p?.decision?.decision === 'Go' && p.decision.params) setParams(p.decision.params) // what was approved
  }

  const newer = useNewer(!!arriving || !!draft || saving || touched.current || naming !== null || twoFactor || !!asking || sending || exporting)
  useUnsaved(!!draft && 'Your changes to the tasks are not saved.')
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const project = await currentProject()
        if (project) {
          const [brd, prd, arch, saved] = await Promise.all([getSavedBrd(project.id), getSavedPrd(project.id), getArchitecture(project.id), getPlan(project.id)])
          if (cancelled) return
          setIntakeId(project.id)
          setHasBrd(!!brd)
          setMissing([...(prd ? [] : ['PRD']), ...(arch ? [] : ['architecture'])])
          show(saved)
        }
      } catch (e) {
        if (!cancelled) setError(errorText(e))
      }
      if (!cancelled) setLoading(false)
    })()
    return () => { cancelled = true; abort.current?.abort() }
  }, [newer]) // eslint-disable-line react-hooks/exhaustive-deps

  const decision = plan?.decision ?? null
  const locked = decision?.decision === 'Go'
  const editable = can('edit') && !locked && !arriving
  const tasks = draft ?? plan?.tasks ?? []
  const target = Number(targetText.replace(/[^\d.]/g, '')) || null

  const f = useMemo(() => simulate(tasks, params), [tasks, params])
  const plans = useMemo(() => PLANS.map((p) => { const q = planParams(p.change, params); return { ...p, params: q, f: simulate(tasks, q) } }), [tasks, params.hourlyRate, params.otherCosts]) // eslint-disable-line react-hooks/exhaustive-deps
  const name = plans.find((p) => same(p.params, params))?.name ?? scenarios.find((s) => same(s.params, params))?.name ?? OWN
  const movers = useMemo(() => {
    const base = simulate(tasks, params, 250).p50
    return PARAMS.map((d) => {
      const at = (v: number) => simulate(tasks, { ...params, [d.key]: v }, 250).p50 - base
      const lo = at(d.min), hi = at(d.max)
      return { label: d.label, lo: Math.min(lo, hi, 0), hi: Math.max(lo, hi, 0) }
    }).sort((a, b) => b.hi - b.lo - (a.hi - a.lo)).slice(0, 6)
  }, [tasks, params])
  const span = Math.max(1, ...movers.map((m) => Math.max(-m.lo, m.hi)))

  // The settings are kept with the project a moment after the last change.
  useEffect(() => {
    if (!touched.current || !intakeId || !editable) return
    const settings: PlanSettings = { params, name, target, scenarios }
    const timer = setTimeout(() => {
      touched.current = false
      saveSettings(intakeId, settings).catch((e) => setError(`The settings were not saved. ${errorText(e)}`))
    }, 900)
    return () => clearTimeout(timer)
  }, [params, target, scenarios, intakeId, editable, name])
  const change = (next: Partial<PlanParams>) => { touched.current = true; setWays(null); setParams((p) => ({ ...p, ...next })) }

  async function estimate() {
    if (!intakeId || arriving) return
    if (draft && !window.confirm('You have unsaved changes to the tasks. Estimate again anyway?')) return
    const controller = new AbortController()
    abort.current = controller
    const wasSent = !!plan?.request
    setError(null); setWays(null); setDraft(null); setArriving([])
    try {
      const next = await estimateWork(intakeId, (t) => setArriving((a) => [...(a ?? []), ...t]), controller.signal)
      show(next)
      setMissing([...(next.sources.includes('PRD') ? [] : ['PRD']), ...(next.sources.includes('architecture') ? [] : ['architecture'])])
      log('Estimated the build', `${next.product}: ${next.tasks.length} tasks from the ${next.sources.join(', ')}`)
      toast(`${next.tasks.length} tasks estimated.${wasSent ? ' The old plan left the CEO\'s list: send the new one.' : ''}`, 'violet')
      if (wasSent) tellApprovals()
    } catch (e) {
      if (!controller.signal.aborted) setError(errorText(e))
    }
    abort.current = null
    setArriving(null)
  }

  async function storeTasks() {
    if (!intakeId || !plan || !draft) return
    setSaving(true); setError(null)
    try {
      const next = await saveTasks(intakeId, draft, plan.revision)
      setPlan(next); setDraft(null)
      log('Changed the build tasks', `${next.product}: ${next.tasks.length} tasks`)
      toast(plan.request ? 'Tasks saved. The plan changed, so it left the CEO\'s list: send it again.' : 'Tasks saved. The forecast uses them now.', plan.request ? 'blue' : 'green')
      if (plan.request) tellApprovals()
    } catch (e) { setError(errorText(e)) }
    setSaving(false)
  }

  async function ask() {
    if (!intakeId || !plan) return
    setSending(false); setSaving(true); setError(null)
    const option = name === OWN ? 'Own settings' : name
    try {
      touched.current = false
      await saveSettings(intakeId, { params, name, target, scenarios })
      const next = await sendToCeo(intakeId, { option, note: note.trim(), baseline: f.p50, cap: f.p80, hours: f.hours80, days: f.days80, params, revision: plan.revision })
      setPlan(next); setNote('')
      log('Sent the plan to the CEO', `${next.product}, ${option}, cap ${usd(f.p80)}`)
      toast('Sent to the CEO. The answer shows here and under Approvals.', 'green')
      tellApprovals()
    } catch (e) { setError(errorText(e)) }
    setSaving(false)
  }

  async function recall() {
    if (!intakeId || !plan) return
    setSaving(true); setError(null)
    try {
      setPlan(await takeBack(intakeId, plan.revision))
      log('Took the plan back from the CEO', plan.product)
      toast('Taken back. The CEO no longer sees it under Approvals.', 'blue')
      tellApprovals()
    } catch (e) { setError(errorText(e)) }
    setSaving(false)
  }

  async function record(kind: PlanDecision['decision'], why: string) {
    if (!intakeId || !plan) return
    touched.current = false
    setSaving(true); setError(null)
    try {
      const next = await decide(intakeId, { decision: kind, option: name, reason: why, revision: plan.revision,
        ...(kind === 'Go' ? { baseline: f.p50, cap: f.p80, hours: f.hours80, days: f.days80, params } : {}) })
      setPlan(next); setReason('')
      tellApprovals()
      log(`Recorded ${kind}`, `${next.product}, ${name}${kind === 'Go' ? `, cap ${usd(f.p80)}` : `: ${why}`}`)
      addDecision({ decision: kind === 'Go' ? `Build ${next.product} on the ${name} plan, cap ${usd(f.p80)}` : `${kind} on ${next.product}: ${why}`, options: PLANS.map((p) => p.name).join(', '), review: 'Build' })
      toast(kind === 'Go' ? `Go recorded. Building is open, with a cap of ${usd(f.p80)}.` : `${kind} recorded.`, kind === 'No-go' ? 'red' : kind === 'Go' ? 'green' : 'blue')
    } catch (e) { setError(errorText(e)) }
    setSaving(false)
  }

  const crumbs = [{ label: 'Plan and Go' }, ...(plan ? [{ label: plan.product }] : [])]
  const alert = error && <p role="alert" className="studio-error">{error}</p>
  const progress = arriving && (
    <>
      <div className="gen-progress">
        <div className="row between">
          <span role="status" aria-live="polite"><Sparkle /> {arriving.length ? `Listing and estimating the work: ${arriving.length} tasks so far…` : 'Reading your project documents…'}</span>
          <button className="btn btn-ghost btn-sm" onClick={() => abort.current?.abort()}>Stop</button>
        </div>
      </div>
      {arriving.length > 0 && <Panel title="Tasks so far"><ol className="plan-arriving">{arriving.map((t, i) => <li key={i}><strong>{t.title}</strong> <span className="muted small">{t.area} · {PRIORITY[t.priority]} · about {n0(t.likely)} h</span></li>)}</ol></Panel>}
    </>
  )

  if (!plan) {
    return (
      <Page code="S20" title="Plan and Go" crumbs={crumbs}>
        {alert}
        {progress || (loading ? <p className="muted late" role="status">Loading your plan…</p> : !hasBrd ? (
          <Panel title="Write the BRD first" sub="The plan is made from it">
            <p>There is no saved BRD for this project yet.</p>
            <Link className="btn btn-primary" to="/define/brd">Go to the BRD</Link>
          </Panel>
        ) : (
          <Panel title="How much will it cost, and do we build it?" sub="The AI lists the work, then you compare plans">
            <p>The AI reads this project's documents and makes a list of tasks with hours. From that list you get three plans with their cost and time. The CEO then decides.</p>
            {missing.length > 0 && <p className="disabled-reason">There is no saved {missing.join(' or ')} yet. You can continue, but the estimate will be less exact.</p>}
            <button className="btn btn-primary" onClick={estimate} disabled={!can('edit')}>Estimate the work</button>
          </Panel>
        ))}
      </Page>
    )
  }

  const ceo = can('approve')
  const sent = plan.request
  const resend = !!sent && !same(sent.params, params)
  const goBlock = saving ? 'Saving…' : locked ? 'The CEO already gave a Go.' : draft ? 'Save the tasks first.'
    : plan.outdated ? 'A document changed. Estimate the work again first.' : ''
  const best = plans.find((p) => p.name === RECOMMENDED)!
  const small = plans[0], fast = plans[2]
  const reasons = [
    `builds ${best.f.tasks} of ${tasks.length} tasks`,
    ...(small.f.days50 > best.f.days50 ? [`about ${n0(small.f.days50 - best.f.days50)} working days sooner than ${small.name}`] : []),
    ...(fast.f.p80 > best.f.p80 ? [`${usd(fast.f.p80 - best.f.p80)} cheaper than ${fast.name}`] : []),
    `${best.params.reviewRounds} review rounds to catch mistakes`,
  ]
  const parts = [['People', f.people], ['AI agents', f.ai], ['Servers while building', f.hosting], ['Other costs', params.otherCosts],
    ['Safety margin', (f.people + f.ai + f.hosting + params.otherCosts) * (params.contingency / 100)]] as [string, number][]
  const points = [...plans.map((p) => ({ label: p.name, days: p.f.days50, cost: p.f.p50, current: p.name === name })),
    ...(plans.some((p) => p.name === name) ? [] : [{ label: name === OWN ? 'Yours' : name, days: f.days50, cost: f.p50, current: true }])]

  async function downloadReport() {
    if (!plan) return
    setExporting(true); setError(null)
    try {
      const file = `${plan.product} plan and go R${plan.revision}`
      download(await planDocument({
        plan, name, params, target, forecast: f, plans, recommended: RECOMMENDED, reasons, points, movers, parts,
        author: account?.title ? `${user.name}, ${account.title}` : user.name,
        scenarios: scenarios.map((x) => ({ ...x, forecast: simulate(tasks, x.params) })), labels: { priority: PRIORITY, fit: FIT },
      }), `${file}.docx`)
      log('Downloaded the plan report', file)
    } catch (e) { setError(errorText(e)) }
    setExporting(false)
  }

  return (
    <Page
      code="S20"
      title={`Plan and Go, ${plan.product}`}
      crumbs={crumbs}
      actions={{
        primary: ceo || locked ? { label: locked ? 'Go recorded' : `Go with ${name === OWN ? 'these settings' : name}`, onClick: () => setTwoFactor(true), disabled: !!goBlock, reason: goBlock }
          : { label: !sent ? 'Send to the CEO' : resend ? 'Send again' : 'Sent to the CEO', onClick: () => setSending(true), disabled: !!goBlock || !editable || (!!sent && !resend),
              reason: goBlock || (sent && !resend ? 'The CEO has it. Wait for the answer.' : undefined) },
        secondary: [
          { label: exporting ? 'Preparing…' : 'Download report', onClick: downloadReport, disabled: exporting || !!draft || !!arriving, reason: draft ? 'Save the tasks first.' : undefined },
          { label: 'Estimate again', onClick: estimate, disabled: !editable, reason: locked ? 'Locked by the Go. The CEO can record a Pivot.' : undefined },
          ...(ceo ? [{ label: 'Pivot', onClick: () => setAsking('Pivot'), disabled: saving }] : sent ? [{ label: 'Take back', onClick: recall, disabled: saving }] : []),
        ],
        ...(ceo ? { escalate: { label: 'No-go', onClick: () => setAsking('No-go'), disabled: saving } } : {}),
      }}
      keyFigures={arriving ? undefined : [
        { label: 'Likely cost', value: usd(f.p50), tone: 'blue' },
        { label: 'Safe cost', value: usd(f.p80), tone: target && f.p80 > target ? 'amber' : 'green', trend: '8 in 10 builds cost less' },
        { label: 'Working days', value: `${n0(f.days50)} to ${n0(f.days80)}`, tone: 'grey' },
        { label: 'People hours', value: n0(f.hours), tone: 'grey' },
        ...(target ? [{ label: 'Chance within budget', value: `${Math.round(f.chance(target) * 100)}%`, tone: f.chance(target) >= 0.8 ? 'green' as const : 'amber' as const }] : []),
      ]}
    >
      {alert}
      {progress || (
        <div className="stack">
          {decision && (
            <section className={`card plan-decision ${decision.decision === 'Go' ? 'go' : ''}`}>
              <p><Badge tone={TONE[decision.decision]}>{decision.decision}</Badge> <strong>{decision.by}</strong>, {dayText(decision.at)}, on {decision.option}{decision.reason && `: ${decision.reason}`}</p>
              {decision.decision === 'Go' && <p>Baseline {usd(decision.baseline!)}, <strong>cap {usd(decision.cap!)}</strong>, up to {n0(decision.hours!)} hours and {n0(decision.days!)} working days. <Link to="/build">Building is open</Link>. The plan is locked; the CEO can record a Pivot to change it.</p>}
            </section>
          )}
          {plan.outdated && <div className="desktop-offer"><span><strong>A project document changed after this estimate.</strong> {locked ? 'The CEO can record a Pivot to plan again.' : 'Estimate the work again to bring it up to date.'}</span></div>}

          {!locked && (
            <p className="plan-next" role="status">
              {ceo ? (sent ? <><strong>{sent.by} asks you to approve the {sent.option} plan</strong>, up to {usd(sent.cap)}. <Link to={`/inbox?plan=${plan.intake_id}`}>Answer it under Approvals</Link>, or change the settings here and decide yourself.</>
                : goBlock ? <><strong>Go is not available yet.</strong> {goBlock}</> : <><strong>You decide.</strong> Choose a plan, then press Go, No-go or Pivot at the top.</>)
                : sent ? <><strong>The CEO has your {sent.option} plan</strong>, up to {usd(sent.cap)}, since {dayText(sent.at)}. {resend ? 'You changed the settings after that. Press Send again if the CEO should see the new ones.' : 'The answer shows here. If you change the tasks, send it again.'}</>
                : goBlock ? <><strong>You cannot send it yet.</strong> {goBlock}</>
                : <><strong>{name === OWN ? 'Your own settings are' : `The ${name} plan is`} chosen.</strong> Next, press Send to the CEO at the top.</>}
            </p>
          )}

          <div className="plan-cards" role="group" aria-label="Plans">
            {plans.map((p) => (
              <button key={p.name} type="button" className={`plan-card ${name === p.name ? 'on' : ''}`} aria-pressed={name === p.name} disabled={!editable} onClick={() => change(p.params)}>
                <span className="row between"><strong className="plan-name">{p.name}</strong>{p.name === RECOMMENDED && <Badge tone="green">Recommended</Badge>}</span>
                <span className="plan-cost">{usd(p.f.p50)}</span>
                <span className="muted small">Safe cost {usd(p.f.p80)}</span>
                <span><strong>{n0(p.f.days50)}</strong> working days · <strong>{p.f.tasks}</strong> tasks</span>
                <span className="muted small">{p.note}</span>
              </button>
            ))}
          </div>
          <p className="small muted">Why {RECOMMENDED}: {reasons.join('; ')}. <strong>Likely cost</strong> is the middle of {n0(f.runs)} simulated builds. <strong>Safe cost</strong> is what 8 in 10 of them stay under, and it becomes the spending cap.</p>

          <div className="plan-grid">
            <Panel id="s20-params" title="Try your own settings" sub={name}>
              {PARAMS.map((d) => (
                <div key={d.key} className="v3-param">
                  <div className="v3-param-head"><label htmlFor={`p-${d.key}`}>{d.label}</label><output htmlFor={`p-${d.key}`}>{d.fmt(params[d.key])}</output></div>
                  <input id={`p-${d.key}`} type="range" min={d.min} max={d.max} step={d.step} value={params[d.key]} disabled={!editable} aria-valuetext={d.fmt(params[d.key])} onChange={(e) => change({ [d.key]: Number(e.target.value) })} />
                  <div className="hint">{d.key === 'hourlyRate' ? <>Upwork's median for full-stack developers is <a href={UPWORK.url} target="_blank" rel="noreferrer">USD {UPWORK.median}</a>, usually {UPWORK.low} to {UPWORK.high}</> : d.hint}</div>
                </div>
              ))}
              <Field label="Other costs, USD" htmlFor="s20-other"><input id="s20-other" className="input" inputMode="numeric" disabled={!editable} value={params.otherCosts || ''} placeholder="0" onChange={(e) => change({ otherCosts: Math.min(Number(e.target.value.replace(/[^\d.]/g, '')) || 0, 1e7) })} /></Field>
              <Field label="Budget, USD (optional)" htmlFor="s20-target"><input id="s20-target" className="input" inputMode="numeric" disabled={!editable} value={targetText} placeholder="No limit" onChange={(e) => { touched.current = true; setWays(null); setTargetText(e.target.value) }} /></Field>
              <div className="btn-row mt">
                <button className="btn btn-secondary btn-sm" disabled={!target || !editable} title={target ? undefined : 'Enter a budget first.'} onClick={() => setWays({ target: target!, ...waysToMeet(tasks, params, target!) })}>Find ways to meet it</button>
                <button className="btn btn-secondary btn-sm" disabled={!editable || name !== OWN || scenarios.length >= 20} title={name === OWN ? undefined : `This is already the ${name} plan.`} onClick={() => setNaming('')}>Save these settings</button>
              </div>
              {scenarios.length > 0 && (
                <ul className="list-plain mt small" aria-label="Saved settings">
                  {scenarios.map((s) => <li key={s.name} className="list-row"><button className="link-btn" disabled={!editable} onClick={() => change(s.params)}>{s.name}</button>
                    <button className="link-btn" disabled={!editable} aria-label={`Remove ${s.name}`} onClick={() => { touched.current = true; setScenarios(scenarios.filter((x) => x.name !== s.name)) }}>×</button></li>)}
                </ul>
              )}
            </Panel>

            <div className="stack">
              {ways && (
                <Panel title={ways.ways.length ? `Ways to stay within ${usd(ways.target)}` : f.p80 <= ways.target ? 'You are already within the budget' : `No way to stay within ${usd(ways.target)}`} sub="Calculated, not decided by AI">
                  {ways.ways.length ? ways.ways.map((w, i) => (
                    <div key={i} className="plan-way">
                      <div><strong>Safe cost {usd(w.forecast.p80)}</strong>, {n0(w.forecast.days50)} working days
                        <ul className="small">{w.changes.map((c) => <li key={c.label}>{c.label}: {c.from} → {c.to}</li>)}</ul></div>
                      <button className="btn btn-secondary btn-sm" disabled={!editable} onClick={() => { change(w.params); toast('Settings applied. Nothing is decided until the CEO gives a Go.', 'blue') }}>Use this</button>
                    </div>
                  )) : f.p80 <= ways.target ? <p>The safe cost is {usd(f.p80)}.</p> : <p>The lowest safe cost with these settings nearby is about {usd(ways.closest)}. Raise the budget, or mark more tasks as Could below.</p>}
                </Panel>
              )}
              <Panel id="s20-spend" title="Money spent over time" sub="From the best to the safe case, with the likely case as the line"><SpendChart f={f} target={target} /></Panel>
              <div className="grid g-2">
                <Panel id="s20-parts" title="Where the money goes" sub="Average">
                  <ul className="list-plain">
                    {parts.map(([k, v]) => <li key={k} className="list-row"><span>{k}</span><strong>{usd(v)}</strong></li>)}
                  </ul>
                </Panel>
                <Panel id="s20-trade" title="Cost against time" sub="Likely cost">
                  <TradeChart points={points} />
                </Panel>
              </div>
              <div className="grid g-2">
                <Panel id="s20-drivers" title="What changes the cost most" sub="Moving one slider from end to end">
                  <div role="list">
                    {movers.map((m) => (
                      <div key={m.label} className="v3-tornado-row" role="listitem" aria-label={`${m.label}: up to ${usd(-m.lo)} less or ${usd(m.hi)} more`}>
                        <span>{m.label}</span>
                        <span className="v3-tornado-bar"><span className="lo" style={{ width: `${(-m.lo / span) * 50}%` }} /><span className="hi" style={{ width: `${(m.hi / span) * 50}%` }} /><span className="mid" /></span>
                      </div>
                    ))}
                  </div>
                  <p className="muted small" style={{ textAlign: 'center' }}>cheaper | dearer</p>
                </Panel>
                <Panel id="s20-spread" title={`${n0(f.runs)} simulated builds`} sub={target ? 'Green is within the budget' : 'Green is within the safe cost'}><Histogram f={f} target={target} /></Panel>
              </div>
            </div>
          </div>

          <TaskList tasks={tasks} scope={params.scope} editable={editable} saving={saving} dirty={!!draft} onChange={setDraft} onSave={storeTasks} onUndo={() => setDraft(null)} />
          {plan.uncovered.length > 0 && !draft && <p className="disabled-reason">No task covers {plan.uncovered.join(', ')}. Add a task or estimate again.</p>}

          <Panel id="s20-basis" title="What this is based on" sub={`Estimated by ${plan.model} from the ${plan.sources.join(', ')}, ${dayText(plan.updated_at)}`}>
            <div className="stack">
              <p>{plan.summary}</p>
              <p className="disabled-reason">There are no finished GACT builds to compare with yet, so the hours are the AI's estimate and the rates below are assumptions. Check them before a Go.</p>
              <div className="grid g-2">
                <div><h3>Assumed about the work</h3><ul>{plan.assumptions.map((a, i) => <li key={i}>{a}</li>)}</ul></div>
                <div><h3>Assumed in the calculation</h3><ul>
                  {assumptions().map((a) => <li key={a}>{a}</li>)}
                </ul></div>
              </div>
              <h3>Risks</h3>
              <DataTable rowKey={(r) => r.risk} rows={plan.risks} columns={[{ key: 'r', header: 'Risk', primary: true, render: (r) => r.risk }, { key: 'e', header: 'Effect', render: (r) => r.effect }, { key: 'm', header: 'What to do', render: (r) => r.mitigation }]} />
              {plan.paid_services.length > 0 && <><h3>Services that may cost money</h3><p className="small muted">Prices are not included. Confirm them with the supplier and add them under Other costs.</p><ul>{plan.paid_services.map((s) => <li key={s.name}><strong>{s.name}:</strong> {s.why}</li>)}</ul></>}
              {plan.decisions.length > 1 && <><h3>Decisions so far</h3><ul>{[...plan.decisions].reverse().map((d, i) => <li key={i}><Badge tone={TONE[d.decision]}>{d.decision}</Badge> {d.by}, {dayText(d.at)}, on {d.option}{d.reason && `: ${d.reason}`}</li>)}</ul></>}
            </div>
          </Panel>
        </div>
      )}

      <SecondFactorModal open={twoFactor} action={`Go on ${plan.product} with ${name === OWN ? 'your own settings' : `the ${name} plan`}: likely ${usd(f.p50)}, spending cap ${usd(f.p80)}, about ${n0(f.days50)} working days`} onClose={() => setTwoFactor(false)} onVerified={() => { setTwoFactor(false); void record('Go', '') }} />
      <Modal open={asking !== null} title={asking === 'Pivot' ? 'Pivot: change the plan first' : 'No-go: do not build this'} onClose={() => setAsking(null)}>
        <form className="stack" onSubmit={(e) => { e.preventDefault(); if (!reason.trim() || !asking) return; setAsking(null); void record(asking, reason.trim()) }}>
          <Field label="Reason" htmlFor="s20-reason"><textarea id="s20-reason" className="input" rows={4} maxLength={2000} value={reason} onChange={(e) => setReason(e.target.value)} required /></Field>
          <div className="btn-row"><button type="submit" className="btn btn-primary" disabled={!reason.trim()}>Record {asking}</button><button type="button" className="btn btn-secondary" onClick={() => setAsking(null)}>Cancel</button></div>
        </form>
      </Modal>
      <Modal open={sending} title="Send to the CEO" onClose={() => setSending(false)}>
        <form className="stack" onSubmit={(e) => { e.preventDefault(); void ask() }}>
          <p>You ask the CEO to approve {name === OWN ? 'your own settings' : `the ${name} plan`}: likely <strong>{usd(f.p50)}</strong>, not more than <strong>{usd(f.p80)}</strong>, about {n0(f.days50)} working days.</p>
          <Field label="Message (optional)" htmlFor="s20-note"><textarea id="s20-note" className="input" rows={3} maxLength={2000} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Why this plan is the right one" /></Field>
          <div className="btn-row"><button type="submit" className="btn btn-primary">Send</button><button type="button" className="btn btn-secondary" onClick={() => setSending(false)}>Cancel</button></div>
        </form>
      </Modal>
      <Modal open={naming !== null} title="Save these settings" onClose={() => setNaming(null)}>
        <form className="stack" onSubmit={(e) => { e.preventDefault(); const n = naming?.trim(); if (!n) return; touched.current = true; setScenarios([...scenarios.filter((s) => s.name !== n), { name: n, params, source: 'yours' }]); setNaming(null); toast(`${n} saved.`) }}>
          <Field label="Name" htmlFor="s20-name"><input id="s20-name" className="input" maxLength={80} value={naming ?? ''} onChange={(e) => setNaming(e.target.value)} /></Field>
          <div className="btn-row"><button type="submit" className="btn btn-primary" disabled={!naming?.trim() || [OWN, ...PLANS.map((p) => p.name)].includes(naming.trim())}>Save</button><button type="button" className="btn btn-secondary" onClick={() => setNaming(null)}>Cancel</button></div>
        </form>
      </Modal>
    </Page>
  )
}

/** The estimated tasks, for a person to correct. The forecast follows the changes at once; Save keeps them. */
function TaskList({ tasks, scope, editable, saving, dirty, onChange, onSave, onUndo }: {
  tasks: Task[]; scope: number; editable: boolean; saving: boolean; dirty: boolean; onChange: (t: Task[]) => void; onSave: () => void; onUndo: () => void
}) {
  const included = new Set(inScope(tasks, scope).map((t) => t.id))
  const edit = (id: string, patch: Partial<Task>) => onChange(tasks.map((t) => (t.id === id ? { ...t, ...patch } : t)))
  const hours = (id: string, key: 'low' | 'likely' | 'high', text: string) => edit(id, { [key]: Math.min(Math.max(Number(text) || 0.5, 0.5), 400) })
  const wrong = tasks.some((t) => !t.title.trim() || t.low > t.likely || t.likely > t.high)
  return (
    <Panel id="s20-tasks" title={`The work: ${tasks.length} tasks`} sub={`Hours are for one skilled developer without AI help. Greyed tasks are left out of "${SCOPES[scope]}".`}>
      <div className="table-wrap">
        <table className="data-table plan-tasks">
          <thead><tr><th scope="col">Task</th><th scope="col">Priority</th><th scope="col">Best h</th><th scope="col">Likely h</th><th scope="col">Worst h</th><th scope="col">AI can do it</th><th scope="col">For</th><th scope="col"><span className="sr-only">Remove</span></th></tr></thead>
          <tbody>
            {tasks.map((t) => (
              <tr key={t.id} className={included.has(t.id) ? '' : 'left-out'}>
                <td data-label="Task" className="primary"><input className="input" aria-label={`${t.id} title`} value={t.title} maxLength={160} disabled={!editable} onChange={(e) => edit(t.id, { title: e.target.value })} /><span className="muted small">{t.id} · {t.area}{t.detail && ` · ${t.detail}`}</span></td>
                <td data-label="Priority"><select className="input" aria-label={`${t.id} priority`} value={t.priority} disabled={!editable} onChange={(e) => edit(t.id, { priority: e.target.value as Task['priority'] })}>{Object.entries(PRIORITY).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></td>
                {(['low', 'likely', 'high'] as const).map((k) => <td key={k} data-label={k === 'low' ? 'Best h' : k === 'likely' ? 'Likely h' : 'Worst h'}><input className="input num" type="number" min={0.5} max={400} step={0.5} aria-label={`${t.id} ${k} hours`} value={t[k]} disabled={!editable} onChange={(e) => hours(t.id, k, e.target.value)} /></td>)}
                <td data-label="AI can do it"><select className="input" aria-label={`${t.id} suits AI`} value={t.agent_fit} disabled={!editable} onChange={(e) => edit(t.id, { agent_fit: e.target.value as Task['agent_fit'] })}>{Object.entries(FIT).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></td>
                <td data-label="For" className="small plan-for">{t.requirements.length ? t.requirements.map((r) => <span key={r}>{r}</span>) : 'Everything'}</td>
                <td><button className="link-btn" disabled={!editable || tasks.length === 1} aria-label={`Remove ${t.title}`} onClick={() => onChange(tasks.filter((x) => x.id !== t.id).map((x) => ({ ...x, depends_on: x.depends_on.filter((d) => d !== t.id) })))}>Remove</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="btn-row mt">
        <button className="btn btn-secondary btn-sm" disabled={!editable || tasks.length >= 80} onClick={() => onChange([...tasks, { id: `N${Date.now()}`, title: 'New task', detail: '', area: 'Added by hand', priority: 'M', low: 2, likely: 4, high: 8, agent_fit: 'medium', requirements: [], depends_on: [] }])}>+ Add task</button>
        {dirty && <><button className="btn btn-primary btn-sm" onClick={onSave} disabled={saving || wrong} title={wrong ? 'Give every task a name, and hours from best to worst.' : undefined}>{saving ? 'Saving…' : 'Save tasks'}</button><button className="btn btn-ghost btn-sm" onClick={onUndo} disabled={saving}>Undo changes</button><span className="small muted">{wrong ? 'Hours must go from best to worst.' : 'The figures above already use these changes.'}</span></>}
      </div>
    </Panel>
  )
}
