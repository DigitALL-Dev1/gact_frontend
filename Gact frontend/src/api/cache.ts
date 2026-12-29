// Keeps what the server sent, so a page that is opened again shows its data at once and does not ask for it again.
// It lives in memory only: reloading the browser tab, or signing out, starts empty.
import { useEffect, useRef, useState } from 'react'

/** Kept data is used this long without asking the server. Older data still shows at once, and is checked quietly. */
const FRESH_MS = 5 * 60_000
/** Data that someone else may be changing now is checked when it is this old. */
const SHARED_MS = 60_000
/** The approvals list is checked on each visit, but not twice in a row. */
const JUST_ASKED_MS = 5_000
/** After a stopped AI run the server may still be storing its last part. */
const AFTER_STOP_MS = 60_000

const MODULE = /^\/api\/gact\/(brd|screens|prd|architecture|plan|build|tests|release|value)\/([^/?]+)(.*)$/
const INTAKES = '/api/gact/intakes'
const APPROVALS = '/api/gact/approvals'
const PEOPLE = '/api/gact/mail/people'

/** What the server works out from each module, so a change there makes these old. */
const FEEDS: Record<string, string[]> = {
  brd: ['screens', 'prd', 'architecture', 'plan', 'tests'],
  screens: ['prd', 'architecture', 'plan', 'tests'],
  prd: ['architecture', 'plan', 'tests'],
  architecture: ['plan', 'tests'],
  plan: ['build', 'tests', 'release', 'value'],
  build: ['tests', 'release', 'value'],
  tests: ['build', 'release'],
  release: ['value'],
  value: ['build', 'tests', 'release'],
}
/** Requests that only return an idea or a draft; nothing is stored. */
const STORES_NOTHING = /\/(change|notes|outline|document)$/

interface Entry {
  at: number
  /** The answer as text, so every page gets its own copy. */
  text?: string
  /** The "nothing here yet" (404) answer. */
  missing?: unknown
  /** Set while the first request runs; others wait for the same one. */
  loading?: Promise<unknown>
  checking?: boolean
}
const kept = new Map<string, Entry>()
/** Changes that are being sent now, per path. */
const writing = new Map<string, number>()
/** Not kept until this time, because an AI run is storing data. */
const unsettled = new Map<string, number>()
/** Projects of other people, as the CEO sees them. */
let others = new Set<string>()
/** Goes up with every sign-in and sign-out; an answer for the person before is not kept. */
let person = 0
/** The newest change sent per path, so a slow older answer is not kept. */
const newest = new Map<string, number>()
let sent = 0

const CHANGED = 'gact:newer-data'
const pathOf = (module: string, id: string) => `/api/gact/${module}/${id}`
const keepable = (path: string) => {
  const m = MODULE.exec(path)
  return m ? !m[3] : path === APPROVALS || path === PEOPLE || path.startsWith(`${INTAKES}?`)
}
const moving = (path: string) => (writing.get(path) ?? 0) > 0 || (unsettled.get(path) ?? 0) > Date.now()
const isMissing = (e: unknown) => (e as { status?: number } | null)?.status === 404

function forgetFed(module: string, id: string) {
  for (const m of FEEDS[module] ?? []) kept.delete(pathOf(m, id))
  if (module === 'plan' || module === 'release') kept.delete(APPROVALS)
}
/** Drops one module of a project and everything worked out from it. */
export function forgetModule(module: string, id: string) {
  const key = encodeURIComponent(id)
  kept.delete(pathOf(module, key))
  forgetFed(module, key)
}
export const forgetApprovals = () => { kept.delete(APPROVALS) }
/** For signing in and out: nothing of one person may show for the next. */
export function forgetAll() { person++; kept.clear(); unsettled.clear(); others = new Set() }

/** The CEO opens other people's projects, which their owners change meanwhile. */
export function setOthersProjects(ids: string[]) { others = new Set(ids.map(encodeURIComponent)) }

/** Makes the next read of a module check the server after a minute already; for documents that are saved as a whole. */
export function checkNext(module: string, id: string) {
  const e = kept.get(pathOf(module, encodeURIComponent(id)))
  if (e && Date.now() - e.at > SHARED_MS) e.at = 0
}

/** Waits for an answer of the CEO, or for a Go. */
function waits(path: string): boolean {
  const text = kept.get(path)?.text
  if (!text) return false
  const v = JSON.parse(text) as { request?: unknown; current?: { request?: unknown } | null; open?: boolean } | null
  return !!v?.request || !!v?.current?.request || v?.open === false
}
function isOld(path: string, e: Entry): boolean {
  const age = Date.now() - e.at
  if (age > FRESH_MS) return true
  if (path === APPROVALS) return age > JUST_ASKED_MS
  if (age <= SHARED_MS) return false
  if (others.size > 0 && path.startsWith(INTAKES)) return true
  const m = MODULE.exec(path)
  return !!m && (others.has(m[2]) || waits(path) || (FEEDS.plan.includes(m[1]) && waits(pathOf('plan', m[2]))))
}

function answer<T>(e: Entry): T {
  if (e.missing) throw e.missing
  return JSON.parse(e.text!) as T
}

