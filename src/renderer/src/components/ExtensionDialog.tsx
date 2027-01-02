import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowUpRight, ListChecks, MessageCircleQuestion, Pencil, TriangleAlert } from 'lucide-react'
import {
  isSideSessionKey,
  PLAN_REVIEW_TITLE,
  type ExtensionUiRequest,
  type SessionMeta,
  type ToolApproval
} from '@shared/types'
import { askChoiceOf } from '@shared/ask-choice'
import {
  draftKeyOf,
  extensionUiReceivedAt,
  resolveThreadKey,
  useAppStore,
  type AppStore,
  type SessionThread
} from '../store/useAppStore'
import { askDockDecision, useAskDockHost } from '../lib/ask-dock'
import { useDialogFocus } from '../hooks/useDialogFocus'
import { useT } from '../lib/i18n'
import { activeConversationTitle, listPendingUiSessions } from '../lib/live-sessions'
import { dispatchOpenSideChat } from '../lib/side-chat-context'
import { basename } from '../lib/path'
import { Markdown } from './Markdown'
import { findSessionMeta } from './RunStatusRow'

function pendingUiSignature(threads: Readonly<Record<string, SessionThread>>): string {
  let sig = ''
  for (const key in threads) {
    const thread = threads[key]
    const count = thread.uiRequests?.length || (thread.uiRequest ? 1 : 0)
    if (count > 0) sig += `${key}:${thread.uiRequests?.[0]?.id ?? thread.uiRequest?.id ?? ''}:${count}|`
  }
  return sig
}

let cachedPendingMetaVersion = -1
let cachedPendingActiveUi: ExtensionUiRequest | undefined
let cachedPendingSideUi: ExtensionUiRequest | undefined
let cachedPendingSig = ''

function selectPendingUiSignature(state: AppStore): string {
  const sideUi = state.sideSessionKey ? state.threads[state.sideSessionKey]?.uiRequest : undefined
  if (
    state.threadsMetaVersion > 0 &&
    state.threadsMetaVersion === cachedPendingMetaVersion &&
    state.uiRequest === cachedPendingActiveUi &&
    sideUi === cachedPendingSideUi
  ) {
    return cachedPendingSig
  }
  cachedPendingMetaVersion = state.threadsMetaVersion
  cachedPendingActiveUi = state.uiRequest
  cachedPendingSideUi = sideUi
  cachedPendingSig = pendingUiSignature(state.threads)
  return cachedPendingSig
}

let cachedTitleSessions: readonly SessionMeta[] | undefined
let cachedTitleMetaVersion = -1
let cachedTitleKey: string | undefined
let cachedTitleSessionName: string | undefined
let cachedTitleValue = ''

function selectActiveConversationTitle(state: AppStore): string {
  const key = state.activeSessionFile ?? state.draftId
  const sessionName = state.piState?.sessionName
  if (
    state.threadsMetaVersion > 0 &&
    state.threadsMetaVersion === cachedTitleMetaVersion &&
    state.sessions === cachedTitleSessions &&
    key === cachedTitleKey &&
    sessionName === cachedTitleSessionName
  ) {
    return cachedTitleValue
  }
  cachedTitleSessions = state.sessions
  cachedTitleMetaVersion = state.threadsMetaVersion
  cachedTitleKey = key
  cachedTitleSessionName = sessionName
  cachedTitleValue = activeConversationTitle(state.sessions, state.threads, key)
  return cachedTitleValue
}

/** Map an unmodified 1-9 digit press in a choice listbox to its 0-based option index. */
export function choiceOptionIndexForDigit(key: string, optionCount: number): number | null {
  if (!/^[1-9]$/.test(key)) return null
  const index = Number(key) - 1
  return index < optionCount ? index : null
}

const APPROVAL_PREVIEW_MAX_LINES = 24
const APPROVAL_PREVIEW_MAX_CHARS = 1600
const APPROVAL_EDIT_MAX_HUNKS = 4
const APPROVAL_EDIT_MAX_SIDE_LINES = 12

export type ApprovalPreviewModel =
  | { kind: 'command'; command: string }
  | {
      kind: 'edit'
      path: string
      edits: { oldText: string; newText: string }[]
      totalEdits: number
    }
  | {
      kind: 'write'
      path: string
      lineCount: number
      preview: string
      truncated: boolean
    }
  | { kind: 'raw' }

function clipPreviewLines(text: string, maxLines: number, maxChars: number): { text: string; truncated: boolean } {
  const lines = text.split(/\r?\n/)
  let truncated = lines.length > maxLines
  let body = (truncated ? lines.slice(0, maxLines) : lines).join('\n')
  if (body.length > maxChars) {
    body = body.slice(0, maxChars)
    truncated = true
  }
  return { text: body, truncated }
}

