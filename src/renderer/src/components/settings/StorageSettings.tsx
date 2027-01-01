import { useCallback, useEffect, useRef, useState } from 'react'
import { FolderOpen, RefreshCw, Trash2 } from 'lucide-react'
import type {
  StorageAreaId,
  StorageAreaReport,
  StorageCleanupId,
  StorageReport,
  StorageRevealTarget
} from '@shared/types'
import { formatBytes, formatDateTime } from '../../lib/format'
import { useT } from '../../lib/i18n'
import { errorText, errorTextOr } from '../../lib/ipc-error'
import { rowIndexAfterKey } from '../../lib/row-nav'
import {
  areaLocation,
  fileCountLabel,
  REBUILDABLE_AREA_SPECS,
  storageAreaSpec,
  storageSummary,
  USER_AREA_SPECS,
  type StorageAreaSpec
} from '../../lib/storage-areas'
import { useAppStore } from '../../store/useAppStore'
import { ConfirmDialog } from '../ConfirmDialog'
import { PageIntro, SettingsGroup } from './SettingsShared'
import '../../styles/storage-settings.css'

/**
 * The last reading, kept so the page paints before the disk answers.
 *
 * The CLI overlay is sixteen thousand files and its walk used to run on every
 * open; the main process now remembers that area by signature, and this cache
 * is the renderer's half: the previous report appears at once with the Refresh
 * button spinning, and the fresh one replaces it. A full browser store just
 * loses the shortcut. The report is a projection of the disk — nothing in it is
 * authoritative after the fact, which is why the caption always carries its
 * measurement time.
 */
const REPORT_CACHE_KEY = 'pi-desktop.storage-report.v1'

function readCachedReport(): StorageReport | null {
  try {
    const raw = localStorage.getItem(REPORT_CACHE_KEY)
    if (!raw) return null
    const value = JSON.parse(raw) as StorageReport
    return value && Array.isArray(value.areas) && typeof value.totalBytes === 'number'
      ? value
      : null
  } catch {
    return null
  }
}

function rememberReport(report: StorageReport): void {
  try {
    localStorage.setItem(REPORT_CACHE_KEY, JSON.stringify(report))
  } catch {
    /* a full store costs the next open its shortcut, not its reading */
  }
}

/**
 * What this app keeps on disk, and what is safe to take away.
 *
 * Two groups and one total: the rebuildable stores carry the actions, your data
 * is an inventory with one door to the folder that holds it. Importing another
 * app's conversations is its own page (`DataMigrationSettings`) — measuring a
 * disk and copying a conversation are two jobs, and the old page did both.
 */
type StorageFocusIntent =
  | { kind: 'load' }
  | {
      kind: 'cleanup'
      targetId: StorageAreaId
      afterIds: StorageAreaId[]
      beforeIds: StorageAreaId[]
    }

