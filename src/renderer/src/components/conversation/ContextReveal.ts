import { createContext, useLayoutEffect } from 'react'
import type { ContextDestination } from '../../lib/context-jump'
import { writeProcessOpen, writeToolOpen } from '../../lib/view-state'

/** Present only in the selected turn for one commit. Each matching fold
 * opens on that render, then retains its normal, user-toggleable state. */
export const ContextReveal = createContext<ContextDestination | null>(null)

export function useRevealDisclosure(
  reveal: boolean,
  setOpen: (value: boolean) => void,
  threadKey: string,
  id: string,
  kind: 'process' | 'tool' | 'bash'
) {
  useLayoutEffect(() => {
    if (!reveal) return
    setOpen(true)
    if (kind === 'process') writeProcessOpen(threadKey, id, true)
    if (kind === 'tool') writeToolOpen(threadKey, id, true)
  }, [reveal, setOpen, threadKey, id, kind])
}
