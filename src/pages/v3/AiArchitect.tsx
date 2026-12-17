import { useEffect, useMemo, useRef, useState } from 'react'
import { AiPanel, Badge, DataTable, Field, Modal, Page, Panel, Sparkle, askAi, type KeyFigure } from '../../components/ui'
import { NFR_TOTAL, QUALITY_AXES, SCENARIO_TOTAL, aiSteps, optionSeed, usePersisted, whatIfs, whyA, type ArchMode, type ArchOption } from '../../data/arch1'
import { useStore } from '../../state/store'
import '../../styles/arch1.css'

type OptId = ArchOption['id']

/** Value used to rank options: NFRs and scenarios met, less monthly cost. Blocked options never rank. */
const value = (o: ArchOption) => o.nfrsMet + o.scenariosMet - o.extraUsd / 10

/** Quality attribute radar as inline SVG. */
function Radar({ options, hidden, onToggle }: { options: ArchOption[]; hidden: Set<OptId>; onToggle: (id: OptId) => void }) {
  const cx = 230, cy = 175, R = 120
  const n = QUALITY_AXES.length
  const pt = (i: number, v: number) => {
    const a = (-90 + (360 / n) * i) * (Math.PI / 180)
    return [cx + Math.cos(a) * R * (v / 10), cy + Math.sin(a) * R * (v / 10)] as const
  }
  const ring = (v: number) => QUALITY_AXES.map((_, i) => pt(i, v).join(',')).join(' ')
  const summary = options.map((o) => `${o.id} ${o.name}: ${QUALITY_AXES.map((ax, i) => `${ax} ${o.scores[i]}`).join(', ')}`).join('. ')
  return (
    <div>
      <svg className="a1-radar" viewBox="0 0 460 350" role="img" aria-label={`Options against quality attributes. ${summary}`}>
        {[2, 4, 6, 8, 10].map((v) => <polygon key={v} points={ring(v)} fill="none" stroke="var(--border)" strokeWidth={1} />)}
        {QUALITY_AXES.map((ax, i) => {
          const [x, y] = pt(i, 10)
          const [lx, ly] = pt(i, 11.6)
          return (
            <g key={ax}>
              <line x1={cx} y1={cy} x2={x} y2={y} stroke="var(--border)" />
              <text x={lx} y={ly} textAnchor={Math.abs(lx - cx) < 5 ? 'middle' : lx > cx ? 'start' : 'end'} dominantBaseline="middle" fontWeight={600}>{ax}</text>
            </g>
          )
        })}
        {options.filter((o) => !hidden.has(o.id)).map((o) => (
          <polygon key={o.id} points={o.scores.map((v, i) => pt(i, v).join(',')).join(' ')} fill={o.color} fillOpacity={0.1} stroke={o.color} strokeWidth={2.2} strokeDasharray={o.dash} style={{ transition: 'all 0.4s' }}>
            <title>{`${o.id} ${o.name}`}</title>
          </polygon>
        ))}
      </svg>
      <div className="a1-legend" role="group" aria-label="Show or hide options">
        {options.map((o) => (
          <button key={o.id} type="button" className="link-btn" aria-pressed={!hidden.has(o.id)} onClick={() => onToggle(o.id)} style={{ opacity: hidden.has(o.id) ? 0.45 : 1, color: 'var(--text)', fontWeight: 500 }}>
            <span><i style={{ background: o.color }} /> {o.id} {o.name}</span>
          </button>
        ))}
      </div>
    </div>
  )
}

