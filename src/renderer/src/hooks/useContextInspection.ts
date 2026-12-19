import { useEffect, useRef, type MouseEvent } from 'react'
import type { InspectorRequest } from '@shared/types'
import { transcriptAnchor } from '../lib/context-jump'
import { contextHit } from '../lib/context-hit'
import type { ThreadItem } from '../lib/thread'

/** Delegate on the main transcript only. A drag, double-click to select,
 * or interaction with a nested control must keep its usual meaning. */
export function useContextInspection(sessionKey: string, items: ThreadItem[]) {
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [sessionKey])

  return (event: MouseEvent<HTMLDivElement>) => {
    window.clearTimeout(timer.current)
    const target = event.target
    if (event.defaultPrevented || event.button !== 0 || event.detail > 1 ||
      event.shiftKey || event.metaKey || event.ctrlKey || event.altKey ||
      !(target instanceof Element) || !event.currentTarget.contains(target) ||
      window.getSelection()?.isCollapsed === false) return
    const id = contextHit(target)?.id
    if (!id) return
    const anchor = transcriptAnchor(items, id)
    if (!anchor) return
    timer.current = window.setTimeout(() => {
      if (!target.isConnected || window.getSelection()?.isCollapsed === false) return
      window.dispatchEvent(new CustomEvent<InspectorRequest>('pi:open-inspector', {
        detail: { tab: 'context', contextTarget: { sessionKey, anchor } }
      }))
    }, 240)
  }
}
