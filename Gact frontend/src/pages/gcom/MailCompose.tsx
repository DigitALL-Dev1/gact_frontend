import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { Sparkle } from '../../components/ui'
import { aiWrite, deleteDraft, MAX_FILE, removeFile, saveDraft, sendMail, uploadFile, type Contact, type MailFile } from '../../api/gcomMail'
import { errorText, FileChip, IconButton } from './mailParts'

export interface ComposeStart { key: string; to: string[]; cc: string[]; subject: string; body: string; files: MailFile[]; reply_to: string; thread_id: string; saved?: boolean }
// Not crypto.randomUUID: browsers offer it only on https and localhost.
const newKey = () => '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, (c) => (Number(c) ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (Number(c) / 4)))).toString(16))
export const newMail = (over: Partial<ComposeStart> = {}): ComposeStart => ({ key: newKey(), to: [], cc: [], subject: '', body: '', files: [], reply_to: '', thread_id: '', ...over })

const ADDRESS = /^[^@\s<>",;:]+@[^@\s<>",;:]+\.[^@\s<>",;:]+$/
type Fields = Pick<ComposeStart, 'to' | 'cc' | 'subject' | 'body' | 'files'>

/** The writing window. It saves a draft by itself; only the Send button sends. */
export function MailCompose({ start, people, outside, onClose, onSent, onSaved }: {
  start: ComposeStart
  people: Contact[]
  /** The shared address for people outside GACT, or empty when it is not set up. */
  outside: string
  onClose: () => void
  onSent: (r: { thread_id: string; refused: string[] }) => void
  onSaved: () => void
}) {
  const [f, setF] = useState<Fields>({ to: start.to, cc: start.cc, subject: start.subject, body: start.body, files: start.files })
  const [showCc, setShowCc] = useState(start.cc.length > 0)
  const [busy, setBusy] = useState<'send' | 'ai' | 'file' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(!!start.saved)
  const [wish, setWish] = useState('')
  const [before, setBefore] = useState<string | null>(null)
  const latest = useRef(f)
  latest.current = f
  // Whether something changed since the last save, and the saves on their way, which happen one after another.
  const dirty = useRef(false)
  const finished = useRef(false)
  const queue = useRef<Promise<unknown>>(Promise.resolve())
  const callbacks = useRef({ onSaved })
  callbacks.current = { onSaved }
  const picker = useRef<HTMLInputElement>(null)

  const change = (p: Partial<Fields>) => { dirty.current = true; setSaved(false); setF((x) => ({ ...x, ...p })) }

  const save = useCallback(() => {
    if (!dirty.current || finished.current) return queue.current
    dirty.current = false
    const d = latest.current
    queue.current = queue.current.then(async () => {
      if (finished.current) return
      try {
        await saveDraft(start.key, { to: d.to, cc: d.cc, subject: d.subject, body: d.body, files: d.files.map((x) => x.id), reply_to: start.reply_to, thread_id: start.thread_id })
        if (!dirty.current) setSaved(true)
        callbacks.current.onSaved()
      } catch (e) {
        dirty.current = true
        setError(`The draft could not be saved. ${errorText(e)}`)
      }
    })
    return queue.current
  }, [start])

  useEffect(() => {
    if (!dirty.current) return
    const t = setTimeout(() => void save(), 1200)
    return () => clearTimeout(t)
  }, [f, save])
  // Closing the window, or leaving the page, keeps the draft.
  useEffect(() => () => { void save() }, [save])

  const known = new Map(people.map((p) => [p.email.toLowerCase(), p]))
  const all = [...f.to, ...f.cc]
  const wrong = all.filter((a) => !ADDRESS.test(a))
  const strangers = all.filter((a) => ADDRESS.test(a) && !known.has(a))
  const problem = wrong.length ? `“${wrong[0]}” is not an email address.` : strangers.length && !outside ? `${strangers[0]} has no GACT account. Email to people outside GACT is not set up yet.` : null

  async function send() {
    if (!f.body.trim() && !f.files.length && !window.confirm('Send this email without any text?')) return
    setBusy('send'); setError(null)
    await queue.current
    finished.current = true
    try {
      onSent(await sendMail({ key: start.key, to: f.to, cc: f.cc, subject: f.subject, body: f.body, files: f.files.map((x) => x.id), reply_to: start.reply_to }))
    } catch (e) {
      finished.current = false
      dirty.current = true
      void save()
      setError(errorText(e)); setBusy(null)
    }
  }

  async function attach(list: FileList | null) {
    if (!list?.length) return
    setBusy('file'); setError(null)
    for (const file of [...list]) {
      if (latest.current.files.length >= 10) { setError('An email can have 10 files at most.'); break }
      if (file.size > MAX_FILE) { setError(`${file.name} is too big. A file can be 5 MB at most.`); continue }
      try {
        const up = await uploadFile(file)
        latest.current = { ...latest.current, files: [...latest.current.files, up] }
        change({ files: latest.current.files })
      } catch (e) { setError(`${file.name}: ${errorText(e)}`) }
    }
    if (picker.current) picker.current.value = ''
    setBusy(null)
  }

  async function detach(id: string) {
    change({ files: f.files.filter((x) => x.id !== id) })
    // The draft is saved without the file first; then the file itself can go, unless a sent email uses it.
    setTimeout(() => void save().then(() => removeFile(id).catch(() => {})), 0)
  }

  async function write() {
    setBusy('ai'); setError(null)
    try {
      const own = f.body.trim()
      const r = await aiWrite({ thread_id: start.thread_id || undefined, wish: wish.trim() || undefined, text: own || undefined })
      setBefore(f.body)
      change({ body: r.body, ...(f.subject.trim() ? {} : { subject: r.subject }) })
      setWish('')
    } catch (e) { setError(errorText(e)) }
    setBusy(null)
  }

  async function discard() {
    if ((f.body.trim() || f.files.length) && !window.confirm('Throw this draft away?')) return
    finished.current = true
    await queue.current
    try { await deleteDraft(start.key) } catch { /* it stays in Drafts */ }
    onSaved(); onClose()
  }

  const locked = busy === 'send'
  return (
    <section className="ml-compose" role="dialog" aria-label={start.reply_to ? 'Reply' : 'New email'} onKeyDown={(e) => { if (e.key === 'Escape' && !e.defaultPrevented) onClose(); if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && all.length && !problem && !busy) void send() }}>
      <header><strong>{start.reply_to ? 'Reply' : 'New email'}</strong><span className="small" role="status">{saved ? 'Saved in Drafts' : ''}</span><button type="button" className="ml-x" aria-label="Close and keep the draft" title="Close and keep the draft" onClick={onClose}>×</button></header>
      <div className="ml-compose-body">
        <Recipients label="To" value={f.to} people={people} disabled={locked} autoFocus={!start.to.length} onChange={(to) => change({ to })} extra={!showCc && <button type="button" className="link-btn" onClick={() => setShowCc(true)}>Cc</button>} />
        {showCc && <Recipients label="Cc" value={f.cc} people={people} disabled={locked} autoFocus={!start.cc.length} onChange={(cc) => change({ cc })} />}
        <input className="ml-subject" aria-label="Subject" placeholder="Subject" maxLength={300} value={f.subject} disabled={locked} onChange={(e) => change({ subject: e.target.value })} />
        <textarea className="ml-text" aria-label="Message" placeholder="Write your email" maxLength={50000} value={f.body} disabled={locked || busy === 'ai'} autoFocus={start.to.length > 0} onChange={(e) => change({ body: e.target.value })} />
        {f.files.length > 0 && <div className="ml-files">{f.files.map((x) => <FileChip key={x.id} file={x} onRemove={locked ? undefined : () => void detach(x.id)} />)}</div>}
      </div>
      <form className="ml-ai" onSubmit={(e) => { e.preventDefault(); void write() }}>
        <Sparkle />
        <input aria-label="Tell the AI what to write" placeholder={start.thread_id ? 'AI: what should the reply say? Or leave it empty' : 'AI: say in a few words what to write'} maxLength={2000} value={wish} disabled={!!busy} onChange={(e) => setWish(e.target.value)} />
        <button className="btn btn-ai btn-sm" disabled={!!busy || !(wish.trim() || start.thread_id || f.body.trim())}>{busy === 'ai' ? 'Writing…' : f.body.trim() ? 'Rewrite' : 'Write it'}</button>
        {before !== null && busy !== 'ai' && <button type="button" className="link-btn" onClick={() => { change({ body: before }); setBefore(null) }}>Undo</button>}
      </form>
      {(error || problem) && <p role="alert" className="field-error">{error ?? problem}</p>}
      {!problem && strangers.length > 0 && <p className="small muted ml-note">{strangers.length === 1 ? `${strangers[0]} is` : `${strangers.length} people are`} outside GACT. This goes out from {outside}.</p>}
      <footer>
        <button type="button" className="btn btn-primary" disabled={!!busy || !f.to.length || !!problem} onClick={() => void send()}>{locked ? 'Sending…' : 'Send'}</button>
        <input ref={picker} type="file" multiple hidden aria-label="Choose files" onChange={(e) => void attach(e.target.files)} />
        <IconButton icon="clip" label={busy === 'file' ? 'Adding the file…' : 'Attach files, 5 MB each'} disabled={!!busy} onClick={() => picker.current?.click()} />
        {busy === 'file' && <span className="small muted" role="status">Adding the file…</span>}
        <span className="ml-grow" />
        <IconButton icon="trash" label="Throw the draft away" disabled={!!busy} onClick={() => void discard()} />
      </footer>
    </section>
  )
}

