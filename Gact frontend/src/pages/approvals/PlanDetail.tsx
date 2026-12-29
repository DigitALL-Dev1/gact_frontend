import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { useNewer } from '../../api/cache'
import { ANSWERS } from '../../api/approvals'
import { decide, getPlan, type Plan, type PlanDecision } from '../../api/expressPlan'
import { chooseProject } from '../../api/project'
import { SecondFactorModal } from '../../components/Decision'
import { Badge, Panel } from '../../components/ui'
import { SCOPES, inScope } from '../../data/planModel'
import { useStore } from '../../state/store'
import { n0, usd } from '../v3/PlanCharts'
import { ReasonModal, dayText, errorText, type DetailProps } from './parts'

const ANSWER = { Go: ANSWERS.approved, Pivot: ANSWERS.changes, 'No-go': ANSWERS.rejected }

/** A build plan: what the CEO is asked to approve, or the answer that was given. */
export function PlanDetail({ intakeId, owner, ceo, onReady, onChanged }: DetailProps) {
  const { log, toast, addDecision } = useStore()
  const [plan, setPlan] = useState<Plan | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [asking, setAsking] = useState<'Go' | 'Pivot' | 'No-go' | null>(null)

  const newer = useNewer(saving || !!asking)
  useEffect(() => {
    let cancelled = false
    getPlan(intakeId).then((p) => { if (!cancelled) setPlan(p) }, (e) => { if (!cancelled) setError(errorText(e)) })
    return () => { cancelled = true }
  }, [intakeId, newer])
  useEffect(() => { if (plan) onReady() }, [plan]) // eslint-disable-line react-hooks/exhaustive-deps

  async function answer(kind: PlanDecision['decision'], why = '') {
    const sent = plan?.request
    setAsking(null)
    if (!plan || !sent) return
    setSaving(true); setError(null)
    try {
      setPlan(await decide(plan.intake_id, { decision: kind, option: sent.option, reason: why, revision: plan.revision,
        ...(kind === 'Go' ? { baseline: sent.baseline, cap: sent.cap, hours: sent.hours, days: sent.days, params: sent.params } : {}) }))
      log(`${ANSWER[kind].text}: plan`, `${plan.product}, ${sent.option}${kind === 'Go' ? `, cap ${usd(sent.cap)}` : `: ${why}`}`)
      addDecision({ decision: kind === 'Go' ? `Build ${plan.product} on the ${sent.option} plan, cap ${usd(sent.cap)}` : `${kind} on ${plan.product}: ${why}`, options: 'Go, Pivot, No-go', review: 'Build' })
      toast(kind === 'Go' ? `Approved. ${sent.by} can start building, up to ${usd(sent.cap)}.` : `${ANSWER[kind].text}. ${sent.by} can read your reason.`, kind === 'Go' ? 'green' : 'blue')
      onChanged()
    } catch (e) { setError(errorText(e)) }
    setSaving(false)
  }

  const alert = error && <p role="alert" className="studio-error">{error}</p>
  if (!plan) return alert || <p className="muted late" role="status">Loading the plan…</p>
  const sent = plan.request, last = plan.decision
  const openPlan = <Link className="btn btn-ghost" to="/invest" onClick={() => chooseProject(plan.intake_id)}>Open the full plan</Link>

  if (!sent) {
    return last && (
      <Panel id="s04-plan" title={plan.product} sub={owner && `Project of ${owner}`}>
        <div className="stack">
          {alert}
          <p><Badge tone={ANSWER[last.decision].tone}>{ANSWER[last.decision].text}</Badge> by <strong>{last.by}</strong>, {dayText(last.at)}, on the {last.option} plan.</p>
          {last.reason && <blockquote className="ap-note">{last.reason}</blockquote>}
          {last.decision === 'Go' ? <p>Spending limit <strong>{usd(last.cap!)}</strong>, up to {n0(last.days!)} working days.</p>
            : <p>{last.decision === 'Pivot' ? 'Change the plan' : 'To ask again, change the plan'} on the Plan and Go page, then send it again.</p>}
          <div className="btn-row">
            {last.decision === 'Go' && <Link className="btn btn-primary" to="/build" onClick={() => chooseProject(plan.intake_id)}>Open the Build monitor</Link>}
            {openPlan}
          </div>
        </div>
      </Panel>
    )
  }

  const inPlan = inScope(plan.tasks, sent.params.scope)
  const leftOut = plan.tasks.length - inPlan.length
  return (
    <Panel id="s04-plan" title={plan.product} sub={`Plan sent by ${sent.by}, ${dayText(sent.at)}`}>
      <div className="stack">
        {alert}
        {sent.note && <blockquote className="ap-note">{sent.note}</blockquote>}
        <dl className="ap-figures">
          <div><dt>Spending limit</dt><dd>{usd(sent.cap)}</dd></div>
          <div><dt>Likely cost</dt><dd>{usd(sent.baseline)}</dd></div>
          <div><dt>Working days, up to</dt><dd>{n0(sent.days)}</dd></div>
          <div><dt>People hours, up to</dt><dd>{n0(sent.hours)}</dd></div>
        </dl>
        <p><strong>{sent.option} plan:</strong> {SCOPES[sent.params.scope].toLowerCase()}, {sent.params.builders} {sent.params.builders === 1 ? 'builder' : 'builders'}, USD {sent.params.hourlyRate} an hour, {sent.params.contingency}% safety margin.</p>
        {plan.outdated && <p className="disabled-reason">A project document changed after this estimate, so it cannot be approved. Ask {sent.by} to estimate the work again and send it again.</p>}
        {plan.uncovered.length > 0 && <p className="disabled-reason">Not in any task: {plan.uncovered.join(', ')}.</p>}
        {!ceo && <p className="plan-next" role="status"><strong>The CEO has not answered yet.</strong> You see the answer here.</p>}
        <div className="btn-row">
          {ceo && <>
            <button className="btn btn-primary" disabled={saving || plan.outdated} onClick={() => setAsking('Go')}>Approve</button>
            <button className="btn btn-secondary" disabled={saving} onClick={() => setAsking('Pivot')}>Ask for changes</button>
            <button className="btn btn-danger" disabled={saving} onClick={() => setAsking('No-go')}>Reject</button>
          </>}
          {openPlan}
        </div>
        {last && <p className="small muted">Earlier answer: {ANSWER[last.decision].text} by {last.by}, {dayText(last.at)}{last.reason && `: ${last.reason}`}</p>}
        <div><h3>What it is</h3><p>{plan.summary}</p></div>
        <details>
          <summary>What will be built: {inPlan.length} tasks{leftOut > 0 && `, ${leftOut} left out`}</summary>
          <ul>{inPlan.map((t) => <li key={t.id}>{t.title} <span className="muted small">{t.area}</span></li>)}</ul>
        </details>
        {plan.risks.length > 0 && <details><summary>Risks: {plan.risks.length}</summary><ul>{plan.risks.map((r) => <li key={r.risk}><strong>{r.risk}</strong> {r.mitigation}</li>)}</ul></details>}
        {plan.paid_services.length > 0 && <details><summary>Services that may cost more: {plan.paid_services.length}</summary><ul>{plan.paid_services.map((s) => <li key={s.name}><strong>{s.name}:</strong> {s.why}</li>)}</ul></details>}
      </div>
      <SecondFactorModal open={asking === 'Go'} action={`Approve ${plan.product}, ${sent.option} plan, with a spending limit of ${usd(sent.cap)}`} onClose={() => setAsking(null)} onVerified={() => void answer('Go')} />
      <ReasonModal open={asking === 'Pivot'} title="Ask for changes" label="What should change?" action="Ask for changes" reader={sent.by} onClose={() => setAsking(null)} onSubmit={(why) => void answer('Pivot', why)} />
      <ReasonModal open={asking === 'No-go'} title="Reject this plan" label="Why not?" action="Reject" danger reader={sent.by} onClose={() => setAsking(null)} onSubmit={(why) => void answer('No-go', why)} />
    </Panel>
  )
}
