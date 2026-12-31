// Chooses the project the Express pages work on. People see their own projects; the CEO sees everyone's.
import { useEffect, useState } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { listExpressIntakes, type ExpressIntake } from '../api/expressBrd'
import { chooseProject, pickCurrent } from '../api/project'
import { useStore } from '../state/store'
import { askBeforeLeaving } from '../state/unsaved'

const label = (p: ExpressIntake) => {
  const name = p.problem.trim() || 'No problem statement yet'
  const day = new Date(p.created_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })
  return `${name.length > 48 ? `${name.slice(0, 47)}…` : name} · ${day}${p.owner ? ` · ${p.owner}` : ''}`
}

export function ProjectPicker() {
  const { account } = useStore()
  const { pathname } = useLocation()
  const [projects, setProjects] = useState<ExpressIntake[]>([])
  useEffect(() => {
    if (!account) return
    let cancelled = false
    // The pages show their own message when the server cannot be reached.
    listExpressIntakes().then((list) => { if (!cancelled) setProjects(list) }, () => {})
    return () => { cancelled = true }
  }, [account, pathname])
  const current = pickCurrent(projects)
  if (projects.length < 2 || !current) return null
  return (
    <div className="project-picker">
      <label htmlFor="project-picker">Application</label>
      {/* Reloading gives every part of the page the new project. */}
      <select id="project-picker" value={current.id} onChange={(e) => { const id = e.target.value; askBeforeLeaving(() => { chooseProject(id); window.location.reload() }) }}>
        {projects.map((p) => <option key={p.id} value={p.id}>{label(p)}</option>)}
      </select>
      <Link to="/apps">See all</Link>
    </div>
  )
}
