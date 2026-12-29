import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { Badge, DataTable, Modal, Page, Panel, Sparkle } from '../../components/ui'
import { PanZoom } from '../../components/PanZoom'
import {
  approveArchitecture, designArchitecture, getArchitecture, proposeArchitectureChange, saveArchitecture,
  type Architecture, type Check, type Component, type DesignSoFar, type Proposal, type SavedArchitecture, type Stage,
} from '../../api/expressArchitecture'
import { useNewer } from '../../api/cache'
import { getSavedBrd } from '../../api/expressBrd'
import { currentProject } from '../../api/project'
import { useStore } from '../../state/store'
import { useUnsaved } from '../../state/unsaved'
import { ArchDiagram, useDrawing } from './ArchDiagram'
import { architectureDocument, diagramImage } from './archExport'
import { download } from './wordReport'
import '../../styles/screens.css'
import '../../styles/aiArch.css'

const errorText = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong. Please try again.')
const timeText = (iso: string) => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
const NONE: never[] = []

const TABS = [
  ['overview', 'Overview'], ['requirements', 'Requirements'], ['data', 'Data'], ['security', 'Security'], ['failures', 'When things fail'],
  ['decisions', 'Decisions'], ['checks', 'Checks'], ['revisions', 'Revisions'],
] as const
type Tab = (typeof TABS)[number][0]

const STAGES: [Stage, string][] = [['design', 'Design'], ['check', 'Check'], ['improve', 'Improve']]
const COUNTED: Record<string, string> = { drivers: 'drivers', components: 'parts', connections: 'connections', options: 'options', data: 'data groups', flows: 'user flows', security: 'threats', failures: 'failure plans', decisions: 'decisions' }
const IDEAS = ['Add a warm standby for faster recovery', 'Make it work offline', 'Add an audit log', 'Make it cheaper to run']

/** What a proposed change does to the parts. */
function compare(before: Architecture, after: Architecture) {
  const old = new Map(before.components.map((c) => [c.id, c]))
  const now = new Set(after.components.map((c) => c.id))
  return {
    added: new Set(after.components.filter((c) => !old.has(c.id)).map((c) => c.id)),
    changed: new Set(after.components.filter((c) => { const o = old.get(c.id); return o && (o.name !== c.name || o.tech !== c.tech || o.zone !== c.zone || o.purpose !== c.purpose) }).map((c) => c.id)),
    removed: before.components.filter((c) => !now.has(c.id)).map((c) => c.name),
  }
}

