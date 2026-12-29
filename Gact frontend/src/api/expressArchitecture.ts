// Client for the Express architecture API (Gact backend/api/express_architecture.py): Claude designs the architecture
// from the saved BRD, rules check it, and a person changes and approves it. Types match the models in that file.
import { ApiError, apiFetch, apiRequest, loadSession } from './gactAuth'
import { whileStoring } from './cache'
import { readEvents } from './sse'

export type Kind = 'person' | 'edge' | 'app' | 'service' | 'worker' | 'store' | 'external'
export type Zone = 'users' | 'edge' | 'production' | 'recovery' | 'external'

export interface Component { id: string; name: string; tech: string; kind: Kind; zone: Zone; purpose: string; why: string; requirements: string[]; outside_dx1: boolean }
export interface Connection { source: string; target: string; label: string; detail: string; in_background: boolean }
export interface Flow { name: string; steps: { component: string; action: string }[] }

export interface Architecture {
  summary: string
  drivers: { name: string; need: string; source: string }[]
  options: { name: string; summary: string; strengths: string; weaknesses: string; chosen: boolean }[]
  components: Component[]
  connections: Connection[]
  data: { name: string; store: string; contents: string; sensitivity: 'Public' | 'Internal' | 'Confidential' | 'Personal'; retention: string; recovery: string }[]
  flows: Flow[]
  security: { component: string; threat: string; control: string }[]
  failures: { component: string; effect: string; response: string }[]
  decisions: { decision: string; choice: string; alternatives: string; reason: string; tradeoff: string }[]
  open_questions: string[]
}

/** One rule the design was checked against. Approval is blocked while a "must" rule fails. */
export interface Check { id: string; name: string; must: boolean; ok: boolean; detail: string; components: string[] }

export interface SavedArchitecture {
  intake_id: string
  product: string
  architecture: Architecture
  checks: Check[]
  requirements: string[]
  status: 'draft' | 'approved'
  approved_by: string | null
  approved_at: string | null
  sources: string[]
  /** The BRD or PRD changed after this was designed. */
  outdated: boolean
  revision: number
  history: { r: number; note: string; at: string; architecture: Architecture }[]
  model: string
  updated_at: string
}

export interface Proposal { architecture: Architecture; checks: Check[]; changes: string[]; not_done: string; revision: number }
export type Stage = 'design' | 'check' | 'improve'

function withToken(init: RequestInit = {}): RequestInit {
  const session = loadSession()
  if (!session) throw new ApiError('Sign in to design the architecture.', 401)
  return { ...init, headers: { Authorization: `Bearer ${session.token}` } }
}
const url = (intakeId: string, rest = '') => `/api/gact/architecture/${encodeURIComponent(intakeId)}${rest}`

/** The stored architecture, or null when none is designed yet. */
export async function getArchitecture(intakeId: string): Promise<SavedArchitecture | null> {
  try {
    return await apiRequest<SavedArchitecture>(url(intakeId), withToken())
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return null
    throw e
  }
}

/** Runs a streamed request and returns the data of its last event, named `last`. */
async function run<T>(path: string, body: unknown, signal: AbortSignal, last: string, onEvent: (type: string, data: Record<string, unknown>) => void): Promise<T> {
  const res = await apiFetch(path, withToken({ method: 'POST', body: body === undefined ? undefined : JSON.stringify(body), signal }))
  let result: T | null = null
  let failure: string | null = null
  await readEvents(res, (type, data) => {
    if (type === last) result = data as T
    else if (type === 'error') failure = data.message as string
    else onEvent(type, data)
  })
  if (failure) throw new ApiError(failure, 502)
  if (!result) throw new ApiError('The connection closed before the AI architect finished. Please try again.', 0)
  return result
}

export type DesignSoFar = Pick<Architecture, 'components' | 'connections'> & { counts: Record<string, number> }

/** Claude designs the architecture. onProgress gets the stage and the parts written so far. Abort the signal to stop. */
export function designArchitecture(intakeId: string, onProgress: (stage: Stage, soFar: DesignSoFar) => void, signal: AbortSignal): Promise<SavedArchitecture> {
  let stage: Stage = 'design'
  let soFar: DesignSoFar = { components: [], connections: [], counts: {} }
  return whileStoring('architecture', intakeId, () => run<SavedArchitecture>(url(intakeId, '/design'), undefined, signal, 'done', (type, data) => {
    if (type === 'stage') stage = data.stage as Stage
    else if (type === 'part') {
      const name = data.name as string
      const items = data.items as unknown[]
      soFar = { ...soFar, counts: { ...soFar.counts, [name]: (soFar.counts[name] ?? 0) + items.length } }
      if (name === 'components') soFar.components = [...soFar.components, ...(items as Component[])]
      if (name === 'connections') soFar.connections = [...soFar.connections, ...(items as Connection[])]
    } else return
    onProgress(stage, soFar)
  }))
}

/** Claude proposes a change; nothing is stored until saveArchitecture. */
export const proposeArchitectureChange = (intakeId: string, instruction: string, onStage: (s: Stage) => void, signal: AbortSignal) =>
  run<Proposal>(url(intakeId, '/change'), { instruction }, signal, 'proposal', (type, data) => { if (type === 'stage') onStage(data.stage as Stage) })

/** Stores a new revision; `revision` is the one it replaces. */
export const saveArchitecture = async (intakeId: string, architecture: Architecture, note: string, revision: number) =>
  apiRequest<SavedArchitecture>(url(intakeId), withToken({ method: 'PUT', body: JSON.stringify({ architecture, note: note.slice(0, 2000), revision }) }))

export const approveArchitecture = async (intakeId: string) => apiRequest<SavedArchitecture>(url(intakeId, '/approve'), withToken({ method: 'POST' }))
