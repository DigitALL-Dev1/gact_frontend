import { useState } from 'react'
import { Link } from 'react-router-dom'
import { AiPanel, Badge, Card, DataTable, Modal, PageHeader } from '../components/ui'
import { SecondFactorModal } from '../components/Decision'
import { brdOutline, usps } from '../data/mock'
import { useStore } from '../state/store'

const STAGES = ['Draft', 'Challenger', 'Technical', 'Owner', 'CEO'] as const
const REQUIRED = ['USPs', 'Success factors', 'AI value', 'GIS value', 'Monetisation', 'Value measures']

const initialContent: Record<string, string> = {
  Summary: 'Ples SMS gives field teams offline capture, voice entry with checks and map first dashboards.',
  Problem: 'Household data is captured on paper and entered twice. Errors reach 12 per cent.',
  Objectives: 'Halve data entry time. Map every household visited.',
  Scope: 'Field capture, sync, dashboards. Payments out of scope.',
  Stakeholders: 'Field officers, province managers, NMCA.',
  Assumptions: 'Officers have Android phones. Coverage is patchy.',
  'Success factors': 'CSF 1 uptake, CSF 2 sync success, CSF 3 data quality.',
  'AI value': 'Voice capture with validation cuts entry time by half.',
  'GIS value': 'Every household on a map, visits by province.',
  Monetisation: '',
  Processes: 'Capture, check, sync, review.',
  Requirements: '42 requirements, 31 Must.',
  'Value measures': 'Entry time, error rate, households mapped.',
}

/** S05 BRD and PRD studio: BX1 outline, review stepper, challenger notes, versions. */
export default function Studio() {
  const { can, log, toast, user, addDecision } = useStore()
  const [stage, setStage] = useState(1)
  const [section, setSection] = useState('USPs')
  const [content, setContent] = useState(initialContent)
  const [compare, setCompare] = useState(false)
  const [twoFactor, setTwoFactor] = useState(false)
  const frozen = stage >= STAGES.length

  const empty = REQUIRED.filter((s) => s !== 'USPs' && !content[s]?.trim())
  const readOnly = frozen

  let blocker = ''
  if (empty.length) blocker = `Submission refused: ${empty.join(', ')} empty.`
  else if (stage === 4 && !can('approve')) blocker = `Only the CEO can approve. You are signed in as ${user.role}.`

  const actionLabel = ['Send to challenger', 'Send to technical', 'Technical approve', 'Owner accept', 'CEO approve'][stage]

  function advance() {
    if (stage === 4) { setTwoFactor(true); return }
    log(actionLabel, 'Ples SMS BRD V1.3')
    toast(`${actionLabel}: done.`)
    setStage(stage + 1)
  }

  return (
    <>
      <PageHeader crumbs={[{ label: 'Define', to: '/define' }, { label: 'Ples SMS' }, { label: 'BRD V1.3' }]} title="BRD and PRD studio">
        <Link to="/define/screens" className="btn btn-secondary btn-sm">Screen designer</Link>
      </PageHeader>

      <ol className="stepper" aria-label="Review stages">
        {STAGES.map((s, i) => (
          <li key={s} style={{ display: 'contents' }}>
            <span className={`step ${i < stage ? 'done' : ''} ${i === stage ? 'current' : ''}`} aria-current={i === stage ? 'step' : undefined}>
              <span className="step-dot">{i < stage ? '✓' : ''}</span>{s}
            </span>
            {i < STAGES.length - 1 && <span className="step-line" aria-hidden="true" />}
          </li>
        ))}
      </ol>

      {frozen && <p className="mt" style={{ marginBottom: 16 }}><Badge tone="green">Approved and frozen</Badge> <span className="muted">Edits now need a change request. <Link to="/service-desk">Raise one</Link>.</span></p>}

      <div className="grid g-wide-right studio-grid">
        <Card title="Outline, BX1">
          <nav aria-label="Outline">
            {brdOutline.map((s, i) => (
              <button key={s} className={`outline-item ${section === s ? 'on' : ''}`} onClick={() => setSection(s)} aria-current={section === s}>
                {i} {s}{REQUIRED.includes(s) && s !== 'USPs' && !content[s]?.trim() && <span className="flag" aria-label="empty">!</span>}
              </button>
            ))}
          </nav>
        </Card>

        <Card>
          {section === 'USPs' ? (
            <>
              <h2 className="card-title" style={{ marginBottom: 14 }}>6 Unique selling points</h2>
              <DataTable
                caption="Unique selling points"
                rows={usps}
                rowKey={(u) => u.usp}
                columns={[
                  { key: 'usp', header: 'USP', primary: true, render: (u) => u.usp },
                  { key: 'proof', header: 'Proof', render: (u) => u.proof },
                  { key: 'status', header: 'Status', render: (u) => <Badge tone={u.tone}>{u.status}</Badge> },
                ]}
              />
              <p className="muted mt">Each USP tested against named competitors.</p>
            </>
          ) : (
            <>
              <h2 className="card-title" style={{ marginBottom: 14 }}>{brdOutline.indexOf(section)} {section}</h2>
              <textarea
                className="input"
                rows={8}
                value={content[section] ?? ''}
                readOnly={readOnly}
                aria-label={section}
                placeholder={REQUIRED.includes(section) ? 'Required for BX1. Write this section or ask AI to draft it.' : ''}
                onChange={(e) => setContent({ ...content, [section]: e.target.value })}
              />
              {!content[section]?.trim() && !readOnly && (
                <AiPanel
                  title="AI draft"
                  className="mt"
                  confirmLabel="Insert draft"
                  onConfirm={() => { setContent({ ...content, [section]: 'Per-household subscription for NMCA at PGK 2 per month, plus setup fee per province.' }); log('Confirmed AI draft', `BRD ${section}`) }}
                >
                  <p>Per-household subscription for NMCA at PGK 2 per month, plus setup fee per province.</p>
                </AiPanel>
              )}
            </>
          )}
          <div className="mt">
            {blocker && !frozen && <p className="disabled-reason" style={{ marginBottom: 10 }}>{blocker}</p>}
            <div className="btn-row">
              {!frozen && <button className="btn btn-primary" disabled={!!blocker || readOnly} onClick={advance}>{actionLabel}</button>}
              <button className="btn btn-secondary" onClick={() => setCompare(true)}>Compare with V1.2</button>
            </div>
          </div>
        </Card>

      </div>

      <Modal open={compare} title="Compare V1.3 with V1.2" onClose={() => setCompare(false)}>
        <ul className="list-plain">
          <li className="list-row"><span>6 USPs</span><Badge tone="green">Added USP 4</Badge></li>
          <li className="list-row"><span>9 GIS value</span><Badge tone="blue">Changed</Badge></li>
          <li className="list-row"><span>12 Requirements</span><Badge tone="blue">+3 Must</Badge></li>
          <li className="list-row"><span>10 Monetisation</span><Badge tone="red">Removed text</Badge></li>
        </ul>
      </Modal>

      <SecondFactorModal
        open={twoFactor}
        action="CEO approval of Ples SMS BRD V1.3"
        onClose={() => setTwoFactor(false)}
        onVerified={() => { setTwoFactor(false); setStage(5); log('CEO approved and froze baseline', 'Ples SMS BRD V1.3'); addDecision({ decision: 'Approve Ples SMS BRD V1.3, baseline frozen', options: 'Approve, return', review: 'G3' }); toast('Approved. Baseline frozen.') }}
      />
    </>
  )
}
