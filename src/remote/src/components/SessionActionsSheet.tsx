import { useRef, useState } from 'react'
import type * as React from 'react'
import { ClipboardCopy, MessageSquarePlus, Pencil, RotateCw, Square, X } from 'lucide-react'
import type { ThreadItem } from '@renderer/lib/thread'
import { Sheet } from './Sheet'
import { copyText } from '../lib/mobile'
import { conversationKey, sessionTitle, useAppStore } from '../lib/store'

/** The clipboard is not a document store; 200k is already a very long answer. */
const MAX_MARKDOWN_CHARS = 200_000

/**
 * A conversation as Markdown, for pasting somewhere else.
 *
 * Only what was said is copied: a user turn is a heading, an assistant turn is
 * its own text (the source, not the painted text — the painted one has lost its
 * code fences), and a notice is a quote. Tool calls and outputs stay in the app;
 * they are a build log, not the conversation.
 */
export function transcriptMarkdown(items: ThreadItem[]): string {
  const parts: string[] = []
  let total = 0
  for (const item of items) {
    let block = ''
    if (item.kind === 'user') {
      const text = item.text.trim()
      if (text) block = `## 你\n\n${text}`
    } else if (item.kind === 'assistant') {
      const texts: string[] = []
      for (const part of item.blocks) {
        if (part.type === 'text' && part.text.trim()) texts.push(part.text.trim())
      }
      block = texts.join('\n\n')
    } else if (item.kind === 'notice') {
      const text = item.text.trim()
      if (text) block = `> ${text}`
    }
    if (!block) continue
    total += block.length + 2
    if (total > MAX_MARKDOWN_CHARS) break
    parts.push(block)
  }
  return parts.join('\n\n').slice(0, MAX_MARKDOWN_CHARS)
}

/**
 * The conversation's operations, reached from its bar.
 *
 * Renaming swaps the body for a field instead of opening a second dialog: one
 * sheet is one place, and a nested prompt would put its buttons under the
 * keyboard. Stopping a run is the last row because it is the only irreversible
 * one here.
 */