/** S11 AI architect: what the AI did, options on a radar, scores, recommendation with reasons; Adopt needs a person (FR-ARC-09, 10). */
export default function AiArchitect() {
  const { log, toast, can, user, addDecision, addTask } = useStore()
  const [mode] = usePersisted<ArchMode>('mode', 'Hybrid')
  const [adopted, setAdopted] = usePersisted<string | null>('adopted', null)
  const [options, setOptions] = useState<ArchOption[]>(optionSeed)
  const [hidden, setHidden] = useState<Set<OptId>>(new Set())
  const [selected, setSelected] = useState<OptId | null>(null)
  const [question, setQuestion] = useState('What if GCOM Ping moves to its own small server?')
  const [answer, setAnswer] = useState<{ q: string; a: string } | null>(null)
  const [stepsDone, setStepsDone] = useState(aiSteps.length)
  const [runTime, setRunTime] = useState(4)
  const [confirmAdopt, setConfirmAdopt] = useState(false)
  const [adrRaised, setAdrRaised] = useState(false)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearInterval(timer.current), [])

  const ranked = useMemo(() => options.filter((o) => !o.breaksStackLock).sort((a, b) => value(b) - value(a)), [options])
  const recommended = ranked[0]
  const margin = ranked.length > 1 ? value(ranked[0]) - value(ranked[1]) : 5
  const confidence = Math.max(60, Math.min(96, Math.round(80 + margin * 4)))
  const choice = options.find((o) => o.id === (selected ?? recommended.id)) ?? recommended
  const blocked = options.filter((o) => o.breaksStackLock)
  const running = stepsDone < aiSteps.length

  const regenerate = () => {
    window.clearInterval(timer.current)
    setStepsDone(0)
    setOptions(optionSeed)
    setAnswer(null)
    setSelected(null)
    timer.current = window.setInterval(() => {
      setStepsDone((d) => {
        if (d + 1 >= aiSteps.length) { window.clearInterval(timer.current) }
        return d + 1
      })
    }, 350)
    setRunTime(3 + Math.round(Math.random() * 2))
    log('Regenerated architecture options', `${optionSeed.length} options from ${SCENARIO_TOTAL} scenarios and ${NFR_TOTAL} NFRs`)
  }

  const ask = () => {
    const q = question.trim()
    if (!q) return
    const hit = whatIfs.find((w) => w.match.test(q))
    if (!hit) {
      setAnswer({ q, a: 'This question does not change any driver, so the scores stay as they are. Ask about users, recovery time, hosting or a component moving.' })
      askAi(`AI architect what-if: ${q}`)
      return
    }
    setOptions(optionSeed.map((o) => ({ ...o, ...(hit.delta[o.id] ?? {}) })))
    setAnswer({ q, a: hit.answer })
    log('Asked AI architect a what-if', q)
  }

  let adoptBlock = ''
  if (!can('edit')) adoptBlock = `A ${user.role.toLowerCase()} cannot adopt an option.`
  else if (running) adoptBlock = 'Wait for the AI architect to finish.'
  else if (choice.breaksStackLock) adoptBlock = `${choice.id} is blocked: ${choice.breaksStackLock}.`
  else if (adopted === choice.id) adoptBlock = `Option ${choice.id} is already adopted.`

  const keyFigures: KeyFigure[] = [
    { label: 'Options', value: options.length, tone: 'blue', trend: `${blocked.length} blocked by the stack lock` },
    { label: 'Recommended', value: recommended.id, tone: 'violet', trend: recommended.name },
    {
      label: 'Confidence', value: `${confidence}%`, tone: confidence < 75 ? 'amber' : 'green',
      why: confidence < 75 ? {
        reasons: [`Only ${margin.toFixed(1)} points separate ${ranked[0].id} and ${ranked[1]?.id}`],
        facts: ranked.map((o) => ({ fact: `${o.id}: ${o.nfrsMet} NFRs, ${o.scenariosMet} scenarios, USD ${o.extraUsd} extra`, source: 'Scores' })),
        rationale: 'Confidence falls when the top two options score close together.',
        validation: 'Run a simulation on S15 for both options before adopting.',
      } : undefined,
    },
    { label: 'Run time', value: `${runTime} min`, tone: 'green', trend: 'Limit 5 minutes' },
    { label: 'Adopted', value: adopted ?? 'None yet', tone: adopted ? 'green' : 'grey', trend: adopted ? 'Views, decisions and threat model drafted' : 'A person adopts' },
  ]

  return (
    <Page
      code="S11"
      crumbs={[{ label: 'Architecture', to: '/architecture' }, { label: 'AI architect' }, { label: 'GACT 2.0' }]}
      title="AI architect"
      actions={{
        primary: { label: adopted === choice.id ? `Option ${choice.id} adopted` : `Adopt option ${choice.id}`, onClick: () => setConfirmAdopt(true), disabled: !!adoptBlock, reason: adoptBlock },
        secondary: [
          { label: running ? 'Generating...' : 'Regenerate', onClick: regenerate, disabled: running, reason: 'Already running.' },
          { label: 'Explain reasoning', onClick: () => askAi(`Explain why the AI architect recommends option ${recommended.id}, ${recommended.name}, over the others`) },
        ],
      }}
      keyFigures={keyFigures}
      tips={[
        `${recommended.id} misses only the 15 minute recovery scenario, which the intake did not ask for. If GCOM Ping needs it, B is the answer at USD 40 a month.`,
        'Ask a what-if before adopting: each answer re-scores every option against the same NFRs and scenarios.',
        mode === 'Manual' ? 'You are in Manual mode: options are for comparison only and never change your canvas.' : 'Adopting drafts the views, 4 decision records and 18 threats; you can still edit all of them.',
      ]}
      headerExtra={adopted ? <Badge tone="green">Option {adopted} adopted</Badge> : <Badge tone="violet">{mode} mode</Badge>}
    >
      <div className="a1-g-2" style={{ gridTemplateColumns: 'minmax(0, 0.9fr) minmax(0, 1.3fr)' }}>
        <div className="stack">
          <section className="a1-ai-card" aria-label="What the AI architect did" aria-live="polite">
            <h2><Sparkle /> What the AI architect did</h2>
            <ul className="a1-ai-list">
              {aiSteps.map((s, i) => (
                <li key={s}><span className={`a1-ai-dot ${i < stepsDone ? '' : 'wait'}`} aria-hidden="true">{i < stepsDone ? '✓' : ''}</span><span className={i < stepsDone ? '' : 'muted'}>{s}</span></li>
              ))}
            </ul>
            <p className="muted small a1-mt">Every claim links to its source; nothing is adopted until a person chooses.</p>
          </section>

          <Panel title="Ask the architect" id="ai-ask">
            <Field label="What-if question" htmlFor="ai-q">
              <textarea id="ai-q" className="input" rows={3} value={question} onChange={(e) => setQuestion(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) ask() }} />
            </Field>
            <div className="row between" style={{ marginTop: 8 }}>
              <span className="muted small">Answers re-score the options</span>
              <div className="row">
                {answer && <button className="btn btn-ghost btn-sm" onClick={() => { setOptions(optionSeed); setAnswer(null) }}>Reset scores</button>}
                <button className="btn btn-ai btn-sm" onClick={ask} disabled={!question.trim() || running}>Ask</button>
              </div>
            </div>
            {answer && (
              <div className="a1-mt">
                <AiPanel title="Architect's answer">
                  <p className="small muted">{answer.q}</p>
                  <p style={{ marginTop: 6 }}>{answer.a}</p>
                  <p className="small" style={{ marginTop: 6 }}>Recommendation now: <strong>{recommended.id} {recommended.name}</strong>.</p>
                </AiPanel>
              </div>
            )}
          </Panel>
        </div>

        <div className="stack">
          <Panel title="Options against quality attributes" id="ai-radar">
            <Radar options={options} hidden={hidden} onToggle={(id) => { const h = new Set(hidden); if (h.has(id)) h.delete(id); else h.add(id); setHidden(h) }} />
          </Panel>

          <Panel title="Scores" id="ai-scores" sub={`against ${NFR_TOTAL} NFRs and ${SCENARIO_TOTAL} scenarios`}>
            <DataTable<ArchOption>
              caption="Option scores"
              rows={options}
              rowKey={(o) => o.id}
              selectedKey={choice.id}
              onRowClick={(o) => {
                if (o.breaksStackLock) { toast(`${o.id} cannot be chosen: ${o.breaksStackLock}.`, 'red'); return }
                setSelected(o.id)
              }}
              columns={[
                { key: 'o', header: 'Option', primary: true, render: (o) => <span className={o.breaksStackLock ? 'a1-blocked' : ''}>{o.id} {o.name}</span> },
                { key: 'n', header: 'NFRs met', render: (o) => `${o.nfrsMet} of ${NFR_TOTAL}` },
                { key: 's', header: 'Scenarios', render: (o) => `${o.scenariosMet} of ${SCENARIO_TOTAL}` },
                { key: 'u', header: 'USD a month', render: (o) => (o.extraUsd ? `${o.extraUsd} extra` : '0 extra') },
                { key: 'r', header: 'Risk, complexity', render: (o) => `${o.risk}, ${o.complexity}` },
                {
                  key: 'st', header: 'State', render: (o) => o.breaksStackLock
                    ? <Badge tone="red">Blocked, DX1</Badge>
                    : adopted === o.id ? <Badge tone="green">Adopted</Badge>
                      : o.id === recommended.id ? <Badge tone="violet">Recommended</Badge>
                        : <Badge tone="grey">{choice.id === o.id ? 'Chosen' : 'Option'}</Badge>,
                },
              ]}
            />
            <p className="muted small a1-mt">Select a row to choose an option. Blocked options cannot be chosen.</p>
          </Panel>
        </div>
      </div>

      <div className="a1-g-2 a1-mt">
        <Panel title={`Why ${recommended.id}`} id="ai-why">
          <p className="small muted" style={{ marginBottom: 8 }}>{recommended.summary}</p>
          <ul className="list-plain">
            {(recommended.id === 'A' && !answer ? whyA : [
              { reason: `Meets ${recommended.nfrsMet} of ${NFR_TOTAL} NFRs`, detail: `${recommended.scenariosMet} of ${SCENARIO_TOTAL} scenarios`, badge: 'Fit', tone: 'green' as const },
              { reason: `USD ${recommended.extraUsd} a month extra`, detail: 'Contabo price list of 1 Dec', badge: recommended.extraUsd > 30 ? 'Cost' : 'Fit', tone: recommended.extraUsd > 30 ? 'amber' as const : 'green' as const },
              { reason: `Risk ${recommended.risk.toLowerCase()}`, detail: `Complexity ${recommended.complexity.toLowerCase()}`, badge: 'Fit', tone: 'green' as const },
              { reason: 'C is blocked', detail: 'Microservices break DX1', badge: 'Blocked', tone: 'red' as const },
            ]).map((w) => (
              <li key={w.reason} className="a1-row">
                <div className="a1-grow"><div className="a1-title">{w.reason}</div><div className="a1-sub">{w.detail}</div></div>
                <Badge tone={w.tone}>{w.badge}</Badge>
              </li>
            ))}
          </ul>
        </Panel>
        <Panel title="Blocked by the stack lock" id="ai-blocked">
          {blocked.map((o) => (
            <div key={o.id} className="stack" style={{ gap: 8 }}>
              <div className="a1-row"><div className="a1-grow"><div className="a1-title">{o.id} {o.name}</div><div className="a1-sub">{o.breaksStackLock}</div></div><Badge tone="red">Blocked</Badge></div>
              <p className="small muted">A choice outside the DX1 stack lock needs a decision record marked for the CEO. No packet may use it until it is decided.</p>
              <button className="btn btn-secondary btn-sm" style={{ alignSelf: 'flex-start' }} disabled={adrRaised || !can('edit')} onClick={() => {
                setAdrRaised(true)
                addTask({ title: `ADR-011 for CEO: ${o.name} outside DX1`, assignee: 'BG', due: '19 Dec', column: 'To do', tag: 'CEO decision', tagTone: 'amber' })
                log('Raised ADR for CEO decision', `ADR-011: option ${o.id} ${o.name} breaks DX1 stack lock`)
                toast('ADR-011 raised for the CEO. Option C stays blocked until decided.', 'blue')
              }}>{adrRaised ? 'ADR-011 waiting for the CEO' : 'Raise ADR for the CEO'}</button>
            </div>
          ))}
        </Panel>
      </div>

      <Modal open={confirmAdopt} title={`Adopt option ${choice.id}, ${choice.name}?`} onClose={() => setConfirmAdopt(false)}>
        <div className="stack">
          <p>{choice.summary}</p>
          <p>Adopting drafts its views, 4 decision records and 18 threats for the threat model. You and the reviewers can change all of them before G2.</p>
          {choice.id !== recommended.id && <p className="disabled-reason">You are choosing {choice.id} over the AI recommendation ({recommended.id}). Your reason is recorded.</p>}
          <div className="btn-row">
            <button className="btn btn-primary" onClick={() => {
              setAdopted(choice.id)
              setConfirmAdopt(false)
              log('Adopted architecture option', `${choice.id} ${choice.name}; drafted views, 4 decisions, 18 threats`)
              addDecision({ decision: `Adopt architecture option ${choice.id}, ${choice.name}`, options: options.map((o) => `${o.id}${o.breaksStackLock ? ' (blocked)' : ''}`).join(', '), review: 'G2' })
              toast(`Option ${choice.id} adopted by ${user.name}. Views, decision records and threat model drafted.`)
            }}>Adopt option {choice.id}</button>
            <button className="btn btn-secondary" onClick={() => setConfirmAdopt(false)}>Cancel</button>
          </div>
        </div>
      </Modal>
    </Page>
  )
}
