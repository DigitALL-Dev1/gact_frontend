// Client for the Express PRD API (Gact backend/api/express_prd.py): the outline and the PRD are written from the
// saved BRD and its screens. The block types match the Block types in that file.
import { ApiError, apiFetch, apiRequest, loadSession } from './gactAuth'
import { readEvents } from './sse'
import type { BrdOutline, BrdOutlineResponse } from './expressBrd'

export type PrdBlock =
  | { kind: 'paragraph'; text: string }
  | { kind: 'bullets'; items: string[] }
  | { kind: 'subheading'; text: string }
  | { kind: 'table'; caption: string; columns: string[]; rows: string[][] }
  /** A figure of one screen; figure, code, name and refs are filled in when the document is finished. */
  | { kind: 'screen'; id: string; caption: string; text: string; figure: string; code: string; name: string; refs: string[] }
  | { kind: 'requirement'; id: string; priority: 'M' | 'S' | 'C'; sources: string[]; text: string; acceptance: string; screens: string[] }

export interface PrdSection { heading: string; blocks: PrdBlock[] }
export interface PrdDocument { title: string; summary: string; sections: PrdSection[] }

export interface SavedPrd {
  intake_id: string
  html: string
  source: 'ai' | 'manual' | null
  /** The BRD or a screen changed after the AI wrote this PRD. */
  outdated: boolean
  updated_at: string
}

export interface WrittenPrd { document: PrdDocument; model: string; basis: string }

function withToken(init: RequestInit = {}): RequestInit {
  const session = loadSession()
  if (!session) throw new ApiError('Sign in to write the PRD.', 401)
  return { ...init, headers: { Authorization: `Bearer ${session.token}` } }
}
const url = (intakeId: string, rest = '') => `/api/gact/prd/${encodeURIComponent(intakeId)}${rest}`

/** Claude drafts the PRD outline from the saved BRD and its screens. */
export const generatePrdOutline = async (intakeId: string) =>
  apiRequest<BrdOutlineResponse>(url(intakeId, '/outline'), withToken({ method: 'POST' }))

/** The PRD saved for this intake, or null when none is saved yet. */
export async function getSavedPrd(intakeId: string): Promise<SavedPrd | null> {
  try {
    return await apiRequest<SavedPrd>(url(intakeId), withToken())
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return null
    throw e
  }
}

/** Saves the PRD from the editor. Send the basis only when saving a newly written PRD. */
export const savePrd = async (intakeId: string, html: string, source: 'ai' | 'manual', basis?: string) =>
  apiRequest<SavedPrd>(url(intakeId), withToken({ method: 'PUT', body: JSON.stringify({ html, source, basis }) }))

/**
 * Claude writes the PRD from the reviewed outline. onProgress gets the document as far as it is written, and how many
 * sections it will have; the finished document is returned. Abort the signal to stop.
 */
export async function writePrd(intakeId: string, outline: BrdOutline, onProgress: (doc: PrdDocument, total: number) => void, signal: AbortSignal): Promise<WrittenPrd> {
  const res = await apiFetch(url(intakeId, '/document'), withToken({ method: 'POST', body: JSON.stringify(outline), signal }))
  const doc: PrdDocument = { title: outline.title, summary: '', sections: [] }
  let total = outline.sections.length
  let written: WrittenPrd | null = null
  let failure: string | null = null
  await readEvents(res, (type, data) => {
    if (type === 'start') total = data.sections as number
    else if (type === 'title') Object.assign(doc, data)
    else if (type === 'section') doc.sections[data.index as number] = { heading: data.heading as string, blocks: [] }
    else if (type === 'block') doc.sections[data.section as number].blocks.push(data.block as PrdBlock)
    else if (type === 'done') written = data as unknown as WrittenPrd
    else if (type === 'error') failure = data.message as string
    if (type !== 'done' && type !== 'error') onProgress(doc, total)
  })
  if (failure) throw new ApiError(failure, 502)
  if (!written) throw new ApiError('The connection closed before the PRD was finished. Please try again.', 0)
  return written
}
