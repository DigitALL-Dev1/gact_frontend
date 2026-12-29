// The Plan and Go page as a Word report: the decision, the three plans, the settings in use with their forecast and
// charts, the work, and what the figures are based on. The figures are the ones on the page.
import type { Plan, PlanParams, Scenario, Task } from '../../api/expressPlan'
import { ASSUMED, PARAMS, UPWORK, inScope, type Forecast } from '../../data/planModel'
import { Histogram, SpendChart, TradeChart, n0, usd, type Point } from './PlanCharts'
import { day, newReport, svgPicture } from './wordReport'

/** The charts on white paper; on the page these styles come from design.css and the theme. */
const CHART = `
  svg { --chart-green: #22a94e; --primary: #15763a; --text: #1c2321; }
  text { font-family: Arial, Helvetica, sans-serif; font-size: 11px; fill: #56625d; }
  .axis { stroke: #e1e6e3; }
  .band { fill: #e6f4ea; }
  .p50 { fill: none; stroke: #15763a; stroke-width: 2.5; }
  .target { stroke: #b42318; stroke-width: 1.5; stroke-dasharray: 6 4; }
  .target-label { fill: #b42318; font-weight: 600; }
  .strong { fill: #1c2321; font-weight: 700; }`

export interface PlanReport {
  plan: Plan
  author: string
  /** The settings in use and their name. */
  name: string
  params: PlanParams
  target: number | null
  forecast: Forecast
  plans: { name: string; note: string; f: Forecast }[]
  recommended: string
  reasons: string[]
  points: Point[]
  movers: { label: string; lo: number; hi: number }[]
  parts: (readonly [string, number])[]
  scenarios: (Scenario & { forecast: Forecast })[]
  labels: { priority: Record<Task['priority'], string>; fit: Record<Task['agent_fit'], string> }
}

