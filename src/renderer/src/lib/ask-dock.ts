import { useSyncExternalStore } from 'react'

/**
 * Where a blocking question rests: the slot above one of the two composers.
 *
 * A question the agent asks (`desktop_ask_user`, or any extension's `select`)
 * used to arrive as a centered modal over a dimmed window. It belongs to the
 * conversation on screen, though, and the reader answers it from the input box
 * — so the card docks on that box instead: same column, same width, nothing
 * dimmed, and the transcript it is about stays readable.
 *
 * `ExtensionDialog` lives at the app root while the composers live deep in the
 * conversation branch, so the slot is found through this small store rather
 * than the component tree. A surface with no composer on screen (a desk page,
 * the side panel closed) simply has no host, and the dialog keeps its modal
 * presentation there.
 */
export type AskDockSurface = 'main' | 'side'

const hosts: Record<AskDockSurface, HTMLElement | null> = { main: null, side: null }
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

/** The slot a mounted composer hands over. */
export function setAskDockHost(surface: AskDockSurface, node: HTMLElement | null): void {
  if (hosts[surface] === node) return
  hosts[surface] = node
  emit()
}

/**
 * A host that goes away only clears its slot once React has finished the
 * commit: a remount detaches the old node and attaches the new one in the same
 * commit, and clearing first would drop the card back to a modal for a frame.
 */
export function releaseAskDockHost(surface: AskDockSurface, node: HTMLElement): void {
  if (hosts[surface] !== node) return
  queueMicrotask(() => {
    if (hosts[surface] === node) setAskDockHost(surface, null)
  })
}

export function askDockHost(surface: AskDockSurface): HTMLElement | null {
  return hosts[surface]
}

/** Notified whenever any slot is published or cleared. */
export function subscribeAskDock(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** The slot for that surface, or null while the surface has no composer. */
export function useAskDockHost(surface: AskDockSurface): HTMLElement | null {
  return useSyncExternalStore(
    subscribeAskDock,
    () => askDockHost(surface),
    () => null
  )
}

/**
 * Whether a question docks on the composer, and why not when it does not.
 *
 * A question is answered from the box it is about, so it docks on that box
 * instead of dimming the window. Everything else keeps the modal: an approval
 * or a plan review is about the app rather than one input, a question from
 * another conversation is not about what is on screen, and a second waiting
 * conversation is the modal's own switcher.
 *
 * **A conversation is its identity, not its key.** A draft is promoted to its
 * session file while it runs (`rekeyThread` aliases the two), and a question
 * that arrived before the promotion keeps the old key on its request — so the
 * same conversation showed up twice in the pending list, and its own question
 * fell back to a modal over the whole window. `resolve` folds those keys onto
 * one conversation before anything is counted.
 */
export type AskDockReason =
  | 'docked'
  | 'no-slot'
  | 'covered'
  | 'method'
  | 'approval'
  | 'other-conversation'
  | 'queue'

export interface AskDockInput {
  /** The composer's slot is on screen. */
  hasHost: boolean
  /** The conversation column is covered (a maximized panel, the floating inspector). */
  covered: boolean
  /** The request's method; only a plain `select` is a question about the box. */
  method?: string
  approval?: unknown
  /** The conversation the card would answer in, and the one on screen. */
  targetKey?: string
  activeKey?: string
  /** A side-chat target is on screen only while the side panel is open. */
  targetIsSide?: boolean
  sideChatOpen?: boolean
  /** The side chat's main conversation, when the target is a side session. */
  targetParentKey?: string
  /** Every conversation with a waiting request, by whatever key it is filed under. */
  pendingKeys: readonly string[]
  /** Resolves a thread key to the conversation it belongs to (draft -> file). */
  resolve?: (key: string) => string
}

export function askDockDecision(input: AskDockInput): { docked: boolean; reason: AskDockReason } {
  const resolve = input.resolve ?? ((key: string) => key)
  const same = (a?: string, b?: string): boolean =>
    Boolean(a && b && (a === b || resolve(a) === resolve(b)))
  const otherConversation = input.targetIsSide
    ? Boolean(!input.sideChatOpen || (input.targetParentKey && !same(input.targetParentKey, input.activeKey)))
    : Boolean(input.targetKey && !same(input.targetKey, input.activeKey))
  const waiting = new Set(
    input.pendingKeys
      .filter((key) => !same(key, input.activeKey) && !same(key, input.targetKey))
      .map((key) => resolve(key))
  )
  // The active conversation's own question docks even when it is filed under an
  // earlier key; only another conversation's waiting question needs the switcher.
  if (!input.hasHost) return { docked: false, reason: 'no-slot' }
  if (input.covered) return { docked: false, reason: 'covered' }
  if (input.method !== 'select') return { docked: false, reason: 'method' }
  if (input.approval) return { docked: false, reason: 'approval' }
  if (otherConversation) return { docked: false, reason: 'other-conversation' }
  if (waiting.size > 0) return { docked: false, reason: 'queue' }
  return { docked: true, reason: 'docked' }
}
