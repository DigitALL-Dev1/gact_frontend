import { useState } from 'react'
import { Field, Modal } from '../../components/ui'

export const errorText = (e: unknown) => (e instanceof Error ? e.message : 'Something went wrong. Please try again.')
export const dayText = (iso: string) => new Date(iso).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

export interface DetailProps {
  intakeId: string
  owner: string
  ceo: boolean
  /** Called when the content is on the page. */
  onReady: () => void
  /** Called after an answer, or when the item turned out to have changed. */
  onChanged: () => void
}

/** Asks the CEO for the reason that goes back to the sender. */
export function ReasonModal({ open, title, label, action, danger = false, reader, onClose, onSubmit }: {
  open: boolean; title: string; label: string; action: string; danger?: boolean; reader: string; onClose: () => void; onSubmit: (reason: string) => void
}) {
  const [reason, setReason] = useState('')
  return (
    <Modal open={open} title={title} onClose={onClose}>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); if (reason.trim()) { onSubmit(reason.trim()); setReason('') } }}>
        <Field label={label} htmlFor="s04-reason"><textarea id="s04-reason" className="input" rows={4} maxLength={2000} value={reason} onChange={(e) => setReason(e.target.value)} required /></Field>
        <p className="small muted">{reader} will read this.</p>
        <div className="btn-row"><button type="submit" className={danger ? 'btn btn-danger' : 'btn btn-primary'} disabled={!reason.trim()}>{action}</button><button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button></div>
      </form>
    </Modal>
  )
}
