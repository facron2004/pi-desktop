import { useEffect, useRef, useState } from 'react'
import { Download, Sparkles } from 'lucide-react'
import type { PiCliUpgradeProgress } from '@shared/types'
import { useT } from '../../lib/i18n'
import { errorText } from '../../lib/ipc-error'
import { useAppStore } from '../../store/useAppStore'
import {
  applyAppUpdate,
  appUpdateInstall,
  appUpdateResultNotice,
  availableAppUpdate,
  piCliUpdate,
  startAppUpdateDownload,
  subscribeAppUpdateInstall,
  subscribeAppUpdateResult,
  subscribeAvailableAppUpdate,
  subscribePiCliUpdate
} from '../../lib/app-update'
import { Switch } from '../Switch'
import { SettingsGroup } from './SettingsShared'

export function AboutSettings({
  checking,
  upgradingCli,
  piCliProgress,
  onCheck,
  onUpgradeCli
}: {
  checking: boolean
  upgradingCli: boolean
  piCliProgress: PiCliUpgradeProgress | null
  onCheck: (silent?: boolean) => void
  onUpgradeCli: () => void
}) {
  const settings = useAppStore((state) => state.settings)
  const updateSettings = useAppStore((state) => state.updateSettings)
  const info = useAppStore((state) => state.info)
  const refreshInfo = useAppStore((state) => state.refreshInfo)
  const showToast = useAppStore((state) => state.showToast)
  const t = useT()
  const infoRequested = useRef(false)
  const autoUpdatesRowRef = useRef<HTMLDivElement>(null)
  const [appUpdate, setAppUpdate] = useState(() => availableAppUpdate())
  const [appInstall, setAppInstall] = useState(() => appUpdateInstall())
  const [appResultNotice, setAppResultNotice] = useState(() => appUpdateResultNotice())
  // The CLI reading is its own: the app checks the bundled agent on its own
  // schedule, so this row still learns about a newer CLI while automatic app
  // updates are off. A manual check fills the same slot.
  const [piCliStatus, setPiCliStatus] = useState(() => piCliUpdate())
  const [savingUpdates, setSavingUpdates] = useState(false)
  useEffect(() => subscribeAvailableAppUpdate(setAppUpdate), [])
  useEffect(() => subscribeAppUpdateInstall(setAppInstall), [])
  useEffect(() => subscribeAppUpdateResult(setAppResultNotice), [])
  useEffect(() => subscribePiCliUpdate(setPiCliStatus), [])

  useEffect(() => {
    if (infoRequested.current || info?.pi.version) return
    infoRequested.current = true
    void refreshInfo()
  }, [info?.pi.version, refreshInfo])

  const appCurrent = info?.version ?? '—'
  const piCliCurrent = info?.pi.version ?? '—'
  const updateSupported = info?.appUpdateSupported !== false
  const currentInstall =
    updateSupported && appInstall && appUpdate && appInstall.version === appUpdate.latest ? appInstall : null
  const updateReady = currentInstall?.stage === 'ready'
  const updateFailed = currentInstall?.stage === 'error'
  const updateDownloading = currentInstall?.stage === 'downloading'
  const updateInstalling = currentInstall?.stage === 'installing'
  const updateBusy = updateDownloading || updateInstalling
  const updatePercent = currentInstall ? Math.min(100, Math.max(0, Math.round(currentInstall.percent))) : 0
  const appUpdateError = updateFailed
    ? (currentInstall?.error?.trim() || 'Update failed. Please try again.')
    : (appResultNotice?.kind === 'error' ? appResultNotice.error.trim() : null)
  // A check that could not answer used to be dropped on the floor, which made
  // "the registry never answered" read exactly like "you are up to date" — the
  // reason the CLI update went missing. Say so instead.
  const piCliError = piCliStatus?.error?.trim() || null
  // The switch stays on the old side until the settings file answers.
  const saveAutomaticUpdates = (value: boolean) => {
    if (savingUpdates) return
    const wasFocused = Boolean(autoUpdatesRowRef.current?.contains(document.activeElement))
    setSavingUpdates(true)
    void updateSettings({ automaticUpdates: value })
      .catch((error: unknown) => showToast(t(errorText(error)), 'error'))
      .finally(() => {
        setSavingUpdates(false)
        if (!wasFocused) return
        requestAnimationFrame(() => {
          if (document.activeElement && document.activeElement !== document.body) return
          autoUpdatesRowRef.current
            ?.querySelector<HTMLButtonElement>('[role="switch"]:not(:disabled)')
            ?.focus()
        })
      })
  }

  const handleAppUpdate = async () => {
    if (!appUpdate || updateBusy) return
    if (updateReady) {
      const result = await applyAppUpdate()
      if (result && !result.success) {
        showToast(result.error ? t(result.error) : t('Update failed. Please try again.'), 'error')
      }
      return
    }
    const result = await startAppUpdateDownload(appUpdate.latest, {
      supported: updateSupported,
      ...(appUpdate.bytes ? { bytes: appUpdate.bytes } : {})
    })
    if (!result.success) {
      showToast(result.error ? t(result.error) : t('Update failed. Please try again.'), 'error')
    }
  }

  return (
    <div className="settings-page settings-page--compact">
      <SettingsGroup title={t('Version and updates')}>
        <div className="settings-about-card">
          <div className="settings-item-row settings-about-row">
            <div className="settings-item-row__info">
              <span className="settings-item-row__title">{t('Application version')}</span>
              <span className="settings-item-row__desc">{t('Current application version')}</span>
            </div>
            <div className="settings-version-actions">
              <span className="settings-about-value">{appCurrent}</span>
              {appUpdate ? (
                <>
                  <span className="settings-badge" data-tone="amber">
                    <Sparkles size={11} style={{ marginRight: 4 }} />
                    {t('New version')} v{appUpdate.latest}
                  </span>
                  <button
                    type="button"
                    className="btn btn--primary btn--sm"
                    disabled={updateBusy || checking}
                    onClick={() => void handleAppUpdate()}
                  >
                    <Download size={12} />
                    {updateReady
                      ? t('Restart and install')
                      : !updateSupported
                        ? t('Open download page')
                        : updateInstalling
                          ? t('Restarting to install the update…')
                          : updateDownloading
                            ? `${t('Downloading…')} ${updatePercent}%`
                            : t('Download update')}
                  </button>
                </>
              ) : null}
            </div>
          </div>
          {appUpdateError ? (
            <div className="settings-about-error" role="alert" title={appUpdateError}>
              {t(updateFailed ? 'Update failed' : 'Update check failed')}: {t(appUpdateError)}
            </div>
          ) : null}
          {updateDownloading || updateInstalling ? (
            <div
              className="settings-upgrade-progress"
              data-indeterminate={updateInstalling || undefined}
              role="progressbar"
              aria-label={t(updateInstalling ? 'Restarting to install the update…' : 'Downloading update…')}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={updatePercent}
            >
              <span style={updateInstalling ? undefined : { width: `${updatePercent}%` }} />
            </div>
          ) : null}
          <div className="settings-item-row settings-about-row">
            <div className="settings-item-row__info">
              <span className="settings-item-row__title">{t('Built-in service version')}</span>
              <span className="settings-item-row__desc">{t('Current built-in service version')}</span>
            </div>
            <div className="settings-version-actions">
              <span className="settings-about-value">{piCliCurrent}</span>
              {piCliStatus?.hasUpdate ? (
                <>
                  <span className="settings-badge" data-tone="amber">
                    <Sparkles size={11} style={{ marginRight: 4 }} />
                    {t('New version')} v{piCliStatus.latest}
                  </span>
                  <button
                    type="button"
                    className="btn btn--primary btn--sm"
                    disabled={upgradingCli || checking}
                    onClick={() => void onUpgradeCli()}
                  >
                    <Download size={12} />
                    {upgradingCli
                      ? `${t('Upgrading...')}${piCliProgress ? ` ${Math.round(piCliProgress.percent)}%` : ''}`
                      : t('Reinstall & Upgrade')}
                  </button>
                </>
              ) : null}
            </div>
          </div>
          {piCliError ? (
            <div className="settings-about-error" role="alert" title={piCliError}>
              {t('Update check failed')}: {t(piCliError)}
            </div>
          ) : null}
          {upgradingCli && piCliProgress ? (
            <div
              className="settings-upgrade-progress"
              role="progressbar"
              aria-label={t('Upgrading...')}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(piCliProgress.percent)}
            >
              <span style={{ width: `${Math.min(100, Math.max(0, piCliProgress.percent))}%` }} />
            </div>
          ) : null}

          <div className="settings-item-row settings-about-row">
            <div className="settings-item-row__info">
              <span className="settings-item-row__title">{t('Check for updates')}</span>
              <span className="settings-item-row__desc">{t('Manually check for available updates')}</span>
            </div>
            <button
              type="button"
              className="btn btn--sm"
              disabled={checking || upgradingCli || updateBusy}
              onClick={() => void onCheck()}
            >
              {/* No spinner here: the label itself says which of the two states
                  the check is in. */}
              {checking ? t('Checking…') : t('Check now')}
            </button>
          </div>

          <div className="settings-item-row settings-about-row" ref={autoUpdatesRowRef}>
            <div className="settings-item-row__info">
              <span className="settings-item-row__title">{t('Automatically check for updates')}</span>
              <span className="settings-item-row__desc">
                {savingUpdates
                  ? t('Updating…')
                  : t('Check for new versions in the background and download them; restart here or from the icon beside Settings')}
              </span>
            </div>
            <Switch
              checked={settings.automaticUpdates === true}
              onChange={saveAutomaticUpdates}
              disabled={savingUpdates}
              label={savingUpdates ? `${t('Automatically check for updates')} · ${t('Updating…')}` : t('Automatically check for updates')}
              busy={savingUpdates}
            />
          </div>
        </div>
      </SettingsGroup>
    </div>
  )
}
