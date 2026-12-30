import { memo, useCallback, useEffect, useRef } from 'react'
import { draftKeyOf, resolveThreadKey, useAppStore } from '../../store/useAppStore'
import { ConversationScopeProvider } from '../../lib/conversation-scope'
import type {
  SideChatOpenRequest,
  SideChatReferenceInput
} from '../../lib/side-chat-context'
import { SideChatHeader } from './SideChatHeader'
import { SideChatEmptyState } from './SideChatEmptyState'
import { SideChatRefChip } from './SideChatRefChip'
import { Thread } from '../Thread'
import { Composer } from '../Composer'
import '../../styles/side-chat.css'

export interface SideChatPanelProps {
  active: boolean
  request: SideChatOpenRequest | null
  onClose?: () => void
}

/** One frozen list for the common "no reference attached" case. */
const EMPTY_REFERENCES: never[] = []

function focusSideComposer(): void {
  requestAnimationFrame(() => {
    window.dispatchEvent(
      new CustomEvent('pi:focus-composer', { detail: { target: 'side' } })
    )
  })
}

export const SideChatPanel = memo(function SideChatPanel({
  active,
  request
}: SideChatPanelProps) {
  const sideSessionKey = useAppStore((state) => state.sideSessionKey)
  const showThread = useAppStore((state) => {
    const key = state.sideSessionKey
    if (!key) return false
    if (state.hydratingSessions?.[key]) return true
    const thread = state.threads[key]
    if (!thread) return false
    const runOpen = thread.isStreaming || !thread.run.settled
    return thread.items.length > 0 || runOpen || Boolean(thread.error)
  })
  const references = useAppStore((state) => {
    const key = state.sideSessionKey
    return (key ? state.sideQuotes[key] : undefined) ?? EMPTY_REFERENCES
  })
  const removeSideReference = useAppStore((state) => state.removeSideReference)
  const ensureSideChatForActiveMain = useAppStore(
    (state) => state.ensureSideChatForActiveMain
  )
  const clearActiveSideChat = useAppStore((state) => state.clearActiveSideChat)
  const attachSideReference = useAppStore((state) => state.attachSideReference)
  const sendSidePrompt = useAppStore((state) => state.sendSidePrompt)
  const insertIntoComposer = useAppStore((state) => state.insertIntoComposer)

  const handledSeqRef = useRef(0)
  const refsTrayRef = useRef<HTMLDivElement>(null)

  // Ensure the bound Side Chat slot is resolved whenever the panel becomes active.
  useEffect(() => {
    if (!active) return
    void ensureSideChatForActiveMain()
  }, [active, ensureSideChatForActiveMain])

  // Process the requests that open this panel (`/side <q>`, a jump to a
  // conversation that is waiting on an answer). Nothing stages a prepared
  // prompt here any more: a side chat starts with what the reader types.
  useEffect(() => {
    if (!active || !request || request.seq === handledSeqRef.current) return
    handledSeqRef.current = request.seq

    // Capture the originating Main conversation before any await so a tab
    // hide or Main switch mid-flight never drops an accepted `/side` prompt,
    // restores a failed one into another conversation's composer, or steals
    // focus into a different Main conversation's Side Chat.
    const originMainKey = draftKeyOf(useAppStore.getState())
    let focusAllowed = true
    const canFocusSide = (): boolean => {
      if (!focusAllowed) return false
      const latest = useAppStore.getState()
      const canonicalOrigin = originMainKey ? resolveThreadKey(originMainKey) : ''
      return !canonicalOrigin || resolveThreadKey(draftKeyOf(latest)) === canonicalOrigin
    }
    void (async () => {
      let resolvedKey: string | undefined
      try {
        resolvedKey = await ensureSideChatForActiveMain()
      } catch {
        resolvedKey = undefined
      }
      if (!resolvedKey) {
        const latest = useAppStore.getState()
        const canonicalOrigin = originMainKey ? resolveThreadKey(originMainKey) : ''
        const bound = canonicalOrigin
          ? (latest.sideByMainKey[canonicalOrigin] ?? latest.sideByMainKey[originMainKey])
          : undefined
        const sameMain =
          !canonicalOrigin || resolveThreadKey(draftKeyOf(latest)) === canonicalOrigin
        resolvedKey = bound || (sameMain ? latest.sideSessionKey : undefined)
      }

      if (request.reference && resolvedKey) {
        attachSideReference(request.reference as SideChatReferenceInput, resolvedKey)
      }

      if (request.prompt?.trim()) {
        const cleanPrompt = request.prompt.trim()
        if (request.autoSubmit) {
          let accepted = false
          if (resolvedKey) {
            try {
              accepted = await sendSidePrompt(cleanPrompt, { sideSessionKey: resolvedKey })
            } catch {
              accepted = false
            }
          }
          // `/side <question>` clears the main composer when the command is
          // accepted. A side chat that cannot take the prompt (Pi refuses to
          // start, the send is cancelled) must put it back into the Main
          // conversation it came from, or the only copy left is the error
          // notice on a conversation that never ran.
          if (!accepted) {
            insertIntoComposer(cleanPrompt, 'append', originMainKey || undefined)
          }
          if (request.focus && canFocusSide()) focusSideComposer()
          return
        }
        if (resolvedKey) {
          insertIntoComposer(cleanPrompt, 'append', resolvedKey)
        }
        if (canFocusSide()) focusSideComposer()
        return
      }

      if ((request.focus || request.reference) && canFocusSide()) {
        focusSideComposer()
      }
    })()

    return () => {
      focusAllowed = false
    }
  }, [
    active,
    attachSideReference,
    ensureSideChatForActiveMain,
    insertIntoComposer,
    request,
    sendSidePrompt
  ])

  const handleClear = useCallback(() => {
    return clearActiveSideChat().then(() => {
      focusSideComposer()
    })
  }, [clearActiveSideChat])

  const handleRemoveReference = useCallback(
    (id: string) => {
      const removedIndex = references.findIndex((ref) => ref.id === id)
      removeSideReference(id, sideSessionKey ?? undefined)
      requestAnimationFrame(() => {
        const removes = [
          ...(refsTrayRef.current?.querySelectorAll<HTMLButtonElement>('.side-ref-chip__remove') ?? [])
        ]
        if (removes.length > 0) {
          removes[Math.min(Math.max(0, removedIndex), removes.length - 1)]?.focus()
          return
        }
        focusSideComposer()
      })
    },
    [references, removeSideReference, sideSessionKey]
  )

  return (
    <div
      data-conversation-surface="side"
      className="side-chat"
      data-active={active || undefined}
    >
      {/* The side chat is a parallel conversation, not a second kind of chat:
          it reads with the main conversation's own transcript and writes with
          its own composer, so the two panes cannot drift apart again. The
          scope is what makes those components render the side session. */}
      <ConversationScopeProvider surface="side" sessionKey={sideSessionKey}>
        <SideChatHeader sideSessionKey={sideSessionKey} onClear={handleClear} />
        {showThread ? <Thread /> : <SideChatEmptyState />}
        {references.length > 0 ? (
          <div ref={refsTrayRef} className="side-chat__refs side-chat__refs-tray">
            {references.map((reference) => (
              <SideChatRefChip
                key={reference.id}
                reference={reference}
                onRemove={handleRemoveReference}
              />
            ))}
          </div>
        ) : null}
        <Composer />
      </ConversationScopeProvider>
    </div>
  )
})