/** S11 AI architect: designs the architecture from the saved BRD, checks it, and lets a person change and approve it (FR-ARC-09, 10). */
export default function AiArchitect() {
  const { log, toast, can, user, account, addDecision } = useStore()
  const [loading, setLoading] = useState(true)
  const [intakeId, setIntakeId] = useState<string | null>(null)
  const [hasBrd, setHasBrd] = useState(false)
  const [saved, setSaved] = useState<SavedArchitecture | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [run, setRun] = useState<{ stage: Stage; soFar: DesignSoFar } | null>(null)
  const [asking, setAsking] = useState<Stage | null>(null)
  const [proposal, setProposal] = useState<Proposal | null>(null)
  const [saving, setSaving] = useState(false)
  const [prompt, setPrompt] = useState('')
  const [selected, setSelected] = useState<string | null>(null)
  const [flowIndex, setFlowIndex] = useState<number | null>(null)
  const [tab, setTab] = useState<Tab>('overview')
  const [confirm, setConfirm] = useState(false)
  const [choosing, setChoosing] = useState(false)
  const [exporting, setExporting] = useState<'word' | 'image' | null>(null)
  const [exportError, setExportError] = useState<string | null>(null)
  const abort = useRef<AbortController | null>(null)

  const newer = useNewer(!!run || !!asking || !!proposal || saving || confirm || choosing || !!exporting || !!prompt)
  useUnsaved(!!proposal && 'You did not accept the AI change yet.')
  // The newest intake of this account, as on the BRD, screens and PRD pages.
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const intake = await currentProject()
        if (intake) {
          const [brd, arch] = await Promise.all([getSavedBrd(intake.id), getArchitecture(intake.id)])
          if (cancelled) return
          setIntakeId(intake.id)
          setHasBrd(!!brd)
          setSaved(arch)
        }
      } catch (e) {
        if (!cancelled) setError(errorText(e))
      }
      if (!cancelled) setLoading(false)
    })()
    return () => { cancelled = true; abort.current?.abort() }
  }, [newer])

  const shown = proposal?.architecture ?? saved?.architecture ?? null
  const components: Component[] = run ? run.soFar.components : shown?.components ?? NONE
  const connections = run ? run.soFar.connections : shown?.connections ?? NONE
  const drawing = useDrawing(components, connections)
  const checks = proposal?.checks ?? saved?.checks ?? NONE
  const failed = checks.filter((c) => !c.ok)
  const problems = useMemo(() => new Set(run ? [] : failed.flatMap((c) => c.components)), [run, checks]) // eslint-disable-line react-hooks/exhaustive-deps
  const diff = useMemo(() => (proposal && saved ? compare(saved.architecture, proposal.architecture) : null), [proposal, saved])
  const part = run ? null : components.find((c) => c.id === selected) ?? null
  const flow = flowIndex != null && !run ? shown?.flows[flowIndex] ?? null : null
  const nameOf = (id: string) => components.find((c) => c.id === id)?.name ?? id
  const busy = !!run || !!asking || saving

  const design = async () => {
    if (!intakeId || busy) return
    const controller = new AbortController()
    abort.current = controller
    setError(null); setProposal(null); setSelected(null); setFlowIndex(null)
    setRun({ stage: 'design', soFar: { components: [], connections: [], counts: {} } })
    let timer: ReturnType<typeof setTimeout> | null = null
    let latest: { stage: Stage; soFar: DesignSoFar } | null = null
    try {
      const next = await designArchitecture(intakeId, (stage, soFar) => {
        latest = { stage, soFar }
        // Parts arrive quickly; lay the diagram out at most every 0.7 seconds.
        timer ??= setTimeout(() => { timer = null; setRun((r) => r && latest) }, 700)
      }, controller.signal)
      setSaved(next)
      setTab('overview')
      log('Designed the architecture from the BRD', `${next.product}: ${next.architecture.components.length} parts`)
      toast(`Architecture designed: ${next.architecture.components.length} parts, ${next.checks.filter((c) => c.ok).length} of ${next.checks.length} checks passed.`, 'violet')
    } catch (e) {
      if (!controller.signal.aborted) setError(errorText(e))
    }
    if (timer) clearTimeout(timer)
    abort.current = null
    setRun(null)
  }

  const ask = async (text: string) => {
    if (!intakeId || !text.trim() || busy) return
    const controller = new AbortController()
    abort.current = controller
    setError(null); setSelected(null); setFlowIndex(null); setAsking('design')
    try {
      setProposal(await proposeArchitectureChange(intakeId, text.trim(), setAsking, controller.signal))
    } catch (e) {
      if (!controller.signal.aborted) setError(errorText(e))
    }
    abort.current = null
    setAsking(null)
  }

  const store = async (architecture: Architecture, note: string, revision: number) => {
    if (!intakeId) return
    setSaving(true); setError(null)
    try {
      const wasApproved = saved?.status === 'approved'
      const next = await saveArchitecture(intakeId, architecture, note, revision)
      setSaved(next); setProposal(null); setPrompt(''); setSelected(null); setFlowIndex(null)
      log('Changed the architecture', `${next.product} R${next.revision}: ${note}`)
      toast(wasApproved ? `Saved as R${next.revision}. It needs approving again.` : `Saved as R${next.revision}.`, 'violet')
    } catch (e) {
      setError(errorText(e))
    }
    setSaving(false)
  }

  const approve = async () => {
    if (!intakeId || !saved) return
    setConfirm(false); setSaving(true); setError(null)
    try {
      const next = await approveArchitecture(intakeId)
      setSaved(next)
      log('Approved the architecture', `${next.product} R${next.revision}: ${next.architecture.components.length} parts`)
      addDecision({ decision: `Approve the ${next.product} architecture`, options: `R${next.revision}, designed from the BRD`, review: 'G2' })
      toast(`Architecture approved by ${next.approved_by}.`, 'green')
    } catch (e) {
      setError(errorText(e))
    }
    setSaving(false)
  }

  const exportAs = async (kind: 'word' | 'image') => {
    if (!saved) return
    setExporting(kind); setExportError(null)
    try {
      const author = account?.title ? `${user.name}, ${account.title}` : user.name
      const name = `${saved.product} architecture R${saved.revision}`
      if (kind === 'word') download(await architectureDocument(saved, author), `${name}.docx`)
      else download((await diagramImage(saved.architecture)).blob, `${name} diagram.png`)
      log('Downloaded the architecture', `${name}, ${kind === 'word' ? 'Word document' : 'diagram image'}`)
      setChoosing(false)
    } catch (e) {
      setExportError(errorText(e))
    }
    setExporting(null)
  }

  const tap = useCallback((target: HTMLElement) => {
    const id = target.closest<SVGGElement>('[data-part]')?.dataset.part ?? null
    setSelected((s) => (id === s ? null : id))
  }, [])

  const crumbs = [{ label: 'Architecture', to: '/architecture' }, { label: 'AI architect' }]
  const alert = error && <p role="alert" className="studio-error">{error}</p>

  if (!saved && !run) {
    return (
      <Page code="S11" crumbs={crumbs} title="AI architect">
        {alert}
        {loading ? <p className="muted late" role="status">Loading your architecture…</p> : !hasBrd ? (
          <Panel title="Write the BRD first" sub="The architecture is designed from it">
            <p>There is no saved BRD for your intake yet. Generate or write it, save it, then come back here.</p>
            <Link className="btn btn-primary" to="/define/brd">Go to the BRD</Link>
          </Panel>
        ) : (
          <Panel title="Design the architecture from your BRD" sub="The AI also uses your screens and PRD when they are saved">
            <p>The AI works out the parts, how they connect, the data, security and the main decisions. Rules then check the design, and the AI improves it if a check fails. It takes about two minutes.</p>
            <button className="btn btn-primary" onClick={design} disabled={!can('edit')}>Design the architecture</button>
          </Panel>
        )}
      </Page>
    )
  }

  const mustFail = saved?.checks.find((c) => c.must && !c.ok)
  const approveBlock = !can('edit') ? `A ${user.role.toLowerCase()} cannot approve the architecture.`
    : busy ? 'Wait for the AI to finish.'
    : proposal ? 'Accept or discard the AI change first.'
    : saved?.status === 'approved' ? 'Already approved.'
    : saved?.outdated ? 'The BRD or PRD changed. Design again first.'
    : mustFail ? `Fix this check first: ${mustFail.name}.` : ''

  return (
    <Page
      code="S11"
      crumbs={[...crumbs, ...(saved ? [{ label: saved.product }] : [])]}
      title={saved ? `AI architect, ${saved.product}` : 'AI architect'}
      actions={{
        primary: { label: saved?.status === 'approved' ? 'Architecture approved' : 'Approve architecture', onClick: () => setConfirm(true), disabled: !!approveBlock, reason: approveBlock },
        secondary: [...(saved ? [{ label: 'Download', onClick: () => { setExportError(null); setChoosing(true) }, disabled: !!run, reason: 'Wait for the design to finish.' }] : []), { label: run ? 'Designing…' : 'Design again from BRD', onClick: design, disabled: busy || !!proposal || !can('edit'), reason: 'Finish the change in hand first.' }],
      }}
      headerExtra={saved && (saved.status === 'approved' ? <Badge tone="green">Approved</Badge> : <Badge tone="violet">Draft R{saved.revision}</Badge>)}
      keyFigures={saved && !run ? [
        { label: 'Parts', value: components.length, tone: 'blue' },
        { label: 'BRD requirements covered', value: `${saved.requirements.filter((r) => components.some((c) => c.requirements.includes(r))).length} of ${saved.requirements.length}`, tone: checks.find((c) => c.id === 'coverage')?.ok ? 'green' : 'red' },
        { label: 'Checks passed', value: `${checks.length - failed.length} of ${checks.length}`, tone: failed.length ? 'amber' : 'green' },
      ] : undefined}
    >
      {alert}

      {saved && !run && (
        <div className="aa-source">
          <Sparkle />
          <span>Designed from your saved {saved.sources.join(', ')} by {saved.model}, {timeText(saved.updated_at)}{saved.approved_by && `. Approved by ${saved.approved_by}`}. <Link to="/define/brd">Open BRD</Link></span>
          {saved.outdated && <span className="aa-changed">The BRD or PRD changed since <button className="btn btn-secondary btn-sm" onClick={design} disabled={busy || !!proposal}>Design again</button></span>}
        </div>
      )}

      {run && (
        <div className="gen-progress">
          <div className="row between">
            <span role="status" aria-live="polite"><Sparkle /> {run.stage === 'improve' ? 'Improving the design with what the checks found…' : run.stage === 'check' ? 'Checking the design…' : components.length ? 'Designing the architecture…' : 'Reading your BRD and weighing the options. The first parts appear in about a minute…'}</span>
            <button className="btn btn-ghost btn-sm" onClick={() => abort.current?.abort()}>Stop</button>
          </div>
          <div className="aa-stages">
            {STAGES.map(([s, label], i) => <span key={s} className={s === run.stage ? 'now' : STAGES.findIndex(([x]) => x === run.stage) > i ? 'done' : ''}>{label}</span>)}
            <span className="aa-counts">{Object.entries(COUNTED).filter(([k]) => run.soFar.counts[k]).map(([k, label]) => `${run.soFar.counts[k]} ${label}`).join(' · ')}</span>
          </div>
        </div>
      )}

      {shown && !run && shown.flows.length > 0 && (
        <div className="aa-flows" role="group" aria-label="User flows">
          <span className="small muted">Show how it works:</span>
          {shown.flows.map((f, i) => <button key={i} type="button" aria-pressed={flowIndex === i} className={`chip ${flowIndex === i ? 'on' : ''}`} onClick={() => { setFlowIndex(flowIndex === i ? null : i); setSelected(null) }}>{f.name}</button>)}
        </div>
      )}

      <PanZoom
        className="aa-board"
        label="Architecture diagram"
        title={<>{saved?.product ?? 'New'} architecture{proposal && <span className="aa-proposed-pill">Proposed change</span>}</>}
        hint="Click a part to see why it is there and what passes through it · drag to move · scroll to zoom"
        fitKey={`${drawing?.w}x${drawing?.h}`}
        onTap={tap}
        overlay={flow ? (
          <aside className={`aa-pop ${drawing && drawing.w > drawing.h * 1.4 ? 'flow' : ''}`} aria-label={flow.name}>
            <div className="row between"><strong>{flow.name}</strong><button className="link-btn" aria-label="Close" onClick={() => setFlowIndex(null)}>×</button></div>
            <ol className="aa-steps">{flow.steps.map((s, i) => <li key={i}><strong>{nameOf(s.component)}</strong> {s.action}</li>)}</ol>
          </aside>
        ) : part && shown ? <PartCard part={part} arch={shown} nameOf={nameOf} onClose={() => setSelected(null)} left={!!drawing && (drawing.spots.get(part.id)?.x ?? 0) > drawing.w / 2} /> : undefined}
      >
        {drawing ? <ArchDiagram drawing={drawing} components={components} selected={selected} added={diff?.added} changed={diff?.changed} problems={problems} flow={flow?.steps.map((s) => s.component)} /> : <div style={{ width: 900, height: 420 }} />}
      </PanZoom>
      <div className="aa-legend">
        <span><i className="k-user" /> People</span><span><i className="k-app" /> App</span><span><i className="k-service" /> Service</span><span><i className="k-worker" /> Background worker</span>
        <span><i className="k-store" /> Data store</span><span><i className="k-external" /> Outside service</span><span><i className="k-line" /> Runs in the background</span>
      </div>

      {saved && !run && (
        <section className="aa-ai aa-ai-bar" aria-label="Change with AI">
          <form onSubmit={(e) => { e.preventDefault(); void ask(prompt) }} className="aa-ai-form">
            <label htmlFor="aa-prompt" className="aa-ai-label"><Sparkle /> Change with AI</label>
            <input id="aa-prompt" className="input" value={prompt} maxLength={2000} disabled={!!proposal || busy} placeholder="For example: add SMS alerts for field staff" onChange={(e) => setPrompt(e.target.value)} />
            {asking ? <button className="btn btn-secondary" type="button" onClick={() => abort.current?.abort()}>Stop</button>
              : <button className="btn btn-ai" type="submit" disabled={!prompt.trim() || !!proposal || busy || !can('edit')}>Apply</button>}
          </form>
          {asking && <p className="small" role="status" aria-live="polite">{asking === 'improve' ? 'The checks found a problem. The AI is improving the change…' : asking === 'check' ? 'Checking the change…' : 'The AI is redesigning the affected parts. This can take two minutes…'}</p>}
          {!proposal && !asking && <div className="chips idea-chips">{IDEAS.map((t) => <button key={t} type="button" className="chip" disabled={busy} onClick={() => setPrompt(t)}>{t}</button>)}</div>}
          {proposal && diff && (
            <div className="aa-proposal-row" aria-live="polite">
              <div>
                {proposal.changes.length ? <ul>{proposal.changes.map((c, i) => <li key={i}>{c}</li>)}</ul> : <p>Nothing changed.</p>}
                <p className="small muted">{diff.added.size} new, {diff.changed.size} changed, {diff.removed.length} removed{diff.removed.length > 0 && `: ${diff.removed.join(', ')}`}. Checks: {checks.length - failed.length} of {checks.length} passed.</p>
                {failed.map((c) => <p key={c.id} className="disabled-reason">{c.detail}</p>)}
                {proposal.not_done && <p className="small aa-not-done">Not done: {proposal.not_done}</p>}
              </div>
              <div className="btn-row">
                {proposal.changes.length > 0 && <button className="btn btn-primary btn-sm" onClick={() => store(proposal.architecture, proposal.changes.join(' '), proposal.revision)} disabled={saving}>{saving ? 'Saving…' : `Accept, make R${proposal.revision + 1}`}</button>}
                <button className="btn btn-secondary btn-sm" onClick={() => setProposal(null)} disabled={saving}>Discard</button>
              </div>
            </div>
          )}
        </section>
      )}

      {shown && saved && !run && (
        <section className="card aa-details" aria-label="Architecture details">
          <div className="seg static" role="tablist" aria-label="Details">
            {TABS.map(([t, label]) => <button key={t} role="tab" aria-selected={tab === t} className={tab === t ? 'on' : ''} onClick={() => setTab(t)}>{label}{t === 'checks' && failed.length > 0 && ` (${failed.length})`}</button>)}
          </div>
          <Details tab={tab} arch={shown} checks={checks} saved={saved} nameOf={nameOf} busy={busy || !!proposal || !can('edit')} onRestore={(r, a) => store(a, `Restored R${r}`, saved.revision)} />
        </section>
      )}

      {saved && (
        <Modal open={choosing} title="Download the architecture" onClose={() => setChoosing(false)}>
          <div className="stack">
            <p>{saved.product}, R{saved.revision}{saved.status === 'approved' ? ', approved' : ', draft'}.{proposal && ' The proposed change is not included until you accept it.'}</p>
            <div className="aa-downloads">
              <button className="aa-download" onClick={() => exportAs('word')} disabled={!!exporting}>
                <strong>{exporting === 'word' ? 'Preparing…' : 'Word document (.docx)'}</strong>
                <span className="small muted">Everything: diagram, parts, connections, requirements, user flows, data, security, decisions and checks, in the GREEN style</span>
              </button>
              <button className="aa-download" onClick={() => exportAs('image')} disabled={!!exporting}>
                <strong>{exporting === 'image' ? 'Preparing…' : 'Diagram image (.png)'}</strong>
                <span className="small muted">Only the diagram, on white, for slides and other documents</span>
              </button>
            </div>
            {exportError && <p role="alert" className="studio-error">{exportError}</p>}
          </div>
        </Modal>
      )}

      {saved && (
        <Modal open={confirm} title="Approve this architecture?" onClose={() => setConfirm(false)}>
          <div className="stack">
            <p>{saved.product}, R{saved.revision}: {saved.architecture.components.length} parts, {saved.requirements.length} BRD requirements covered, {saved.checks.filter((c) => c.ok).length} of {saved.checks.length} checks passed.</p>
            {saved.architecture.open_questions.length > 0 && <p><strong>{saved.architecture.open_questions.length} open questions</strong> are still unanswered. They are listed under Overview.</p>}
            <p>A later change to the architecture needs approving again.</p>
            <div className="btn-row">
              <button className="btn btn-primary" onClick={approve}>Approve</button>
              <button className="btn btn-secondary" onClick={() => setConfirm(false)}>Cancel</button>
            </div>
          </div>
        </Modal>
      )}
    </Page>
  )
}

