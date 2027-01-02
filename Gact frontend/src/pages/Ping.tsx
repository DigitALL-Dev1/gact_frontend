import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { listPeople, type Contact } from '../api/gcomMail'
import { getChat, listChats, MAX_TEXT, olderThan, readUpTo, seenChat, seenChats, sendPing, tellUnreadPings, type Chat, type ChatList, type Friend, type PingMessage } from '../api/gcomPing'
import { Page } from '../components/ui'
import { useStore } from '../state/store'
import { useUnsaved } from '../state/unsaved'
import { errorText, IconButton, initials, LinkedText, MailIcon, newKey, shortDate } from './gcom/mailParts'
import '../styles/mail.css'
import '../styles/ping.css'

const CHECK_MS = 4_000
/** A message on its way, or one that could not be sent. */
interface Waiting { key: string; to: string; text: string; failed: string }

const clock = (iso: string) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
function dayName(iso: string): string {
  const d = new Date(iso), yesterday = new Date()
  if (d.toDateString() === new Date().toDateString()) return 'Today'
  yesterday.setDate(yesterday.getDate() - 1)
  return d.toDateString() === yesterday.toDateString() ? 'Yesterday' : d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })
}

/** The newest page joined to what is on the screen, so older messages that were loaded stay. */
function join(old: Chat | null, next: Chat): Chat {
  if (!old || old.person.id !== next.person.id || !next.messages.length) return next
  const from = old.messages.findIndex((m) => m.id === next.messages[0].id)
  return from <= 0 ? next : { ...next, messages: [...old.messages.slice(0, from), ...next.messages], has_more: old.has_more }
}

