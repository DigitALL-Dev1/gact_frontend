// Client for the GCOM Ping API (Gact backend/api/gcom_ping.py): quick chat with one person.
import { useEffect, useState } from 'react'
import { lastSeen, remember } from './cache'
import { ApiError, apiRequest, loadSession } from './gactAuth'

/** `active` is false when this person can no longer use Ping; the old messages stay. */
export interface Friend { id: string; name: string; title: string; active: boolean }
/** `read`: the other person has seen it. */
export interface PingMessage { id: string; text: string; at: string; mine: boolean; read: boolean }
export interface ChatRow { person: Friend; text: string; at: string; mine: boolean; unread: number }
export interface ChatList { items: ChatRow[]; unread: number }
export interface Chat { person: Friend; messages: PingMessage[]; has_more: boolean }

export const MAX_TEXT = 4000

const call = async <T,>(method: string, path: string, body?: unknown): Promise<T> => {
  const session = loadSession()
  if (!session) throw new ApiError('Sign in to open Ping.', 401)
  return apiRequest<T>(`/api/gact/ping${path}`, { method, headers: { Authorization: `Bearer ${session.token}` }, body: body === undefined ? undefined : JSON.stringify(body) })
}
const withPath = (person: string) => `/with/${encodeURIComponent(person)}`

// A message can come at any moment, so Ping always asks; what was seen last shows meanwhile.
export const listChats = () => remember('ping/chats', call<ChatList>('GET', '/chats'))
export const seenChats = () => lastSeen<ChatList>('ping/chats')
export const getChat = (person: string) => remember(`ping${withPath(person)}`, call<Chat>('GET', withPath(person)))
export const seenChat = (person: string) => lastSeen<Chat>(`ping${withPath(person)}`)
export const olderThan = (person: string, before: string) => call<Chat>('GET', `${withPath(person)}?before=${encodeURIComponent(before)}`)
export const sendPing = (person: string, key: string, text: string) => call<PingMessage>('POST', withPath(person), { key, text })
export const readUpTo = (person: string, seen: string) => call<{ unread: number }>('POST', `${withPath(person)}/read`, { seen })

/* ---------- The unread number in the menu ---------- */
const CHANGED = 'gact:unread-ping'
export const tellUnreadPings = (n: number) => window.dispatchEvent(new CustomEvent(CHANGED, { detail: n }))

/** Unread messages, checked every 20 seconds while the page is visible. */
export function useUnreadPings(on: boolean): number {
  const [unread, setUnread] = useState(0)
  useEffect(() => {
    if (!on) { setUnread(0); return }
    const heard = (e: Event) => setUnread((e as CustomEvent<number>).detail)
    // The menu stays quiet when the server cannot be reached; Ping itself shows the error.
    const check = () => { if (document.visibilityState === 'visible' && loadSession()) call<{ unread: number }>('GET', '/unread').then((r) => setUnread(r.unread), () => {}) }
    check()
    const timer = setInterval(check, 20_000)
    window.addEventListener(CHANGED, heard)
    return () => { clearInterval(timer); window.removeEventListener(CHANGED, heard) }
  }, [on])
  return unread
}
