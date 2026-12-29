// Client for the approvals list (Gact backend/api/approvals.py): plans and releases sent to the CEO, and the answers.
import { useEffect, useState } from 'react'
import { ApiError, apiRequest, loadSession } from './gactAuth'
import { forgetApprovals } from './cache'

export interface Approval {
  kind: 'plan' | 'release'
  intake_id: string
  product: string
  owner: string
  /** "Normal plan" or "Version 1.0". */
  what: string
  cap: number | null
  /** Who sent it, or who answered it. */
  by: string
  at: string
  answer: 'approved' | 'changes' | 'rejected' | null
}
export interface Approvals { waiting: Approval[]; answered: Approval[] }

export const ANSWERS: Record<NonNullable<Approval['answer']>, { text: string; tone: 'green' | 'red' | 'amber' }> = {
  approved: { text: 'Approved', tone: 'green' }, changes: { text: 'Changes asked', tone: 'amber' }, rejected: { text: 'Rejected', tone: 'red' },
}

/** An account sees the kinds whose module it may open; null means the modules are not limited. */
export const mayApprove = (modules: string[] | null) => !modules || modules.includes('Design and invest') || modules.includes('Verify and test')

function read<T>(rest = ''): Promise<T> {
  const session = loadSession()
  if (!session) return Promise.reject(new ApiError('Sign in to see the approvals.', 401))
  return apiRequest<T>(`/api/gact/approvals${rest}`, { headers: { Authorization: `Bearer ${session.token}` } })
}

/** Everyone's for the CEO, otherwise your own. */
export const listApprovals = () => read<Approvals>()

const CHANGED = 'gact:approvals'
/** Call after sending or answering, so the number in the menu follows at once. */
export const tellApprovals = () => window.dispatchEvent(new Event(CHANGED))

/** The last number; another one means that the kept list is old. */
let last: number | null = null

/** How many wait for the CEO, checked every minute while the page is visible. */
export function useWaitingApprovals(on: boolean): number {
  const [waiting, setWaiting] = useState(0)
  useEffect(() => {
    if (!on) { setWaiting(0); return }
    // The menu stays quiet when the server cannot be reached; the page itself shows the error.
    const count = () => { if (loadSession()) read<{ waiting: number }>('/count').then((r) => {
      if (last !== null && last !== r.waiting) forgetApprovals()
      last = r.waiting
      setWaiting(r.waiting)
    }, () => {}) }
    const check = () => { if (document.visibilityState === 'visible') count() }
    count()
    const timer = setInterval(check, 60_000)
    window.addEventListener(CHANGED, count)
    document.addEventListener('visibilitychange', check)
    return () => { clearInterval(timer); window.removeEventListener(CHANGED, count); document.removeEventListener('visibilitychange', check) }
  }, [on])
  return waiting
}
