// Client for the test centre API (Gact backend/api/express_tests.py): a checklist written by Claude and done by people.
import { ApiError, apiFetch, apiRequest, loadSession } from './gactAuth'
import { whileStoring } from './cache'
import { readEvents } from './sse'

export interface TestFields {
  title: string
  area: string
  priority: 'M' | 'S' | 'C'
  as_role: string
  device: 'any' | 'phone' | 'desktop'
  /** What must be ready before the test. */
  before: string
  steps: string[]
  expected: string
  requirements: string[]
}

export interface TestCase extends TestFields {
  id: string
  by_hand: boolean
  runs: { result: 'pass' | 'fail'; tester: string; note: string; at: string; by: string }[]
  /** The task on the Build monitor that repairs it, when it failed. */
  fix_task: string
  /** todo: not tested as it is written now. retest: it failed and the fix is done. */
  state: 'todo' | 'pass' | 'fail' | 'retest'
}

export interface TestList {
  intake_id: string
  product: string
  tests: TestCase[]
  before_you_start: string[]
  requirements: string[]
  uncovered: string[]
  /** Must-pass tests that have not passed and are not accepted by the CEO. */
  blocking: string[]
  ready: boolean
  waiver: { by: string; at: string; reason: string; covers: Record<string, number> } | null
  has_board: boolean
  sources: string[]
  outdated: boolean
  model: string
  updated_at: string
}

function withToken(init: RequestInit = {}): RequestInit {
  const session = loadSession()
  if (!session) throw new ApiError('Sign in to open the test centre.', 401)
  return { ...init, headers: { Authorization: `Bearer ${session.token}` } }
}
const url = (intakeId: string, rest = '') => `/api/gact/tests/${encodeURIComponent(intakeId)}${rest}`
const item = (id: string, action = '') => `/items/${encodeURIComponent(id)}${action}`
const send = async (method: string, path: string, body?: unknown) => apiRequest<TestList>(path, withToken({ method, body: body === undefined ? undefined : JSON.stringify(body) }))

/** The checklist, or null when nothing is written yet. */
export async function getTests(intakeId: string): Promise<TestList | null> {
  try {
    return await send('GET', url(intakeId))
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return null
    throw e
  }
}

/** Claude writes the checklist; tests arrive as they are written. Abort the signal to stop. */
export const writeTests = (intakeId: string, onTests: (t: { title: string; area: string }[]) => void, signal: AbortSignal): Promise<TestList> => whileStoring('tests', intakeId, async () => {
  const res = await apiFetch(url(intakeId, '/write'), withToken({ method: 'POST', signal }))
  let list: TestList | null = null
  let failure: string | null = null
  await readEvents(res, (type, data) => {
    if (type === 'tests') onTests(data.items as { title: string; area: string }[])
    else if (type === 'done') list = data as unknown as TestList
    else if (type === 'error') failure = data.message as string
  })
  if (failure) throw new ApiError(failure, 502)
  if (!list) throw new ApiError('The connection closed before the tests were finished. Please try again.', 0)
  return list
})

export const addTest = (intakeId: string, t: TestFields) => send('POST', url(intakeId, '/items'), t)
export const changeTest = (intakeId: string, id: string, t: TestFields) => send('PATCH', url(intakeId, item(id)), t)
export const removeTest = (intakeId: string, id: string) => send('DELETE', url(intakeId, item(id)))
export const recordResult = (intakeId: string, id: string, r: { result: 'pass' | 'fail'; tester: string; note: string }) => send('POST', url(intakeId, item(id, '/result')), r)
export const makeFix = (intakeId: string, id: string) => send('POST', url(intakeId, item(id, '/fix')))
export const releaseAnyway = (intakeId: string, reason: string) => send('POST', url(intakeId, '/waiver'), { reason })