/** Asks the server behind the page. When something changed, the open page is told (useNewer). */
function check(path: string, entry: Entry, load: () => Promise<unknown>) {
  if (entry.checking) return
  entry.checking = true
  const settle = (next: Entry) => {
    entry.checking = false
    if (kept.get(path) !== entry) return // changed or dropped meanwhile
    if (next.text === entry.text && !next.missing === !entry.missing) { entry.at = next.at; return }
    kept.set(path, next)
    const m = MODULE.exec(path)
    if (m) forgetFed(m[1], m[2])
    window.dispatchEvent(new Event(CHANGED))
  }
  load().then(
    (value) => settle({ at: Date.now(), text: JSON.stringify(value) }),
    (e) => {
      if (isMissing(e)) return settle({ at: Date.now(), missing: e })
      entry.checking = false
      const status = (e as { status?: number }).status
      // No longer allowed: the next visit must say so. Anything else, such as no connection, keeps what is there.
      if ((status === 401 || status === 403) && kept.get(path) === entry) kept.delete(path)
    },
  )
}

async function read<T>(path: string, load: () => Promise<T>): Promise<T> {
  if (!keepable(path) || moving(path)) return load()
  const old = kept.get(path)
  if (old?.loading) return structuredClone(await old.loading) as T
  if (old) {
    if (isOld(path, old)) check(path, old, load)
    return answer<T>(old)
  }
  const entry: Entry = { at: Date.now() }
  entry.loading = load()
  kept.set(path, entry)
  try {
    const value = (await entry.loading) as T
    Object.assign(entry, { at: Date.now(), text: JSON.stringify(value), loading: undefined })
    return value
  } catch (e) {
    if (isMissing(e)) Object.assign(entry, { at: Date.now(), missing: e, loading: undefined })
    else if (kept.get(path) === entry) kept.delete(path)
    throw e
  }
}

/** The changed module as the server returned it is kept, so opening the page again needs no request. */
function keep(path: string, id: string, value: unknown) {
  if (!moving(path) && value && typeof value === 'object' && (value as { intake_id?: string }).intake_id === decodeURIComponent(id)) {
    kept.set(path, { at: Date.now(), text: JSON.stringify(value) })
  }
}

async function write<T>(path: string, run: () => Promise<T>): Promise<T> {
  const m = MODULE.exec(path)
  if (!m) {
    const value = await run()
    if (path.startsWith(INTAKES)) for (const key of [...kept.keys()]) if (key.startsWith(INTAKES)) kept.delete(key)
    if (path.startsWith('/api/gact/mail/send')) kept.delete(PEOPLE)
    return value
  }
  const [, module, id, rest] = m
  if (STORES_NOTHING.test(rest)) return run()
  const own = pathOf(module, id), who = person, turn = ++sent
  newest.set(own, turn)
  writing.set(own, (writing.get(own) ?? 0) + 1)
  const done = () => {
    writing.set(own, writing.get(own)! - 1)
    kept.delete(own)
    if (rest !== '/settings') forgetFed(module, id) // the forecast settings change nothing elsewhere
  }
  try {
    const value = await run()
    done()
    if (who === person && newest.get(own) === turn) keep(own, id, value)
    return value
  } catch (e) {
    done() // perhaps someone else changed it: the next visit loads it again
    throw e
  }
}

/** Every request goes through here: reads may come from what is kept, changes update it. */
export const viaCache = <T,>(method: string, path: string, run: () => Promise<T>): Promise<T> =>
  method === 'GET' ? read(path, run) : write(path, run)

/** An AI run that stores data while it streams: nothing is kept until it is finished. */
export async function whileStoring<T>(module: string, intakeId: string, run: () => Promise<T>): Promise<T> {
  const id = encodeURIComponent(intakeId), path = pathOf(module, id), who = person
  unsettled.set(path, Infinity)
  forgetModule(module, intakeId)
  try {
    const value = await run()
    unsettled.delete(path)
    forgetModule(module, intakeId)
    if (who === person) keep(path, id, value)
    return value
  } catch (e) {
    unsettled.set(path, Date.now() + AFTER_STOP_MS)
    forgetModule(module, intakeId)
    throw e
  }
}

/* ---------- Lists that are always asked for, but show the last answer meanwhile (the mailbox) ---------- */
export async function remember<T>(key: string, load: Promise<T>): Promise<T> {
  const before = kept.get(key), who = person
  const value = await load
  // Not when the person signed out, or a newer answer came first.
  if (who === person && kept.get(key) === before) kept.set(key, { at: Date.now(), text: JSON.stringify(value) })
  return value
}
export function lastSeen<T>(key: string): T | null {
  const text = kept.get(key)?.text
  return text ? (JSON.parse(text) as T) : null
}

/**
 * A number that goes up when a quiet check found newer data; put it in the dependencies of the effect that loads the page.
 * Nothing happens while the person is busy (typing, a window is open, something is being saved).
 */
export function useNewer(busy = false): number {
  const [turn, setTurn] = useState(0)
  const now = useRef(busy)
  now.current = busy
  useEffect(() => {
    const heard = () => { if (!now.current) setTurn((t) => t + 1) }
    window.addEventListener(CHANGED, heard)
    return () => window.removeEventListener(CHANGED, heard)
  }, [])
  return turn
}