/** Everything about one part: what it does, why it is there, what it talks to and what happens when it fails. */
function PartCard({ part, arch, nameOf, onClose, left }: { part: Component; arch: Architecture; nameOf: (id: string) => string; onClose: () => void; left: boolean }) {
  const links = arch.connections.filter((c) => c.source === part.id || c.target === part.id)
  const failure = arch.failures.find((f) => f.component === part.id)
  const threats = arch.security.filter((s) => s.component === part.id)
  return (
    <aside className={`aa-pop ${left ? 'left' : ''}`} aria-label={part.name}>
      <div className="row between"><strong>{part.name}</strong><button className="link-btn" aria-label="Close" onClick={onClose}>×</button></div>
      <p className="small muted">{part.tech}</p>
      <p>{part.purpose}</p>
      <p className="small aa-from"><strong>Why:</strong> {part.why}</p>
      {part.requirements.length > 0 && <p className="small"><strong>Delivers:</strong> {part.requirements.join(', ')}</p>}
      {part.outside_dx1 && <Badge tone="red">Outside DX1</Badge>}
      {links.length > 0 && <><p className="small"><strong>Connections</strong></p><ul className="small">{links.map((l, i) => <li key={i}>{l.source === part.id ? `To ${nameOf(l.target)}` : `From ${nameOf(l.source)}`}: {l.detail || l.label}</li>)}</ul></>}
      {failure && <p className="small"><strong>If it fails:</strong> {failure.effect} {failure.response}</p>}
      {threats.length > 0 && <><p className="small"><strong>Security</strong></p><ul className="small">{threats.map((t, i) => <li key={i}>{t.threat} {t.control}</li>)}</ul></>}
    </aside>
  )
}