/**
 * Turn a tool approval's raw arguments into a scannable preview for built-in
 * shell and file tools so the reader can judge an action without decoding
 * escaped JSON strings.
 */
export function summarizeApprovalInput(
  toolName: string,
  input: Record<string, unknown> | undefined
): ApprovalPreviewModel {
  const args = input ?? {}
  if (toolName === 'bash' || toolName === 'powershell') {
    const command = typeof args.command === 'string' ? args.command.trim() : ''
    if (command) return { kind: 'command', command }
  }
  if (toolName === 'edit') {
    // Pi's primary edit tool names its file `path`; the beta one (the
    // Anthropic-shaped schema it also ships) names it `file_path`.
    const path = typeof args.path === 'string'
      ? args.path.trim()
      : typeof args.file_path === 'string'
        ? args.file_path.trim()
        : ''
    if (path) {
      const pairs: { oldText: string; newText: string }[] = []
      if (Array.isArray(args.edits)) {
        for (const entry of args.edits) {
          if (!entry || typeof entry !== 'object') continue
          const typed = entry as { oldText?: unknown; newText?: unknown }
          const oldText = typeof typed.oldText === 'string' ? typed.oldText : ''
          const newText = typeof typed.newText === 'string' ? typed.newText : ''
          if (oldText || newText) pairs.push({ oldText, newText })
        }
      } else if (typeof args.oldText === 'string' || typeof args.newText === 'string') {
        pairs.push({
          oldText: typeof args.oldText === 'string' ? args.oldText : '',
          newText: typeof args.newText === 'string' ? args.newText : ''
        })
      } else if (typeof args.old_string === 'string' || typeof args.new_string === 'string') {
        pairs.push({
          oldText: typeof args.old_string === 'string' ? args.old_string : '',
          newText: typeof args.new_string === 'string' ? args.new_string : ''
        })
      }
      return {
        kind: 'edit',
        path,
        edits: pairs.slice(0, APPROVAL_EDIT_MAX_HUNKS),
        totalEdits: pairs.length
      }
    }
  }
  if (toolName === 'write') {
    const path = typeof args.path === 'string'
      ? args.path.trim()
      : typeof args.file_path === 'string'
        ? args.file_path.trim()
        : ''
    if (path && typeof args.content === 'string') {
      const lineCount = args.content === '' ? 0 : args.content.split(/\r?\n/).length
      const clipped = clipPreviewLines(args.content, APPROVAL_PREVIEW_MAX_LINES, APPROVAL_PREVIEW_MAX_CHARS)
      return {
        kind: 'write',
        path,
        lineCount,
        preview: clipped.text,
        truncated: clipped.truncated
      }
    }
  }
  return { kind: 'raw' }
}

const ApprovalPreview = memo(function ApprovalPreview({ approval }: { approval: ToolApproval }) {
  const t = useT()
  const [showRaw, setShowRaw] = useState(false)
  const summary = useMemo(
    () => summarizeApprovalInput(approval.toolName, approval.input),
    [approval.toolName, approval.input]
  )
  const rawJson = useMemo(
    () => (summary.kind === 'raw' || showRaw ? JSON.stringify(approval.input, null, 2) : ''),
    [summary.kind, showRaw, approval.input]
  )

  return (
    <div className="modal__approval">
      <div className="modal__approval-head">
        <strong>{approval.toolName}</strong>
        {summary.kind !== 'raw' ? (
          <button
            type="button"
            className="modal__approval-toggle"
            aria-expanded={showRaw}
            onClick={() => setShowRaw((open) => !open)}
          >
            {t('Details')}
          </button>
        ) : null}
      </div>
      {approval.workerName ? (
        <div className="modal__approval-cwd">
          <span>{t('Swarm worker')}</span>
          <code>{approval.workerName}</code>
        </div>
      ) : null}
      {approval.toolSource !== 'builtin' ? (
        <div className="modal__approval-cwd">
          <span>{t('Tool source')}</span>
          <code>{approval.toolSource || t('Unverified')}</code>
        </div>
      ) : null}
      {approval.cwd ? (
        <div className="modal__approval-cwd">
          <span>{t('Working directory')}</span>
          <code>{approval.cwd}</code>
        </div>
      ) : null}
      {summary.kind === 'command' ? (
        <div className="modal__approval-section">
          <span className="modal__approval-label">{t('Command')}</span>
          <pre className="modal__approval-cmd">{summary.command}</pre>
        </div>
      ) : null}
      {summary.kind === 'edit' ? (
        <div className="modal__approval-section">
          <div className="modal__approval-cwd">
            <span>{t('File')}</span>
            <code>{summary.path}</code>
          </div>
          {summary.edits.map((pair, idx) => {
            const oldClip = pair.oldText
              ? clipPreviewLines(pair.oldText, APPROVAL_EDIT_MAX_SIDE_LINES, APPROVAL_PREVIEW_MAX_CHARS)
              : null
            const newClip = pair.newText
              ? clipPreviewLines(pair.newText, APPROVAL_EDIT_MAX_SIDE_LINES, APPROVAL_PREVIEW_MAX_CHARS)
              : null
            return (
              <div className="modal__approval-diff" key={idx}>
                {oldClip ? (
                  <pre className="modal__approval-del">
                    {oldClip.text}
                    {oldClip.truncated ? '\n…' : ''}
                  </pre>
                ) : null}
                {newClip ? (
                  <pre className="modal__approval-add">
                    {newClip.text}
                    {newClip.truncated ? '\n…' : ''}
                  </pre>
                ) : null}
              </div>
            )
          })}
          {summary.totalEdits > summary.edits.length ? (
            <span className="modal__approval-more">+{summary.totalEdits - summary.edits.length}</span>
          ) : null}
        </div>
      ) : null}
      {summary.kind === 'write' ? (
        <div className="modal__approval-section">
          <div className="modal__approval-cwd">
            <span>
              {t('File')} · {summary.lineCount} {summary.lineCount === 1 ? t('line') : t('lines')}
            </span>
            <code>{summary.path}</code>
          </div>
          {summary.preview ? (
            <pre className="modal__approval-preview">
              {summary.preview}
              {summary.truncated ? '\n…' : ''}
            </pre>
          ) : null}
        </div>
      ) : null}
      {summary.kind === 'raw' || showRaw ? <pre>{rawJson}</pre> : null}
    </div>
  )
})

