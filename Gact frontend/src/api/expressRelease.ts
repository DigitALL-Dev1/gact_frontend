// Client for the release API (Gact backend/api/express_release.py): the last checks, the CEO's approval and the versions.
import { ApiError, apiRequest, loadSession } from './gactAuth'

export interface ReleaseCheck { id: string; name: string; ok: boolean; must: boolean; detail: string; path: string }

export interface Release {
  version: string
  status: 'draft' | 'approved' | 'live' | 'replaced' | 'taken_back'
  notes: string
  rollback: string
  /** Waiting for the CEO's answer. */
  request: { by: string; at: string; note: string } | null
  /** The CEO's last request for changes. */
  refused: { by: string; at: string; reason: string } | null
  approval: { by: string; at: string; checks: ReleaseCheck[]; sent_by: string } | null
  online: { person: string; url: string; at: string; by: string } | null
  back: { person: string; reason: string; at: string; by: string } | null
}

export interface ReleaseRecord {
  intake_id: string
  product: string
  checks: ReleaseCheck[]
  can_approve: boolean
  /** The version being prepared or waiting to go online. */
  current: Release | null
  next_version: string
  /** Changes with every save; an answer names the one that was on the page. */
  revision: string
  history: Release[]
}

async function send<T = ReleaseRecord>(method: string, intakeId: string, rest = '', body?: unknown): Promise<T> {
  const session = loadSession()
  if (!session) throw new ApiError('Sign in to open the release record.', 401)
  return apiRequest<T>(`/api/gact/release/${encodeURIComponent(intakeId)}${rest}`, {
    method, headers: { Authorization: `Bearer ${session.token}` }, body: body === undefined ? undefined : JSON.stringify(body),
  })
}

export const getRelease = (intakeId: string) => send('GET', intakeId)
export const saveReleaseDraft = (intakeId: string, draft: { version: string; notes: string; rollback: string }) => send('PUT', intakeId, '/draft', draft)
/** Claude drafts what is new, from the finished tasks. Nothing is stored. */
export const draftReleaseNotes = (intakeId: string) => send<{ notes: string }>('POST', intakeId, '/notes')
export const sendRelease = (intakeId: string, version: string, revision: string, note: string) => send('POST', intakeId, '/request', { version, revision, note })
export const unsendRelease = (intakeId: string, version: string) => send('DELETE', intakeId, `/request?version=${encodeURIComponent(version)}`)
export const approveRelease = (intakeId: string, version: string, revision: string) => send('POST', intakeId, '/approve', { version, revision })
export const refuseRelease = (intakeId: string, version: string, revision: string, reason: string) => send('POST', intakeId, '/refuse', { version, revision, reason })
export const reopenRelease = (intakeId: string, version: string) => send('POST', intakeId, '/reopen', { version })
export const releaseOnline = (intakeId: string, version: string, person: string, url: string) => send('POST', intakeId, '/live', { version, person, url })
export const takeReleaseBack = (intakeId: string, version: string, person: string, reason: string) => send('POST', intakeId, '/back', { version, person, reason })
