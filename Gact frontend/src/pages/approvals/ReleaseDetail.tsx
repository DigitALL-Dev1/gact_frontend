import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { useNewer } from '../../api/cache'
import { ANSWERS } from '../../api/approvals'
import { approveRelease, getRelease, refuseRelease, type ReleaseRecord } from '../../api/expressRelease'
import { chooseProject } from '../../api/project'
import { CheckList } from '../../components/CheckList'
import { Badge, Modal, Panel } from '../../components/ui'
import { useStore } from '../../state/store'
import { ReasonModal, dayText, errorText, type DetailProps } from './parts'

/** A version of a product: what the CEO is asked to approve, or the answer that was given. */
export function ReleaseDetail({ intakeId, owner, ceo, onReady, onChanged }: DetailProps) {
  const { log, toast, addDecision } = useStore()
  const [record, setRecord] = useState<ReleaseRecord | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [asking, setAsking] = useState<'approve' | 'changes' | null>(null)

  const newer = useNewer(saving || !!asking)
  useEffect(() => {
    let cancelled = false
    getRelease(intakeId).then((r) => { if (!cancelled) setRecord(r) }, (e) => { if (!cancelled) setError(errorText(e)) })
    return () => { cancelled = true }
  }, [intakeId, newer])
  useEffect(() => { if (record) onReady() }, [record]) // eslint-disable-line react-hooks/exhaustive-deps

  async function answer(why?: string) {
    const current = record?.current, sent = current?.request
    setAsking(null)
    if (!record || !current || !sent) return
    setSaving(true); setError(null)
    try {
      setRecord(why === undefined ? await approveRelease(intakeId, current.version, record.revision) : await refuseRelease(intakeId, current.version, record.revision, why))
      const name = `Version ${current.version} of ${record.product}`
      log(why === undefined ? 'Approved: release' : 'Changes asked: release', why === undefined ? name : `${name}: ${why}`)
      addDecision({ decision: why === undefined ? `Release version ${current.version} of ${record.product}` : `Changes on ${name}: ${why}`, options: 'Approve, ask for changes', review: 'Value check' })
      toast(why === undefined ? `Approved. ${sent.by} can put version ${current.version} online.` : `Changes asked. ${sent.by} can read your reason.`, why === undefined ? 'green' : 'blue')
      onChanged()
    } catch (e) { setError(errorText(e)) }
    setSaving(false)
  }

  const alert = error && <p role="alert" className="studio-error">{error}</p>
  if (!record) return alert || <p className="muted late" role="status">Loading the release…</p>
  const { current, history } = record
  const sent = current?.request
  const openRecord = (style: string) => <Link className={`btn ${style}`} to="/release" onClick={() => chooseProject(intakeId)}>Open the Release record</Link>

  if (!current || !sent) {
    // The answer: about the version in preparation, otherwise the last one that was online.
    const refused = current?.refused
    const approved = current?.approval ? current : [...history].sort((a, b) => b.approval!.at.localeCompare(a.approval!.at))[0]
    return (
      <Panel id="s04-release" title={record.product} sub={owner && `Project of ${owner}`}>
        <div className="stack">
          {alert}
          {refused ? <>
            <p><Badge tone={ANSWERS.changes.tone}>{ANSWERS.changes.text}</Badge> by <strong>{refused.by}</strong>, {dayText(refused.at)}, on version {current.version}.</p>
            <blockquote className="ap-note">{refused.reason}</blockquote>
            <p>Make the changes, then send it again from the Release record page.</p>
          </> : approved && <>
            <p><Badge tone={ANSWERS.approved.tone}>{ANSWERS.approved.text}</Badge> by <strong>{approved.approval!.by}</strong>, {dayText(approved.approval!.at)}, version {approved.version}.</p>
            <p>{approved.status === 'approved' ? 'It is not online yet. A person puts it online and writes that down on the Release record page.'
              : approved.status === 'live' ? `Online since ${dayText(approved.online!.at)}.` : approved.status === 'taken_back' ? `It was taken back: ${approved.back!.reason}` : 'A newer version replaced it.'}</p>
          </>}
          <div className="btn-row">{openRecord('btn-primary')}</div>
        </div>
      </Panel>
    )
  }

  const must = record.checks.filter((c) => c.must), info = record.checks.filter((c) => !c.must)
  const open = must.filter((c) => !c.ok)
  return (
    <Panel id="s04-release" title={`${record.product}, version ${current.version}`} sub={`Release sent by ${sent.by}, ${dayText(sent.at)}`}>
      <div className="stack">
        {alert}
        {sent.note && <blockquote className="ap-note">{sent.note}</blockquote>}
        <p>{ceo ? 'If you approve, a person can put this version online for the users.' : <><strong>The CEO has not answered yet.</strong> You see the answer here.</>}</p>
        {open.length > 0 && <p className="disabled-reason">Something changed after it was sent, so it cannot be approved now: {open[0].detail}</p>}
        <div className="btn-row">
          {ceo && <>
            <button className="btn btn-primary" disabled={saving || open.length > 0} onClick={() => setAsking('approve')}>Approve</button>
            <button className="btn btn-secondary" disabled={saving} onClick={() => setAsking('changes')}>Ask for changes</button>
          </>}
          {openRecord('btn-ghost')}
        </div>
        {current.refused && <p className="small muted">Earlier answer: Changes asked by {current.refused.by}, {dayText(current.refused.at)}: {current.refused.reason}</p>}
        <div><h3>{must.length - open.length} of {must.length} checks are green</h3><CheckList checks={must} links={false} /></div>
        {info.length > 0 && <div><h3>Good to know</h3><CheckList checks={info} soft links={false} /></div>}
        <div><h3>What is new</h3><p className="bm-detail">{current.notes}</p></div>
        <div><h3>How to go back if something breaks</h3><p className="bm-detail">{current.rollback}</p></div>
      </div>
      <Modal open={asking === 'approve'} title={`Approve version ${current.version}?`} onClose={() => setAsking(null)}>
        <div className="stack">
          <p>All {must.length} checks are green. After this, a person can put version {current.version} of {record.product} online for the users.</p>
          {info.filter((c) => !c.ok).map((c) => <p key={c.id} className="disabled-reason">{c.detail}</p>)}
          <p className="small muted">Your name, the time and the checks are kept.</p>
          <div className="btn-row"><button className="btn btn-primary" onClick={() => void answer()}>Approve</button><button className="btn btn-secondary" onClick={() => setAsking(null)}>Cancel</button></div>
        </div>
      </Modal>
      <ReasonModal open={asking === 'changes'} title="Ask for changes" label="What should change?" action="Ask for changes" reader={sent.by} onClose={() => setAsking(null)} onSubmit={(why) => void answer(why)} />
    </Panel>
  )
}
