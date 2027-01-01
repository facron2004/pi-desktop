import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  AlertTriangle,
  Check,
  ChevronRight,
  Copy,
  Eye,
  GitCommit,
  Info,
  RefreshCw,
  Upload,
  X
} from 'lucide-react'
import type { GitCommit as GitCommitEntry, GitFileStatus } from '@shared/types'
import { useAppStore } from '../store/useAppStore'
import { useGitLineCounts } from '../lib/use-git-line-counts'
import { useDialogFocus } from '../hooks/useDialogFocus'
import { useNow } from '../hooks/useNow'
import { BranchMark } from './BranchMark'
import { formatRelativeTime } from '../lib/format'
import { useT } from '../lib/i18n'
import { errorTextOr } from '../lib/ipc-error'
import { rowIndexAfterKey } from '../lib/row-nav'
import '../styles/commit-history.css'

/** How many commits the dialog reads back from HEAD. */
const HISTORY_LIMIT = 20

/** The conventional prefixes offered above the message box. */
const TEMPLATES = ['feat', 'fix', 'docs', 'refactor', 'test', 'chore'] as const
type Template = (typeof TEMPLATES)[number]

/** The longest first line a commit subject should be, as git's own advice says. */
const SUBJECT_LIMIT = 72

/** Subjects that say nothing about the change, so the body has to carry it. */
const GENERIC_SUBJECTS = new Set(['update', 'fix', 'changes', 'wip', 'test'])

/** At most this many check lines; the dialog has to stay quiet. */
const MAX_CHECKS = 3

/**
 * Extensions that name a blob rather than text.
 *
 * The list is a heuristic and nothing more — the checks warn about what is
 * about to land, they never stop a commit.
 */
const BINARY_EXTENSIONS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'avif',
  'ico',
  'bmp',
  'tiff',
  'zip',
  'gz',
  'tgz',
  'bz2',
  'xz',
  '7z',
  'rar',
  'tar',
  'pdf',
  'doc',
  'docx',
  'xls',
  'xlsx',
  'ppt',
  'pptx',
  'exe',
  'dll',
  'so',
  'dylib',
  'bin',
  'class',
  'jar',
  'wasm',
  'node',
  'woff',
  'woff2',
  'ttf',
  'otf',
  'eot',
  'mp3',
  'mp4',
  'mov',
  'avi',
  'webm',
  'wav',
  'flac',
  'sqlite',
  'db',
  'pak',
  'asar',
  'psd',
  'sketch',
  'fig'
])

/** One line of advice about the commit that is on screen. */
interface Check {
  key: string
  tone: 'warn' | 'info'
  text: string
}

/** A draft survives a failed or cancelled commit, not a successful one. */
const DRAFT_KEY = 'pi-desktop.commit-draft'

function draftStorageKey(root: string): string {
  const normalized = root.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  return normalized ? `${DRAFT_KEY}:${normalized}` : DRAFT_KEY
}

function readDraft(root: string): string {
  try {
    return localStorage.getItem(draftStorageKey(root)) ?? ''
  } catch {
    // A private window or a full quota; the dialog works without remembering.
    return ''
  }
}

function writeDraft(root: string, value: string): void {
  try {
    const key = draftStorageKey(root)
    if (value) localStorage.setItem(key, value)
    else localStorage.removeItem(key)
  } catch {
    // Nothing to do: the message on screen is still the one that gets committed.
  }
}

/**
 * The empty file list while git has not answered. A module-level array keeps
 * the `useMemo` deps stable, so `totals` is not recomputed on every render
 * while the dialog is loading.
 */
const NO_FILES: GitFileStatus[] = []

/**
 * Review the working tree and commit it.
 *
 * The line counts and the file list come from git rather than from the
 * conversation, so a change the user made by hand is committed along with the
 * ones Pi made — which is what "commit everything" means.
 */
