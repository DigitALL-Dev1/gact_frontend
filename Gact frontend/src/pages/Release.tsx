import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { useNewer } from '../api/cache'
import { tellApprovals } from '../api/approvals'
import { CheckList } from '../components/CheckList'
import { Badge, Field, Modal, Page, Panel, Sparkle } from '../components/ui'
import {
  approveRelease, draftReleaseNotes, getRelease, releaseOnline, reopenRelease, saveReleaseDraft, sendRelease, takeReleaseBack, unsendRelease, type Release as Version, type ReleaseRecord,
} from '../api/expressRelease'
import { currentProject } from '../api/project'
import { useStore } from '../state/store'
import { useUnsaved } from '../state/unsaved'
import '../styles/build.css'

const STATUS: Record<Version['status'], { name: string; tone: 'grey' | 'blue' | 'green' | 'red' }> = {
  draft: { name: 'Being prepared', tone: 'grey' }, approved: { name: 'Approved', tone: 'blue' }, live: { name: 'Online now', tone: 'green' },
  replaced: { name: 'Replaced', tone: 'grey' }, taken_back: { name: 'Taken back', tone: 'red' },
}
const STEPS = ['Get ready', 'CEO approves', 'Put it online']
const errorText = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong. Please try again.')
const timeText = (iso: string) => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
interface Draft { version: string; notes: string; rollback: string }

