import { useCallback, useEffect, useRef, useState } from 'react'
import { FolderOpen, RefreshCw, Trash2 } from 'lucide-react'
import type {
  ImportScanResult,
  ImportSourceId,
  StorageAreaId,
  StorageCleanupId,
  StorageReport,
  StorageRevealTarget
} from '@shared/types'
import { formatBytes, formatDateTime } from '../../lib/format'
import { useT } from '../../lib/i18n'
import { errorText, errorTextOr } from '../../lib/ipc-error'
import {
  getStorageImportState,
  startStorageImport,
  subscribeStorageImport
} from '../../lib/storage-import'
import { useAppStore } from '../../store/useAppStore'
import { ConfirmDialog } from '../ConfirmDialog'
import { PageIntro, SettingsGroup } from './SettingsShared'
import '../../styles/storage-settings.css'

/** The order the page reads in: user data first, then the rebuildable stores. */
const AREA_ORDER: readonly StorageAreaId[] = [
  'conversations',
  'sideChats',
  'chats',
  'memories',
  'state',
  'indexes',
  'updates',
  'cli',
  'logs'
]

const AREA_LABELS: Record<StorageAreaId, string> = {
  conversations: 'Conversation files',
  sideChats: 'Side chats',
  chats: 'Chats without a project',
  memories: 'Memories',
  indexes: 'Caches and indexes',
  updates: 'Downloaded updates',
  cli: 'Installed Pi CLIs',
  logs: 'Logs',
  state: 'Settings and state'
}

const AREA_DESCRIPTIONS: Record<StorageAreaId, string> = {
  conversations: 'Session files in every Pi session folder.',
  sideChats: 'Side chats live beside their main conversation.',
  chats: 'The working folder for chats that have no project.',
  memories: 'Learned memories and their per-session notes.',
  indexes: 'Search and usage sidecars; they rebuild as you use the app.',
  updates: 'Installers downloaded by the update check.',
  cli: 'Full copies of the Pi CLI; only the active version is used.',
  logs: 'Diagnostic logs written by the app.',
  state: 'Settings, hooks, scheduled tasks and other small state files.'
}

interface CleanupAction {
  id: StorageCleanupId
  area: StorageAreaId
  body: string
}

const CLEANUPS: readonly CleanupAction[] = [
  {
    id: 'indexes',
    area: 'indexes',
    body: 'Caches and indexes are rebuilt as you use the app.'
  },
  {
    id: 'updates',
    area: 'updates',
    body: 'The next update check downloads the installer again.'
  },
  {
    id: 'cli',
    area: 'cli',
    body: 'The active Pi CLI stays; older copies are removed.'
  },
  {
    id: 'logs',
    area: 'logs',
    body: 'Logs are diagnostic text; the app writes new ones when needed.'
  }
]

function sourceName(id: ImportSourceId): string {
  return id === 'claude-code' ? 'Claude Code' : 'Codex'
}

function revealTargetFor(source: ImportSourceId): StorageRevealTarget {
  return source === 'claude-code' ? 'claude' : 'codex'
}

