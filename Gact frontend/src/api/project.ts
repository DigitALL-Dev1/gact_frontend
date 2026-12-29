// Which project the Express pages work on: the one chosen in the project picker, otherwise the newest.
import { listExpressIntakes, type ExpressIntake } from './expressBrd'

const KEY = 'gact.project'

/** Remembers the project for this browser. */
export function chooseProject(id: string) { localStorage.setItem(KEY, id) }

export function pickCurrent(projects: ExpressIntake[]): ExpressIntake | null {
  const chosen = localStorage.getItem(KEY)
  return projects.find((p) => p.id === chosen) ?? projects[0] ?? null
}

export const currentProject = async () => pickCurrent(await listExpressIntakes())