/**
 * Isolated 500ms timeout countdown so ticking never re-renders the dialog's
 * Markdown plan preview or tool approval body.
 */
const TimeoutNote = memo(function TimeoutNote({ request }: { request: ExtensionUiRequest }) {
  const t = useT()
  const [remaining, setRemaining] = useState<number | null>(null)

  // Pi resolves the request on its own once the timeout expires, so the
  // countdown runs from arrival time (`receivedAt`) rather than mount time.
  useEffect(() => {
    if (!request?.timeout) {
      setRemaining(null)
      return
    }
    const existingReceivedAt = extensionUiReceivedAt.get(request.id)
    const receivedAt = existingReceivedAt ?? Date.now()
    if (existingReceivedAt === undefined) {
      extensionUiReceivedAt.set(request.id, receivedAt)
    }
    const deadline = receivedAt + request.timeout
    const tick = () => {
      const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000))
      setRemaining(left)
    }
    tick()
    const timer = window.setInterval(tick, 500)
    return () => window.clearInterval(timer)
  }, [request.id, request.timeout])

  const timeoutNote = useMemo(() => {
    if (!request?.timeout) return null
    if (remaining === null) return t('Pi resolves this on its own')
    if (remaining <= 0) return t('Pi is resolving this on its own')
    return remaining === 1
      ? t('Pi resolves this on its own in 1 second')
      : `${t('Pi resolves this on its own in')} ${remaining} ${t('seconds')}`
  }, [request?.timeout, remaining, t])

  return <span className="modal__note">{timeoutNote ?? ''}</span>
})

export interface ExtensionDialogProps {
  /**
   * True while the conversation column is covered — a maximized tool panel, a
   * floating inspector. A card docked on the composer would be hidden under
   * that surface, so the question keeps its modal presentation there.
   */
  dockBlocked?: boolean
}

/**
 * The blocking half of Pi's extension UI sub-protocol.
 *
 * `select`, `confirm`, `input` and `editor` pause the agent until the user
 * answers, so the surface stays up until a response is on its way.
 *
 * A plain question (`select`) is not a modal: it belongs to the conversation on
 * screen and it is answered from the input box, so the card docks on that box
 * and the window keeps its colour — the transcript behind it is what the
 * question is about. Approvals, plan reviews, text fields and a question from
 * another conversation stay modal, because those are about the app rather than
 * about the box the reader is typing in.
 */
// A conversation is its identity, not its key: a draft is promoted to its
// session file while it runs, and a question that arrived before that keeps
// the old key on its request. Comparing the strings alone counted one
// conversation twice — once per key — so its own question fell back to a
// modal over the window or lost its explicit switcher selection.
function sameConversation(a?: string, b?: string): boolean {
  return Boolean(a && b && (a === b || resolveThreadKey(a) === resolveThreadKey(b)))
}

