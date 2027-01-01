import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { ArrowRightLeft, FolderOpen, RefreshCw } from 'lucide-react'
import type { ImportFailure, ImportScanResult, ImportSourceId } from '@shared/types'
import { IMPORT_CONTENT_BYTES_LIMIT, IMPORT_MESSAGE_LIMIT } from '@shared/import-limits'
import { formatBytes, formatClock, formatDateTime } from '../../lib/format'
import { useT } from '../../lib/i18n'
import { rowIndexAfterKey } from '../../lib/row-nav'
import { errorText, errorTextOr } from '../../lib/ipc-error'
import {
  everySourceEmpty,
  isSourceFullyImported,
  remainingOfSource,
  sessionsOfSource
} from '../../lib/import-source'
import {
  dismissStorageImportError,
  getStorageImportState,
  retryStorageImport,
  startStorageImport,
  subscribeStorageImport
} from '../../lib/storage-import'
import { useAppStore } from '../../store/useAppStore'
import { PageIntro, SettingsGroup } from './SettingsShared'
import '../../styles/storage-settings.css'

/** How a source names itself and where its scan lives, for the file manager. */
const SOURCE_NAMES: Record<ImportSourceId, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex'
}

/** How many failed sessions the receipt lists before it says it stopped. */
const LISTED_FAILURES = 10

/**
 * The last scan, kept so the page paints before the sources answer.
 *
 * The scan costs a few hundred milliseconds on a real profile (title hints read
 * a bounded window of the newest sessions), which is short enough to hide but
 * long enough to see on every visit. The page draws the previous answer at once
 * and refreshes behind it — the same bargain the storage page makes with its
 * last report. The scan's ids stay valid for the session it was taken in.
 */
let lastScan: ImportScanResult | null = null
let lastScannedAt = 0

/** Why a session did not make it in, in the reader's words. */
function failureReason(failure: ImportFailure, t: (text: string) => string): string {
  if (failure.detail) return t(failure.detail)
  if (failure.reason === 'already-imported') return t('Already imported.')
  if (failure.reason === 'no-conversation' || failure.reason === 'empty') {
    return t('The session was empty.')
  }
  return t('The session could not be read.')
}

/** The reveal target each source's "open folder" button asks the main process for. */
const SOURCE_REVEAL: Record<ImportSourceId, 'claude' | 'codex'> = {
  'claude-code': 'claude',
  codex: 'codex'
}


/**
 * Bring conversations over from other coding agents.
 *
 * This used to be the bottom half of the Storage and data page, beside a disk
 * report it had nothing to do with: one page measured what the app keeps, the
 * other copied what another app kept. They are two different jobs, so this page
 * owns the import and the storage page owns the disk.
 *
 * The sources are read from the scan, not hard-coded into the markup: the main
 * process answers one summary per source it knows, and the page draws whatever
 * it is given. A third agent therefore appears here by existing in the main
 * process, and an agent that is not supported yet is said plainly instead of
 * being drawn as an empty card.
 */
type MigrationFocusIntent =
  | { kind: 'load' }
  | { kind: 'dismiss' }
  | { kind: 'retry'; fallback: MigrationFocusIntent | null }
  | { kind: 'source'; sourceId: ImportSourceId }
  | {
      kind: 'session'
      sourceId: ImportSourceId
      sessionId: string
      afterIds: string[]
      beforeIds: string[]
    }