/** S41 Release record (FR-REL-01): checks read from the other pages, the CEO's approval, and the history of versions. */
export default function Release() {
  const { can, user, log, toast, addDecision } = useStore()
  const [loading, setLoading] = useState(true)
  const [record, setRecord] = useState<ReleaseRecord | null>(null)
  const [draft, setDraft] = useState<Draft>({ version: '1.0', notes: '', rollback: '' })
  const [dirty, setDirty] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState<'save' | 'notes' | 'other' | null>(null)
  const [asking, setAsking] = useState<'send' | 'approve' | 'live' | 'back' | null>(null)
  const [person, setPerson] = useState(user.name)
  const [url, setUrl] = useState('')
  const [reason, setReason] = useState('')
  const [note, setNote] = useState('')

  const show = useCallback((r: ReleaseRecord) => {
    setRecord(r)
    setDraft(r.current ? { version: r.current.version, notes: r.current.notes, rollback: r.current.rollback } : { version: r.next_version, notes: '', rollback: r.history[0]?.rollback ?? '' })
    setDirty(false)
  }, [])

  const newer = useNewer(dirty || !!busy || !!asking)
  useUnsaved(dirty && 'Your changes to this version are not saved.')
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const project = await currentProject()
        const r = project && await getRelease(project.id)
        if (!cancelled && r) show(r)
      } catch (e) { if (!cancelled) setError(errorText(e)) }
      if (!cancelled) setLoading(false)
    })()
    return () => { cancelled = true }
  }, [show, newer])

  async function apply(kind: 'save' | 'other', change: () => Promise<ReleaseRecord>, done: string, tone: 'green' | 'blue' | 'red' = 'green') {
    setBusy(kind); setError(null)
    try {
      const next = await change()
      show(next)
      tellApprovals()
      log('Release record', `${next.product}: ${done}`)
      toast(done, tone)
      return true
    } catch (e) {
      setError(errorText(e))
      return false
    } finally { setBusy(null) }
  }

  async function writeNotes() {
    if (!record || (draft.notes.trim() && !window.confirm('Replace the text you have now with a new one from the AI?'))) return
    setBusy('notes'); setError(null)
    try {
      const { notes } = await draftReleaseNotes(record.intake_id)
      setDraft((d) => ({ ...d, notes })); setDirty(true)
      toast('The AI wrote a first version. Read it, change it, then save.', 'violet')
    } catch (e) { setError(errorText(e)) }
    setBusy(null)
  }

  const crumbs = [{ label: 'Release record' }, ...(record ? [{ label: record.product }] : [])]
  const alert = error && <p role="alert" className="field-error">{error}</p>
  if (!record) {
    return (
      <Page code="S41" title="Release record" crumbs={crumbs}>
        {alert}
        {loading ? <p className="muted late" role="status">Loading the release record…</p> : !error && (
          <Panel title="Start with a project" sub="The record is made from your other pages"><p>You have no project yet. Describe the problem first.</p><Link className="btn btn-primary" to="/prove/intake">Go to the intake</Link></Panel>
        )}
      </Page>
    )
  }

  const { current, history, checks } = record
  const approved = current?.status === 'approved'
  const live = history.find((r) => r.status === 'live')
  const must = checks.filter((c) => c.must), info = checks.filter((c) => !c.must)
  const open = must.filter((c) => !c.ok)
  const editable = can('edit') && !approved && !busy
  const ceo = can('approve')
  const step = approved ? 2 : current && !open.length ? 1 : 0
  const validVersion = /^\d{1,3}(\.\d{1,3}){1,2}$/.test(draft.version.trim())
  const set = (d: Partial<Draft>) => { setDraft((x) => ({ ...x, ...d })); setDirty(true) }
  const sent = current?.request, refused = current?.refused
  const save = () => apply('save', () => saveReleaseDraft(record.intake_id, { version: draft.version.trim(), notes: draft.notes.trim(), rollback: draft.rollback.trim() }),
    sent ? 'Saved. The text changed, so it left the CEO\'s list: send it again.' : `Version ${draft.version.trim()} saved.`, sent ? 'blue' : 'green')
  const start = (what: 'send' | 'approve' | 'live' | 'back') => { setError(null); setReason(''); setUrl(live?.online?.url ?? ''); setAsking(what) }
  const block = dirty || !current ? 'Save your changes first.' : open.length ? `This check is not green yet: “${open[0].name}”.` : ''

  return (
    <Page
      code="S41"
      title={`Release record, ${record.product}`}
      crumbs={crumbs}
      actions={{
        primary: approved
          ? { label: 'It is online now', onClick: () => start('live'), disabled: !can('edit') || !!busy || open.length > 0, reason: open.length ? `This check is not green any more: “${open[0].name}”.` : undefined }
          : ceo ? { label: `Approve version ${current?.version ?? draft.version}`, onClick: () => start('approve'), disabled: !!block || !!busy, reason: block }
          : sent && !dirty ? { label: 'Sent to the CEO', disabled: true, reason: 'The CEO has it. Wait for the answer.' }
          : { label: 'Send to the CEO', onClick: () => start('send'), disabled: !!block || !can('edit') || !!busy, reason: block },
        ...(approved ? { secondary: [{ label: 'Change it again', onClick: () => void apply('other', () => reopenRelease(record.intake_id, current!.version), `Version ${current!.version} is open again. It needs a new approval.`, 'blue'), disabled: !can('edit') || !!busy }] }
          : sent && !ceo ? { secondary: [{ label: 'Take back', onClick: () => void apply('other', () => unsendRelease(record.intake_id, current!.version), 'Taken back. The CEO no longer sees it under Approvals.', 'blue'), disabled: !can('edit') || dirty || !!busy }] } : {}),
      }}
    >
      {!asking && alert}

      {live && (
        <section className="tc-ready yes rr-live" role="status">
          <strong>Version {live.version} is online</strong>
          <span>Since {timeText(live.online!.at)}, put online by {live.online!.person}.{live.online!.url && <> <a href={live.online!.url} target="_blank" rel="noreferrer">Open it</a></>}</span>
          <button className="btn btn-secondary btn-sm" disabled={!can('edit') || !!busy} onClick={() => start('back')}>We had to take it back</button>
        </section>
      )}

      <ol className="rr-steps" aria-label="Steps">{STEPS.map((s, i) => <li key={s} className={i < step ? 'done' : i === step ? 'now' : ''} aria-current={i === step ? 'step' : undefined}><span>{i < step ? '✓' : i + 1}</span>{s}</li>)}</ol>
      <p className="rr-next" role="status">
        {approved ? (open.length ? <><strong>Something changed after the approval.</strong> The check “{open[0].name}” is not green any more: {open[0].detail} Solve it, or choose “Change it again”.</> : <><strong>{current!.approval!.by} approved version {current!.version}</strong> on {timeText(current!.approval!.at)}. Now put it online, then press “It is online now”.</>)
          : open.length ? <><strong>{must.length - open.length} of {must.length} checks are green.</strong> {sent ? 'Something changed after you sent it, so the CEO cannot approve it now.' : ceo ? 'When all are green, you can approve.' : 'When all are green, you can send it to the CEO.'}</>
          : dirty ? <strong>Save your changes{sent ? ', then send it to the CEO again' : ceo ? ', then you can approve' : ', then you can send it to the CEO'}.</strong>
          : sent ? (ceo ? <><strong>{sent.by} asks you to approve version {current!.version}.</strong> Approve it at the top, or <Link to={`/inbox?release=${record.intake_id}`}>answer it under Approvals</Link>.</>
            : <><strong>The CEO has version {current!.version}</strong> since {timeText(sent.at)}. The answer shows here and under Approvals. If you change the text, send it again.</>)
          : refused && !ceo ? <><strong>The CEO asked for changes.</strong> Make them, save, then press Send to the CEO again.</>
          : ceo ? <><strong>Everything is ready.</strong> You can approve version {current!.version} at the top.</>
          : <><strong>Everything is ready.</strong> Next, press Send to the CEO at the top.</>}
      </p>
      {refused && !sent && <p className="rr-next"><Badge tone="amber">Changes asked</Badge> <strong>{refused.by}</strong>, {timeText(refused.at)}: {refused.reason}</p>}

      <div className="rr-grid">
        <section className="card rr-card" aria-label="Checks">
          <h2>Is everything ready?</h2>
          <CheckList checks={must} />
          {info.length > 0 && <><h3>Good to know</h3><CheckList checks={info} soft /></>}
          <p className="small muted">The app reads these from your other pages. Nobody can tick them by hand.</p>
        </section>

        <section className="card rr-card" aria-label="This version">
          <div className="row between"><h2>{current ? `Version ${current.version}` : 'The next version'}</h2>{current && <Badge tone={STATUS[current.status].tone}>{STATUS[current.status].name}</Badge>}</div>
          <Field label="Version number" htmlFor="rr-version" error={validVersion ? undefined : 'Write it like 1.0 or 1.2.1'}><input id="rr-version" className="input rr-version" maxLength={11} value={draft.version} disabled={!editable} onChange={(e) => set({ version: e.target.value })} /></Field>
          <div className="row between rr-label"><label htmlFor="rr-notes">What is new, for the users</label><button className="btn btn-ai btn-sm" disabled={!editable} onClick={writeNotes}><Sparkle /> {busy === 'notes' ? 'Writing…' : 'Write it with AI'}</button></div>
          <textarea id="rr-notes" className="input" rows={9} maxLength={8000} placeholder="What can people do now?" value={draft.notes} disabled={!editable} onChange={(e) => set({ notes: e.target.value })} />
          <Field label="How to go back if something breaks" htmlFor="rr-back"><textarea id="rr-back" className="input" rows={4} maxLength={4000} placeholder="For example: 1. Ali stops the new version. 2. Ali starts the old version again. 3. Sara checks that people can sign in." value={draft.rollback} disabled={!editable} onChange={(e) => set({ rollback: e.target.value })} /></Field>
          {!approved && <div className="btn-row"><button className="btn btn-primary" disabled={!editable || !validVersion || (!dirty && !!current)} onClick={save}>{busy === 'save' ? 'Saving…' : !dirty && current ? 'Saved' : 'Save'}</button>{dirty && <span className="small muted">Not saved yet</span>}</div>}
        </section>
      </div>

      <section className="card rr-card rr-history" aria-label="Versions so far">
        <h2>Versions so far</h2>
        {history.length ? history.map((r) => (
          <details key={r.version}>
            <summary><strong>Version {r.version}</strong> <Badge tone={STATUS[r.status].tone}>{STATUS[r.status].name}</Badge> <span className="muted small">online {timeText(r.online!.at)}</span></summary>
            <dl>
              <dt>Approved</dt><dd>{r.approval!.by}, {timeText(r.approval!.at)}, with {r.approval!.checks.filter((c) => c.must && c.ok).length} of {r.approval!.checks.filter((c) => c.must).length} checks green</dd>
              <dt>Put online</dt><dd>{r.online!.person}{r.online!.by !== r.online!.person && `, saved by ${r.online!.by}`}{r.online!.url && <>, <a href={r.online!.url} target="_blank" rel="noreferrer">{r.online!.url}</a></>}</dd>
              {r.back && <><dt>Taken back</dt><dd>{r.back.person}, {timeText(r.back.at)}: {r.back.reason}</dd></>}
              <dt>What was new</dt><dd className="bm-detail">{r.notes}</dd>
              <dt>Way back</dt><dd className="bm-detail">{r.rollback}</dd>
            </dl>
          </details>
        )) : <p className="muted">No version has been online yet.</p>}
      </section>

      <Modal open={asking === 'send'} title={`Send version ${current?.version ?? ''} to the CEO`} onClose={() => setAsking(null)}>
        <form className="stack" onSubmit={async (e) => { e.preventDefault(); if (await apply('other', () => sendRelease(record.intake_id, current!.version, record.revision, note.trim()), 'Sent to the CEO. The answer shows here and under Approvals.')) { setAsking(null); setNote('') } }}>
          {error && <p role="alert" className="field-error">{error}</p>}
          <p>All {must.length} checks are green. You ask the CEO to approve version {current?.version} of {record.product}. After that, a person can put it online.</p>
          <Field label="Message (optional)" htmlFor="rr-note"><textarea id="rr-note" className="input" rows={3} maxLength={2000} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
          <div className="btn-row"><button className="btn btn-primary" disabled={!!busy}>Send</button><button type="button" className="btn btn-secondary" onClick={() => setAsking(null)}>Cancel</button></div>
        </form>
      </Modal>

      <Modal open={asking === 'approve'} title={`Approve version ${current?.version ?? ''}?`} onClose={() => setAsking(null)}>
        <div className="stack">
          {error && <p role="alert" className="field-error">{error}</p>}
          <p>All {must.length} checks are green. After this, a person can put version {current?.version} of {record.product} online for the users.</p>
          {info.filter((c) => !c.ok).map((c) => <p key={c.id} className="disabled-reason">{c.detail}</p>)}
          <p className="small muted">Your name, the time and the checks are kept. The text cannot change without a new approval.</p>
          <div className="btn-row"><button className="btn btn-primary" disabled={!!busy} onClick={async () => {
            const version = current!.version
            if (await apply('other', () => approveRelease(record.intake_id, version, record.revision), `Version ${version} is approved.`)) { setAsking(null); addDecision({ decision: `Release version ${version} of ${record.product}`, options: 'Approve, wait', review: 'Value check' }) }
          }}>Approve</button><button className="btn btn-secondary" onClick={() => setAsking(null)}>Cancel</button></div>
        </div>
      </Modal>

      <Modal open={asking === 'live'} title={`Version ${current?.version ?? ''} is online?`} onClose={() => setAsking(null)}>
        <form className="stack" onSubmit={async (e) => { e.preventDefault(); const v = current!.version; if (await apply('other', () => releaseOnline(record.intake_id, v, person.trim(), url.trim()), `Version ${v} is online.`)) setAsking(null) }}>
          {error && <p role="alert" className="field-error">{error}</p>}
          <p>Press this after the new version really works for the users. The app only writes it down; it does not put anything online.</p>
          <Field label="Who put it online" htmlFor="rr-person"><input id="rr-person" className="input" maxLength={80} value={person} onChange={(e) => setPerson(e.target.value)} /></Field>
          <Field label="Web address (optional)" htmlFor="rr-url" error={url.trim() && !/^https?:\/\/\S+$/.test(url.trim()) ? 'Start with https://' : undefined}><input id="rr-url" className="input" maxLength={300} placeholder="https://" value={url} onChange={(e) => setUrl(e.target.value)} /></Field>
          <div className="btn-row"><button className="btn btn-primary" disabled={!!busy || !person.trim() || (!!url.trim() && !/^https?:\/\/\S+$/.test(url.trim()))}>Yes, it is online</button><button type="button" className="btn btn-secondary" onClick={() => setAsking(null)}>Cancel</button></div>
        </form>
      </Modal>

      <Modal open={asking === 'back'} title={`Take version ${live?.version ?? ''} back`} onClose={() => setAsking(null)}>
        <form className="stack" onSubmit={async (e) => { e.preventDefault(); const v = live!.version; if (await apply('other', () => takeReleaseBack(record.intake_id, v, person.trim(), reason.trim()), `Version ${v} is marked as taken back.`, 'red')) setAsking(null) }}>
          {error && <p role="alert" className="field-error">{error}</p>}
          {live && <div className="tc-expected"><h3>The way back, as written</h3><p className="bm-detail">{live.rollback}</p></div>}
          <p>Do these steps first. The app only writes down that you did it.{history.some((r) => r.status === 'replaced') && ' The version before it will show as online again.'}</p>
          <Field label="Who took it back" htmlFor="rr-person2"><input id="rr-person2" className="input" maxLength={80} value={person} onChange={(e) => setPerson(e.target.value)} /></Field>
          <Field label="What was wrong?" htmlFor="rr-reason"><textarea id="rr-reason" className="input" rows={3} maxLength={2000} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
          <div className="btn-row"><button className="btn btn-primary" disabled={!!busy || !person.trim() || !reason.trim()}>Save</button><button type="button" className="btn btn-secondary" onClick={() => setAsking(null)}>Cancel</button></div>
        </form>
      </Modal>
    </Page>
  )
}
