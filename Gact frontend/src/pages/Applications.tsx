import { useEffect, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { chooseProject, chosenProject } from '../api/project'
import { lastApplications, listApplications, nameOf, type Application, type Applications as List, type StepKey } from '../api/projects'
import { Badge, Page, Panel } from '../components/ui'
import { useStore } from '../state/store'
import { errorText } from './approvals/parts'
import '../styles/applications.css'

const STEPS: { key: StepKey; label: string; path: string }[] = [
  { key: 'brd', label: 'BRD', path: '/define/brd' },
  { key: 'screens', label: 'Screens', path: '/define/screens' },
  { key: 'prd', label: 'PRD', path: '/define/prd' },
  { key: 'architecture', label: 'Architecture', path: '/architecture/ai' },
  { key: 'plan', label: 'Plan', path: '/invest' },
  { key: 'build', label: 'Build', path: '/build' },
  { key: 'tests', label: 'Tests', path: '/test' },
  { key: 'release', label: 'Release', path: '/release' },
  { key: 'value', label: 'Value', path: '/operate' },
]
const STATE = { none: 'not started', started: 'in progress', done: 'done' }
const day = (iso: string) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })

/** S61 Applications: everything the person has started, so an older one can be opened again. The CEO sees everyone's. */
export default function Applications() {
  const { can, signedIn } = useStore()
  const navigate = useNavigate()
  const [list, setList] = useState<List | null>(lastApplications)
  const [error, setError] = useState('')
  const [find, setFind] = useState('')

  useEffect(() => {
    if (!signedIn) return
    let cancelled = false
    listApplications().then((l) => { if (!cancelled) { setList(l); setError('') } }, (e) => { if (!cancelled) setError(errorText(e)) })
    return () => { cancelled = true }
  }, [signedIn])

  const open = (a: Application, path: string) => { chooseProject(a.id); navigate(path) }
  /** The furthest step that was started; a draft without a BRD goes back to its form. */
  const furthest = (a: Application) => STEPS.filter((s) => a.steps[s.key] !== 'none').pop()?.path ?? (a.status === 'draft' && !a.owner ? `/prove/intake?draft=${a.id}` : '/define/brd')

  const items = list?.items ?? []
  const words = find.trim().toLowerCase()
  const shown = items.filter((a) => `${a.name} ${a.problem} ${a.owner}`.toLowerCase().includes(words))
  const now = chosenProject()
  const title = can('approve') ? 'All applications' : 'My applications'

  return (
    <Page code="S61" title={title} crumbs={[{ label: title }]} actions={{ primary: { label: 'New application', onClick: () => navigate('/prove/intake?new=1') } }}>
      {error && <p role="alert" className="studio-error">{error}</p>}
      {!list && !error && <p className="late muted" role="status">Loading…</p>}
      {list && items.length === 0 && (
        <Panel title="No applications yet" sub="Each one starts with a problem">
          <p>Describe the problem. GACT then helps you write the BRD, the screens and the PRD.</p>
          <Link className="btn btn-primary" to="/prove/intake?new=1">New application</Link>
        </Panel>
      )}
      {items.length > 5 && <input className="input apps-find" type="search" aria-label="Find an application" placeholder="Find an application" value={find} onChange={(e) => setFind(e.target.value)} />}
      <ul className="apps">
        {shown.map((a) => (
          <li key={a.id} className="card app-card">
            <div className="app-top">
              <div className="app-text">
                <h2>{nameOf(a)} {a.id === now && <Badge tone="green">Open now</Badge>} {a.status === 'draft' && <Badge>Draft</Badge>}</h2>
                {a.name && a.problem && <p>{a.problem}</p>}
                <p className="muted small">{a.owner && `${a.owner} · `}Started {day(a.started_at)} · Last change {day(a.changed_at)}</p>
              </div>
              <button type="button" className="btn btn-primary btn-sm" aria-label={`Open ${nameOf(a)}`} onClick={() => open(a, furthest(a))}>Open</button>
            </div>
            <ol className="app-steps" aria-label="Steps">
              {STEPS.map((s) => {
                const state = a.steps[s.key], text = `${s.label}, ${STATE[state]}`
                return (
                  <li key={s.key} className={state}>
                    {state === 'none' ? <span title={text}>{s.label}</span>
                      : <button type="button" title={text} aria-label={text} onClick={() => open(a, s.path)}>{state === 'done' && <span aria-hidden="true">✓ </span>}{s.label}</button>}
                  </li>
                )
              })}
            </ol>
          </li>
        ))}
      </ul>
      {items.length > 0 && shown.length === 0 && <p className="muted">Nothing found for “{find}”.</p>}
      {items.length > 0 && <p className="muted small">Green is done, blue is in progress, grey is not started. Click a step to open it.{list!.total > items.length && ` The newest ${items.length} of ${list!.total} are shown.`}</p>}
    </Page>
  )
}
