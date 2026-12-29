// What is not saved on the open page. LeaveGuard asks before the person leaves it.
import { useEffect, useId } from 'react'

const open = new Map<string, string>()

/** Says what would be lost, for example "Your changes to the BRD are not saved."; false when everything is saved. */
export function useUnsaved(what: string | false) {
  const id = useId()
  useEffect(() => {
    if (!what) return
    open.set(id, what)
    return () => { open.delete(id) }
  }, [id, what])
}

export const whatIsUnsaved = () => [...open.values()][0] ?? null
/** When the text was just saved, or the person chose to lose it. */
export const forgetUnsaved = () => open.clear()

let ask: ((then: () => void) => void) | null = null
export const setAsker = (f: typeof ask) => { ask = f }

/** For leaving in another way than opening a page, such as signing out: asks first when something is not saved. */
export function askBeforeLeaving(then: () => void) {
  if (whatIsUnsaved() && ask) ask(then)
  else then()
}
