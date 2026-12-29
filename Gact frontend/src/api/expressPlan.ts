// Client for the Express planning API (Gact backend/api/express_plan.py): the work estimated by Claude, the settings of
// the forecast, the request to the CEO, and the CEO's decision to build.
import { ApiError, apiFetch, apiRequest, loadSession } from './gactAuth'
import { whileStoring } from './cache'
import { readEvents } from './sse'

export interface Task {
  id: string
  title: string
  detail: string
  area: string
  priority: 'M' | 'S' | 'C'
  /** Hours for one skilled developer without AI agents: best case, most likely, worst case. */
  low: number
  likely: number
  high: number
  agent_fit: 'high' | 'medium' | 'low'
  requirements: string[]
  depends_on: string[]
}

export interface PlanParams { scope: number; builders: number; hoursPerDay: number; automation: number; reviewRounds: number; contingency: number; hourlyRate: number; otherCosts: number }
export interface Scenario { name: string; params: PlanParams; source: 'yours' | 'solve' }
export interface PlanSettings { params: PlanParams; name: string; target: number | null; scenarios: Scenario[] }

export interface PlanDecision {
  decision: 'Go' | 'No-go' | 'Pivot'
  option: string
  reason: string
  baseline: number | null
  cap: number | null
  hours: number | null
  days: number | null
  params: PlanParams | null
  by: string
  at: string
  /** Who asked for it, when the plan was sent for approval. */
  sent_by: string
}

/** The plan as it was sent to the CEO. */
export interface PlanRequest { option: string; note: string; baseline: number; cap: number; hours: number; days: number; params: PlanParams; by: string; at: string }

export interface Plan {
  intake_id: string
  product: string
  summary: string
  tasks: Task[]
  risks: { risk: string; effect: string; mitigation: string }[]
  paid_services: { name: string; why: string }[]
  assumptions: string[]
  requirements: string[]
  uncovered: string[]
  sources: string[]
  /** A document this was estimated from changed since. */
  outdated: boolean
  settings: PlanSettings | null
  /** Waiting for the CEO's answer. */
  request: PlanRequest | null
  decision: PlanDecision | null
  decisions: PlanDecision[]
  revision: number
  model: string
  updated_at: string
}

function withToken(init: RequestInit = {}): RequestInit {
  const session = loadSession()
  if (!session) throw new ApiError('Sign in to plan the build.', 401)
  return { ...init, headers: { Authorization: `Bearer ${session.token}` } }
}
const url = (intakeId: string, rest = '') => `/api/gact/plan/${encodeURIComponent(intakeId)}${rest}`
const send = async (method: string, path: string, body?: unknown) => apiRequest<Plan>(path, withToken({ method, body: body === undefined ? undefined : JSON.stringify(body) }))

/** The stored plan, or null when nothing is estimated yet. */
export async function getPlan(intakeId: string): Promise<Plan | null> {
  try {
    return await send('GET', url(intakeId))
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return null
    throw e
  }
}

export type TaskPreview = Pick<Task, 'id' | 'title' | 'area' | 'priority' | 'likely'>

/** Claude lists and estimates the work; tasks arrive as they are written. Abort the signal to stop. */
export const estimateWork = (intakeId: string, onTasks: (t: TaskPreview[]) => void, signal: AbortSignal): Promise<Plan> => whileStoring('plan', intakeId, async () => {
  const res = await apiFetch(url(intakeId, '/estimate'), withToken({ method: 'POST', signal }))
  let plan: Plan | null = null
  let failure: string | null = null
  await readEvents(res, (type, data) => {
    if (type === 'tasks') onTasks(data.items as TaskPreview[])
    else if (type === 'done') plan = data as unknown as Plan
    else if (type === 'error') failure = data.message as string
  })
  if (failure) throw new ApiError(failure, 502)
  if (!plan) throw new ApiError('The connection closed before the estimate was finished. Please try again.', 0)
  return plan
})

export const saveTasks = (intakeId: string, tasks: Task[], revision: number) => send('PUT', url(intakeId, '/tasks'), { tasks, revision })
export const saveSettings = (intakeId: string, settings: PlanSettings) => send('PUT', url(intakeId, '/settings'), settings)

export interface DecisionInput { decision: PlanDecision['decision']; option: string; reason: string; revision: number; baseline?: number; cap?: number; hours?: number; days?: number; params?: PlanParams }
export const decide = (intakeId: string, d: DecisionInput) => send('POST', url(intakeId, '/decision'), d)

/** Sends the chosen plan to the CEO; sending again replaces it. */
export const sendToCeo = (intakeId: string, r: Omit<PlanRequest, 'by' | 'at'> & { revision: number }) => send('POST', url(intakeId, '/request'), r)
export const takeBack = (intakeId: string, revision: number) => send('DELETE', url(intakeId, `/request?revision=${revision}`))
