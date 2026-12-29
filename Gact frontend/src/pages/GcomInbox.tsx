import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { Page } from '../components/ui'
import {
  changeThreads, deleteThread, getThread, listDrafts, listPeople, listThreads, seenDrafts, seenThread, seenThreads, tellUnread,
  type Contact, type Draft, type Folder, type MailPage, type Thread, type ThreadRow, type ThreadsChange,
} from '../api/gcomMail'
import { listExpressIntakes, type ExpressIntake } from '../api/expressBrd'
import { useStore } from '../state/store'
import { MailCompose, newMail, type ComposeStart } from './gcom/MailCompose'
import { MailThread, projectName } from './gcom/MailThread'
import { errorText, IconButton, MailIcon, shortDate, type MailIconName } from './gcom/mailParts'
import '../styles/mail.css'

type Place = Folder | 'drafts'
const FOLDERS: { id: Place; name: string; icon: MailIconName; empty: string }[] = [
  { id: 'inbox', name: 'Inbox', icon: 'inbox', empty: 'Your inbox is empty. New emails show up here by themselves.' },
  { id: 'starred', name: 'Starred', icon: 'star', empty: 'Click the star of an email to find it here.' },
  { id: 'sent', name: 'Sent', icon: 'sent', empty: 'You have not sent an email yet.' },
  { id: 'drafts', name: 'Drafts', icon: 'drafts', empty: 'No drafts. Emails you start are kept here until you send them.' },
  { id: 'archive', name: 'Archive', icon: 'archive', empty: 'Archive an email to keep it out of your inbox.' },
  { id: 'all', name: 'All mail', icon: 'all', empty: 'No emails yet.' },
  { id: 'trash', name: 'Trash', icon: 'trash', empty: 'The trash is empty.' },
]
const CHECK_MS = 15_000