export function CommitDialog({
  onClose,
  onOpenCommit
}: {
  onClose: () => void
  /** Open the read-only detail of a commit from the history list. */
  onOpenCommit?: (hash: string) => void
}) {
  const [expectedRoot] = useState(() => useAppStore.getState().workspace?.path ?? '')
  const git = useAppStore((state) => state.workspace?.path === expectedRoot ? state.git : undefined)
  const commitChanges = useAppStore((state) => state.commitChanges)
  const pushGit = useAppStore((state) => state.pushGit)
  const refreshGit = useAppStore((state) => state.refreshGit)
  // The commit list shows ± line counts, which a background status read skips.
  useGitLineCounts()
  const showToast = useAppStore((state) => state.showToast)
  const language = useAppStore((state) => state.settings.language)
  const t = useT()
  const now = useNow()
  const dialogRef = useRef<HTMLDivElement>(null)

  const [message, setMessage] = useState(() => readDraft(expectedRoot))
  const [busyAction, setBusyAction] = useState<'commit' | 'commit-push' | 'push' | null>(null)
  const busy = busyAction !== null
  const requestClose = useCallback(() => {
    if (!busy) onClose()
  }, [busy, onClose])
  useDialogFocus(dialogRef, requestClose)
  const [error, setError] = useState<string>()
  const [pendingPush, setPendingPush] = useState<{ branch: string; hash?: string }>()
  const pushStatusRef = useRef<HTMLParagraphElement>(null)
  // `null` means "the default for this index": staged files only when there
  // is something staged, everything otherwise.
  const [includeUnstaged, setIncludeUnstaged] = useState<boolean | null>(null)
  // Replacing the message with a commit subject is destructive, so the old
  // text is kept until the user types again.
  const [undoMessage, setUndoMessage] = useState<string>()
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const historyRef = useRef<HTMLElement>(null)

  const [historyOpen, setHistoryOpen] = useState(() => window.innerHeight >= 860)
  const [commits, setCommits] = useState<GitCommitEntry[]>()
  const [historyLoading, setHistoryLoading] = useState(false)
  const [historyError, setHistoryError] = useState(false)
  const [copiedHash, setCopiedHash] = useState<string>()
  const historyRequest = useRef(0)
  const copyTimer = useRef<number | null>(null)

  const loadHistory = useCallback(async () => {
    if (!expectedRoot) return
    const request = ++historyRequest.current
    setHistoryLoading(true)
    setHistoryError(false)
    try {
      const list = await window.pi.git.log(HISTORY_LIMIT, expectedRoot)
      if (request !== historyRequest.current) return
      setCommits(list)
    } catch {
      if (request !== historyRequest.current) return
      setCommits(undefined)
      setHistoryError(true)
    } finally {
      if (request === historyRequest.current) setHistoryLoading(false)
    }
  }, [expectedRoot])

  // The panel may have been opened before the working tree was read.
  useEffect(() => {
    void refreshGit()
  }, [refreshGit])

  useEffect(() => {
    void loadHistory()
  }, [loadHistory])

  useEffect(() => {
    writeDraft(expectedRoot, message)
  }, [expectedRoot, message])

  useEffect(() => {
    return () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
    }
  }, [])

  useEffect(() => {
    if (pendingPush) pushStatusRef.current?.focus()
  }, [pendingPush])

  // The template chips sit before the message in the DOM, so the focus trap
  // would land on a chip; the message is what the dialog is for.
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const input = inputRef.current
      if (!input) return
      input.focus()
      input.setSelectionRange(input.value.length, input.value.length)
    })
    return () => cancelAnimationFrame(frame)
  }, [])

  const files = git?.files ?? NO_FILES
  const totals = useMemo(
    () =>
      files.reduce(
        (acc, file) => ({ added: acc.added + (file.added ?? 0), removed: acc.removed + (file.removed ?? 0) }),
        { added: 0, removed: 0 }
      ),
    [files]
  )

  const activeTemplate = useMemo<Template | undefined>(
    () => TEMPLATES.find((tag) => message.startsWith(`${tag}: `)),
    [message]
  )

  /** Put `next` in the box and leave the caret at its end. */
  const setMessageAtEnd = (next: string) => {
    setMessage(next)
    requestAnimationFrame(() => {
      const input = inputRef.current
      if (!input) return
      input.focus()
      input.setSelectionRange(next.length, next.length)
    })
  }

  const replaceMessage = (next: string) => {
    if (busy) return
    setUndoMessage(undefined)
    setMessageAtEnd(next)
  }

  const applyTemplate = (tag: Template) => {
    if (busy) return
    const prefix = `${tag}: `
    if (activeTemplate === tag) {
      replaceMessage(message.slice(prefix.length))
      return
    }
    // Swap one prefix for another without touching the body of the message.
    const body = activeTemplate ? message.slice(activeTemplate.length + 2) : message
    replaceMessage(`${prefix}${body}`)
  }

  const pickCommit = (commit: GitCommitEntry) => {
    if (busy) return
    setUndoMessage(message.trim() ? message : undefined)
    setMessageAtEnd(commit.subject)
  }

  const copyHash = async (hash: string) => {
    try {
      await navigator.clipboard.writeText(hash)
      setCopiedHash(hash)
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
      copyTimer.current = window.setTimeout(() => setCopiedHash(undefined), 1400)
    } catch {
      showToast(t('The clipboard is not available'), 'error')
    }
  }

  const stagedCount = git?.staged ?? 0
  const unstagedCount = git?.unstaged ?? 0
  const includeAll = includeUnstaged ?? stagedCount === 0

  const canCommit =
    Boolean(git?.isRepo) &&
    files.length > 0 &&
    !busy &&
    !pendingPush &&
    // Committing what is staged is the default; with nothing staged the
    // toggle has to be on, or the commit would have an empty index.
    (includeAll || stagedCount > 0)

  const branchChanged = Boolean(pendingPush?.branch && git?.isRepo && git.branch !== pendingPush.branch)
  const canPush = Boolean(git?.isRepo) && !busy && !branchChanged

  // Advice about the commit that is about to land: what it would take, what it
  // would leave behind, and how the message reads. Nothing here blocks the
  // commit — the dialog says its piece and the button stays the only gate.
  const checks = useMemo(() => {
    const found: Check[] = []
    const trimmed = message.trim()
    const [firstLine = '', ...rest] = trimmed.split('\n')
    const subject = firstLine.trim()
    const hasBody = rest.some((line) => line.trim().length > 0)
    const subjectLength = Array.from(subject).length

    // The files this commit would really take, toggle included.
    const toCommit = includeAll ? files : files.filter((file) => file.staged)
    let binary = 0
    let untracked = 0
    for (const file of toCommit) {
      // A blob that was never committed is reported once, as a blob.
      if (looksBinaryPath(file.path)) binary += 1
      else if (file.untracked) untracked += 1
    }
    const leftBehind = files.filter((file) => !file.staged).length

    if (!includeAll && stagedCount === 0) {
      found.push({
        key: 'nothing-staged',
        tone: 'warn',
        text: t('Nothing is staged. Turn on “Include unstaged changes” or stage a file first.')
      })
    }
    if (binary > 0) {
      found.push({
        key: 'binary',
        tone: 'warn',
        text: countText(
          binary,
          t,
          '1 binary file will be committed.',
          'binary files will be committed.'
        )
      })
    }
    if (!includeAll && stagedCount > 0 && leftBehind > 0) {
      found.push({
        key: 'left-behind',
        tone: 'warn',
        text: countText(leftBehind, t, '1 file will stay unstaged.', 'files will stay unstaged.')
      })
    }
    if (subjectLength > SUBJECT_LIMIT) {
      found.push({
        key: 'subject-long',
        tone: 'info',
        text: `${subjectLength} ${t('characters in the first line; keep the subject under 72.')}`
      })
    }
    if (!hasBody && isGenericSubject(subject)) {
      found.push({
        key: 'subject-generic',
        tone: 'info',
        text: `“${subject}” ${t('says too little on its own; add a body or pick a template.')}`
      })
    }
    if (subject.endsWith('.')) {
      found.push({
        key: 'subject-period',
        tone: 'info',
        text: t('The first line ends with a period; a subject is written without one.')
      })
    }
    if (untracked > 0) {
      found.push({
        key: 'untracked',
        tone: 'info',
        text: countText(
          untracked,
          t,
          '1 untracked file will be committed.',
          'untracked files will be committed.'
        )
      })
    }

    return found.slice(0, MAX_CHECKS)
  }, [message, includeAll, files, stagedCount, t])

  const submit = async (action: 'commit' | 'commit-push' | 'push') => {
    const allowed = action === 'push' ? canPush : canCommit
    if (!allowed) return
    setError(undefined)
    setBusyAction(action)

    const push = async () => {
      setBusyAction('push')
      try {
        const result = await pushGit(expectedRoot)
        if (result.ok) onClose()
        else setError(result.error ?? t('Could not push branch'))
      } catch (cause) {
        setError(errorTextOr(cause, t('Could not push branch')))
      }
    }

    try {
      if (action === 'push') {
        await push()
        return
      }
      const result = await commitChanges(message.trim(), includeAll, expectedRoot)
      if (!result.ok) {
        // A failed commit keeps the message and the list exactly as they are.
        setError(result.error ?? t('The commit failed'))
        return
      }
      writeDraft(expectedRoot, '')
      if (action === 'commit-push') {
        setPendingPush({ branch: git?.branch ?? '', hash: result.hash })
        setMessage('')
        await push()
      } else onClose()
    } catch (cause) {
      setError(errorTextOr(cause, t('The commit failed')))
    } finally {
      setBusyAction(null)
    }
  }

  return createPortal(
    <div className="modal-layer" onMouseDown={requestClose}>
      <div
        ref={dialogRef}
        className="modal modal--commit"
        role="dialog"
        aria-modal="true"
        aria-labelledby="commit-title"
        tabIndex={-1}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="modal__head">
          <h2 id="commit-title" className="modal__title">
            {t(pendingPush ? 'Push commit' : 'Commit changes')}
          </h2>
          <div className="commit__head-actions">
            {(pendingPush?.branch || git?.branch) ? (
              <span className="commit__branch" title={pendingPush ? undefined : t('The branch the commit lands on')}>
                <BranchMark size={13} />
                {pendingPush?.branch || git?.branch}
              </span>
            ) : null}
            <button
              type="button"
              className="icon-btn"
              disabled={busy}
              aria-label={t('Close')}
              title={t('Close')}
              onClick={requestClose}
            >
              <X size={16} />
            </button>
          </div>
        </div>

        <div className="modal__body commit">
          {pendingPush ? (
            <p className="commit__empty" ref={pushStatusRef} tabIndex={-1}>
              {t('Commit saved locally.')} {pendingPush.hash ? <code>{pendingPush.hash}</code> : null}
            </p>
          ) : null}

          {!pendingPush && !git ? (
            <p className="commit__empty" role="status">{t('Reading Git status')}</p>
          ) : null}

          {!pendingPush && git && !git.isRepo ? (
            <p className="commit__empty">{t('This folder is not a git repository.')}</p>
          ) : null}

          {!pendingPush && git?.isRepo && files.length === 0 ? (
            <p className="commit__empty">{t('The working tree is clean.')}</p>
          ) : null}

          {!pendingPush && files.length > 0 ? (
            <>
              <div className="commit__summary">
                <span>
                  {files.length} {files.length === 1 ? t('file') : t('files')}
                </span>
                {totals.added ? <span data-kind="add">+{totals.added}</span> : null}
                {totals.removed ? <span data-kind="del">−{totals.removed}</span> : null}
              </div>

              <div className="commit__mode">
                <label className="commit__mode-toggle">
                  <input
                    type="checkbox"
                    checked={includeAll}
                    disabled={busy}
                    onChange={(event) => setIncludeUnstaged(event.target.checked)}
                  />
                  <span>{t('Include unstaged changes')}</span>
                </label>
                <span className="commit__mode-counts">
                  {stagedCount} {t('staged')} · {unstagedCount} {t('unstaged')}
                </span>
              </div>
              <p className="commit__mode-hint">
                {includeAll
                  ? t('Everything in the working tree will be included in the commit.')
                  : t('Only staged files will be committed; the rest will stay in the working tree.')}
                {!includeAll && stagedCount === 0 ? ` ${t('Nothing is staged yet.')}` : null}
              </p>

              <ul className="commit__files" aria-label={t('Files in this commit')}>
                {files.map((file) => (
                  <li key={file.path} className="commit__file">
                    <span className="commit__status" data-kind={statusOf(file).kind}>
                      {statusOf(file).label}
                    </span>
                    <span className="commit__path" title={file.path}>
                      {file.path}
                    </span>
                    {file.staged ? (
                      <span className="commit__staged">{t('staged')}</span>
                    ) : null}
                    {file.added || file.removed ? (
                      <span className="commit__stats">
                        {file.added ? <span data-kind="add">+{file.added}</span> : null}
                        {file.removed ? <span data-kind="del">−{file.removed}</span> : null}
                      </span>
                    ) : null}
                  </li>
                ))}
              </ul>

              <div className="commit__label-row">
                <label className="commit__label" htmlFor="commit-message">
                  {t('Commit message')}
                </label>
                {undoMessage !== undefined ? (
                  <button
                    type="button"
                    className="commit__undo"
                    disabled={busy}
                    onClick={() => replaceMessage(undoMessage)}
                  >
                    {t('Undo')}
                  </button>
                ) : null}
              </div>

              <div
                className="commit__templates"
                role="group"
                aria-label={t('Commit message templates')}
                onKeyDown={(event) => {
                  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
                  const target = (event.target as HTMLElement | null)?.closest<HTMLButtonElement>('button')
                  if (!target) return
                  const buttons = Array.from(
                    event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')
                  )
                  const current = buttons.indexOf(target)
                  if (current < 0 || buttons.length === 0) return
                  let next = -1
                  if (event.key === 'ArrowRight') next = (current + 1) % buttons.length
                  else if (event.key === 'ArrowLeft') next = (current - 1 + buttons.length) % buttons.length
                  else if (event.key === 'Home') next = 0
                  else if (event.key === 'End') next = buttons.length - 1
                  if (next < 0) return
                  event.preventDefault()
                  buttons[next]?.focus()
                }}
              >
                {TEMPLATES.map((tag) => (
                  <button
                    key={tag}
                    type="button"
                    className="commit__template"
                    data-active={activeTemplate === tag ? 'true' : undefined}
                    aria-pressed={activeTemplate === tag}
                    disabled={busy}
                    onClick={() => applyTemplate(tag)}
                  >
                    {tag}
                  </button>
                ))}
              </div>

              <textarea
                id="commit-message"
                ref={inputRef}
                className="commit__input"
                rows={3}
                autoFocus
                disabled={busy}
                value={message}
                placeholder={t('Leave blank to auto-generate')}
                onChange={(event) => {
                  setUndoMessage(undefined)
                  setMessage(event.target.value)
                }}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
                  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                    event.preventDefault()
                    void submit('commit')
                  }
                }}
              />

              {checks.length > 0 ? (
                <ul className="commit__checks" aria-label={t('Pre-commit checks')}>
                  {checks.map((check) => (
                    <li className="commit__check" key={check.key} data-tone={check.tone}>
                      {check.tone === 'warn' ? (
                        <AlertTriangle size={11} aria-hidden="true" />
                      ) : (
                        <Info size={11} aria-hidden="true" />
                      )}
                      <span>{check.text}</span>
                    </li>
                  ))}
                </ul>
              ) : null}
            </>
          ) : null}

          {error ? <p className="commit__error" role="alert">{t(error)}</p> : null}
          {branchChanged ? <p className="commit__error" role="alert">{t('Switch back to the original branch to retry the push.')}</p> : null}

          {!pendingPush && git?.isRepo ? (
            <section
              ref={historyRef}
              className="commit__history"
              aria-label={t('Recent commits')}
            >
              <div className="commit__history-head">
                <button
                  type="button"
                  className="commit__history-toggle"
                  aria-expanded={historyOpen}
                  aria-controls="commit-history"
                  disabled={busy}
                  onClick={() => {
                    const opening = !historyOpen
                    setHistoryOpen(opening)
                    if (opening && window.innerHeight < 860) {
                      requestAnimationFrame(() =>
                        historyRef.current?.scrollIntoView({ block: 'nearest' })
                      )
                    }
                  }}
                >
                  <ChevronRight
                    size={12}
                    className="commit__history-chevron"
                    data-open={historyOpen ? 'true' : undefined}
                  />
                  <span>{t('Recent commits')}</span>
                </button>
                <button
                  type="button"
                  className="icon-btn commit__history-refresh"
                  disabled={busy || historyLoading}
                  aria-busy={historyLoading || undefined}
                  title={t(historyLoading ? 'Refreshing…' : 'Refresh recent commits')}
                  aria-label={t(historyLoading ? 'Refreshing…' : 'Refresh recent commits')}
                  onClick={() => void loadHistory()}
                >
                  <RefreshCw size={12} className={historyLoading ? 'spin' : undefined} />
                </button>
              </div>

              <div id="commit-history" hidden={!historyOpen}>
                {historyError ? (
                  <p className="commit__history-state">{t('The recent commits could not be read.')}</p>
                ) : !commits ? (
                  <p className="commit__history-state">{t('Reading recent commits…')}</p>
                ) : commits.length === 0 ? (
                  <p className="commit__history-state">{t('This repository has no commits yet.')}</p>
                ) : (
                  <ul
                    className="commit__history-list"
                    onKeyDown={(event) => {
                      // The history is one keyboard column: the arrows walk
                      // the recent commits so a reader can review them
                      // without tabbing through each row's side actions.
                      // Moving the focus does not apply a message — Enter on
                      // the row still does, because the row is its own button.
                      if (event.altKey || event.ctrlKey || event.metaKey) return
                      const target = event.target
                      if (!(target instanceof HTMLElement) || !target.matches('[data-commit-row]')) return
                      const rows = [
                        ...event.currentTarget.querySelectorAll<HTMLElement>('[data-commit-row]')
                      ]
                      const next = rowIndexAfterKey(event.key, rows.indexOf(target), rows.length)
                      if (next === undefined) return
                      event.preventDefault()
                      rows[next].focus()
                    }}
                  >
                    {commits.map((commit) => {
                      const pickLabel = files.length > 0
                        ? `${t('Use this commit message')}: ${commit.subject}`
                        : onOpenCommit
                          ? `${t('Open this commit')}: ${commit.subject}`
                          : commit.subject
                      return (
                        <li key={commit.hash} className="commit__history-row">
                          <button
                            type="button"
                            className="commit__history-pick"
                            data-commit-row={commit.hash}
                            disabled={busy}
                            title={pickLabel}
                            aria-label={pickLabel}
                            onClick={() => {
                              if (files.length > 0) pickCommit(commit)
                              else onOpenCommit?.(commit.hash)
                            }}
                          >
                            <span className="commit__history-hash">{commit.hash.slice(0, 7)}</span>
                            <span className="commit__history-subject">{commit.subject}</span>
                            <span className="commit__history-meta">
                              {commit.author ? (
                                <span className="commit__history-author" title={commit.author}>
                                  {commit.author}
                                </span>
                              ) : null}
                              {commit.date ? (
                                <span>{formatRelativeTime(commit.date, language, now)}</span>
                              ) : null}
                            </span>
                          </button>
                          {onOpenCommit ? (
                            <button
                              type="button"
                              className="commit__history-copy"
                              disabled={busy}
                              title={t('Open this commit')}
                              aria-label={`${t('Open this commit')}: ${commit.subject}`}
                              onClick={() => onOpenCommit(commit.hash)}
                            >
                              <Eye size={12} />
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="commit__history-copy"
                            disabled={busy}
                            title={copiedHash === commit.hash ? t('Copied') : t('Copy the hash')}
                            aria-label={copiedHash === commit.hash ? t('Copied') : t('Copy the hash')}
                            data-copied={copiedHash === commit.hash ? 'true' : undefined}
                            onClick={() => void copyHash(commit.hash)}
                          >
                            {copiedHash === commit.hash ? <Check size={11} /> : <Copy size={11} />}
                          </button>
                        </li>
                      )
                    })}
                  </ul>
                )}
              </div>
            </section>
          ) : null}
        </div>

        <div className="modal__foot">
          <button type="button" className="btn" disabled={busy} onClick={requestClose}>
            {t(pendingPush ? 'Close' : 'Cancel')}
          </button>
          <button
            type="button"
            className={pendingPush ? 'btn btn--primary' : 'btn'}
            disabled={!canPush}
            aria-busy={busyAction === 'push' || undefined}
            onClick={() => void submit('push')}
          >
            <Upload size={13} />
            {t(busyAction === 'push' ? 'Pushing…' : pendingPush ? 'Retry push' : 'Push')}
          </button>
          {!pendingPush ? (
            <>
              <button
                type="button"
                className="btn"
                disabled={!canCommit}
                aria-busy={busyAction === 'commit-push' || undefined}
                onClick={() => void submit('commit-push')}
              >
                <GitCommit size={13} />
                {busyAction === 'commit-push' ? t('Committing and pushing…') : t('Commit and push')}
              </button>
              <button
                type="button"
                className="btn btn--primary"
                disabled={!canCommit}
                aria-busy={busyAction === 'commit' || undefined}
                onClick={() => void submit('commit')}
              >
                <GitCommit size={13} />
                {busyAction === 'commit' ? t('Committing…') : t('Commit')}
              </button>
            </>
          ) : null}
        </div>
      </div>
    </div>,
    document.body
  )
}