export function SessionActionsSheet(): React.JSX.Element {
  const sheet = useAppStore((state) => state.sheet)
  const route = useAppStore((state) => state.route)
  const conversation = useAppStore((state) =>
    state.route.view === 'conversation'
      ? state.conversations[conversationKey(state.route.workspaceId, state.route.sessionId)]
      : undefined
  )
  const session = useAppStore((state) => {
    if (state.route.view !== 'conversation') return undefined
    const { workspaceId, sessionId } = state.route
    return state.sessions[workspaceId]?.find((entry) => entry.id === sessionId)
  })
  const activityRun = useAppStore((state) => {
    if (state.route.view !== 'conversation') return undefined
    const { workspaceId, sessionId } = state.route
    return state.activity?.runs.find(
      (run) => run.workspaceId === workspaceId && run.sessionId === sessionId
    )
  })
  const openSheet = useAppStore((state) => state.openSheet)
  const reloadConversation = useAppStore((state) => state.reloadConversation)
  const renameSession = useAppStore((state) => state.renameSession)
  const stopRun = useAppStore((state) => state.stopRun)
  const showToast = useAppStore((state) => state.showToast)

  const [renaming, setRenaming] = useState(false)
  const [name, setName] = useState('')
  const [saving, setSaving] = useState(false)
  const [sheetError, setSheetError] = useState('')
  const renameButtonRef = useRef<HTMLButtonElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)

  if (sheet !== 'session-actions' || route.view !== 'conversation') return <></>

  const { workspaceId, sessionId } = route
  const running = conversation?.running === true || activityRun?.isRunning === true
  const canSave = name.trim().length > 0 && !saving

  const startRename = (): void => {
    setSheetError('')
    setName(session ? sessionTitle(session) : '')
    setRenaming(true)
    requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }))
  }

  const cancelRename = (): void => {
    setSheetError('')
    setRenaming(false)
    requestAnimationFrame(() => renameButtonRef.current?.focus({ preventScroll: true }))
  }

  const save = async (): Promise<void> => {
    if (!canSave) return
    setSheetError('')
    setSaving(true)
    const ok = await renameSession(workspaceId, sessionId, name.trim())
    setSaving(false)
    if (ok) openSheet(null)
    else setSheetError(useAppStore.getState().toast || '无法重命名。')
  }

  const copy = async (): Promise<void> => {
    setSheetError('')
    const text = transcriptMarkdown(conversation?.items ?? [])
    if (!text) {
      setSheetError('这段对话还没有文字')
      return
    }
    const ok = await copyText(text)
    if (ok) {
      showToast('已复制')
      openSheet(null)
    } else {
      setSheetError('复制失败')
    }
  }

  const reload = (): void => {
    // Re-opening the conversation used to be the reload, but the route was
    // already this conversation, so nothing was torn down: the old socket
    // stayed open and `/api/session` was never read again. The epoch is what
    // remounts the stream; the sheet still closes over the view it described.
    reloadConversation(workspaceId, sessionId)
    openSheet(null)
  }

  const stop = async (): Promise<void> => {
    setSheetError('')
    const ok = await stopRun(workspaceId, sessionId)
    if (ok) openSheet(null)
    else {
      const key = conversationKey(workspaceId, sessionId)
      setSheetError(useAppStore.getState().conversations[key]?.error || '无法停止该对话。')
    }
  }

  return (
    <Sheet
      kind="session-actions"
      title={renaming ? '重命名对话' : '对话操作'}
      locked={saving}
      onClose={() => {
        if (saving) return
        openSheet(null)
      }}
    >
      {renaming ? (
        <form
          className="m-sheet__form"
          onSubmit={(event) => {
            event.preventDefault()
            void save()
          }}
        >
          <div className="m-sheet__label-row">
            <label className="m-sheet__label" htmlFor="m-sheet-rename">
              对话名称
            </label>
            {name.length > 90 ? (
              <span className="m-sheet__counter" aria-live="polite">
                {name.length}/120
              </span>
            ) : null}
          </div>
          <div className="m-sheet__input-wrap">
            <input
              ref={inputRef}
              id="m-sheet-rename"
              className="m-sheet__input"
              value={name}
              maxLength={120}
              autoFocus
              readOnly={saving}
              aria-busy={saving || undefined}
              onChange={(event) => setName(event.target.value)}
            />
            {name.length > 0 && !saving ? (
              <button
                type="button"
                className="m-field__clear"
                aria-label="清空名称"
                onClick={() => {
                  setName('')
                  inputRef.current?.focus({ preventScroll: true })
                }}
              >
                <X size={16} aria-hidden="true" />
              </button>
            ) : null}
          </div>
          {sheetError ? (
            <p className="m-conv__error" role="alert">
              {sheetError}
            </p>
          ) : null}
          <div className="m-sheet__confirm-actions">
            <button type="button" className="m-sheet__action" disabled={saving} onClick={cancelRename}>
              取消
            </button>
            <button
              type="submit"
              className="m-sheet__action m-sheet__action--primary"
              disabled={!canSave}
              aria-busy={saving || undefined}
            >
              {saving ? '保存中…' : '保存'}
            </button>
          </div>
        </form>
      ) : (
        <div className="m-sheet__menu">
          {sheetError ? (
            <p className="m-conv__error" role="alert">
              {sheetError}
            </p>
          ) : null}
          <button ref={renameButtonRef} type="button" className="m-sheet__menu-button" onClick={startRename}>
            <Pencil size={16} aria-hidden="true" />
            重命名对话
          </button>
          <button type="button" className="m-sheet__menu-button" onClick={() => openSheet('new-chat')}>
            <MessageSquarePlus size={16} aria-hidden="true" />
            开始新对话…
          </button>
          <button type="button" className="m-sheet__menu-button" onClick={() => void copy()}>
            <ClipboardCopy size={16} aria-hidden="true" />
            复制这段对话的 Markdown
          </button>
          <button type="button" className="m-sheet__menu-button" onClick={reload}>
            <RotateCw size={16} aria-hidden="true" />
            重新加载
          </button>
          {running ? (
            <>
              <div className="m-sheet__menu-divider" aria-hidden="true" />
              <button
                type="button"
                className="m-sheet__menu-button m-sheet__menu-button--danger"
                disabled={conversation?.stopping}
                aria-busy={conversation?.stopping || undefined}
                onClick={() => void stop()}
              >
                <Square size={14} aria-hidden="true" />
                {conversation?.stopping ? '正在停止…' : '停止运行'}
              </button>
            </>
          ) : null}
        </div>
      )}
    </Sheet>
  )
}
