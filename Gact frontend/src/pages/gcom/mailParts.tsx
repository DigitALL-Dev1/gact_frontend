// Small pieces shared by the inbox list, a conversation and the writing window.
import type { MailFile } from '../../api/gcomMail'

// The name of a new message. Not crypto.randomUUID: browsers offer it only on https and localhost.
export const newKey = () => '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, (c) => (Number(c) ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (Number(c) / 4)))).toString(16))

export const errorText = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong. Please try again.')

const PATHS = {
  star: 'M12 3l2.7 5.7 6.3.8-4.6 4.3 1.2 6.2L12 17l-5.6 3 1.2-6.2L3 9.5l6.3-.8z',
  inbox: 'M3 13h5l1.5 3h5L16 13h5M5 5h14l2 8v6H3v-6z',
  sent: 'M4 12l16-8-6 16-3-7z',
  drafts: 'M14 3H6v18h12V7zM14 3v4h4M9 13h6M9 17h4',
  archive: 'M3 4h18v5H3zM5 9v11h14V9M10 13h4',
  trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5M14 11v5',
  all: 'M3 6h18v12H3zM3 7l9 7 9-7',
  unread: 'M3 6h18v12H3zM3 7l9 7 9-7',
  back: 'M19 12H5M11 6l-6 6 6 6',
  reply: 'M10 7L4 12l6 5v-3c5 0 8 1 10 4 0-6-4-8-10-8z',
  forward: 'M14 7l6 5-6 5v-3c-5 0-8 1-10 4 0-6 4-8 10-8z',
  clip: 'M20 11l-8.5 8.5a5 5 0 0 1-7-7L13 4a3.4 3.4 0 0 1 4.8 4.8L9.5 17a1.7 1.7 0 0 1-2.4-2.4L15 7',
  refresh: 'M20 11a8 8 0 1 0-2 6M20 5v6h-6',
  pen: 'M4 20l1-4L16 5l3 3L8 19zM14 7l3 3',
  folder: 'M3 6h6l2 2h10v11H3z',
  left: 'M15 6l-6 6 6 6',
  right: 'M9 6l6 6-6 6',
} as const
export type MailIconName = keyof typeof PATHS

export function MailIcon({ name, size = 18, filled }: { name: MailIconName; size?: number; filled?: boolean }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill={filled ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={PATHS[name]} />
    </svg>
  )
}

export function IconButton({ icon, label, onClick, disabled }: { icon: MailIconName; label: string; onClick: () => void; disabled?: boolean }) {
  return <button type="button" className="ml-icon" title={label} aria-label={label} disabled={disabled} onClick={onClick}><MailIcon name={icon} /></button>
}

export const sizeText = (n: number) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`)

export function FileChip({ file, onOpen, onRemove }: { file: MailFile; onOpen?: () => void; onRemove?: () => void }) {
  const text = <><MailIcon name="clip" size={15} /><span className="ml-file-name">{file.name}</span><small>{sizeText(file.size)}</small></>
  return (
    <span className="ml-file">
      {onOpen ? <button type="button" onClick={onOpen} title={`Download ${file.name}`}>{text}</button> : <span>{text}</span>}
      {onRemove && <button type="button" className="ml-x" aria-label={`Remove ${file.name}`} onClick={onRemove}>×</button>}
    </span>
  )
}

/** Like Gmail: the time today, the day this year, otherwise the date. */
export function shortDate(iso: string): string {
  const d = new Date(iso), now = new Date()
  if (d.toDateString() === now.toDateString()) return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
  return d.toLocaleDateString('en-GB', d.getFullYear() === now.getFullYear() ? { day: 'numeric', month: 'short' } : { day: '2-digit', month: '2-digit', year: 'numeric' })
}
export const longDate = (iso: string) => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
export const initials = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join('') || '?'

/** Text with web addresses you can click. Emails are always shown as text, never as HTML. */
export function LinkedText({ text }: { text: string }) {
  return <>{text.split(/(https?:\/\/[^\s<>"]+[^\s<>".,;:!?)\]}'])/g).map((part, i) => (i % 2 ? <a key={i} href={part} target="_blank" rel="noopener noreferrer nofollow">{part}</a> : part))}</>
}

/** Splits an answer from the older email that mail programs copy below it. */
export function splitQuote(body: string): [string, string] {
  const lines = body.split('\n')
  const from = lines.findIndex((l, i) => /^On .{6,200}wrote:$/.test(l.trim()) || (/^On .{6,}/.test(l.trim()) && /wrote:$/.test(lines[i + 1]?.trim() ?? '')) || (l.startsWith('>') && lines.slice(i).every((x) => x.startsWith('>') || !x.trim())))
  return from > 0 ? [lines.slice(0, from).join('\n').trimEnd(), lines.slice(from).join('\n')] : [body, '']
}
