// Client for the Express screens API (Gact backend/api/express_screens.py): plan screens from the saved BRD,
// then draw them as a stream. The building blocks below match the Element types in that file.
import { ApiError, apiFetch, apiRequest, loadSession } from './gactAuth'
import { whileStoring } from './cache'
import { readEvents } from './sse'

export type Tone = 'neutral' | 'info' | 'success' | 'warning' | 'danger'
export interface Figure { label: string; value: string }
export interface FormField { label: string; type: 'text' | 'password' | 'number' | 'date' | 'time' | 'select' | 'textarea' | 'checkbox'; value: string; required: boolean }

export type El =
  | { t: 'header'; title: string; subtitle: string; back: boolean }
  | { t: 'search'; placeholder: string }
  | { t: 'filters'; items: string[] }
  | { t: 'stats'; items: Figure[] }
  | { t: 'list'; title: string; rows: { title: string; detail: string; status: string; tone: Tone }[] }
  | { t: 'table'; title: string; columns: string[]; rows: string[][] }
  | { t: 'form'; title: string; fields: FormField[] }
  | { t: 'detail'; title: string; rows: Figure[] }
  | { t: 'steps'; items: string[]; current: number }
  | { t: 'map'; title: string; pins: number }
  | { t: 'chart'; title: string; kind: 'bar' | 'line'; points: { label: string; value: number }[] }
  | { t: 'photo'; label: string; count: number }
  | { t: 'voice'; label: string; sample: string }
  | { t: 'banner'; text: string; tone: Tone }
  | { t: 'text'; text: string }
  | { t: 'actions'; items: { label: string; style: 'primary' | 'secondary' | 'danger' }[] }

export type Device = 'phone' | 'web'

/** What a screen is for, as planned from the BRD and reviewed by a person. */
export interface ScreenInfo {
  id: string
  name: string
  purpose: string
  device: Device
  used_by: string[]
  actions: string[]
  data: string[]
  requirements: string[]
  links: string[]
  nav_label: string
  show_nav: boolean
  /** For a phone screen: also make a desktop version of it. */
  desktop: boolean
}

export interface Revision { r: number; note: string; at: string; elements: El[] }

export interface Screen extends ScreenInfo {
  code: string
  /** The phone screen this is the desktop version of, or ''. */
  version_of: string
  status: 'planned' | 'generated' | 'changed' | 'approved'
  /** The plan for this screen changed after it was drawn. */
  outdated: boolean
  revision: number
  elements: El[]
  history: Revision[]
}

export interface ScreenSet {
  intake_id: string
  product: string
  status: 'draft' | 'approved'
  brd_changed: boolean
  requirements: string[]
  uncovered: string[]
  screens: Screen[]
  model: string
  updated_at: string
}

export interface ChangeProposal { elements: El[]; changes: string[]; not_done: string; revision: number }

export type GenerateEvent =
  | { type: 'start'; ids: string[]; model: string }
  | { type: 'screen_start'; id: string }
  | { type: 'element'; id: string; index: number; element: El }
  | { type: 'screen_done'; id: string; revision: number; elements: El[] }
  | { type: 'screen_error'; id: string; message: string }
  | { type: 'done'; done: number; failed: number }
  | { type: 'failed'; message: string; done: number; failed: number }

function withToken(init: RequestInit = {}): RequestInit {
  const session = loadSession()
  if (!session) throw new ApiError('Sign in to generate screens.', 401)
  return { ...init, headers: { Authorization: `Bearer ${session.token}` } }
}
const url = (intakeId: string, rest = '') => `/api/gact/screens/${encodeURIComponent(intakeId)}${rest}`
const send = async <T,>(method: string, path: string, body?: unknown) =>
  apiRequest<T>(path, withToken({ method, body: body === undefined ? undefined : JSON.stringify(body) }))

/** API 1: Claude reads the saved BRD, works out the screens and stores them. */
export const planScreens = (intakeId: string) => send<ScreenSet>('POST', url(intakeId, '/plan'))

/** The stored screen set, or null when nothing is planned yet. */
export async function getScreens(intakeId: string): Promise<ScreenSet | null> {
  try {
    return await send<ScreenSet>('GET', url(intakeId))
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return null
    throw e
  }
}

/** Saves the planned screens. The server adds, updates and removes their desktop versions. */
export const saveScreenList = (intakeId: string, screens: ScreenInfo[]) => send<ScreenSet>('PUT', url(intakeId, '/list'), {
  screens: screens.map(({ id, name, purpose, device, used_by, actions, data, requirements, links, nav_label, show_nav, desktop }) =>
    ({ id, name, purpose, device, used_by, actions, data, requirements, links, nav_label, show_nav, desktop })),
})

export const proposeChange = (intakeId: string, screenId: string, instruction: string) =>
  send<ChangeProposal>('POST', url(intakeId, `/items/${encodeURIComponent(screenId)}/change`), { instruction })

/** Stores a new revision of one screen; `revision` is the one it replaces. */
export const saveRevision = (intakeId: string, screenId: string, elements: El[], note: string, revision: number) =>
  send<ScreenSet>('PUT', url(intakeId, `/items/${encodeURIComponent(screenId)}`), { elements, note: note.slice(0, 1000), revision })

export const approveScreens = (intakeId: string) => send<ScreenSet>('POST', url(intakeId, '/approve'))

/**
 * API 2: Claude draws the screens and each building block arrives as soon as it is written.
 * Leave ids out to draw every screen that is not drawn yet or is outdated. Abort the signal to stop.
 */
export const generateScreens = (intakeId: string, onEvent: (e: GenerateEvent) => void, signal: AbortSignal, ids?: string[]): Promise<void> => whileStoring('screens', intakeId, async () => {
  const res = await apiFetch(url(intakeId, '/generate'), withToken({ method: 'POST', body: JSON.stringify(ids ? { screen_ids: ids } : {}), signal }))
  let finished = false
  await readEvents(res, (type, data) => {
    if (type === 'done' || type === 'failed') finished = true
    onEvent({ type, ...data } as GenerateEvent)
  })
  if (!finished) throw new ApiError('The connection closed before every screen was drawn. Generate the remaining screens to continue.', 0)
})