/** S49 GCOM Inbox (FR-GCM-06, 07): your own mailbox, like Gmail. AI helps when asked; a person presses Send. */
export default function GcomInbox() {
  const { account, can, toast } = useStore()
  const [params, setParams] = useSearchParams()
  const folder = (FOLDERS.find((f) => f.id === params.get('folder'))?.id ?? 'inbox') as Place
  const project = params.get('project') ?? ''
  const q = params.get('q') ?? ''
  const page = Math.max(1, Number(params.get('page')) || 1)
  const threadId = params.get('mail') ?? ''

  const [list, setList] = useState<MailPage | null>(null)
  const [drafts, setDrafts] = useState<Draft[]>([])
  const [thread, setThread] = useState<Thread | null>(null)
  const [people, setPeople] = useState<Contact[]>([])
  const [projects, setProjects] = useState<ExpressIntake[]>([])
  const [picked, setPicked] = useState<string[]>([])
  const [compose, setCompose] = useState<ComposeStart | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [search, setSearch] = useState(q)
  const [refreshing, setRefreshing] = useState(false)
  // The newest request wins, so a slow answer never replaces a newer one.
  const listTurn = useRef(0)
  const threadTurn = useRef(0)
  const me = account?.email?.toLowerCase() ?? ''
  const editable = can('edit')

  const go = (next: Record<string, string>) => setParams(Object.fromEntries(Object.entries(next).filter(([, v]) => v)))
  const place = { folder: folder === 'inbox' ? '' : folder, project, q, page: page > 1 ? String(page) : '' }

  const wanted = useMemo<Parameters<typeof listThreads>[0]>(() => ({ folder: folder === 'drafts' ? 'inbox' : project || q ? (folder === 'trash' ? 'trash' : 'all') : folder, project, q, page: folder === 'drafts' ? 1 : page }), [folder, project, q, page])

  const load = useCallback(async () => {
    const turn = ++listTurn.current
    try {
      const [next, saved] = await Promise.all([listThreads(wanted), folder === 'drafts' ? listDrafts() : Promise.resolve(null)])
      if (turn !== listTurn.current) return
      setList(next); if (saved) setDrafts(saved)
      setError(null); tellUnread(next.unread)
    } catch (e) { if (turn === listTurn.current) setError(errorText(e)) }
  }, [folder, wanted])

  const loadThread = useCallback(async () => {
    const turn = ++threadTurn.current
    if (!threadId) { setThread(null); return }
    try {
      const next = await getThread(threadId)
      if (turn === threadTurn.current) setThread(next)
    } catch (e) { if (turn === threadTurn.current) { setThread(null); setError(errorText(e)) } }
  }, [threadId])

  // What was seen last shows at once, and the newest follows.
  useEffect(() => { setList(seenThreads(wanted)); setDrafts((d) => seenDrafts() ?? d); setPicked([]); void load() }, [load, wanted])
  useEffect(() => { setThread(threadId ? seenThread(threadId) : null); void loadThread() }, [loadThread, threadId])
  useEffect(() => { setSearch(q) }, [q])
  useEffect(() => {
    listPeople().then(setPeople, () => {})
    listExpressIntakes().then(setProjects, () => {})
  }, [])
  // New email comes in by itself while the page is open.
  useEffect(() => {
    const check = () => { if (document.visibilityState === 'visible') { void load(); if (threadId) void loadThread() } }
    const timer = setInterval(check, CHECK_MS)
    document.addEventListener('visibilitychange', check)
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', check) }
  }, [load, loadThread, threadId])

  // Opening a conversation marks it as read, up to the newest message on the screen.
  const newest = thread?.messages[thread.messages.length - 1]?.id
  useEffect(() => {
    if (!thread?.unread || !newest) return
    changeThreads([thread.id], { unread: false, seen: newest }).then(() => { setThread((t) => (t && t.id === thread.id ? { ...t, unread: false } : t)); void load() }, () => {})
    // Only when another conversation or a new message is shown; marking as unread by hand must stay.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [thread?.id, newest])

  async function change(ids: string[], what: ThreadsChange, done?: string) {
    // Shown at once; the server's answer follows.
    setList((l) => l && { ...l, items: l.items.map((t) => (ids.includes(t.id) ? { ...t, ...what } : t)) })
    try { await changeThreads(ids, what); if (done) toast(done, 'green') } catch (e) { toast(errorText(e), 'red') }
    setPicked([])
    await load()
  }
  async function remove(ids: string[]) {
    if (!window.confirm(`Delete ${ids.length === 1 ? 'this conversation' : `${ids.length} conversations`} for good? You cannot get ${ids.length === 1 ? 'it' : 'them'} back.`)) return false
    try { await Promise.all(ids.map(deleteThread)); toast('Deleted for good.', 'green') } catch (e) { toast(errorText(e), 'red') }
    setPicked([])
    await load()
    return true
  }
  const back = () => go(place)
  async function changeOpen(t: Thread, what: Parameters<Parameters<typeof MailThread>[0]['onChange']>[0]) {
    if (what === 'delete') { if (await remove([t.id])) back(); return }
    if (what === 'star') { setThread({ ...t, starred: !t.starred }); return change([t.id], { starred: !t.starred }) }
    if (typeof what === 'object') { setThread({ ...t, project_id: what.project }); return change([t.id], { project_id: what.project }, what.project ? 'Linked to the project.' : 'Not linked to a project any more.') }
    back()
    if (what === 'unread') return change([t.id], { unread: true })
    return change([t.id], { place: what }, what === 'archive' ? 'Archived.' : what === 'trash' ? 'Moved to the trash.' : 'Moved to the inbox.')
  }

  const rows = list?.items ?? []
  const allPicked = rows.length > 0 && rows.every((t) => picked.includes(t.id))
  const chosen = rows.filter((t) => picked.includes(t.id))
  const title = q ? `Search: ${q}` : project ? (projects.find((p) => p.id === project) ? projectName(projects.find((p) => p.id === project)!) : 'Project') : FOLDERS.find((f) => f.id === folder)!.name
  const nameOf = (address: string) => people.find((p) => p.email.toLowerCase() === address)?.name ?? address
  const count = (f: Place) => (f === 'inbox' ? list?.unread : f === 'drafts' ? list?.drafts : 0) || 0

  if (!account) {
    return <Page code="S49" title="Inbox" hideShare><p className="field-error" role="alert">Sign in with your GACT account to open your mailbox.</p></Page>
  }
  return (
    <Page code="S49" showHeader={false} floatingActions={false}>
      <div className="ml-top">
        <h1>Inbox</h1>
        <form role="search" onSubmit={(e) => { e.preventDefault(); go({ q: search.trim(), folder: folder === 'trash' ? 'trash' : '' }) }}>
          <input className="input" type="search" aria-label="Search your emails" placeholder="Search your emails" maxLength={200} value={search} onChange={(e) => { setSearch(e.target.value); if (!e.target.value && q) go({}) }} />
        </form>
      </div>
      <div className="ml">
        <aside className="ml-side">
          <button type="button" className="btn btn-primary ml-new" disabled={!editable} onClick={() => setCompose(newMail())}><MailIcon name="pen" /> New email</button>
          <nav aria-label="Folders">
            {FOLDERS.map((f) => {
              const on = folder === f.id && !project && !q
              return <button key={f.id} type="button" className={on ? 'on' : ''} aria-current={on ? 'page' : undefined} onClick={() => go({ folder: f.id === 'inbox' ? '' : f.id })}><MailIcon name={f.icon} /><span>{f.name}</span>{count(f.id) > 0 && <b>{count(f.id)}</b>}</button>
            })}
          </nav>
          {projects.length > 0 && (
            <nav aria-label="Projects" className="ml-projects">
              <h2>Projects</h2>
              {projects.slice(0, 12).map((p) => <button key={p.id} type="button" className={project === p.id ? 'on' : ''} aria-current={project === p.id ? 'page' : undefined} title={p.problem} onClick={() => go({ project: p.id })}><MailIcon name="folder" /><span>{projectName(p)}</span></button>)}
            </nav>
          )}
        </aside>

        <section className="card ml-main" aria-label={title}>
          {error && <p role="alert" className="field-error ml-pad">{error}</p>}
          {threadId ? (thread ? (
            <MailThread thread={thread} me={me} projects={projects} editable={editable} onBack={back} onChange={(w) => void changeOpen(thread, w)} onThread={(t) => { setThread(t); void load() }} onCompose={setCompose} />
          ) : <div className="ml-bar"><IconButton icon="back" label="Back to the list" onClick={back} />{!error && <span className="muted" role="status">Opening…</span>}</div>) : <>
            <div className="ml-bar">
              {folder !== 'drafts' && <input type="checkbox" aria-label="Choose all on this page" checked={allPicked} disabled={!rows.length} onChange={() => setPicked(allPicked ? [] : rows.map((t) => t.id))} />}
              {chosen.length > 0 ? <>
                {folder !== 'trash' && folder !== 'archive' && <IconButton icon="archive" label="Archive" onClick={() => void change(picked, { place: 'archive' }, 'Archived.')} />}
                {(folder === 'trash' || folder === 'archive') && <IconButton icon="inbox" label="Move to the inbox" onClick={() => void change(picked, { place: 'inbox' }, 'Moved to the inbox.')} />}
                {folder === 'trash' ? <button type="button" className="link-btn" onClick={() => void remove(picked)}>Delete for good</button> : <IconButton icon="trash" label="Move to the trash" onClick={() => void change(picked, { place: 'trash' }, 'Moved to the trash.')} />}
                <button type="button" className="link-btn" onClick={() => void change(picked, { unread: !chosen.some((t) => t.unread) })}>{chosen.some((t) => t.unread) ? 'Mark as read' : 'Mark as unread'}</button>
                <span className="small muted">{chosen.length} chosen</span>
              </> : <>
                <IconButton icon="refresh" label="Look for new email" disabled={refreshing} onClick={() => { setRefreshing(true); void load().finally(() => setRefreshing(false)) }} />
                <strong className="ml-name">{title}</strong>
              </>}
              <span className="ml-grow" />
              {folder !== 'drafts' && list && list.total > 0 && <>
                <span className="small muted">{(page - 1) * list.size + 1}–{Math.min(page * list.size, list.total)} of {list.total}</span>
                {list.total > list.size && <><IconButton icon="left" label="Newer" disabled={page <= 1} onClick={() => go({ ...place, page: String(page - 1) })} /><IconButton icon="right" label="Older" disabled={page * list.size >= list.total} onClick={() => go({ ...place, page: String(page + 1) })} /></>}
              </>}
            </div>
            {!list ? !error && <p className="muted ml-pad late" role="status">Loading…</p>
              : folder === 'drafts' && !project && !q ? (drafts.length ? (
                <ul className="ml-list">{drafts.map((d) => (
                  <li key={d.key}><button type="button" className="ml-row draft" onClick={() => setCompose({ ...d, saved: true })}>
                    <span className="ml-people"><em>Draft</em> {d.to.map(nameOf).join(', ')}</span>
                    <span className="ml-line"><strong>{d.subject || '(no subject)'}</strong><span> – {d.body.slice(0, 140)}</span></span>
                    <time dateTime={d.updated_at}>{shortDate(d.updated_at)}</time>
                  </button></li>
                ))}</ul>
              ) : <Empty text={FOLDERS.find((f) => f.id === 'drafts')!.empty} />)
              : rows.length ? (
                <ul className="ml-list">{rows.map((t) => (
                  <Row key={t.id} row={t} picked={picked.includes(t.id)} sent={folder === 'sent'} project={t.project_id && t.project_id !== project ? projects.find((p) => p.id === t.project_id) : undefined}
                    onPick={() => setPicked((x) => (x.includes(t.id) ? x.filter((i) => i !== t.id) : [...x, t.id]))}
                    onStar={() => void change([t.id], { starred: !t.starred })}
                    onOpen={() => go({ ...place, mail: t.id })} />
                ))}</ul>
              ) : <Empty text={q ? 'No email has these words.' : project ? 'No email is linked to this project yet. Open an email and choose the project at the top.' : FOLDERS.find((f) => f.id === folder)!.empty} />}
          </>}
        </section>
      </div>
      {compose && <MailCompose key={compose.key} start={compose} people={people} outside={list?.outside_address ?? ''} onClose={() => setCompose(null)} onSaved={() => void load()}
        onSent={(r) => {
          setCompose(null)
          toast(r.refused.length ? `Sent, but the mail server did not accept ${r.refused.join(', ')}.` : 'Sent.', r.refused.length ? 'red' : 'green')
          void load(); if (threadId) void loadThread()
        }} />}
    </Page>
  )
}

const Empty = ({ text }: { text: string }) => <p className="ml-empty">{text}</p>

function Row({ row: t, picked, sent, project, onPick, onStar, onOpen }: { row: ThreadRow; picked: boolean; sent: boolean; project?: ExpressIntake; onPick: () => void; onStar: () => void; onOpen: () => void }) {
  return (
    <li className={`${t.unread ? 'unread' : ''} ${picked ? 'picked' : ''}`}>
      <input type="checkbox" aria-label={`Choose ${t.subject}`} checked={picked} onChange={onPick} />
      <button type="button" className={`ml-icon ml-star ${t.starred ? 'on' : ''}`} aria-pressed={t.starred} aria-label={`Star ${t.subject}`} onClick={onStar}><MailIcon name="star" filled={t.starred} /></button>
      <button type="button" className="ml-row" onClick={onOpen}>
        <span className="ml-people">{t.unread && <span className="sr-only">Unread. </span>}{sent && 'To: '}{t.people.join(', ')}{t.count > 1 && <small> {t.count}</small>}</span>
        <span className="ml-line">{project && <span className="ml-tag">{projectName(project)}</span>}<strong>{t.subject}</strong><span> – {t.snippet}</span></span>
        {t.has_files && <span className="ml-clip" title="Has files"><MailIcon name="clip" size={15} /></span>}
        <time dateTime={t.last_at}>{shortDate(t.last_at)}</time>
      </button>
    </li>
  )
}