/** A count with its singular spelled out, so every language keeps its own. */
function countText(
  count: number,
  t: (text: string) => string,
  singular: string,
  plural: string
): string {
  return count === 1 ? t(singular) : `${count} ${t(plural)}`
}

/**
 * True for a path that names a blob: a known binary extension, or no extension
 * at all. A leading dot starts a name (`.gitignore`), not an extension.
 */
function looksBinaryPath(filePath: string): boolean {
  const name = filePath.split(/[\\/]/).pop()?.toLowerCase() ?? ''
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return !name.startsWith('.')
  return BINARY_EXTENSIONS.has(name.slice(dot + 1))
}

/** True when the subject is one of the words that describe no change at all. */
function isGenericSubject(subject: string): boolean {
  // Trailing punctuation and a template prefix are noise around the word.
  let word = subject.toLowerCase().replace(/[.!?,;:]+$/, '').trim()
  const prefixed = /^([a-z]+):\s+(.+)$/.exec(word)
  if (prefixed && (TEMPLATES as readonly string[]).includes(prefixed[1])) {
    word = prefixed[2].trim()
  }
  return GENERIC_SUBJECTS.has(word)
}

/** The single letter git itself shows, and the tone it is drawn in. */
function statusOf(file: GitFileStatus): { label: string; kind: 'add' | 'del' | 'edit' | 'rename' } {
  if (file.untracked) return { label: 'A', kind: 'add' }
  if (file.index === 'D' || file.worktree === 'D') return { label: 'D', kind: 'del' }
  if (file.index === 'R' || file.worktree === 'R') return { label: 'R', kind: 'rename' }
  if (file.index === 'A') return { label: 'A', kind: 'add' }
  return { label: 'M', kind: 'edit' }
}