/** Names and addresses as chips, with suggestions from the people in GACT. */
function Recipients({ label, value, people, disabled, autoFocus, onChange, extra }: { label: string; value: string[]; people: Contact[]; disabled: boolean; autoFocus: boolean; onChange: (v: string[]) => void; extra?: React.ReactNode }) {
  const id = useId()
  const [text, setText] = useState('')
  const [open, setOpen] = useState(false)
  const [at, setAt] = useState(0)
  const q = text.trim().toLowerCase()
  const found = open ? people.filter((p) => !value.includes(p.email.toLowerCase()) && (!q || p.name.toLowerCase().includes(q) || p.email.toLowerCase().includes(q))).slice(0, 6) : []
  const nameOf = (a: string) => people.find((p) => p.email.toLowerCase() === a)?.name
  const add = (raw: string) => {
    // Also takes a pasted list such as "Mary <mary@x.com>, ali@y.com".
    const parts = raw.split(/[,;\n]+/).map((x) => (x.match(/<([^>]+)>/)?.[1] ?? x).trim().toLowerCase()).filter(Boolean)
    if (parts.length) onChange([...new Set([...value, ...parts])].slice(0, 30))
    setText(''); setAt(0)
  }
  return (
    <div className="ml-to" onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) { setOpen(false); if (text.trim()) add(text) } }}>
      <label htmlFor={id}>{label}</label>
      <div className="ml-chips">
        {value.map((a) => (
          <span key={a} className={`ml-chip ${ADDRESS.test(a) ? (nameOf(a) ? '' : 'out') : 'bad'}`} title={a}>{nameOf(a) ?? a}<button type="button" className="ml-x" aria-label={`Remove ${nameOf(a) ?? a}`} disabled={disabled} onClick={() => onChange(value.filter((x) => x !== a))}>×</button></span>
        ))}
        <input
          id={id} role="combobox" aria-expanded={found.length > 0} aria-controls={`${id}-list`} aria-activedescendant={found[at] ? `${id}-${at}` : undefined} autoComplete="off" autoFocus={autoFocus} disabled={disabled} value={text}
          onFocus={() => setOpen(true)} onChange={(e) => { setText(e.target.value); setOpen(true); setAt(0) }}
          onPaste={(e) => { const t = e.clipboardData.getData('text'); if (/[,;\n]/.test(t)) { e.preventDefault(); add(t) } }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown' && found.length) { e.preventDefault(); setAt((at + 1) % found.length) }
            else if (e.key === 'ArrowUp' && found.length) { e.preventDefault(); setAt((at + found.length - 1) % found.length) }
            else if (e.key === 'Escape' && found.length) { e.preventDefault(); setOpen(false) }
            else if ((e.key === 'Enter' && !e.ctrlKey && !e.metaKey) || e.key === ',' || e.key === ';') { e.preventDefault(); if (q && found[at] && e.key === 'Enter') add(found[at].email); else if (q) add(text) }
            else if (e.key === 'Tab' && q && found[at]) add(found[at].email)
            else if (e.key === 'Backspace' && !text && value.length) onChange(value.slice(0, -1))
          }}
        />
      </div>
      {extra}
      {found.length > 0 && (
        <ul id={`${id}-list`} role="listbox" aria-label="People" className="ml-suggest">
          {found.map((p, i) => <li key={p.id} id={`${id}-${i}`} role="option" aria-selected={i === at} onMouseDown={(e) => { e.preventDefault(); add(p.email) }}><strong>{p.name}</strong><small>{p.title}{p.title && ' · '}{p.email}</small></li>)}
        </ul>
      )}
    </div>
  )
}