export function ExtensionDialog({ dockBlocked = false }: ExtensionDialogProps) {
  const activeUiRequest = useAppStore((state) => state.uiRequest)
  const activeKey = useAppStore((state) => draftKeyOf(state))
  const sideChatOpen = useAppStore((state) => state.sideChatOpen)
  const sideSessionKey = useAppStore((state) => state.sideSessionKey)
  const sideParentByKey = useAppStore((state) => state.sideParentByKey)
  const sideUiRequest = useAppStore((state) =>
    state.sideChatOpen && state.sideSessionKey
      ? state.threads[state.sideSessionKey]?.uiRequest
      : undefined
  )
  const pendingSig = useAppStore(selectPendingUiSignature)
  const respondUi = useAppStore((state) => state.respondUi)
  const dismissUi = useAppStore((state) => state.dismissUi)
  const selectSession = useAppStore((state) => state.selectSession)
  const activeTitle = useAppStore(selectActiveConversationTitle)
  const t = useT()

  const pendingSessions = useMemo(() => {
    if (!pendingSig) return []
    const state = useAppStore.getState()
    const list = listPendingUiSessions(state.threads, state.sessions)
    const seen = new Set(list.map((entry) => entry.sessionKey))
    for (const key in state.threads) {
      if (seen.has(key)) continue
      const thread = state.threads[key]
      const req = thread.uiRequests?.[0] ?? thread.uiRequest
      if (!req) continue
      const count = thread.uiRequests?.length || 1
      const parentKey = state.sideParentByKey[key]
      const title = parentKey
        ? activeConversationTitle(state.sessions, state.threads, parentKey)
        : activeConversationTitle(state.sessions, state.threads, key)
      list.push({
        sessionKey: key,
        request: req,
        count,
        title,
        cwd: thread.status.cwd ?? req.approval?.cwd
      })
    }
    return list
  }, [pendingSig])

  const visibleUiRequest = activeUiRequest ?? sideUiRequest
  const preferredSessionKey = activeUiRequest ? activeKey : sideSessionKey

  // Which input box owns the question: the side panel answers a question asked
  // in its own conversation, the main composer answers every other one. A
  // surface with no composer on screen publishes no slot, and the dialog falls
  // back to its modal presentation there.
  const dockSurface = sideSessionKey && preferredSessionKey === sideSessionKey ? 'side' : 'main'
  const dockHost = useAskDockHost(dockSurface)

  const [selectedSessionKey, setSelectedSessionKey] = useState<string | null>(null)
  const activeSessionPending = preferredSessionKey
    ? pendingSessions.find((entry) => sameConversation(entry.sessionKey, preferredSessionKey))
    : undefined
  const selectedExplicit = selectedSessionKey
    ? pendingSessions.find((entry) => sameConversation(entry.sessionKey, selectedSessionKey))
    : undefined
  const selectedPending =
    selectedExplicit ??
    activeSessionPending ??
    pendingSessions[0]

  // Only show the modal when the active conversation (or its open Side Chat)
  // is blocked, or while cycling inside an already-open modal across pending sessions.
  const request = selectedExplicit
    ? selectedExplicit.request
    : visibleUiRequest
      ? (selectedPending?.request ?? visibleUiRequest)
      : undefined
  const targetSessionKey = selectedPending?.sessionKey || preferredSessionKey
  const targetPendingCount =
    selectedPending?.count ?? (request ? 1 : 0)
  const totalPendingCount = pendingSessions.reduce((sum, entry) => sum + entry.count, 0)
  const isSideTarget = Boolean(
    targetSessionKey && (isSideSessionKey(targetSessionKey) || targetSessionKey in sideParentByKey)
  )
  const targetParentKey = targetSessionKey ? sideParentByKey[targetSessionKey] : undefined

  // A question is answered from the box it is about, so it docks on top of that
  // box instead of dimming the window. The rule (and the reason it did not
  // dock, for the audit and for a reader reporting this) lives in
  // `lib/ask-dock.ts`.
  const dock = askDockDecision({
    hasHost: Boolean(dockHost),
    covered: dockBlocked,
    method: request?.method,
    approval: request?.approval,
    targetKey: targetSessionKey,
    activeKey,
    targetIsSide: isSideTarget,
    sideChatOpen,
    targetParentKey,
    pendingKeys: pendingSessions.map((entry) => entry.sessionKey),
    resolve: resolveThreadKey
  })
  const docked = dock.docked
  const isOtherSession = dock.reason === 'other-conversation'

  const [value, setValue] = useState('')
  /** The answer typed on a question's own line instead of picked from its rows. */
  const [custom, setCustom] = useState('')
  const [selected, setSelected] = useState<string | null>(null)
  /** Which answer is on its way. The others keep their own words. */
  const [sending, setSending] = useState<'send' | 'cancel' | 'yes' | 'no' | null>(null)
  const sendingLock = useRef(false)
  const answerGen = useRef(0)
  const inputRef = useRef<HTMLTextAreaElement | HTMLInputElement>(null)
  const optionsRef = useRef<HTMLDivElement>(null)
  const declineRef = useRef<HTMLButtonElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const planRef = useRef<HTMLDivElement>(null)
  const planReview = request?.method === 'confirm' && request.title === PLAN_REVIEW_TITLE

  // A choice is drawn from its own words: the model marks the one it advises by
  // ending that label with `(Recommended)` (there is nowhere else in a select's
  // option string to put a recommendation), and the row shows the marker as a
  // tag of its own instead of as part of the sentence. The value Pi is answered
  // with stays the exact string it asked about.
  const choices = useMemo(
    () => (request?.options ?? []).map((option) => ({ value: option, ...askChoiceOf(option) })),
    [request?.options]
  )

  const uiTarget = targetSessionKey
    ? { sessionKey: targetSessionKey, requestId: request?.id }
    : request?.id
      ? { requestId: request.id }
      : undefined

  useEffect(() => {
    answerGen.current += 1
    sendingLock.current = false
    setSending(null)
  }, [request?.id])

  const answer = async (kind: 'send' | 'cancel' | 'yes' | 'no', run: () => Promise<void>) => {
    if (sendingLock.current) return
    sendingLock.current = true
    setSending(kind)
    const gen = answerGen.current
    try {
      await run()
    } finally {
      if (answerGen.current === gen) {
        sendingLock.current = false
        setSending(null)
      }
    }
  }

  const keepPlanning = async (cancelled = false) => {
    await respondUi(cancelled ? { cancelled: true } : { confirmed: false }, uiTarget)
    requestAnimationFrame(() => {
      const current = useAppStore.getState()
      if (isSideTarget) {
        if (targetSessionKey && current.sideSessionKey === targetSessionKey && !current.threads[targetSessionKey]?.uiRequest) {
          window.dispatchEvent(new CustomEvent('pi:focus-composer', { detail: { target: 'side' } }))
        }
        return
      }
      if (targetSessionKey && draftKeyOf(current) === targetSessionKey && !current.uiRequest) {
        window.dispatchEvent(new CustomEvent('pi:focus-composer'))
      }
    })
  }

  const closeDialog = () => {
    if (planReview) void answer('cancel', () => keepPlanning(true))
    else void answer('cancel', () => dismissUi(uiTarget))
  }
  const closeRef = useRef(closeDialog)
  closeRef.current = closeDialog

  // A modal traps the keyboard and claims Escape. A docked card is part of the
  // page — the reader may still scroll the conversation, or type in the box
  // below it — so it takes Escape only while its own controls hold the focus,
  // and it leaves the rest of the keyboard alone.
  useDialogFocus(dialogRef, closeDialog, Boolean(request) && !docked)

  useEffect(() => {
    if (!docked) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return
      if (event.key !== 'Escape' || event.defaultPrevented) return
      const card = dialogRef.current
      if (!card || !card.contains(document.activeElement)) return
      event.preventDefault()
      event.stopImmediatePropagation()
      closeRef.current()
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [docked])

  // Answering a docked question hands the keyboard back to the box it rested
  // on, the way the plan review does: the reader answers and keeps typing. The
  // dialog itself stays mounted after the request, so this watches the
  // presentation rather than the component.
  const wasDocked = useRef(false)
  useEffect(() => {
    if (docked) {
      wasDocked.current = true
      return
    }
    if (!wasDocked.current) return
    wasDocked.current = false
    requestAnimationFrame(() => {
      if (document.querySelector('[aria-modal="true"]')) return
      const current = useAppStore.getState()
      const stillBlocked = isSideTarget
        ? Boolean(current.sideSessionKey && current.threads[current.sideSessionKey]?.uiRequest)
        : Boolean(current.uiRequest)
      if (stillBlocked) return
      window.dispatchEvent(
        new CustomEvent('pi:focus-composer', { detail: { target: isSideTarget ? 'side' : 'main' } })
      )
    })
  }, [docked, isSideTarget])

  useEffect(() => {
    if (selectedSessionKey && !pendingSessions.some((entry) => sameConversation(entry.sessionKey, selectedSessionKey))) {
      setSelectedSessionKey(null)
    }
  }, [selectedSessionKey, pendingSessions])

  useEffect(() => {
    if (!request) return
    setValue(request.method === 'editor' ? (request.prefill ?? '') : '')
    setCustom('')
    // The row the model advised opens picked, exactly as Codex preselects the
    // first choice: the reader may answer with one press, and nothing is
    // submitted until they do.
    const options = request.options ?? []
    const advised = options.find((option) => askChoiceOf(option).recommended)
    setSelected(advised ?? options[0] ?? null)
    const frame = requestAnimationFrame(() => {
      if (planReview && planRef.current) {
        planRef.current.focus({ preventScroll: true })
        return
      }
      if (request.method === 'select') {
        optionsRef.current?.focus()
        return
      }
      if (request.method === 'confirm') {
        // A confirmation is often about something destructive, so the safe
        // answer is the one that has the focus.
        declineRef.current?.focus()
        return
      }
      inputRef.current?.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [request?.id, request?.method, request?.prefill, request?.options, planReview])

  useEffect(() => {
    if (request?.method !== 'select' || !selected) return
    optionsRef.current
      ?.querySelector<HTMLElement>('[data-active="true"]')
      ?.scrollIntoView({ block: 'nearest' })
  }, [request?.method, selected])

  if (!request) return null

  const title = t(request.title ?? 'Pi is asking for input')
  const selectedIndex = (request.options ?? []).indexOf(selected ?? '')
  const formatSessionLabel = (sessionKey: string | undefined, fallbackTitle?: string, cwd?: string): string => {
    const isSide = Boolean(sessionKey && (isSideSessionKey(sessionKey) || sessionKey in sideParentByKey))
    if (isSide && sessionKey) {
      const state = useAppStore.getState()
      const parentKey = state.sideParentByKey[sessionKey]
      const parentTitle =
        (parentKey ? activeConversationTitle(state.sessions, state.threads, parentKey) : undefined) ||
        fallbackTitle ||
        (cwd ? basename(cwd) : undefined) ||
        activeTitle ||
        t('Untitled session')
      return `${t('Side chat')} · ${parentTitle}`
    }
    return (
      fallbackTitle ||
      (sessionKey === activeKey ? activeTitle : undefined) ||
      (cwd ? basename(cwd) : undefined) ||
      t('Untitled session')
    )
  }
  const originLabel = formatSessionLabel(
    targetSessionKey,
    selectedPending?.title,
    selectedPending?.cwd ?? request.approval?.cwd
  )

  const jumpToSession = () => {
    if (!targetSessionKey) return
    const state = useAppStore.getState()
    if (isSideTarget) {
      const parentKey = state.sideParentByKey[targetSessionKey]
      if (parentKey && parentKey !== activeKey) {
        const meta = findSessionMeta(
          parentKey,
          state.sessions,
          state.threads,
          selectedPending?.cwd ?? request.approval?.cwd
        )
        if (meta) void selectSession(meta, 'extension-dialog-jump')
      }
      dispatchOpenSideChat({ mode: 'open', focus: true })
      return
    }
    const meta = findSessionMeta(
      targetSessionKey,
      state.sessions,
      state.threads,
      selectedPending?.cwd ?? request.approval?.cwd
    )
    if (meta) void selectSession(meta, 'extension-dialog-jump')
  }

  const submit = () => {
    if (request.method === 'select') {
      // An answer typed on the card's own line wins over a marked row: typing
      // clears the row, so only one of the two is ever set.
      const typed = custom.trim()
      if (typed) {
        void answer('send', () => respondUi({ value: typed }, uiTarget))
        return
      }
      if (selected) void answer('send', () => respondUi({ value: selected }, uiTarget))
      return
    }
    if (request.method === 'confirm') {
      void answer('yes', () => respondUi({ confirmed: true }, uiTarget))
      return
    }
    void answer('send', () => respondUi({ value }, uiTarget))
  }

  // A docked card says where it came from only when that is not already the
  // box underneath it: a side chat's question, or another conversation's count.
  const showOrigin = !docked || isSideTarget || totalPendingCount > 1

  const card = (
    <div
      ref={dialogRef}
      className={planReview ? 'modal modal--prompt modal--plan-review' : 'modal modal--prompt'}
      role="dialog"
      tabIndex={-1}
      // A docked question is part of the page, not a modal: the conversation
      // and the box around it stay reachable, and assistive technology must not
      // be told to ignore them. Approvals and reviews keep the modal contract.
      aria-modal={docked ? undefined : true}
      // Why the card rests here: `docked`, or the reason it kept the modal
      // (`no-slot`, `covered`, `method`, `approval`, `other-conversation`,
      // `queue`). The renderer audit reads it, and a reader can report it.
      data-dock={dock.reason}
      aria-labelledby="extension-dialog-title"
      aria-describedby={
        planReview
          ? 'extension-dialog-plan-note'
          : request.message
            ? 'extension-dialog-message'
            : undefined
      }
    >
      {showOrigin ? (
        <div className="modal__context">
          <span
            className={`modal__context-session${isSideTarget ? ' modal__context-session--side' : ''}`}
            title={selectedPending?.cwd || originLabel}
          >
            {originLabel}
          </span>
          {totalPendingCount > 1 || targetPendingCount > 1 ? (
            <span className="modal__context-count">
              {pendingSessions.length > 1
                ? `${pendingSessions.length} ${t('sessions waiting')}`
                : `${targetPendingCount} ${t('pending')}`}
            </span>
          ) : null}
          {isOtherSession ? (
            <button
              type="button"
              className="modal__context-jump"
              onClick={jumpToSession}
            >
              <span>{t('Go to conversation')}</span>
              <ArrowUpRight size={12} aria-hidden="true" />
            </button>
          ) : null}
        </div>
      ) : null}
      {pendingSessions.length > 1 && !docked ? (
        // A group of toggle buttons, not a tab list: there is no tab panel to
        // point `aria-controls` at and no arrow-key model, so the honest
        // contract is "pressed" on the conversation whose dialog is showing.
        <div className="modal__switcher" role="group" aria-label={t('Conversations waiting for input')}>
          {pendingSessions.map((entry) => {
            const label = formatSessionLabel(entry.sessionKey, entry.title, entry.cwd)
            const active = entry.sessionKey === targetSessionKey
            return (
              <button
                key={entry.sessionKey}
                type="button"
                aria-pressed={active}
                className="modal__switcher-tab"
                data-active={active}
                title={entry.cwd ? `${label} · ${entry.cwd}` : label}
                onClick={() => setSelectedSessionKey(entry.sessionKey)}
              >
                <span className="modal__switcher-name">{label}</span>
                {entry.count > 1 ? <span className="modal__switcher-badge">{entry.count}</span> : null}
              </button>
            )
          })}
        </div>
      ) : null}
      <header className="modal__head modal__head--prompt">
        {/* The docked card wears the question's own glyph — the same drawing
            the ask-user tool row carries just above it in the transcript — so
            the card and the call that opened it read as one interaction. It is
            a row-sized inline mark, not the dialog's 30px banner tile (which
            stays hidden here): the tile is a dialog's, the glyph is every
            line of work's. */}
        {docked && request.method === 'select' ? (
          <span className="modal__ask-mark" aria-hidden="true">
            <MessageCircleQuestion size={15} />
          </span>
        ) : null}
        <span className="modal__icon" data-kind={planReview ? 'plan-review' : request.method}>
          {planReview ? (
            <ListChecks size={16} />
          ) : request.method === 'confirm' ? (
            <TriangleAlert size={15} />
          ) : (
            <MessageCircleQuestion size={15} />
          )}
        </span>
        <div className="modal__headings">
          {/* A short title stays a headline. A question long enough to be a
              paragraph is body copy: the dialog weight made a wall of bold. */}
          <h2
            id="extension-dialog-title"
            className="modal__title"
            data-long={title.length > 80 ? 'true' : undefined}
          >
            {title}
          </h2>
          {planReview ? (
            <p id="extension-dialog-plan-note" className="modal__message">
              {t('Approval restores the working tools for this conversation.')}
            </p>
          ) : request.message ? (
            <p
              id="extension-dialog-message"
              className="modal__message"
              data-long={request.message.length > 600 ? 'true' : undefined}
            >
              {request.approval ? t(request.message) : request.message}
            </p>
          ) : null}
        </div>
      </header>

      {planReview && request.message ? (
        <div
          key={request.id}
          ref={planRef}
          className="modal__plan"
          role="region"
          aria-label={t('Implementation plan')}
          tabIndex={0}
        >
          <Markdown>{request.message}</Markdown>
        </div>
      ) : null}

      {request.approval ? <ApprovalPreview key={request.id} approval={request.approval} /> : null}

      {request.method === 'select' ? (
        <>
          <div
            className="modal__options"
            role="listbox"
            aria-label={title}
            aria-activedescendant={selectedIndex >= 0 ? `extension-option-${selectedIndex}` : undefined}
            tabIndex={0}
            ref={optionsRef}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return
              const options = request.options ?? []
              if (
                event.key === 'ArrowDown' ||
                event.key === 'ArrowUp' ||
                event.key === 'Home' ||
                event.key === 'End'
              ) {
                if (options.length === 0) return
                event.preventDefault()
                const index = options.indexOf(selected ?? '')
                const next =
                  event.key === 'Home'
                    ? 0
                    : event.key === 'End'
                      ? options.length - 1
                      : event.key === 'ArrowDown'
                        ? index < 0
                          ? 0
                          : Math.min(options.length - 1, index + 1)
                        : index < 0
                          ? options.length - 1
                          : Math.max(0, index - 1)
                setSelected(options[next])
                setCustom('')
                return
              }
              const digitIndex =
                !event.ctrlKey && !event.metaKey && !event.altKey
                  ? choiceOptionIndexForDigit(event.key, options.length)
                  : null
              if (digitIndex !== null) {
                event.preventDefault()
                setSelected(options[digitIndex])
                setCustom('')
                return
              }
              if (event.key === 'Enter') {
                event.preventDefault()
                submit()
              }
            }}
          >
            {choices.map((choice, index) => (
              <button
                key={`${choice.value}-${index}`}
                type="button"
                id={`extension-option-${index}`}
                role="option"
                tabIndex={-1}
                aria-selected={selected === choice.value}
                className="modal__option"
                data-active={selected === choice.value}
                data-recommended={choice.recommended || undefined}
                disabled={sending !== null}
                onClick={() => {
                  if (sending) return
                  setSelected(choice.value)
                  setCustom('')
                  optionsRef.current?.focus({ preventScroll: true })
                }}
                onDoubleClick={() => void answer('send', () => respondUi({ value: choice.value }, uiTarget))}
              >
                {/* The leading chip is the option's number, not a tick: the list
                    reads as a set of choices (and as a keyboard hint) even before
                    one is picked, and the picked row carries the selection. */}
                <span className="modal__option-mark" aria-hidden="true">{index + 1}</span>
                <span className="modal__option-label">{choice.label}</span>
                {/* The model's own recommendation, kept out of the sentence it
                    was written into: a tag says "advised" without making the
                    choice read as "…(Recommended)". */}
                {choice.recommended ? <span className="modal__option-rec">{t('Recommended choice')}</span> : null}
              </button>
            ))}
          </div>
          {/* The choices are a convenience, not the only door: the reader may
              answer in their own words instead. It is a row of the same shape,
              but outside the listbox — a text field is not an option. */}
          <div className="modal__option modal__answer" data-active={custom.trim() ? true : undefined}>
            <span className="modal__option-mark" aria-hidden="true">
              <Pencil size={12} />
            </span>
            <input
              className="modal__answer-input"
              value={custom}
              disabled={sending !== null}
              placeholder={t('Or write your own answer…')}
              aria-label={t('Custom answer')}
              onChange={(event) => {
                setCustom(event.target.value)
                if (event.target.value) setSelected(null)
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return
                if (event.key === 'Enter') {
                  event.preventDefault()
                  submit()
                }
              }}
            />
          </div>
        </>
      ) : null}

      {request.method === 'input' ? (
        <input
          ref={inputRef as React.RefObject<HTMLInputElement>}
          className="input modal__input"
          value={value}
          disabled={sending !== null}
          placeholder={request.placeholder}
          aria-labelledby="extension-dialog-title"
          aria-describedby={request.message ? 'extension-dialog-message' : undefined}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return
            if (event.key === 'Enter') {
              event.preventDefault()
              submit()
            }
          }}
        />
      ) : null}

      {request.method === 'editor' ? (
        <textarea
          ref={inputRef as React.RefObject<HTMLTextAreaElement>}
          className="modal__editor"
          rows={10}
          value={value}
          disabled={sending !== null}
          placeholder={request.placeholder}
          aria-labelledby="extension-dialog-title"
          aria-describedby={request.message ? 'extension-dialog-message' : undefined}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return
            if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.altKey) {
              event.preventDefault()
              submit()
            }
          }}
        />
      ) : null}

      <footer className="modal__foot">
        <TimeoutNote request={request} />
        {request.method === 'confirm' ? null : (
          <button
            type="button"
            className="btn"
            disabled={sending !== null}
            aria-busy={sending === 'cancel' || undefined}
            onClick={() => void closeDialog()}
          >
            {sending === 'cancel' ? t('Sending…') : t('Cancel')}
          </button>
        )}
        {request.method === 'confirm' ? (
          <>
            <button
              ref={declineRef}
              type="button"
              className="btn"
              disabled={sending !== null}
              aria-busy={sending === 'no' || undefined}
              onClick={() => {
                if (planReview) void answer('no', () => keepPlanning())
                else void answer('no', () => respondUi({ confirmed: false }, uiTarget))
              }}
            >
              {sending === 'no'
                ? `${t(planReview ? 'Keep planning' : request.approval ? 'Deny' : 'No')} · ${t('Sending…')}`
                : t(planReview ? 'Keep planning' : request.approval ? 'Deny' : 'No')}
            </button>
            <button
              type="button"
              className="btn btn--primary"
              disabled={sending !== null}
              aria-busy={sending === 'yes' || undefined}
              onClick={submit}
            >
              {sending === 'yes'
                ? `${t(planReview ? 'Start implementation' : request.approval ? 'Approve' : 'Yes')} · ${t('Sending…')}`
                : t(planReview ? 'Start implementation' : request.approval ? 'Approve' : 'Yes')}
            </button>
          </>
        ) : (
          <button
            type="button"
            className="btn btn--primary"
            onClick={submit}
            disabled={sending !== null || (request.method === 'select' && !selected && !custom.trim())}
            aria-busy={sending === 'send' || undefined}
          >
            {sending === 'send' ? t('Sending…') : t('Send')}
          </button>
        )}
      </footer>
    </div>
  )

  // The dock is the composer's own slot, above the input box: the card takes
  // its width and the window keeps its colour behind it.
  if (docked && dockHost) return createPortal(card, dockHost)
  return <div className="modal-layer">{card}</div>
}