export function DataMigrationSettings() {
  const t = useT()
  const language = useAppStore((state) => state.settings.language)
  const showToast = useAppStore((state) => state.showToast)

  const [scan, setScan] = useState<ImportScanResult | null>(lastScan)
  const [scannedAt, setScannedAt] = useState(lastScannedAt)
  const [loading, setLoading] = useState(() => scan === null)
  const [refreshing, setRefreshing] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [importState, setImportState] = useState(getStorageImportState)
  const [expandedSource, setExpandedSource] = useState<ImportSourceId | null>(null)

  const alive = useRef(true)
  const requestSeq = useRef(0)
  const lastCompletedSeq = useRef(importState.completedSeq)
  const pageRef = useRef<HTMLDivElement>(null)
  const retryLoadBtnRef = useRef<HTMLButtonElement>(null)
  const retryImportBtnRef = useRef<HTMLButtonElement>(null)
  const refreshBtnRef = useRef<HTMLButtonElement>(null)
  const pendingFocusRef = useRef<MigrationFocusIntent | null>(null)
  const lastImportIntentRef = useRef<MigrationFocusIntent | null>(null)

  const load = useCallback(
    async (mode: 'initial' | 'refresh' = 'initial') => {
      const seq = ++requestSeq.current
      if (mode === 'initial') setLoading(true)
      else setRefreshing(true)
      setLoadError('')
      try {
        if (typeof window.pi?.storage?.scanSources !== 'function') {
          throw new Error(t('The import settings are not available in this build.'))
        }
        const next = await window.pi.storage.scanSources()
        if (!alive.current || seq !== requestSeq.current) return
        setScan(next)
        setScannedAt(Date.now())
        lastScan = next
        lastScannedAt = Date.now()
      } catch (error) {
        if (!alive.current || seq !== requestSeq.current) return
        setLoadError(`${t('Could not scan the other apps')}: ${t(errorText(error))}`)
      } finally {
        // The flag this request set is cleared whatever the sequence says: an
        // initial scan superseded by a refresh used to leave `loading` on for
        // good, so a failed refresh drew "Scanning…" under its own error with
        // nothing running.
        if (alive.current) {
          if (mode === 'initial') setLoading(false)
          else setRefreshing(false)
        }
      }
    },
    [t]
  )

  useEffect(() => {
    alive.current = true
    // A kept scan is already on screen; the load behind it is a refresh, so
    // the reader never watches a spinner for a list they saw a minute ago.
    void load(scan ? 'refresh' : 'initial')
    return () => {
      alive.current = false
      requestSeq.current += 1
    }
    // The kept scan at mount decides the mode; later scans are the result.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load])

  useEffect(() => subscribeStorageImport(() => setImportState(getStorageImportState())), [])

  // Restore focus only after both the active import and its post-import scan
  // refresh finish so targets resolve against the updated DOM.
  useEffect(() => {
    if (
      loading ||
      refreshing ||
      importState.running ||
      importState.completedSeq !== lastCompletedSeq.current
    ) {
      return
    }
    const pending = pendingFocusRef.current
    if (!pending) return
    pendingFocusRef.current = null

    const frame = window.requestAnimationFrame(() => {
      const active = document.activeElement
      if (
        active &&
        active !== document.body &&
        active !== document.documentElement &&
        active !== pageRef.current
      ) {
        return
      }
      const page = pageRef.current
      if (!page) return

      const sourceCardFor = (sourceId: ImportSourceId): HTMLElement | null => {
        const cards = Array.from(page.querySelectorAll<HTMLElement>('[data-migration-source]'))
        return cards.find((el) => el.getAttribute('data-migration-source') === sourceId) ?? null
      }

      const fallbackGlobal = (): HTMLElement | null => {
        if (loadError && retryLoadBtnRef.current && !retryLoadBtnRef.current.disabled) {
          return retryLoadBtnRef.current
        }
        if (importState.error && retryImportBtnRef.current && !retryImportBtnRef.current.disabled) {
          return retryImportBtnRef.current
        }
        if (refreshBtnRef.current && !refreshBtnRef.current.disabled) {
          return refreshBtnRef.current
        }
        return (
          page.querySelector<HTMLButtonElement>('[data-migration-source-import]:not(:disabled)') ??
          page.querySelector<HTMLButtonElement>('.storage-source__toggle:not(:disabled)') ??
          null
        )
      }

      const resolveIntent = (intent: MigrationFocusIntent): HTMLElement | null => {
        if (intent.kind === 'load' || intent.kind === 'dismiss') {
          return fallbackGlobal()
        }
        if (intent.kind === 'retry') {
          if (importState.error && retryImportBtnRef.current && !retryImportBtnRef.current.disabled) {
            return retryImportBtnRef.current
          }
          return intent.fallback ? resolveIntent(intent.fallback) : fallbackGlobal()
        }
        if (intent.kind === 'source') {
          const card = sourceCardFor(intent.sourceId)
          return (
            card?.querySelector<HTMLButtonElement>('[data-migration-source-import]:not(:disabled)') ??
            card?.querySelector<HTMLButtonElement>('.storage-source__toggle:not(:disabled)') ??
            card?.querySelector<HTMLButtonElement>('[data-migration-open-folder]:not(:disabled)') ??
            fallbackGlobal()
          )
        }
        const card = sourceCardFor(intent.sourceId)
        if (card) {
          const rows = Array.from(card.querySelectorAll<HTMLElement>('[data-migration-session]'))
          const findSessionBtn = (id: string): HTMLButtonElement | null => {
            const row = rows.find((el) => el.getAttribute('data-migration-session') === id)
            const btn = row?.querySelector<HTMLButtonElement>('button')
            return btn && !btn.disabled ? btn : null
          }
          for (const id of [intent.sessionId, ...intent.afterIds, ...intent.beforeIds]) {
            const found = findSessionBtn(id)
            if (found) return found
          }
          return (
            card.querySelector<HTMLButtonElement>('.storage-session button:not(:disabled)') ??
            card.querySelector<HTMLButtonElement>('.storage-source__toggle:not(:disabled)') ??
            card.querySelector<HTMLButtonElement>('[data-migration-source-import]:not(:disabled)') ??
            fallbackGlobal()
          )
        }
        return fallbackGlobal()
      }

      ;(resolveIntent(pending) ?? page).focus()
    })

    return () => window.cancelAnimationFrame(frame)
  }, [
    importState.completedSeq,
    importState.error,
    importState.running,
    loadError,
    loading,
    refreshing,
    scan
  ])

  // An import that finished while another settings page was on screen still
  // has to refresh the list this page draws.
  useEffect(() => {
    if (importState.completedSeq === lastCompletedSeq.current) return
    lastCompletedSeq.current = importState.completedSeq
    void load('refresh')
  }, [importState.completedSeq, load])

  const reveal = (source: ImportSourceId) => {
    const target = SOURCE_REVEAL[source]
    // A source the main process knows but this build does not cannot be
    // opened; the row still imports, so say nothing rather than crash.
    if (!target) return
    void window.pi.storage.reveal(target).catch((error: unknown) => {
      showToast(t(errorTextOr(error, 'Could not open the folder.')), 'error')
    })
  }

  const anyImportRunning = importState.running

  return (
    <div className="settings-page storage-page migration-page" ref={pageRef} tabIndex={-1}>
      <PageIntro
        description={t(
          "Copy conversations from other AI coding agents into Pi Desktop. Imports are copies; the other app's data is not changed."
        )}
      />

      {loadError ? (
        <div className="usage-status" data-tone="error" role="alert">
          <span>{t(loadError)}</span>
          <button
            type="button"
            className="btn btn--sm"
            ref={retryLoadBtnRef}
            onClick={() => {
              pendingFocusRef.current = { kind: 'load' }
              void load('initial')
            }}
          >
            {t('Try again')}
          </button>
        </div>
      ) : null}

      {/* An import that failed must be visible before the cards it acted on,
          and it must offer its own way out: trying the same request again, or
          putting the message away without starting another run. */}
      {importState.error ? (
        <div className="usage-status" data-tone="error" role="alert">
          <span>{t(importState.error)}</span>
          <button
            type="button"
            className="btn btn--sm"
            ref={retryImportBtnRef}
            disabled={anyImportRunning}
            onClick={() => {
              pendingFocusRef.current = { kind: 'retry', fallback: lastImportIntentRef.current }
              void retryStorageImport()
            }}
          >
            {t('Try again')}
          </button>
          <button
            type="button"
            className="btn btn--sm"
            onClick={() => {
              pendingFocusRef.current = { kind: 'dismiss' }
              dismissStorageImportError()
            }}
          >
            {t('Dismiss')}
          </button>
        </div>
      ) : null}

      <SettingsGroup
        title={t('Import conversations')}
        action={
          <span className="storage-actions">
            <button
              type="button"
              className="btn btn--sm"
              ref={refreshBtnRef}
              disabled={loading || refreshing || anyImportRunning}
              aria-busy={refreshing || undefined}
              onClick={() => {
                pendingFocusRef.current = { kind: 'load' }
                void load('refresh')
              }}
            >
              <RefreshCw size={13} aria-hidden="true" className={refreshing ? 'storage-spin' : undefined} />
              {refreshing ? t('Refreshing…') : t('Refresh')}
            </button>
          </span>
        }
      >
        <p className="storage-note">
          {t('Tool calls, tool output and subagent transcripts are not imported.')}{' '}
          {t(
            'Each conversation keeps up to {messages} messages and {size} of text; oversized images are left behind and the conversation is marked as shortened.'
          )
            .replace('{messages}', String(IMPORT_MESSAGE_LIMIT))
            .replace('{size}', formatBytes(IMPORT_CONTENT_BYTES_LIMIT))}{' '}
          {t('Import all brings every conversation this scan found, not only the ones listed.')}
        </p>

        {!scan && loading ? (
          <div className="usage-status" role="status">
            <span className="spinner" aria-hidden="true" />
            <span>{t('Scanning…')}</span>
          </div>
        ) : null}

        {scan?.truncated ? (
          <span className="storage-status" data-tone="warning" role="status">
            {t('The scan stopped at its limit; some older sessions are not listed.')}
          </span>
        ) : null}

        {scan && scan.sources.length === 0 ? (
          <span className="storage-status" role="status">
            {t('No import sources are available in this build.')}
          </span>
        ) : null}

        {scan && everySourceEmpty(scan) ? (
          <span className="storage-status" role="status">
            {t(
              'No conversations from Claude Code or Codex were found. Use one of them on this computer, then refresh.'
            )}
          </span>
        ) : null}

        {scannedAt ? (
          <span className="storage-status storage-status--quiet">
            {t('Scanned {time}').replace('{time}', formatClock(scannedAt, undefined, language))}
          </span>
        ) : null}

        {scan?.sources.map((source) => {
          const name = SOURCE_NAMES[source.id] ?? source.id
          const sessions = sessionsOfSource(scan, source.id)
          const expanded = expandedSource === source.id
          const running = importState.running && importState.source === source.id
          const progress = importState.progress?.source === source.id ? importState.progress : null
          const progressPercent =
            progress && progress.total > 0
              ? Math.min(100, Math.round((progress.done / progress.total) * 100))
              : 0
          const everythingImported = isSourceFullyImported(source)
          const remaining = remainingOfSource(source)
          const importLabel =
            running && !importState.sessionId
              ? t('Importing…')
              : remaining > 0 && source.imported > 0
                ? t('Import remaining ({count})').replace('{count}', String(remaining))
                : t('Import all')
          return (
            <div className="storage-source" key={source.id} data-migration-source={source.id}>
              <div className="storage-source__head">
                <span className="storage-source__name">
                  {name}
                  <span
                    className="storage-source__state"
                    data-state={source.exists ? 'found' : 'missing'}
                  >
                    {source.exists ? t('Found') : t('Not found')}
                  </span>
                </span>
                <span className="storage-source__actions">
                  {source.exists ? (
                    <button
                      type="button"
                      className="icon-btn"
                      data-migration-open-folder=""
                      title={`${t('Open the source folder')}: ${name}`}
                      aria-label={`${t('Open the source folder')}: ${name}`}
                      onClick={() => reveal(source.id)}
                    >
                      <FolderOpen size={14} />
                    </button>
                  ) : null}
                  {everythingImported ? (
                    <span className="settings-badge">{t('All imported')}</span>
                  ) : (
                    <button
                      type="button"
                      className="btn btn--sm"
                      data-migration-source-import=""
                      disabled={
                        !source.exists ||
                        source.sessions === 0 ||
                        anyImportRunning ||
                        refreshing
                      }
                      title={t('Importing again skips conversations that were already imported.')}
                      aria-label={`${importLabel} — ${name}`}
                      aria-busy={(running && !importState.sessionId) || undefined}
                      onClick={() => {
                        const intent: MigrationFocusIntent = { kind: 'source', sourceId: source.id }
                        pendingFocusRef.current = intent
                        lastImportIntentRef.current = intent
                        void startStorageImport(source.id)
                      }}
                    >
                      {importLabel}
                    </button>
                  )}
                </span>
              </div>
              <span className="storage-source__path" title={source.path}>
                {source.path}
              </span>
              <span className="storage-source__meta">
                {source.exists
                  ? t('{count} conversations · {size}')
                      .replace('{count}', String(source.sessions))
                      .replace('{size}', formatBytes(source.bytes))
                  : t('The source folder was not found.')}
                {source.imported > 0
                  ? ` · ${t('Already imported: {count}').replace('{count}', String(source.imported))}`
                  : ''}
              </span>
              {progress ? (
                <div
                  className="storage-progress"
                  role="progressbar"
                  aria-valuemin={0}
                  aria-valuemax={progress.total}
                  aria-valuenow={progress.done}
                  aria-label={t('Importing {done} of {total}: {title}')
                    .replace('{done}', String(progress.done))
                    .replace('{total}', String(progress.total))
                    // A session title is arbitrary text; a `$&` in it must be
                    // printed, not read as a replacement pattern.
                    .replace('{title}', () => progress.title)}
                >
                  <span className="storage-progress__label">
                    {t('Importing {done} of {total}: {title}')
                      .replace('{done}', String(progress.done))
                      .replace('{total}', String(progress.total))
                      .replace('{title}', () => progress.title)}
                  </span>
                  <span className="storage-progress__track" aria-hidden="true">
                    <span
                      className="storage-progress__fill"
                      style={{ width: `${progressPercent}%` }}
                    />
                  </span>
                </div>
              ) : running ? (
                <span className="storage-status" role="status">
                  {t('Starting the import…')}
                </span>
              ) : null}
              {sessions.length > 0 ? (
                <button
                  type="button"
                  className="storage-source__toggle"
                  aria-expanded={expanded}
                  aria-label={`${expanded ? t('Hide sessions') : t('Show sessions')}: ${name}`}
                  onClick={() => setExpandedSource(expanded ? null : source.id)}
                >
                  {expanded ? t('Hide sessions') : t('Show sessions')}
                </button>
              ) : source.exists ? (
                <span className="storage-source__meta">{t('No conversations found.')}</span>
              ) : null}
              {expanded ? (
                <div
                  className="storage-sessions"
                  onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
                    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
                    const target =
                      event.target instanceof HTMLElement
                        ? event.target.closest<HTMLButtonElement>('.storage-session button')
                        : null
                    if (!target) return
                    const buttons = Array.from(
                      event.currentTarget.querySelectorAll<HTMLButtonElement>(
                        '.storage-session button:not(:disabled)'
                      )
                    )
                    const current = buttons.indexOf(target)
                    if (current < 0) return
                    const next = rowIndexAfterKey(event.key, current, buttons.length)
                    if (next === undefined) return
                    event.preventDefault()
                    buttons[next]?.focus()
                  }}
                >
                  {sessions.map((session) => {
                    const sessionBusy =
                      importState.running &&
                      importState.source === source.id &&
                      importState.sessionId === session.id
                    const sessionActionLabel = sessionBusy ? t('Importing…') : t('Import')
                    const sessionLabelName =
                      session.title || session.id.slice(0, 12) || t('Untitled session')
                    return (
                      <div className="storage-session" key={session.id} data-migration-session={session.id}>
                        <span className="storage-session__info">
                          <span className="storage-session__title" title={session.title}>
                            {session.title}
                          </span>
                          <span className="storage-session__meta">
                            {formatDateTime(session.modifiedAt, language)} · {formatBytes(session.bytes)}
                          </span>
                        </span>
                        {session.imported ? (
                          <span className="settings-badge">{t('Imported')}</span>
                        ) : (
                          <button
                            type="button"
                            className="btn btn--sm"
                            disabled={anyImportRunning || refreshing}
                            aria-label={`${sessionActionLabel}: ${sessionLabelName}`}
                            aria-busy={sessionBusy || undefined}
                            onClick={() => {
                              const unimportedIds = sessions
                                .filter((s) => !s.imported)
                                .map((s) => s.id)
                              const idx = unimportedIds.indexOf(session.id)
                              const intent: MigrationFocusIntent = {
                                kind: 'session',
                                sourceId: source.id,
                                sessionId: session.id,
                                afterIds: idx >= 0 ? unimportedIds.slice(idx + 1) : [],
                                beforeIds: idx > 0 ? unimportedIds.slice(0, idx).reverse() : []
                              }
                              pendingFocusRef.current = intent
                              lastImportIntentRef.current = intent
                              void startStorageImport(source.id, session.id)
                            }}
                          >
                            {sessionActionLabel}
                          </button>
                        )}
                      </div>
                    )
                  })}
                  {source.sessions > sessions.length ? (
                    <span className="storage-source__meta">
                      {t(
                        'Only the newest {listed} of {total} are listed here. Import all includes every conversation found.'
                      )
                        .replace('{listed}', String(sessions.length))
                        .replace('{total}', String(source.sessions))}
                    </span>
                  ) : null}
                </div>
              ) : null}
            </div>
          )
        })}

        {/* The page is source-driven: this row says where a new source lands
            instead of pretending a third card already exists. It waits for the
            scan so the loading state is one spinner, not a half-drawn page. */}
        {scan ? (
          <div className="storage-source storage-source--other">
            <div className="storage-source__head">
              <span className="storage-source__name">
                <ArrowRightLeft size={14} aria-hidden="true" className="storage-source__glyph" />
                {t('Other agents')}
                <span className="storage-source__state" data-state="missing">
                  {t('Not supported yet')}
                </span>
              </span>
            </div>
            <span className="storage-source__meta">
              {t('Agents such as Gemini CLI and Cursor will appear here once they are supported.')}
            </span>
          </div>
        ) : null}
      </SettingsGroup>

      {importState.result ? (
        <SettingsGroup title={t('Last import')}>
          <div
            className="storage-status"
            data-tone={importState.result.failed.length ? 'warning' : undefined}
            role="status"
          >
            <span>
              {t('Imported {count} conversations.').replace(
                '{count}',
                String(importState.result.imported)
              )}
            </span>
            {importState.result.skipped > 0 ? (
              <span>
                {t('Skipped {count} already imported.').replace(
                  '{count}',
                  String(importState.result.skipped)
                )}
              </span>
            ) : null}
            {importState.result.truncated > 0 ? (
              <span>
                {t('{count} conversations were imported with a shorter transcript.').replace(
                  '{count}',
                  String(importState.result.truncated)
                )}
              </span>
            ) : null}
            {importState.result.failed.length > 0 ? (
              <span>
                {t('{count} could not be imported.').replace(
                  '{count}',
                  String(importState.result.failed.length)
                )}
              </span>
            ) : null}
          </div>
          <span className="storage-status storage-status--quiet">
            {t('Importing again skips conversations that were already imported.')}
          </span>
          {importState.result.failed.length > 0 ? (
            <details className="storage-failures">
              <summary>{t('Failed conversations')}</summary>
              <ul>
                {importState.result.failed.slice(0, LISTED_FAILURES).map((failure) => (
                  <li key={failure.id}>
                    <span className="storage-failures__id" title={failure.title ?? failure.id}>
                      {failure.title || failure.id.slice(0, 12) || t('Untitled session')}
                    </span>
                    <span>{failureReason(failure, t)}</span>
                  </li>
                ))}
              </ul>
              {importState.result.failed.length > LISTED_FAILURES ? (
                <span className="storage-source__meta">
                  {t('Only the first {count} failures are listed.').replace(
                    '{count}',
                    String(LISTED_FAILURES)
                  )}
                </span>
              ) : null}
            </details>
          ) : null}
        </SettingsGroup>
      ) : null}
    </div>
  )
}