export function StorageSettings() {
  const t = useT()
  const language = useAppStore((state) => state.settings.language)
  const showToast = useAppStore((state) => state.showToast)

  const [report, setReport] = useState<StorageReport | null>(null)
  const [scan, setScan] = useState<ImportScanResult | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [cleanupTarget, setCleanupTarget] = useState<StorageCleanupId | null>(null)
  const [cleanupBusy, setCleanupBusy] = useState<StorageCleanupId | null>(null)
  const [cleanupError, setCleanupError] = useState('')
  const [cleanupSkipped, setCleanupSkipped] = useState(false)
  const [importState, setImportState] = useState(getStorageImportState)
  const [expandedSource, setExpandedSource] = useState<ImportSourceId | null>(null)

  const alive = useRef(true)
  const requestSeq = useRef(0)
  const lastCompletedSeq = useRef(importState.completedSeq)

  const load = useCallback(
    async (mode: 'initial' | 'refresh' = 'initial') => {
      const seq = ++requestSeq.current
      if (mode === 'initial') setLoading(true)
      else setRefreshing(true)
      setLoadError('')
      try {
        if (typeof window.pi?.storage?.report !== 'function' || typeof window.pi.storage.scanSources !== 'function') {
          throw new Error(t('The storage settings are not available in this build.'))
        }
        const [nextReport, nextScan] = await Promise.all([
          window.pi.storage.report(),
          window.pi.storage.scanSources()
        ])
        if (!alive.current || seq !== requestSeq.current) return
        setReport(nextReport)
        setScan(nextScan)
      } catch (error) {
        if (!alive.current || seq !== requestSeq.current) return
        setLoadError(`${t('Could not measure storage')}: ${t(errorText(error))}`)
      } finally {
        if (alive.current && seq === requestSeq.current) {
          if (mode === 'initial') setLoading(false)
          else setRefreshing(false)
        }
      }
    },
    [t]
  )

  useEffect(() => {
    alive.current = true
    void load('initial')
    return () => {
      alive.current = false
      requestSeq.current += 1
    }
  }, [load])

  useEffect(() => subscribeStorageImport(() => setImportState(getStorageImportState())), [])

  // A run started before this page mounted (or finished while another settings
  // page was on screen) still has to refresh the scan it left behind.
  useEffect(() => {
    if (importState.completedSeq === lastCompletedSeq.current) return
    lastCompletedSeq.current = importState.completedSeq
    void load('refresh')
  }, [importState.completedSeq, load])

  const areaById = (id: StorageAreaId) => report?.areas.find((area) => area.id === id)

  const runCleanup = async () => {
    const id = cleanupTarget
    if (!id || cleanupBusy) return
    setCleanupBusy(id)
    setCleanupError('')
    setCleanupSkipped(false)
    // A refresh already walking the disk measured the pre-delete tree; this
    // cleanup's fresh report must not be overwritten by that older answer.
    requestSeq.current += 1
    try {
      const result = await window.pi.storage.cleanup(id)
      setReport(result.report)
      setCleanupSkipped(result.skipped.length > 0)
      setCleanupTarget(null)
      showToast(
        result.freedBytes > 0
          ? t('Freed {size}.').replace('{size}', formatBytes(result.freedBytes))
          : t('Nothing was left to remove.')
      )
    } catch (error) {
      setCleanupError(`${t('Could not clean up')}: ${t(errorText(error))}`)
    } finally {
      setCleanupBusy(null)
    }
  }

  const reveal = (target: StorageRevealTarget) => {
    void window.pi.storage.reveal(target).catch((error: unknown) => {
      showToast(t(errorTextOr(error, 'Could not open the folder.')), 'error')
    })
  }

  const runImport = (source: ImportSourceId, id?: string) => {
    void startStorageImport(source, id)
  }

  const areas = AREA_ORDER.map((id) => areaById(id)).filter(
    (area): area is NonNullable<typeof area> => area !== undefined
  )
  const cleanupAction = CLEANUPS.find((action) => action.id === cleanupTarget)
  const cleanupArea = cleanupAction ? areaById(cleanupAction.area) : undefined
  const anyImportRunning = importState.running

  return (
    <div className="settings-page storage-page">
      <PageIntro
        description={t(
          'See what Pi Desktop keeps on this computer, clean up data that can be rebuilt, and bring conversations over from other apps.'
        )}
      />

      {loadError ? (
        <div className="usage-status" data-tone="error" role="alert">
          <span>{t(loadError)}</span>
          <button type="button" className="btn btn--sm" onClick={() => void load('initial')}>
            {t('Try again')}
          </button>
        </div>
      ) : loading && !report ? (
        <div className="usage-status" role="status">
          <span className="spinner" aria-hidden="true" />
          <span>{t('Measuring…')}</span>
        </div>
      ) : null}

      {report ? (
        <SettingsGroup
          title={t('Disk usage')}
          action={
            <span className="storage-actions">
              <button
                type="button"
                className="btn btn--sm"
                disabled={refreshing || anyImportRunning}
                aria-busy={refreshing || undefined}
                onClick={() => void load('refresh')}
              >
                <RefreshCw size={13} aria-hidden="true" className={refreshing ? 'storage-spin' : undefined} />
                {refreshing ? t('Refreshing…') : t('Refresh')}
              </button>
              <button type="button" className="btn btn--sm" onClick={() => reveal('userData')}>
                <FolderOpen size={13} aria-hidden="true" />
                {t('Open data folder')}
              </button>
            </span>
          }
        >
          <div className="storage-summary">
            <span className="storage-summary__reading">
              <span className="storage-summary__label">{t('Total on this computer')}</span>
              <strong className="storage-summary__value">{formatBytes(report.totalBytes)}</strong>
            </span>
            <span className="storage-summary__reading">
              <span className="storage-summary__label">{t('Your data')}</span>
              <strong className="storage-summary__value">{formatBytes(report.userBytes)}</strong>
            </span>
            <span className="storage-summary__reading">
              <span className="storage-summary__label">{t('Can be rebuilt')}</span>
              <strong className="storage-summary__value">{formatBytes(report.rebuildableBytes)}</strong>
            </span>
          </div>

          {areas.map((area) => (
            <div className="settings-item-row storage-area" key={area.id}>
              <div className="settings-item-row__info">
                <span className="settings-item-row__title">{t(AREA_LABELS[area.id])}</span>
                <span className="settings-item-row__desc">{t(AREA_DESCRIPTIONS[area.id])}</span>
                {area.parts && area.parts.length > 1 ? (
                  <span className="storage-parts">
                    {area.parts.map((part) => (
                      <span className="storage-parts__row" key={part.path}>
                        <span className="storage-parts__path" title={part.path}>
                          {part.path}
                        </span>
                        <span className="storage-parts__size">{formatBytes(part.bytes)}</span>
                      </span>
                    ))}
                  </span>
                ) : area.paths[0] ? (
                  <span className="settings-item-row__desc storage-path" title={area.paths[0]}>
                    {area.paths[0]}
                  </span>
                ) : null}
              </div>
              <span className="storage-area__meta">
                <span className="storage-area__size">
                  {area.truncated ? '≥ ' : ''}
                  {formatBytes(area.bytes)}
                </span>
                <span className="storage-area__files" title={t('Files')}>
                  {area.files}
                </span>
              </span>
            </div>
          ))}
        </SettingsGroup>
      ) : null}

      {report ? (
        <SettingsGroup title={t('Clean up')}>
          {CLEANUPS.map((action) => {
            const area = areaById(action.area)
            const busy = cleanupBusy === action.id
            return (
              <div className="settings-item-row" key={action.id}>
                <div className="settings-item-row__info">
                  <span className="settings-item-row__title">{t(AREA_LABELS[action.area])}</span>
                  <span className="settings-item-row__desc">{t(action.body)}</span>
                </div>
                <span className="storage-area__meta">
                  <span className="storage-area__size">{formatBytes(area?.bytes)}</span>
                  <button
                    type="button"
                    className="btn btn--sm"
                    disabled={cleanupBusy !== null || refreshing || !area}
                    aria-busy={busy || undefined}
                    onClick={() => {
                      setCleanupError('')
                      setCleanupSkipped(false)
                      setCleanupTarget(action.id)
                    }}
                  >
                    <Trash2 size={13} aria-hidden="true" />
                    {busy ? t('Cleaning…') : t('Clean up')}
                  </button>
                </span>
              </div>
            )
          })}
          {cleanupSkipped ? (
            <span className="storage-status" data-tone="warning" role="status">
              {t('Some files could not be removed. Try again.')}
            </span>
          ) : null}
        </SettingsGroup>
      ) : null}

      <SettingsGroup
        title={t('Import from other apps')}
        action={
          <button
            type="button"
            className="btn btn--sm"
            disabled={refreshing || anyImportRunning}
            aria-busy={refreshing || undefined}
            onClick={() => void load('refresh')}
          >
            {refreshing ? t('Refreshing…') : t('Refresh')}
          </button>
        }
      >
        <p className="storage-note">
          {t('Tool calls, tool output and subagent transcripts are not imported.')}{' '}
          {t("Imports are copies; the other app's data is not changed.")}
        </p>
        {scan?.truncated ? (
          <span className="storage-status" data-tone="warning" role="status">
            {t('The scan stopped at its limit; some older sessions are not listed.')}
          </span>
        ) : null}
        {!scan && loading ? (
          <div className="usage-status" role="status">
            <span className="spinner" aria-hidden="true" />
            <span>{t('Scanning…')}</span>
          </div>
        ) : null}
        {scan?.sources.map((source) => {
          const name = sourceName(source.id)
          const sessions = scan.sessions.filter((session) => session.source === source.id).slice(0, 20)
          const expanded = expandedSource === source.id
          const running = importState.running && importState.source === source.id
          const everythingImported = source.sessions > 0 && source.imported >= source.sessions
          return (
            <div className="storage-source" key={source.id}>
              <div className="storage-source__head">
                <span className="storage-source__name">{name}</span>
                <span className="storage-source__actions">
                  <button
                    type="button"
                    className="icon-btn"
                    title={t('Open the source folder')}
                    aria-label={t('Open the source folder')}
                    onClick={() => reveal(revealTargetFor(source.id))}
                  >
                    <FolderOpen size={14} />
                  </button>
                  <button
                    type="button"
                    className="btn btn--sm"
                    disabled={
                      !source.exists ||
                      source.sessions === 0 ||
                      everythingImported ||
                      anyImportRunning ||
                      refreshing
                    }
                    aria-busy={running && !importState.sessionId || undefined}
                    onClick={() => runImport(source.id)}
                  >
                    {running && !importState.sessionId ? t('Importing…') : t('Import all')}
                  </button>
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
                  : t('Not found at {path}').replace('{path}', source.path)}
                {source.imported > 0
                  ? ` · ${t('Already imported: {count}').replace('{count}', String(source.imported))}`
                  : ''}
              </span>
              {importState.progress?.source === source.id ? (
                <span className="storage-status" role="status">
                  {t('Importing {done} of {total}…')
                    .replace('{done}', String(importState.progress.done))
                    .replace('{total}', String(importState.progress.total))}
                </span>
              ) : null}
              {sessions.length > 0 ? (
                <button
                  type="button"
                  className="storage-source__toggle"
                  aria-expanded={expanded}
                  onClick={() => setExpandedSource(expanded ? null : source.id)}
                >
                  {expanded ? t('Hide sessions') : t('Show sessions')}
                </button>
              ) : source.exists ? (
                <span className="storage-source__meta">{t('No conversations found.')}</span>
              ) : null}
              {expanded ? (
                <div className="storage-sessions">
                  {sessions.map((session) => {
                    const sessionBusy =
                      importState.running &&
                      importState.source === source.id &&
                      importState.sessionId === session.id
                    return (
                      <div className="storage-session" key={session.id}>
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
                            aria-busy={sessionBusy || undefined}
                            onClick={() => runImport(source.id, session.id)}
                          >
                            {sessionBusy ? t('Importing…') : t('Import')}
                          </button>
                        )}
                      </div>
                    )
                  })}
                  {source.sessions > sessions.length ? (
                    <span className="storage-source__meta">{t('Only the newest sessions are listed.')}</span>
                  ) : null}
                </div>
              ) : null}
            </div>
          )
        })}
        {importState.error ? (
          <div className="storage-status" data-tone="error" role="alert">
            {t(importState.error)}
          </div>
        ) : null}
        {importState.result ? (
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
        ) : null}
      </SettingsGroup>

      {cleanupAction ? (
        <ConfirmDialog
          title={t('Clean up {area}?').replace('{area}', t(AREA_LABELS[cleanupAction.area]))}
          body={t(cleanupAction.body)}
          detail={cleanupArea ? formatBytes(cleanupArea.bytes) : undefined}
          confirmLabel={cleanupBusy === cleanupAction.id ? t('Cleaning…') : t('Clean up')}
          confirmDisabled={cleanupBusy !== null && cleanupBusy !== cleanupAction.id}
          confirmBusy={cleanupBusy === cleanupAction.id}
          tone="danger"
          onConfirm={() => void runCleanup()}
          onCancel={() => {
            if (cleanupBusy) return
            setCleanupTarget(null)
            setCleanupError('')
          }}
        >
          {cleanupError ? (
            <div className="storage-status" data-tone="error" role="alert">
              {cleanupError}
            </div>
          ) : null}
        </ConfirmDialog>
      ) : null}
    </div>
  )
}
