import { useEffect, useRef, useState } from 'react'
import { useBlocker } from 'react-router-dom'
import { forgetUnsaved, setAsker, whatIsUnsaved } from '../state/unsaved'
import { Modal } from './ui'

/** Asks before the person leaves a page with unsaved text: by a link, the Back button, signing out or closing the tab. */
export function LeaveGuard() {
  const blocker = useBlocker(({ currentLocation, nextLocation }) => currentLocation.pathname !== nextLocation.pathname && !!whatIsUnsaved())
  const [then, setThen] = useState<(() => void) | null>(null)

  useEffect(() => {
    setAsker((f) => setThen(() => f))
    // The browser shows its own words when the tab is closed or reloaded.
    const warn = (e: BeforeUnloadEvent) => { if (whatIsUnsaved()) { e.preventDefault(); e.returnValue = '' } }
    window.addEventListener('beforeunload', warn)
    return () => { setAsker(null); window.removeEventListener('beforeunload', warn) }
  }, [])

  const open = blocker.state === 'blocked' || !!then
  // Kept from the moment it opens, so the words do not change under the reader.
  const what = useRef('')
  if (open) what.current = whatIsUnsaved() ?? what.current

  const stay = () => { setThen(null); if (blocker.state === 'blocked') blocker.reset() }
  const leave = () => {
    forgetUnsaved()
    setThen(null)
    if (blocker.state === 'blocked') blocker.proceed()
    then?.()
  }
  return (
    <Modal open={open} title="Leave this page?" onClose={stay}>
      <div className="stack">
        <p>{what.current} If you leave now, you lose this work.</p>
        <div className="btn-row">
          <button type="button" className="btn btn-primary" onClick={stay}>Stay here</button>
          <button type="button" className="btn btn-secondary" onClick={leave}>Leave without saving</button>
        </div>
      </div>
    </Modal>
  )
}
