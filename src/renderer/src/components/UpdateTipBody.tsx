import { useEffect, useState } from 'react'
import { Download, Loader2, RefreshCw } from 'lucide-react'
import type { ReleaseNotes } from '@shared/types'
import type { AppUpdateInstall } from '../lib/app-update'
import { formatBytes } from '../lib/format'
import { useT } from '../lib/i18n'
import { cachedAppReleaseNotes, loadAppReleaseNotes } from '../lib/release-notes'
import { Markdown } from './Markdown'
import '../styles/update-tip.css'

type NotesState = 'loading' | 'ready' | 'missing'
type TipPhase = 'available' | 'downloading' | 'verifying' | 'ready' | 'preparing' | 'installing' | 'error'

export interface UpdateTipBodyProps {
  version: string
  install: AppUpdateInstall | null
  supported: boolean
  onAction: () => void
  onDismiss: () => void
}

/** The release document already carries its version in an H1; the card names it. */
function compactReleaseNotes(markdown: string): string {
  const body = markdown
    .replace(/^\s*#\s+[^\n]*(?:\n+|$)/, '')
    .replace(/^\s*##\s+(?:更新内容|What['’]s new|Release notes)\s*(?:\n+|$)/i, '')
    .trim()
  return body || markdown
}

/**
 * The content of the sidebar update popover.
 *
 * The strip was removed in favour of the update button beside Settings: this
 * card carries the concrete release identity (current → offered version),
 * the live phase, the release content and the one action the reader can take.
 * It is lazy-loaded with the Markdown renderer so an ordinary launch pays
 * nothing for it.
 */
export function UpdateTipBody({ version, install, supported, onAction, onDismiss }: UpdateTipBodyProps) {
  const t = useT()
  const initialNotes = cachedAppReleaseNotes(version)
  const [notes, setNotes] = useState<ReleaseNotes | null>(initialNotes)
  const [notesState, setNotesState] = useState<NotesState>(initialNotes ? 'ready' : 'loading')
  const [notesAttempt, setNotesAttempt] = useState(0)

  useEffect(() => {
    const cached = cachedAppReleaseNotes(version)
    if (cached) {
      setNotes(cached)
      setNotesState('ready')
      return
    }
    let active = true
    setNotes(null)
    setNotesState('loading')
    void loadAppReleaseNotes(version).then((loaded) => {
      if (!active) return
      if (loaded) {
        setNotes(loaded)
        setNotesState('ready')
        return
      }
      setNotes(null)
      setNotesState('missing')
    })
    return () => {
      active = false
    }
  }, [notesAttempt, version])

  const stage = install?.stage
  const failed = Boolean(install?.error)
  const phase: TipPhase = failed ? 'error' : (stage ?? 'available')
  const percent = install ? Math.min(100, Math.max(0, Math.round(install.percent))) : 0
  const doneBytes = install?.transferredBytes
  const totalBytes = install?.totalBytes
  const showTrack =
    phase === 'downloading' ||
    phase === 'verifying' ||
    phase === 'ready' ||
    phase === 'preparing' ||
    phase === 'installing'
  const indeterminate = phase === 'preparing' || phase === 'installing'
  const progressValue = phase === 'ready' ? 100 : percent

  let detail: string | null = null
  if (phase === 'downloading') {
    detail =
      doneBytes !== undefined && totalBytes
        ? t('Downloaded {done} of {total}')
            .replace('{done}', () => formatBytes(doneBytes))
            .replace('{total}', () => formatBytes(totalBytes))
        : t('Downloading…')
  } else if (phase === 'verifying') {
    detail = t('Verifying the downloaded installer before restart.')
  } else if (phase === 'ready') {
    detail = t('The installer is verified. Restart Pi Desktop to finish updating.')
  } else if (phase === 'preparing') {
    detail = t('Closing background tasks and preparing to restart.')
  } else if (phase === 'installing') {
    detail = t('Pi Desktop will close and reopen automatically. This popup disappears after the update finishes.')
  } else if (phase === 'error') {
    detail = t(install?.error?.trim() || 'Update failed. Please try again.')
  }

  const busy =
    phase === 'downloading' ||
    phase === 'verifying' ||
    phase === 'preparing' ||
    phase === 'installing'
  const actionLabel =
    phase === 'ready'
      ? t('Restart and install')
      : phase === 'error'
        ? t('Try again')
        : phase === 'downloading'
          ? `${t('Downloading…')} ${percent}%`
          : phase === 'verifying'
            ? t('Verifying the update…')
            : phase === 'preparing'
              ? t('Preparing to restart and update…')
              : phase === 'installing'
                ? t('Restarting to install the update…')
                : supported
                  ? t('Download update')
                  : t('Open download page')
  const ActionIcon = busy ? Loader2 : phase === 'available' ? Download : RefreshCw

  return (
    <div className="update-tip" data-phase={phase}>
      {detail ? (
        <div className="update-tip__phase">
          <div className="update-tip__phase-head">
            <span className="update-tip__detail" role="status">
              {detail}
            </span>
            {phase === 'downloading' || phase === 'verifying' ? (
              <span className="update-tip__percent">{progressValue}%</span>
            ) : null}
          </div>
          {showTrack ? (
            <div
              className="update-tip__track"
              role="progressbar"
              aria-label={t('Update progress')}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={indeterminate ? undefined : progressValue}
              data-indeterminate={indeterminate || undefined}
            >
              <span
                className="update-tip__fill"
                style={indeterminate ? undefined : { width: `${progressValue}%` }}
              />
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="update-tip__notes-head">
        <span className="update-tip__notes-title">{t("What's new")}</span>
        <span className="update-tip__notes-version">v{version}</span>
      </div>
      <div
        className="update-tip__notes"
        data-state={notesState}
        tabIndex={0}
        aria-label={t("What's new")}
      >
        {notesState === 'loading' ? (
          <p className="update-tip__empty" role="status">
            {t('Loading release notes…')}
          </p>
        ) : null}
        {notesState === 'missing' ? (
          <div className="update-tip__empty">
            <p>{t('No release notes are available for this version.')}</p>
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={() => setNotesAttempt((value) => value + 1)}
            >
              {t('Try again')}
            </button>
          </div>
        ) : null}
        {notesState === 'ready' && notes ? (
          <Markdown>{compactReleaseNotes(notes.markdown)}</Markdown>
        ) : null}
      </div>

      <div className="update-tip__actions">
        <button
          type="button"
          className="btn btn--primary btn--sm update-tip__action"
          disabled={busy || undefined}
          aria-busy={busy || undefined}
          data-busy={busy || undefined}
          onClick={onAction}
        >
          <ActionIcon size={12} className={busy ? 'update-tip__spin' : undefined} />
          {actionLabel}
        </button>
        {phase === 'available' ? (
          <button type="button" className="btn btn--ghost btn--sm" onClick={onDismiss}>
            {t('Not now')}
          </button>
        ) : null}
      </div>
    </div>
  )
}
