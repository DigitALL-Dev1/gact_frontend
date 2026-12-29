// Client for the operate and value API (Gact backend/api/express_value.py): goals with real numbers, problems and reviews.
import { ApiError, apiRequest, loadSession } from './gactAuth'

export interface GoalFields {
  name: string
  unit: string
  better: 'higher' | 'lower'
  /** The number before the product, and the one to reach; null when nobody knows it yet. */
  baseline: number | null
  target: number | null
  by_when: string
  how: string
}
export interface Reading { id: string; value: number; on: string; person: string; note: string; at: string; by: string }
export interface Goal extends GoalFields {
  id: string
  numbers: Reading[]
  latest: Reading | null
  /** 0 at the number before, 1 at the target. */
  progress: number | null
  state: 'no-target' | 'no-number' | 'reached' | 'better' | 'same' | 'worse'
}
export type Effect = 'stops' | 'hinders' | 'small'
export interface Problem {
  id: string; title: string; detail: string; effect: Effect; person: string; at: string; by: string; fix_task: string
  solved: string; solved_at: string | null; solved_by: string
  /** Its task on the Build monitor is done, but nobody closed the problem yet. */
  fix_done: boolean
}
export type ReviewChoice = 'continue' | 'scale' | 'fix' | 'retire'
export interface Review { decision: ReviewChoice; reason: string; by: string; at: string; reached: number; goals: number }

export interface ValueCheck {
  intake_id: string
  product: string
  live: { version: string; since: string; url: string } | null
  online_since: string | null
  goals: Goal[]
  reached: number
  problems: Problem[]
  open_problems: number
  decisions: Review[]
  review_on: string | null
  review_due: boolean
  spent: number | null
  has_board: boolean
}

async function send(method: string, intakeId: string, rest = '', body?: unknown): Promise<ValueCheck> {
  const session = loadSession()
  if (!session) throw new ApiError('Sign in to open this page.', 401)
  return apiRequest<ValueCheck>(`/api/gact/value/${encodeURIComponent(intakeId)}${rest}`, {
    method, headers: { Authorization: `Bearer ${session.token}` }, body: body === undefined ? undefined : JSON.stringify(body),
  })
}
const goal = (id: string, rest = '') => `/goals/${encodeURIComponent(id)}${rest}`

export const getValue = (intakeId: string) => send('GET', intakeId)
/** Claude reads the goals from the BRD and PRD. Goals that are there already stay as they are. */
export const draftGoals = (intakeId: string) => send('POST', intakeId, '/goals/draft')
export const addGoal = (intakeId: string, g: GoalFields) => send('POST', intakeId, '/goals', g)
export const changeGoal = (intakeId: string, id: string, g: GoalFields) => send('PATCH', intakeId, goal(id), g)
export const removeGoal = (intakeId: string, id: string) => send('DELETE', intakeId, goal(id))
export const addNumber = (intakeId: string, id: string, n: { value: number; on: string; person: string; note: string }) => send('POST', intakeId, goal(id, '/numbers'), n)
export const removeNumber = (intakeId: string, id: string, n: string) => send('DELETE', intakeId, goal(id, `/numbers/${encodeURIComponent(n)}`))
export const reportProblem = (intakeId: string, p: { title: string; detail: string; effect: Effect; person: string; make_task: boolean }) => send('POST', intakeId, '/problems', p)
export const solveProblem = (intakeId: string, id: string, how: string) => send('POST', intakeId, `/problems/${encodeURIComponent(id)}/solve`, { how })
export const decideReview = (intakeId: string, decision: ReviewChoice, reason: string) => send('POST', intakeId, '/decision', { decision, reason })
