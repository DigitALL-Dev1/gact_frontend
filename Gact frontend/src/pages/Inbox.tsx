import { useEffect, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { ANSWERS, listApprovals, mayApprove, tellApprovals, useWaitingApprovals, type Approval, type Approvals } from '../api/approvals'
import { useNewer } from '../api/cache'
import { Badge, Page, Panel } from '../components/ui'
import { useStore } from '../state/store'
import { PlanDetail } from './approvals/PlanDetail'
import { ReleaseDetail } from './approvals/ReleaseDetail'
import { dayText, errorText } from './approvals/parts'
import { usd } from './v3/PlanCharts'
import '../styles/design.css'

/** S04 Approvals (FR-INV-04, FR-REL-03): the plans and releases people sent to the CEO, in one place. Others see their own and the answers. */
export default function Inbox() {
  const { can, modules } = useStore()
  const ceo = can('approve')
  const allowed = mayApprove(modules)
  const [list, setList] = useState<Approvals | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [search, setSearch] = useSearchParams()
  const [turn, setTurn] = useState(0)
  const waiting = useWaitingApprovals(allowed)
  const newer = useNewer()
  const detail = useRef<HTMLDivElement>(null)
  const jump = useRef(false)

  useEffect(() => {
    if (!allowed) return
    let cancelled = false
    listApprovals().then((l) => { if (!cancelled) { setList(l); setError(null) } }, (e) => { if (!cancelled) setError(errorText(e)) })
    return () => { cancelled = true }
  }, [allowed, waiting, turn, newer])

  // The address keeps what is open, so it can be linked to: ?plan=… or ?release=…
  const every = list ? [...list.waiting, ...list.answered] : []
  const item = every.find((a) => a.intake_id === search.get(a.kind)) ?? every[0]
  const same = (a: Approval) => a.kind === item?.kind && a.intake_id === item.intake_id

  const pick = (a: Approval) => {
    setSearch({ [a.kind]: a.intake_id }, { replace: true })
    // On a small screen the content is below the list: go there, once it is loaded.
    if (window.innerWidth >= 1024) return
    if (same(a)) detail.current?.scrollIntoView()
    else jump.current = true
  }

  const row = (a: Approval) => (
    <button key={a.kind + a.intake_id} type="button" className={`select-card ${same(a) ? 'on' : ''}`} aria-pressed={same(a)} onClick={() => pick(a)}>
      <h3>{a.product}</h3>
      <p>{a.answer ? a.owner : a.by} · {a.what}{!a.answer && a.cap && ` · up to ${usd(a.cap)}`}</p>
      <Badge tone={a.kind === 'plan' ? 'grey' : 'violet'}>{a.kind === 'plan' ? 'Plan' : 'Release'}</Badge>{' '}
      {a.answer ? <Badge tone={ANSWERS[a.answer].tone}>{ANSWERS[a.answer].text}</Badge> : <Badge tone="blue">Waiting</Badge>}{' '}
      <span className="muted small">{!a.answer && 'since '}{dayText(a.at)}</span>
    </button>
  )

  const Detail = item?.kind === 'release' ? ReleaseDetail : PlanDetail
  return (
    <Page code="S04" title="Approvals" crumbs={[{ label: 'Approvals' }]}>
      {error && <p role="alert" className="studio-error">{error}</p>}
      {!allowed ? (
        <Panel title="Nothing to approve here"><p>Your account does not work with plans or releases.</p></Panel>
      ) : !list ? !error && <p className="muted late" role="status">Loading the approvals…</p> : !item ? (
        <Panel title="Nothing here yet">
          <p>{ceo ? 'When someone sends you a plan or a release, it shows here. You then approve it or ask for changes.' : 'Press Send to the CEO on the Plan and Go page or the Release record page. The answer shows here.'}</p>
          {!ceo && <Link className="btn btn-primary" to="/invest">Go to Plan and Go</Link>}
        </Panel>
      ) : (
        <div className="grid g-wide-right">
          <div className="stack">
            <Panel id="s04-waiting" title={ceo ? `Waiting for you, ${list.waiting.length}` : `Waiting for the CEO, ${list.waiting.length}`}>
              {list.waiting.length ? list.waiting.map(row) : <p className="muted">Nothing is waiting.</p>}
            </Panel>
            {list.answered.length > 0 && <Panel id="s04-answered" title={`Answered, ${list.answered.length}`}>{list.answered.map(row)}</Panel>}
          </div>
          <div ref={detail} className="ap-detail">
            {/* A new key loads it afresh when it was sent again or answered meanwhile. */}
            <Detail key={`${item.kind} ${item.intake_id} ${item.at}`} intakeId={item.intake_id} owner={item.owner} ceo={ceo}
              onReady={() => { if (jump.current) { jump.current = false; detail.current?.scrollIntoView() } }}
              onChanged={() => { setSearch({ [item.kind]: item.intake_id }, { replace: true }); tellApprovals(); setTurn((t) => t + 1) }} />
          </div>
        </div>
      )}
    </Page>
  )
}