function Details({ tab, arch, checks, saved, nameOf, busy, onRestore }: {
  tab: Tab; arch: Architecture; checks: Check[]; saved: SavedArchitecture; nameOf: (id: string) => string; busy: boolean; onRestore: (r: number, a: Architecture) => void
}) {
  const key = (_: unknown, i: number) => i
  switch (tab) {
    case 'overview': return (
      <div className="stack">
        <p className="aa-summary">{arch.summary}</p>
        <h3>What shapes the design</h3>
        <DataTable rowKey={(d) => d.name} rows={arch.drivers} columns={[{ key: 'n', header: 'Need', primary: true, render: (d) => d.name }, { key: 'd', header: 'What it means', render: (d) => d.need }, { key: 's', header: 'From', render: (d) => d.source }]} />
        <h3>Options considered</h3>
        <div className="aa-options">
          {arch.options.map((o) => (
            <article key={o.name} className={o.chosen ? 'chosen' : ''}>
              <div className="row between"><strong>{o.name}</strong>{o.chosen && <Badge tone="green">Chosen</Badge>}</div>
              <p>{o.summary}</p>
              <p className="small"><strong>Good:</strong> {o.strengths}</p>
              <p className="small"><strong>Weak:</strong> {o.weaknesses}</p>
            </article>
          ))}
        </div>
        {arch.open_questions.length > 0 && <><h3>Open questions</h3><ul>{arch.open_questions.map((q, i) => <li key={key(q, i)}>{q}</li>)}</ul></>}
      </div>
    )
    case 'requirements': return saved.requirements.length ? (
      <DataTable rowKey={(r) => r} rows={saved.requirements} columns={[
        { key: 'r', header: 'BRD requirement', primary: true, render: (r) => r },
        { key: 'p', header: 'Parts that deliver it', render: (r) => arch.components.filter((c) => c.requirements.includes(r)).map((c) => c.name).join(', ') || <Badge tone="red">None yet</Badge> },
      ]} />
    ) : <p>The BRD has no numbered requirements, such as BR-ABC-001, to trace.</p>
    case 'data': return <DataTable rowKey={(d) => d.name} rows={arch.data} columns={[
      { key: 'n', header: 'Data', primary: true, render: (d) => d.name }, { key: 'c', header: 'What it holds', render: (d) => d.contents }, { key: 's', header: 'Kept in', render: (d) => nameOf(d.store) },
      { key: 'p', header: 'Sensitivity', render: (d) => <Badge tone={d.sensitivity === 'Personal' || d.sensitivity === 'Confidential' ? 'amber' : 'grey'}>{d.sensitivity}</Badge> },
      { key: 'r', header: 'Kept for', render: (d) => d.retention }, { key: 'b', header: 'Recovery', render: (d) => d.recovery }]} />
    case 'security': return <DataTable rowKey={(d) => d.component + d.threat} rows={arch.security} columns={[{ key: 't', header: 'Threat', primary: true, render: (d) => d.threat }, { key: 'c', header: 'Part', render: (d) => nameOf(d.component) }, { key: 'x', header: 'Control', render: (d) => d.control }]} />
    case 'failures': return <DataTable rowKey={(d) => d.component + d.effect} rows={arch.failures} columns={[{ key: 'c', header: 'If this fails', primary: true, render: (d) => nameOf(d.component) }, { key: 'e', header: 'People notice', render: (d) => d.effect }, { key: 'r', header: 'What the design does', render: (d) => d.response }]} />
    case 'decisions': return <DataTable rowKey={(d) => d.decision} rows={arch.decisions} columns={[{ key: 'd', header: 'Decision', primary: true, render: (d) => d.decision }, { key: 'c', header: 'Choice', render: (d) => d.choice }, { key: 'a', header: 'Instead of', render: (d) => d.alternatives }, { key: 'r', header: 'Why', render: (d) => d.reason }, { key: 't', header: 'Given up', render: (d) => d.tradeoff }]} />
    case 'checks': return <DataTable rowKey={(c) => c.id} rows={checks} columns={[{ key: 'n', header: 'Rule', primary: true, render: (c) => c.name }, { key: 'r', header: 'Result', render: (c) => <Badge tone={c.ok ? 'green' : c.must ? 'red' : 'amber'}>{c.ok ? 'Pass' : c.must ? 'Fail' : 'Look at'}</Badge> }, { key: 'd', header: 'Finding', render: (c) => c.detail }]} />
    case 'revisions': return <DataTable rowKey={(h) => String(h.r)} rows={[...saved.history].reverse()} columns={[
      { key: 'r', header: 'Revision', primary: true, render: (h) => `R${h.r}` }, { key: 'n', header: 'What changed', render: (h) => h.note }, { key: 'a', header: 'When', render: (h) => timeText(h.at) },
      { key: 'x', header: '', render: (h) => (h.r === saved.revision ? <Badge tone="green">Current</Badge> : <button className="link-btn" disabled={busy} onClick={() => onRestore(h.r, h.architecture)}>Restore</button>) }]} />
  }
}
