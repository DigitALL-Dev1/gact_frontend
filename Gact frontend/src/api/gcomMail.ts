// Client for the GCOM inbox API (Gact backend/api/gcom_mail.py): your own mailbox, drafts, files and AI help.
import { useEffect, useState } from 'react'
import { ApiError, apiFetch, apiRequest, loadSession } from './gactAuth'
import { forgetModule, lastSeen, remember } from './cache'

export interface Person { id: string; name: string; email: string }
export interface Contact extends Person { title: string }
export interface MailFile { id: string; name: string; type: string; size: number }
export interface MailMessage { id: string; sender: Person; to: Person[]; cc: Person[]; body: string; at: string; files: MailFile[]; mine: boolean }
export type Place = 'inbox' | 'archive' | 'trash'
export type Folder = Place | 'starred' | 'sent' | 'all'

export interface ThreadRow {
  id: string
  subject: string
  snippet: string
  people: string[]
  count: number
  last_at: string
  unread: boolean
  starred: boolean
  place: Place
  project_id: string
  has_files: boolean
  /** Someone outside GACT is in it. */
  outside: boolean
}
/** `task` is the task on the build board, once a person put the job there. */
export interface MailJob { title: string; detail: string; task: string }
export interface Thread extends ThreadRow {
  messages: MailMessage[]
  reading: { summary: string; jobs: MailJob[]; project_id: string } | null
  /** New messages came after the AI read it. */
  reading_old: boolean
}
export interface MailPage {
  items: ThreadRow[]; total: number; page: number; size: number; unread: number; drafts: number
  /** The shared address for people outside GACT, or empty when it is not set up. */
  outside_address: string
}
export interface DraftFields { to: string[]; cc: string[]; subject: string; body: string; files: string[]; reply_to: string; thread_id: string }
export interface Draft extends Omit<DraftFields, 'files'> { key: string; files: MailFile[]; updated_at: string }
export interface ThreadsChange { unread?: boolean; seen?: string; starred?: boolean; place?: Place; project_id?: string }

function auth(): Record<string, string> {
  const session = loadSession()
  if (!session) throw new ApiError('Sign in to open your mailbox.', 401)
  return { Authorization: `Bearer ${session.token}` }
}
const send = async <T = void,>(method: string, path: string, body?: unknown): Promise<T> =>
  apiRequest<T>(`/api/gact/mail${path}`, { method, headers: auth(), body: body === undefined ? undefined : JSON.stringify(body) })
const at = encodeURIComponent

interface ListOf { folder: Folder; project?: string; q?: string; page?: number }
const listPath = (o: ListOf) => `/threads?${new URLSearchParams({ folder: o.folder, project: o.project ?? '', q: o.q ?? '', page: String(o.page ?? 1) })}`
const threadPath = (id: string) => `/threads/${at(id)}`
// New email can come at any moment, so the mailbox always asks; what was seen last shows meanwhile.
export const listThreads = (o: ListOf) => remember(listPath(o), send<MailPage>('GET', listPath(o)))
export const seenThreads = (o: ListOf) => lastSeen<MailPage>(listPath(o))
export const getThread = (id: string) => remember(threadPath(id), send<Thread>('GET', threadPath(id)))
export const seenThread = (id: string) => lastSeen<Thread>(threadPath(id))
export const changeThreads = (ids: string[], change: ThreadsChange) => send('PATCH', '/threads', { ids, ...change })
export const deleteThread = (id: string) => send('DELETE', `/threads/${at(id)}`)
export const readThread = (id: string) => send<Thread>('POST', `/threads/${at(id)}/read`)
export const makeTask = async (id: string, title: string, project_id: string) => {
  const thread = await send<Thread>('POST', `/threads/${at(id)}/jobs`, { title, project_id })
  forgetModule('build', project_id) // the task is on that board now
  return thread
}
export const aiWrite = (o: { thread_id?: string; wish?: string; text?: string }) => send<{ subject: string; body: string }>('POST', '/write', o)
export const sendMail = (m: { key: string; to: string[]; cc: string[]; subject: string; body: string; files: string[]; reply_to: string }) => send<{ thread_id: string; refused: string[] }>('POST', '/send', m)
export const listDrafts = () => remember('/drafts', send<Draft[]>('GET', '/drafts'))
export const seenDrafts = () => lastSeen<Draft[]>('/drafts')
export const saveDraft = (key: string, d: DraftFields) => send('PUT', `/drafts/${at(key)}`, d)
export const deleteDraft = (key: string) => send('DELETE', `/drafts/${at(key)}`)
export const listPeople = () => send<Contact[]>('GET', '/people')
export const removeFile = (id: string) => send('DELETE', `/files/${at(id)}`)

export const MAX_FILE = 5 * 1024 * 1024
export const uploadFile = async (f: File) =>
  apiRequest<MailFile>(`/api/gact/mail/files?name=${at(f.name.slice(-150))}`, { method: 'POST', headers: { ...auth(), 'Content-Type': f.type || 'application/octet-stream' }, body: f })

export async function downloadFile(f: MailFile) {
  const url = URL.createObjectURL(await (await apiFetch(`/api/gact/mail/files/${at(f.id)}`, { headers: auth() })).blob())
  const a = document.createElement('a')
  a.href = url
  a.download = f.name
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

/* ---------- The unread number in the menu ---------- */
const CHANGED = 'gact:unread-mail'
export const tellUnread = (n: number) => window.dispatchEvent(new CustomEvent(CHANGED, { detail: n }))

/** Unread conversations, checked every minute while the page is visible. */
export function useUnreadMail(on: boolean): number {
  const [unread, setUnread] = useState(0)
  useEffect(() => {
    if (!on) { setUnread(0); return }
    const heard = (e: Event) => setUnread((e as CustomEvent<number>).detail)
    // The menu stays quiet when the server cannot be reached; the inbox itself shows the error.
    const check = () => { if (document.visibilityState === 'visible' && loadSession()) send<{ unread: number }>('GET', '/unread').then((r) => setUnread(r.unread), () => {}) }
    check()
    const timer = setInterval(check, 60_000)
    window.addEventListener(CHANGED, heard)
    return () => { clearInterval(timer); window.removeEventListener(CHANGED, heard) }
  }, [on])
  return unread
}