/** S50 Ping (BR-MSG): quick chat with one person. Only the two of you can read it. */
export default function Ping() {
  const { account } = useStore()
  const [params, setParams] = useSearchParams()
  const openId = params.get('with') ?? ''
  const [list, setList] = useState<ChatList | null>(seenChats)
  const [people, setPeople] = useState<Contact[]>([])
  const [chat, setChat] = useState<Chat | null>(null)
  const [find, setFind] = useState('')
  const [error, setError] = useState('')
  const [texts, setTexts] = useState<Record<string, string>>({})
  const [waiting, setWaiting] = useState<Waiting[]>([])
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [below, setBelow] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  /** The reader is at the newest message, so the view follows new ones. */
  const atEnd = useRef(true)
  /** The distance from the end, kept while older messages are put above. */
  const hold = useRef<number | null>(null)
  const listTurn = useRef(0)
  const chatTurn = useRef(0)

  useUnsaved((Object.values(texts).some((t) => t.trim()) || waiting.length > 0) && 'Your message is not sent.')

  const loadList = useCallback(async () => {
    const turn = ++listTurn.current
    try {
      const next = await listChats()
      if (turn === listTurn.current) { setList(next); tellUnreadPings(next.unread); setError('') }
    } catch (e) { if (turn === listTurn.current) setError(errorText(e)) }
  }, [])
  const loadChat = useCallback(async () => {
    if (!openId) return
    const turn = ++chatTurn.current
    try {
      const next = await getChat(openId)
      if (turn === chatTurn.current) setChat((old) => join(old, next))
    } catch (e) { if (turn === chatTurn.current) setError(errorText(e)) }
  }, [openId])

  useEffect(() => { if (account) listPeople().then(setPeople, () => {}) }, [account])
  useEffect(() => { if (account) void loadList() }, [account, loadList])
  // What was seen last shows at once, and the newest follows.
  useEffect(() => {
    chatTurn.current++
    setChat(openId ? seenChat(openId) : null)
    setBelow(false); setError('')
    atEnd.current = true
    if (account) void loadChat()
    if (window.innerWidth >= 1024) input.current?.focus()
  }, [account, openId, loadChat])
  // New messages come in by themselves while the page is open.
  useEffect(() => {
    if (!account) return
    const check = () => { if (document.visibilityState === 'visible') { void loadList(); void loadChat() } }
    const timer = setInterval(check, CHECK_MS)
    document.addEventListener('visibilitychange', check)
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', check) }
  }, [account, loadList, loadChat])

  const shown = chat?.person.id === openId ? chat : null
  const messages = shown?.messages ?? []
  const mineWaiting = waiting.filter((w) => w.to === openId)
  const newest = messages[messages.length - 1]?.id
  const lastIn = [...messages].reverse().find((m) => !m.mine)

  // What is on the screen is read.
  const unreadIn = lastIn && !lastIn.read ? lastIn.id : ''
  useEffect(() => {
    if (!unreadIn || document.visibilityState !== 'visible') return
    readUpTo(openId, unreadIn).then((r) => {
      tellUnreadPings(r.unread)
      setChat((c) => c && { ...c, messages: c.messages.map((m) => (m.mine ? m : { ...m, read: true })) })
      setList((l) => l && { unread: r.unread, items: l.items.map((i) => (i.person.id === openId ? { ...i, unread: 0 } : i)) })
    }, () => {})
  }, [openId, unreadIn])

  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    if (hold.current !== null) { el.scrollTop = el.scrollHeight - hold.current; hold.current = null }
    else if (atEnd.current) el.scrollTop = el.scrollHeight
    else setBelow(true)
  }, [openId, newest, messages.length, mineWaiting.length])

  const toEnd = () => { atEnd.current = true; setBelow(false); box.current?.scrollTo({ top: box.current.scrollHeight }) }
  const scrolled = () => {
    const el = box.current!
    atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60
    if (atEnd.current) setBelow(false)
  }
  async function older() {
    if (!shown || loadingOlder) return
    setLoadingOlder(true)
    try {
      const more = await olderThan(openId, messages[0].id)
      setChat((c) => {
        if (c?.person.id !== more.person.id) return c
        hold.current = box.current ? box.current.scrollHeight - box.current.scrollTop : null
        return { ...c, messages: [...more.messages, ...c.messages], has_more: more.has_more }
      })
    } catch (e) { setError(errorText(e)) } finally { setLoadingOlder(false) }
  }

  async function deliver(w: Waiting) {
    setWaiting((all) => [...all.filter((x) => x.key !== w.key), { ...w, failed: '' }])
    try {
      const sent = await sendPing(w.to, w.key, w.text)
      chatTurn.current++ // a check that started before this message would hide it again
      setWaiting((all) => all.filter((x) => x.key !== w.key))
      setChat((c) => (c?.person.id === w.to && !c.messages.some((m) => m.id === sent.id) ? { ...c, messages: [...c.messages, sent].sort((a, b) => a.at.localeCompare(b.at)) } : c))
      void loadList()
    } catch (e) {
      // The same key goes with the next try, so the message can never arrive twice.
      setWaiting((all) => all.map((x) => (x.key === w.key ? { ...x, failed: errorText(e) } : x)))
    }
  }
  function send() {
    const text = (texts[openId] ?? '').trim()
    if (!text) return
    setTexts((t) => ({ ...t, [openId]: '' }))
    atEnd.current = true
    void deliver({ key: newKey(), to: openId, text, failed: '' })
  }

  if (!account) {
    return <Page code="S50" title="Ping" hideShare><p className="field-error" role="alert">Sign in with your GACT account to open Ping.</p></Page>
  }

  const words = find.trim().toLowerCase()
  const fits = (p: { name: string; title: string }) => `${p.name} ${p.title}`.toLowerCase().includes(words)
  const chats = (list?.items ?? []).filter((c) => fits(c.person))
  const known = new Set((list?.items ?? []).map((c) => c.person.id))
  const others = people.filter((p) => p.email.toLowerCase() !== account.email?.toLowerCase() && !known.has(p.id) && fits(p))
  const contact = people.find((p) => p.id === openId)
  const friend: Friend | undefined = shown?.person ?? list?.items.find((c) => c.person.id === openId)?.person ?? (contact && { id: contact.id, name: contact.name, title: contact.title, active: true })
  const open = (id: string) => setParams(id ? { with: id } : {})
  const text = texts[openId] ?? ''
  const lastMine = messages[messages.length - 1]?.mine && mineWaiting.length === 0 ? messages[messages.length - 1] : null

  const bubble = (m: PingMessage, i: number) => (
    <div key={m.id}>
      {(i === 0 || dayName(messages[i - 1].at) !== dayName(m.at)) && <p className="pg-day">{dayName(m.at)}</p>}
      <div className={`pg-msg ${m.mine ? 'mine' : ''}`}>
        <span className="sr-only">{m.mine ? 'You' : friend?.name}: </span>
        <p><LinkedText text={m.text} /></p>
        <small>{clock(m.at)}</small>
      </div>
    </div>
  )

  return (
    <Page code="S50" showHeader={false} floatingActions={false}>
      <div className={`pg ${openId ? 'pg-open' : ''}`}>
        <aside className="card pg-side" aria-label="People">
          <h1>Ping</h1>
          <input className="input" type="search" aria-label="Find a person" placeholder="Find a person" value={find} onChange={(e) => setFind(e.target.value)} />
          <div className="pg-people">
            {chats.map((c) => (
              <button key={c.person.id} type="button" className={`pg-person ${c.person.id === openId ? 'on' : ''} ${c.unread ? 'unread' : ''}`} aria-current={c.person.id === openId} onClick={() => open(c.person.id)}>
                <span className="pg-face" aria-hidden="true">{initials(c.person.name)}</span>
                <span className="pg-who"><strong>{c.person.name}</strong><small>{c.mine && 'You: '}{c.text}</small></span>
                <span className="pg-when"><small>{shortDate(c.at)}</small>{c.unread > 0 && <span className="nav-count" aria-label={`${c.unread} unread`}>{c.unread}</span>}</span>
              </button>
            ))}
            {others.length > 0 && chats.length > 0 && <h2>Start a chat</h2>}
            {others.map((p) => (
              <button key={p.id} type="button" className={`pg-person ${p.id === openId ? 'on' : ''}`} aria-current={p.id === openId} onClick={() => open(p.id)}>
                <span className="pg-face" aria-hidden="true">{initials(p.name)}</span>
                <span className="pg-who"><strong>{p.name}</strong><small>{p.title}</small></span>
              </button>
            ))}
            {!list && !error && <p className="late muted ml-pad" role="status">Loading…</p>}
            {words && chats.length + others.length === 0 && <p className="muted ml-pad">Nobody found for “{find}”.</p>}
          </div>
        </aside>

        <section className="card pg-chat" aria-label={friend ? `Chat with ${friend.name}` : 'Chat'}>
          {error && <p role="alert" className="field-error ml-pad">{error}</p>}
          {!openId ? <p className="ml-empty">Choose a person to chat with. Only the two of you can read it.</p> : (
            <>
              <header className="pg-head">
                <span className="pg-back"><IconButton icon="back" label="Back to people" onClick={() => open('')} /></span>
                {friend && <><span className="pg-face" aria-hidden="true">{initials(friend.name)}</span><span className="pg-who"><strong>{friend.name}</strong><small>{friend.title}</small></span></>}
              </header>
              <div className="pg-log" ref={box} onScroll={scrolled} role="log" aria-label="Messages" tabIndex={0}>
                {shown?.has_more && <p className="pg-day"><button type="button" className="btn btn-secondary btn-sm" disabled={loadingOlder} onClick={older}>{loadingOlder ? 'Loading…' : 'Show older messages'}</button></p>}
                {!shown && !error && <p className="late muted ml-pad" role="status">Loading…</p>}
                {shown && messages.length + mineWaiting.length === 0 && <p className="ml-empty">No messages yet. Say hello to {friend?.name}.</p>}
                {messages.map(bubble)}
                {mineWaiting.map((w) => (
                  <div key={w.key} className={`pg-msg mine ${w.failed ? 'failed' : 'sending'}`}>
                    <p>{w.text}</p>
                    {w.failed ? (
                      <small role="alert">Not sent. {w.failed} <button type="button" className="link-btn" onClick={() => deliver(w)}>Try again</button> <button type="button" className="link-btn" onClick={() => setWaiting((all) => all.filter((x) => x.key !== w.key))}>Remove</button></small>
                    ) : <small>Sending…</small>}
                  </div>
                ))}
                {lastMine && <p className="pg-seen">{lastMine.read ? 'Seen' : 'Sent'}</p>}
              </div>
              {below && <button type="button" className="btn btn-primary btn-sm pg-below" onClick={toEnd}>New messages ↓</button>}
              {friend && !friend.active ? <p className="muted ml-pad">{friend.name} can no longer get messages.</p> : (
                <form className="pg-write" onSubmit={(e) => { e.preventDefault(); send() }}>
                  <textarea
                    ref={input} className="input" rows={1} maxLength={MAX_TEXT} value={text} aria-label={`Message to ${friend?.name ?? 'this person'}`}
                    placeholder="Write a message" onChange={(e) => setTexts((t) => ({ ...t, [openId]: e.target.value }))}
                    onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send() } }}
                  />
                  <button type="submit" className="btn btn-primary" disabled={!text.trim()} aria-label="Send"><MailIcon name="sent" /><span className="pg-send">Send</span></button>
                </form>
              )}
            </>
          )}
        </section>
      </div>
    </Page>
  )
}