export async function planDocument(r: PlanReport): Promise<Blob> {
  const { plan, params, forecast: f, target } = r
  const [w, spend, trade, spread] = await Promise.all([
    newReport(),
    svgPicture(<SpendChart f={f} target={target} />, CHART),
    svgPicture(<TradeChart points={r.points} />, CHART),
    svgPicture(<Histogram f={f} target={target} />, CHART),
  ])
  const included = new Set(inScope(plan.tasks, params.scope).map((t) => t.id))
  const d = plan.decision
  const title = `${plan.product} Plan and Go`
  const more = (v: number) => (v > 0.5 ? `up to ${usd(v)}` : 'none')

  const children = [
    w.title(title),
    w.p(`This report shows what it would cost and how long it would take to build ${plan.product}, and what was decided. ${plan.summary}`),
    ...w.table('Document identification', ['Field', 'Value'], [1, 3], [
      ['Document', title],
      ['Source', `Saved ${plan.sources.join(', ')} for GACT intake ${plan.intake_id}`],
      ['Revision', `R${plan.revision}, ${day(plan.updated_at)}`],
      ['Status', d ? `${d.decision}, recorded by ${d.by} on ${day(d.at)}` : 'Waiting for the CEO to decide'],
      ['Settings in use', r.name],
      ...(plan.outdated ? [['Note', 'A project document changed after this estimate was made.']] : []),
      ['Author', r.author],
      ['Exported', day()],
      ['Classification', 'D2 Internal'],
      ['AI drafting', `The work was estimated by AI (${plan.model}). Costs and dates are calculated from it. A person must review them.`],
    ]),

    w.h1('Decision'),
    ...(d ? [
      w.p(`${d.by} recorded ${d.decision} on ${day(d.at)}, on ${d.option}.${d.reason ? ` Reason: ${d.reason}` : ''}`),
      ...(d.decision === 'Go' ? w.table('What the Go approved', ['Item', 'Value'], [2, 2], [
        ['Cost baseline', usd(d.baseline!)], ['Spending cap', usd(d.cap!)], ['People hours, up to', n0(d.hours!)], ['Working days, up to', n0(d.days!)],
      ]) : [w.p('Building stays locked until the CEO records a Go.')]),
    ] : [w.p('The CEO has not decided yet. Building stays locked until there is a Go.')]),
    ...(plan.decisions.length > 1 ? w.table('Decisions so far', ['Decision', 'By', 'Date', 'On', 'Reason'], [1, 1.4, 1.4, 1.4, 3],
      [...plan.decisions].reverse().map((x) => [x.decision, x.by, day(x.at), x.option, x.reason || 'None given'])) : []),

    w.h1('The three plans'),
    ...w.table('Plans compared', ['Plan', 'Likely cost', 'Safe cost', 'Working days', 'Tasks', 'What it means'], [1.3, 1.2, 1.2, 1.1, 0.8, 3.4],
      r.plans.map((p) => [p.name === r.recommended ? `${p.name} (recommended)` : p.name, usd(p.f.p50), usd(p.f.p80), `${n0(p.f.days50)} to ${n0(p.f.days80)}`, `${p.f.tasks} of ${plan.tasks.length}`, p.note])),
    w.p(`Why ${r.recommended}: ${r.reasons.join('; ')}.`),
    w.p(`Likely cost is the middle of ${n0(f.runs)} simulated builds. Safe cost is what 8 in 10 of them stay under, and it becomes the spending cap after a Go.`),

    w.h1('Forecast for the settings in use'),
    ...w.table(`Forecast, ${r.name}`, ['Item', 'Value'], [2, 2], [
      ['Likely cost', usd(f.p50)], ['Safe cost', usd(f.p80)], ['Best case cost', usd(f.p20)], ['Working days', `${n0(f.days50)} to ${n0(f.days80)}`], ['People hours, average', n0(f.hours)],
      ['Budget', target ? usd(target) : 'No limit set'],
      ...(target ? [['Chance of staying within the budget', `${Math.round(f.chance(target) * 100)} per cent`]] : []),
    ]),
    ...w.table('Settings', ['Setting', 'Value'], [2, 2], [...PARAMS.map((x) => [x.label, x.fmt(params[x.key])]), ['Other costs', usd(params.otherCosts)]]),
    ...w.table('Where the money goes, on average', ['Item', 'Cost'], [2, 2], r.parts.map(([k, v]) => [k, usd(v)])),
    ...w.table('What changes the cost most', ['Setting', 'Could save', 'Could add'], [2, 1.5, 1.5], r.movers.map((m) => [m.label, more(-m.lo), more(m.hi)])),
    ...(r.scenarios.length ? w.table('Other saved settings', ['Name', 'Likely cost', 'Safe cost', 'Working days'], [2, 1.3, 1.3, 1.3], r.scenarios.map((s) => [s.name, usd(s.forecast.p50), usd(s.forecast.p80), n0(s.forecast.days50)])) : []),

    w.h1('Charts', true),
    ...await w.figure('Money spent over time, from the best to the safe case, with the likely case as the line', `Likely ${usd(f.p50)}, safe ${usd(f.p80)}.`, spend),
    ...await w.figure('Cost against time', r.points.map((x) => `${x.label}: ${usd(x.cost)} in ${n0(x.days)} days`).join('; '), trade),
    ...await w.figure(`Cost of ${n0(f.runs)} simulated builds. Green is within the ${target ? 'budget' : 'safe cost'}`, `From ${usd(Math.min(...f.costs))} to ${usd(Math.max(...f.costs))}.`, spread),

    w.h1('The work', true),
    w.p(`${included.size} of ${plan.tasks.length} tasks are included with these settings. Hours are for one skilled developer without AI help: best, likely and worst case.`),
    ...w.table('Tasks', ['Task', 'Priority', 'Hours', 'AI can do it', 'For', 'Waits for'], [4, 1, 1.3, 1, 1.4, 1],
      plan.tasks.map((t) => [`${t.id} ${t.title}${t.detail ? `. ${t.detail}` : ''}${included.has(t.id) ? '' : ' (left out)'}`, r.labels.priority[t.priority], `${t.low} / ${t.likely} / ${t.high}`, r.labels.fit[t.agent_fit], t.requirements.join(', ') || 'Everything', t.depends_on.join(', ') || 'Nothing'])),
    ...(plan.uncovered.length ? [w.p(`No task covers these requirements: ${plan.uncovered.join(', ')}.`)] : []),

    w.h1('What this is based on'),
    w.p("There are no finished GACT builds to compare with yet, so the hours are the AI's estimate and the rates are assumptions. Check them before a Go."),
    ...(plan.assumptions.length ? [w.h2('Assumed about the work'), ...plan.assumptions.map(w.bullet)] : []),
    w.h2('Assumed in the calculation'),
    ...assumptions().map(w.bullet),
    w.bullet(`Upwork lists a median of USD ${UPWORK.median} an hour for full-stack developers, usually ${UPWORK.low} to ${UPWORK.high}. This plan uses USD ${params.hourlyRate}`),

    ...(plan.risks.length ? [w.h1('Risks'), ...w.table('Risks to cost and time', ['Risk', 'Effect', 'What to do'], [2.4, 2.6, 3], plan.risks.map((x) => [x.risk, x.effect, x.mitigation]))] : []),
    ...(plan.paid_services.length ? [w.h1('Services that may cost money'), w.p('Prices are not included. Confirm them with the supplier and add them under Other costs.'),
      ...w.table('Outside services', ['Service', 'Why it is needed'], [1.5, 4], plan.paid_services.map((s) => [s.name, s.why]))] : []),
  ]
  return w.pack(children, { title, revision: plan.revision, author: r.author, description: `Cost, time and decision for ${plan.product}` })
}

/** The rates behind the forecast, in words. Shown on the page and in the report. */
export const assumptions = () => [
  `AI agents can take over ${ASSUMED.fit.high * 100}%, ${ASSUMED.fit.medium * 100}% or ${ASSUMED.fit.low * 100}% of a task, depending on how well it suits them`,
  `People spend ${ASSUMED.supervise * 60} minutes checking each hour of work an agent takes over`,
  `Agents cost about USD ${ASSUMED.agentUsd} for each hour of work they take over`,
  `${ASSUMED.focus * 100}% of a working day goes into the tasks`,
  `Servers cost about USD ${ASSUMED.hostingMonth} a month while building`,
]
