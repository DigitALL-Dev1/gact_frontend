// Client for the build board API (Gact backend/api/express_build.py): the approved tasks, who does them, and their cost.
import { ApiError, apiRequest, loadSession } from './gactAuth'

export type Step = 'todo' | 'building' | 'testing' | 'checking' | 'done'

export interface WorkEntry { id: string; person: string; hours: number; rate: number; other: number; note: string; at: string; by: string }

export interface BoardTask {
  id: string
  title: string
  detail: string
  area: string
  priority: 'M' | 'S' | 'C'
  requirements: string[]
  waits_for: string[]
  planned_hours: number
  planned_cost: number
  step: Step
  person: string
  checker: string
  /** Why it is stuck; empty when it is not. */
  stuck: string
  /** Work was done on it, but the approved plan no longer has it. */
  dropped: boolean
  /** The failed test (TC..) or reported problem (PB..) this task repairs, or the email (EM-..) that asked for it. */
  fix_for: string
  work: WorkEntry[]
  history: { at: string; by: string; text: string }[]
  hours: number
  cost: number
}

export interface Board {
  intake_id: string
  product: string
  /** The CEO's latest decision is a Go. */
  open: boolean
  gate: { decision: 'Go' | 'No-go' | 'Pivot'; by: string; at: string; option: string; reason: string } | null
  needs_sync: boolean
  has_board: boolean
  rate: number
  tasks: BoardTask[]
  totals: { tasks: number; done: number; stuck: number; progress: number; hours: number; spent: number; baseline: number; cap: number; expected: number; day: number; days: number } | null
  people: string[]
}

async function send(method: string, intakeId: string, rest = '', body?: unknown): Promise<Board> {
  const session = loadSession()
  if (!session) throw new ApiError('Sign in to open the build board.', 401)
  return apiRequest<Board>(`/api/gact/build/${encodeURIComponent(intakeId)}${rest}`, {
    method, headers: { Authorization: `Bearer ${session.token}` }, body: body === undefined ? undefined : JSON.stringify(body),
  })
}
const task = (id: string, action = '') => `/tasks/${encodeURIComponent(id)}${action}`

/** The board, or null when nothing is planned yet. */
export async function getBoard(intakeId: string): Promise<Board | null> {
  try {
    return await send('GET', intakeId)
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return null
    throw e
  }
}

/** Puts the approved tasks on the board, or updates it after a new Go. */
export const syncBoard = (intakeId: string) => send('POST', intakeId, '/sync')
export const assignTask = (intakeId: string, id: string, person: string) => send('PATCH', intakeId, task(id), { person })
export const moveTask = (intakeId: string, id: string, move: { at: Step; to: Step; checker?: string; reason?: string }) => send('POST', intakeId, task(id, '/move'), move)
export const setStuck = (intakeId: string, id: string, reason: string) => send('POST', intakeId, task(id, '/stuck'), { reason })
export const addWork = (intakeId: string, id: string, work: { person: string; hours: number; other: number; note: string }) => send('POST', intakeId, task(id, '/work'), work)
export const removeWork = (intakeId: string, id: string, entry: string) => send('DELETE', intakeId, task(id, `/work/${encodeURIComponent(entry)}`))
