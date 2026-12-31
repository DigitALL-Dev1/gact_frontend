// The list of applications (Gact backend/api/projects.py).
import { lastSeen, remember } from './cache'
import { ApiError, apiRequest, loadSession } from './gactAuth'

export type StepState = 'none' | 'started' | 'done'
export type StepKey = 'brd' | 'screens' | 'prd' | 'architecture' | 'plan' | 'build' | 'tests' | 'release' | 'value'

export interface Application {
  id: string
  /** The product's name; empty until the screens or the plan gave it one. */
  name: string
  problem: string
  status: 'draft' | 'submitted'
  /** Whose it is, when it is not your own. */
  owner: string
  started_at: string
  changed_at: string
  steps: Record<StepKey, StepState>
}
export interface Applications { items: Application[]; total: number }

const KEPT = 'applications'

/** Always asked for, because every step can change it; the last answer shows meanwhile. */
export function listApplications(): Promise<Applications> {
  const session = loadSession()
  if (!session) return Promise.reject(new ApiError('Sign in to see your applications.', 401))
  return remember(KEPT, apiRequest<Applications>('/api/gact/projects', { headers: { Authorization: `Bearer ${session.token}` } }))
}
export const lastApplications = () => lastSeen<Applications>(KEPT)

export const nameOf = (a: Application) => a.name || a.problem.trim() || 'No problem statement yet'
