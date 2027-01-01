import { useEffect, useState } from 'react'
import type { ReleaseNotes } from '@shared/types'
import { useT } from '../lib/i18n'
import { cachedAppReleaseNotes, loadAppReleaseNotes } from '../lib/release-notes'
import { ConfirmDialog } from './ConfirmDialog'
import { Markdown } from './Markdown'
import '../styles/release-notes.css'

type NotesState = 'loading' | 'ready' | 'missing'

/**
 * The one place release content is read.
 *
 * The Markdown comes from the release's own `RELEASE_NOTES.md` asset, or from
 * the copy bundled with the running build, so the reader sees what changed
 * without leaving the app. Notes are plain text handed to the sanitized
 * Markdown renderer: no HTML is executed and no release content is trusted as
 * markup.
 */
export function ReleaseNotesDialog({
  version,
  onClose
}: {
  version: string
  onClose: () => void
}) {
  const t = useT()
  const initial = cachedAppReleaseNotes(version)
  const [notes, setNotes] = useState<ReleaseNotes | null>(initial)
  const [state, setState] = useState<NotesState>(initial ? 'ready' : 'loading')
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    const cached = cachedAppReleaseNotes(version)
    if (cached) {
      setNotes(cached)
      setState('ready')
      return
    }
    let active = true
    setNotes(null)
    setState('loading')
    void loadAppReleaseNotes(version).then((loaded) => {
      if (!active) return
      if (loaded) {
        setNotes(loaded)
        setState('ready')
        return
      }
      setNotes(null)
      setState('missing')
    })
    return () => {
      active = false
    }
  }, [attempt, version])

  return (
    <ConfirmDialog
      className="release-notes-dialog"
      title={t("What's new in v{version}").replace('{version}', version)}
      body={t('See what changed in this release.')}
      confirmLabel="Got it"
      cancelLabel={null}
      onConfirm={onClose}
      onCancel={onClose}
    >
      <div className="release-notes" data-state={state} aria-busy={state === 'loading' || undefined}>
        {state === 'loading' ? (
          <p className="release-notes__empty" role="status">
            {t('Loading release notes…')}
          </p>
        ) : null}
        {state === 'missing' ? (
          <div className="release-notes__empty">
            <p>{t('No release notes are available for this version.')}</p>
            <button
              type="button"
              className="btn btn--sm"
              onClick={() => setAttempt((value) => value + 1)}
            >
              {t('Try again')}
            </button>
          </div>
        ) : null}
        {state === 'ready' && notes ? (
          <div className="release-notes__markdown">
            <Markdown>{notes.markdown}</Markdown>
          </div>
        ) : null}
      </div>
    </ConfirmDialog>
  )
}
