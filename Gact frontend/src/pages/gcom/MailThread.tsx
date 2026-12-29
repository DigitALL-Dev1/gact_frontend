import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { Badge, Sparkle } from '../../components/ui'
import { downloadFile, makeTask, readThread, type MailMessage, type Person, type Thread } from '../../api/gcomMail'
import { chooseProject } from '../../api/project'
import type { ExpressIntake } from '../../api/expressBrd'
import { useStore } from '../../state/store'
import { newMail, type ComposeStart } from './MailCompose'
import { errorText, FileChip, IconButton, initials, LinkedText, longDate, MailIcon, shortDate, splitQuote } from './mailParts'

const withPrefix = (prefix: string, subject: string) => (subject.toLowerCase().startsWith(prefix.toLowerCase()) ? subject : `${prefix} ${subject}`)
const addresses = (ps: Person[]) => [...new Set(ps.map((p) => p.email.toLowerCase()))]
export const projectName = (p: ExpressIntake) => { const n = p.problem.trim() || 'No problem statement yet'; return n.length > 40 ? `${n.slice(0, 39)}…` : n }

/** One conversation: every message, the AI's summary and jobs, and the buttons to answer. */
export function MailThread({ thread: t, me, projects, editable, onBack, onChange, onThread, onCompose }: {
  thread: Thread
  /** The address of the person signed in. */
  me: string
  projects: ExpressIntake[]
  editable: boolean
  onBack: () => void
  onChange: (what: 'archive' | 'inbox' | 'trash' | 'unread' | 'star' | 'delete' | { project: string }) => void
  onThread: (t: Thread) => void
  onCompose: (c: ComposeStart) => void
}) {
  const { toast } = useStore()
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const [busy, setBusy] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [jobProject, setJobProject] = useState('')
  useEffect(() => { setOpen({}); setError(null); setJobProject('') }, [t.id])
  const last = t.messages[t.messages.length - 1]
  const r = t.reading
  const project = jobProject || t.project_id || r?.project_id || (projects.length === 1 ? projects[0].id : '')
  const suggested = r?.project_id && !t.project_id ? projects.find((p) => p.id === r.project_id) : undefined

  async function run(key: string, work: () => Promise<Thread>, done?: string) {
    setBusy(key); setError(null)
    try { onThread(await work()); if (done) toast(done, 'green') } catch (e) { setError(errorText(e)) }
    setBusy('')
  }

  function answer(m: MailMessage, everybody: boolean) {
    const notMe = (list: string[]) => list.filter((a) => a !== me)
    const to = m.mine ? addresses(m.to) : [m.sender.email.toLowerCase()]
    const all = everybody ? notMe([...new Set([...to, ...addresses(m.to)])]) : to
    onCompose(newMail({ to: all.length ? all : to, cc: everybody ? notMe(addresses(m.cc)).filter((a) => !all.includes(a)) : [], subject: withPrefix('Re:', t.subject), reply_to: m.id, thread_id: t.id }))
  }
  const forward = (m: MailMessage) => onCompose(newMail({
    subject: withPrefix('Fwd:', t.subject), files: m.files,
    body: `\n\n---------- Forwarded email ----------\nFrom: ${m.sender.name} <${m.sender.email}>\nDate: ${longDate(m.at)}\nSubject: ${t.subject}\nTo: ${m.to.map((p) => p.name).join(', ')}\n\n${m.body}`,
  }))
  const many = last && new Set([last.sender.email, ...addresses(last.to), ...addresses(last.cc)].filter((a) => a.toLowerCase() !== me)).size > 1

  return (
    <article className="ml-thread" aria-label={t.subject}>
      <div className="ml-bar">
        <IconButton icon="back" label="Back to the list" onClick={onBack} />
        {t.place !== 'archive' && t.place !== 'trash' && <IconButton icon="archive" label="Archive" onClick={() => onChange('archive')} />}
        {t.place !== 'inbox' && <IconButton icon="inbox" label="Move to the inbox" onClick={() => onChange('inbox')} />}
        {t.place !== 'trash' ? <IconButton icon="trash" label="Move to the trash" onClick={() => onChange('trash')} /> : <button type="button" className="link-btn" onClick={() => onChange('delete')}>Delete for good</button>}
        <IconButton icon="unread" label="Mark as unread" onClick={() => onChange('unread')} />
        <button type="button" className={`ml-icon ml-star ${t.starred ? 'on' : ''}`} aria-pressed={t.starred} aria-label="Star" title="Star" onClick={() => onChange('star')}><MailIcon name="star" filled={t.starred} /></button>
        <span className="ml-grow" />
        {projects.length > 0 && (
          <select className="ml-project" aria-label="Project of this conversation" value={t.project_id} onChange={(e) => onChange({ project: e.target.value })}>
            <option value="">No project</option>
            {projects.map((p) => <option key={p.id} value={p.id}>{projectName(p)}</option>)}
            {t.project_id && !projects.some((p) => p.id === t.project_id) && <option value={t.project_id}>Another project</option>}
          </select>
        )}
      </div>
      <div className="ml-title"><h2>{t.subject}</h2>{t.outside && <Badge tone="amber">With people outside GACT</Badge>}
        <button type="button" className="btn btn-ai btn-sm" disabled={!!busy || !editable} onClick={() => void run('read', () => readThread(t.id))}><Sparkle /> {busy === 'read' ? 'Reading…' : r ? 'Read again' : 'Summary and jobs'}</button>
      </div>
      {error && <p role="alert" className="field-error ml-pad">{error}</p>}

      {r && (
        <section className="ml-reading" aria-label="AI summary">
          <p><strong>Summary by AI</strong>{t.reading_old && <span className="small muted"> · newer messages are not in it yet</span>}<br />{r.summary}</p>
          {suggested && <p>This looks like the project <strong>{projectName(suggested)}</strong>. <button type="button" className="link-btn" onClick={() => onChange({ project: suggested.id })}>Link it</button></p>}
          {r.jobs.length > 0 && <>
            <div className="ml-jobs-head"><strong>Jobs it found</strong>
              {projects.length > 0 && r.jobs.some((j) => !j.task) && <label className="small">Put them in <select value={project} onChange={(e) => setJobProject(e.target.value)}><option value="">Choose a project</option>{projects.map((p) => <option key={p.id} value={p.id}>{projectName(p)}</option>)}</select></label>}
            </div>
            <ul>{r.jobs.map((j) => (
              <li key={j.title}><span><strong>{j.title}</strong><small>{j.detail}</small></span>
                {j.task ? <Link className="badge badge-green" to="/build" onClick={() => t.project_id && chooseProject(t.project_id)}>Task {j.task}</Link>
                  : <button type="button" className="btn btn-secondary btn-sm" disabled={!!busy || !project || !editable} onClick={() => void run(j.title, () => makeTask(t.id, j.title, project), 'The job is on the Build monitor.')}>{busy === j.title ? 'Adding…' : 'Make a task'}</button>}
              </li>
            ))}</ul>
          </>}
        </section>
      )}

      <ol className="ml-messages">
        {t.messages.map((m) => {
          const shown = open[m.id] ?? m === last
          const [text, quote] = splitQuote(m.body)
          return (
            <li key={m.id} className={shown ? 'on' : ''}>
              <button type="button" className="ml-from" aria-expanded={shown} onClick={() => setOpen({ ...open, [m.id]: !shown })}>
                <span className="ml-face" aria-hidden="true">{initials(m.sender.name)}</span>
                <span className="ml-who"><strong>{m.mine ? 'You' : m.sender.name}</strong>{!m.sender.id && <span className="ml-out">{m.sender.email}, outside</span>}
                  <small>{shown ? `to ${m.to.map((p) => (p.email.toLowerCase() === me ? 'you' : p.name)).join(', ') || 'the shared mailbox'}${m.cc.length ? `, cc ${m.cc.map((p) => (p.email.toLowerCase() === me ? 'you' : p.name)).join(', ')}` : ''}` : text.slice(0, 120)}</small></span>
                <time dateTime={m.at} title={longDate(m.at)}>{shown ? longDate(m.at) : shortDate(m.at)}</time>
              </button>
              {shown && (
                <div className="ml-body">
                  <p>{text ? <LinkedText text={text} /> : <em className="muted">No text</em>}</p>
                  {quote && <details><summary aria-label="Show the older email below it">•••</summary><p className="muted"><LinkedText text={quote} /></p></details>}
                  {m.files.length > 0 && <div className="ml-files">{m.files.map((f) => <FileChip key={f.id} file={f} onOpen={() => downloadFile(f).catch((e) => setError(errorText(e)))} />)}</div>}
                </div>
              )}
            </li>
          )
        })}
      </ol>
      {last && editable && (
        <div className="ml-answer">
          <button type="button" className="btn btn-primary" onClick={() => answer(last, false)}><MailIcon name="reply" /> Reply</button>
          {many && <button type="button" className="btn btn-secondary" onClick={() => answer(last, true)}>Reply to all</button>}
          <button type="button" className="btn btn-secondary" onClick={() => forward(last)}><MailIcon name="forward" /> Forward</button>
        </div>
      )}
    </article>
  )
}