export function StorageSettings() {
  const t = useT()
  const language = useAppStore((state) => state.settings.language)
  const showToast = useAppStore((state) => state.showToast)

  const [report, setReport] = useState<StorageReport | null>(readCachedReport)
  const [loading, setLoading] = useState(() => report === null)
  const [refreshing, setRefreshing] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [cleanupTarget, setCleanupTarget] = useState<StorageAreaId | null>(null)
  const [cleanupBusy, setCleanupBusy] = useState<StorageCleanupId | null>(null)
  const [cleanupError, setCleanupError] = useState('')
  const [cleanupSkipped, setCleanupSkipped] = useState(false)

  const alive = useRef(true)
  const requestSeq = useRef(0)
  const pageRef = useRef<HTMLDivElement>(null)
  const retryBtnRef = useRef<HTMLButtonElement>(null)
  const refreshBtnRef = useRef<HTMLButtonElement>(null)
  const openDataBtnRef = useRef<HTMLButtonElement>(null)
  const pendingFocusRef = useRef<StorageFocusIntent | null>(null)

  const load = useCallback(
    async (mode: 'initial' | 'refresh' = 'initial') => {
      const seq = ++requestSeq.current
      if (mode === 'initial') setLoading(true)
      else setRefreshing(true)
      setLoadError('')
      try {
        if (typeof window.pi?.storage?.report !== 'function') {
          throw new Error(t('The storage settings are not available in this build.'))
        }
        const next = await window.pi.storage.report()
        if (!alive.current || seq !== requestSeq.current) return
        setReport(next)
        rememberReport(next)
      } catch (error) {
        if (!alive.current || seq !== requestSeq.current) return
        setLoadError(`${t('Could not measure storage')}: ${t(errorText(error))}`)
      } finally {
        // Clear the flag this request set even when a newer one superseded it:
        // a superseded initial load used to leave `loading` on for good.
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
    // A cached report is already on screen; the refresh behind it is a refresh,
    // so the reader sees the old numbers with the button spinning, not a blank
    // page waiting for sixteen thousand stats.
    void load(report ? 'refresh' : 'initial')
    return () => {
      alive.current = false
      requestSeq.current += 1
    }
    // The cache state at mount decides the mode; later reports are the result.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load])

  useEffect(() => {
    if (loading || refreshing || cleanupBusy !== null || cleanupTarget !== null) return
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

      let target: HTMLElement | null = null
      if (pending.kind === 'load') {
        if (retryBtnRef.current && !retryBtnRef.current.disabled) {
          target = retryBtnRef.current
        } else if (refreshBtnRef.current && !refreshBtnRef.current.disabled) {
          target = refreshBtnRef.current
        } else if (openDataBtnRef.current && !openDataBtnRef.current.disabled) {
          target = openDataBtnRef.current
        }
      } else {
        const rows = Array.from(page.querySelectorAll<HTMLElement>('[data-storage-area]'))
        const findCleanupBtn = (areaId: StorageAreaId): HTMLButtonElement | null => {
          const row = rows.find((el) => el.getAttribute('data-storage-area') === areaId)
          const btn = row?.querySelector<HTMLButtonElement>('.storage-area__cleanup')
          return btn && !btn.disabled ? btn : null
        }
        for (const areaId of [pending.targetId, ...pending.afterIds, ...pending.beforeIds]) {
          target = findCleanupBtn(areaId)
          if (target) break
        }
        if (!target) {
          target = page.querySelector<HTMLButtonElement>('.storage-area__cleanup:not(:disabled)')
        }
        if (!target) {
          if (refreshBtnRef.current && !refreshBtnRef.current.disabled) {
            target = refreshBtnRef.current
          } else if (openDataBtnRef.current && !openDataBtnRef.current.disabled) {
            target = openDataBtnRef.current
          }
        }
      }
      ;(target ?? page).focus()
    })

    return () => window.cancelAnimationFrame(frame)
  }, [cleanupBusy, cleanupTarget, loadError, loading, refreshing, report])

  const areaById = (id: StorageAreaId): StorageAreaReport | undefined =>
    report?.areas.find((area) => area.id === id)

  const runCleanup = async () => {
    const spec = cleanupTarget ? storageAreaSpec(cleanupTarget) : undefined
    const id = spec?.cleanup?.id
    if (!id || cleanupBusy || !cleanupTarget) return
    const order = Array.from(
      pageRef.current?.querySelectorAll<HTMLElement>('[data-storage-area]') ?? []
    )
      .filter((row) => row.querySelector('.storage-area__cleanup'))
      .map((row) => row.getAttribute('data-storage-area'))
      .filter((areaId): areaId is StorageAreaId => Boolean(areaId))
    const idx = order.indexOf(cleanupTarget)
    pendingFocusRef.current = {
      kind: 'cleanup',
      targetId: cleanupTarget,
      afterIds: idx >= 0 ? order.slice(idx + 1) : [],
      beforeIds: idx > 0 ? order.slice(0, idx).reverse() : []
    }
    setCleanupBusy(id)
    setCleanupError('')
    setCleanupSkipped(false)
    // A refresh already walking the disk measured the pre-delete tree; this
    // cleanup's fresh report must not be overwritten by that older answer.
    requestSeq.current += 1
    try {
      const result = await window.pi.storage.cleanup(id)
      setReport(result.report)
      rememberReport(result.report)
      setCleanupSkipped(result.skipped.length > 0)
      setCleanupTarget(null)
      showToast(
        result.freedBytes > 0
          ? t('Freed {size}.').replace('{size}', formatBytes(result.freedBytes))
          : result.freedFiles > 0
            ? // Zero-byte files still left: "nothing was removed" would be false.
              t('Removed {count} files.').replace('{count}', String(result.freedFiles))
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

  const summary = report ? storageSummary(report) : null
  const cleanupSpec = cleanupTarget ? storageAreaSpec(cleanupTarget) : undefined
  const cleanupArea = cleanupTarget ? areaById(cleanupTarget) : undefined

  const areaRow = (spec: StorageAreaSpec) => {
    const area = areaById(spec.id)
    if (!area) return null
    const cleanup = spec.cleanup
    const busy = cleanup !== undefined && cleanupBusy === cleanup.id
    const location = areaLocation(area)
    const empty = area.bytes === 0 && area.files === 0
    return (
      <div className="settings-item-row settings-item-row--fixed-control storage-area" key={spec.id} data-storage-area={spec.id}>
        <div className="settings-item-row__info">
          <span className="settings-item-row__title">{t(spec.label)}</span>
          <span className="settings-item-row__desc">{t(spec.description)}</span>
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
          ) : location ? (
            <span className="settings-item-row__desc storage-location" title={location.title}>
              <span className="storage-path">{location.text}</span>
              {area.paths.length > 1 ? (
                <span className="storage-location__more">
                  {t('and {count} more').replace('{count}', String(area.paths.length - 1))}
                </span>
              ) : null}
            </span>
          ) : null}
        </div>
        <span className="storage-area__meta">
          <span className="storage-area__reading">
            <span className="storage-area__size">
              {area.truncated ? '≥ ' : ''}
              {formatBytes(area.bytes)}
            </span>
            <span className="storage-area__files">{fileCountLabel(area.files, t)}</span>
          </span>
          {cleanup ? (
            <span className="storage-area__action">
              {empty ? (
                <span className="storage-area__nothing">{t('Nothing to clean')}</span>
              ) : (
                <button
                  type="button"
                  className="icon-btn storage-area__cleanup"
                  disabled={cleanupBusy !== null || refreshing}
                  title={`${t('Clean up')}: ${t(spec.label)}`}
                  aria-label={`${t('Clean up')}: ${t(spec.label)}`}
                  aria-busy={busy || undefined}
                  onClick={() => {
                    setCleanupError('')
                    setCleanupSkipped(false)
                    setCleanupTarget(spec.id)
                  }}
                >
                  {busy ? (
                    <RefreshCw size={14} aria-hidden="true" className="storage-spin" />
                  ) : (
                    <Trash2 size={14} aria-hidden="true" />
                  )}
                </button>
              )}
            </span>
          ) : null}
        </span>
      </div>
    )
  }

  return (
    <div
      className="settings-page storage-page"
      ref={pageRef}
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
        const target = event.target instanceof HTMLButtonElement ? event.target : null
        if (!target || !target.classList.contains('storage-area__cleanup')) return
        const buttons = Array.from(
          event.currentTarget.querySelectorAll<HTMLButtonElement>(
            '.storage-area__cleanup:not(:disabled)'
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
      <PageIntro
        description={t('See what Pi Desktop keeps on this computer, and what is safe to clean up.')}
      />

      {loadError ? (
        <div className="usage-status" data-tone="error" role="alert">
          <span>{t(loadError)}</span>
          <button
            type="button"
            className="btn btn--sm"
            ref={retryBtnRef}
            onClick={() => {
              pendingFocusRef.current = { kind: 'load' }
              void load('initial')
            }}
          >
            {t('Try again')}
          </button>
        </div>
      ) : loading && !report ? (
        <div className="usage-status" role="status">
          <span className="spinner" aria-hidden="true" />
          <span>{t('Measuring…')}</span>
        </div>
      ) : null}

      {report && summary ? (
        <SettingsGroup
          title={t('Disk usage')}
          action={
            <button
              type="button"
              className="btn btn--sm"
              ref={refreshBtnRef}
              disabled={refreshing || cleanupBusy !== null}
              aria-busy={refreshing || undefined}
              onClick={() => {
                pendingFocusRef.current = { kind: 'load' }
                void load('refresh')
              }}
            >
              <RefreshCw size={13} aria-hidden="true" className={refreshing ? 'storage-spin' : undefined} />
              {refreshing ? t('Refreshing…') : t('Refresh')}
            </button>
          }
        >
          <div className="storage-summary">
            <span className="storage-summary__reading">
              <span className="storage-summary__label">{t('Total stored by Pi Desktop')}</span>
              <strong className="storage-summary__value">{formatBytes(summary.totalBytes)}</strong>
            </span>
            <span className="storage-summary__reading">
              <span className="storage-summary__label">
                <i className="storage-summary__swatch" data-kind="rebuild" aria-hidden="true" />
                {t('Can be rebuilt')}
                <span className="storage-summary__share">{summary.rebuildShare}%</span>
              </span>
              <strong className="storage-summary__value">{formatBytes(report.rebuildableBytes)}</strong>
            </span>
            <span className="storage-summary__reading">
              <span className="storage-summary__label">
                <i className="storage-summary__swatch" data-kind="user" aria-hidden="true" />
                {t('Your data')}
                <span className="storage-summary__share">{summary.userShare}%</span>
              </span>
              <strong className="storage-summary__value">{formatBytes(report.userBytes)}</strong>
            </span>
            <div
              className="storage-summary__bar"
              role="img"
              aria-label={`${t('Can be rebuilt')} ${summary.rebuildShare}% · ${t('Your data')} ${summary.userShare}%`}
            >
              <span
                className="storage-summary__segment"
                data-kind="rebuild"
                style={{ width: `${summary.rebuildWidth}%` }}
              />
              <span
                className="storage-summary__segment"
                data-kind="user"
                style={{ width: `${summary.userWidth}%` }}
              />
            </div>
            <span className="storage-summary__caption">
              {summary.totalBytes === 0 && summary.totalFiles === 0
                ? t('Nothing has been stored yet.')
                : `${t('Measured {time} · {files}')
                    .replace('{time}', formatDateTime(report.scannedAt, language))
                    .replace('{files}', fileCountLabel(summary.totalFiles, t))}${
                    report.truncated ? ` · ${t('Some readings stopped at their limit.')}` : ''
                  }`}
            </span>
          </div>
        </SettingsGroup>
      ) : null}

      {report ? (
        <SettingsGroup title={t('Rebuildable data')}>
          <p className="storage-note">
            {t('Stores that rebuild themselves when needed. Cleaning one asks first.')}
          </p>
          {REBUILDABLE_AREA_SPECS.map(areaRow)}
          {cleanupSkipped ? (
            <span className="storage-status" data-tone="warning" role="status">
              {t('Some files could not be removed. Try again.')}
            </span>
          ) : null}
        </SettingsGroup>
      ) : null}

      {report ? (
        <SettingsGroup
          title={t('Your data')}
          action={
            <button type="button" className="btn btn--sm" ref={openDataBtnRef} onClick={() => reveal('userData')}>
              <FolderOpen size={13} aria-hidden="true" />
              {t('Open data folder')}
            </button>
          }
        >
          <p className="storage-note">{t('Kept until you delete it. Nothing here removes it.')}</p>
          {USER_AREA_SPECS.map(areaRow)}
        </SettingsGroup>
      ) : null}

      {cleanupSpec?.cleanup ? (
        <ConfirmDialog
          title={t('Clean up {area}?').replace('{area}', t(cleanupSpec.label))}
          body={t(cleanupSpec.cleanup.body)}
          detail={
            cleanupArea
              ? `${formatBytes(cleanupArea.bytes)} · ${fileCountLabel(cleanupArea.files, t)}`
              : undefined
          }
          confirmLabel={cleanupBusy === cleanupSpec?.cleanup?.id ? t('Cleaning…') : t('Clean up')}
          confirmDisabled={
            cleanupBusy !== null && cleanupBusy !== cleanupSpec?.cleanup?.id
          }
          confirmBusy={cleanupBusy === cleanupSpec?.cleanup?.id}
          tone="danger"
          onConfirm={() => void runCleanup()}
          onCancel={() => {
            if (cleanupBusy) return
            pendingFocusRef.current = null
            setCleanupTarget(null)
            setCleanupError('')
          }}
        >
          {cleanupArea ? (
            <span className="storage-dialog-path" title={cleanupArea.paths.join('\n')}>
              <span className="storage-path">{cleanupArea.paths[0]}</span>
              {cleanupArea.paths.length > 1 ? (
                <span className="storage-location__more">
                  {t('and {count} more').replace('{count}', String(cleanupArea.paths.length - 1))}
                </span>
              ) : null}
            </span>
          ) : null}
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
