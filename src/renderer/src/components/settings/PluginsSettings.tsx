import { useCallback, useEffect, useRef, useState } from 'react'
import type { BrowserUseStatus } from '@shared/types'
import { useT } from '../../lib/i18n'
import { errorText } from '../../lib/ipc-error'
import { useAppStore } from '../../store/useAppStore'
import { ResourceManager } from '../ResourceManager'
import { Switch } from '../Switch'
import { PageIntro, SettingsGroup, SettingsSelect } from './SettingsShared'

/**
 * Settings → Extensions → Plugins.
 *
 * Extensions is one category in the navigation but each resource is its own
 * page: a plugin is installed, enabled and removed on this one, and the page
 * never has to explain which of four tabs it is looking at. The page embeds
 * the same resource manager the marketplace's Manage view draws, with the
 * filter row dropped, so the two surfaces cannot disagree about what is
 * installed.
 *
 * The page also owns the app's **built-in capabilities** — Computer Use, the
 * CDP-driven Browser Use and the harness debugging port. They are switches on
 * what the agent can do, not packages from the shop, so they sit above the
 * installed list rather than in it: a capability is never installed, removed
 * or versioned here. General used to carry Computer Use; moving it beside the
 * other extensions is what makes that shelf the one place a reader looks for
 * "what can the agent use".
 *
 * Browsing for something new is the one thing that leaves: the marketplace is
 * an 880px shop and this page is a settings column, so its door opens the desk
 * page rather than a second, narrower copy of the catalog.
 */
export function PluginsSettings() {
  const t = useT()
  const settings = useAppStore((state) => state.settings)
  const updateSettings = useAppStore((state) => state.updateSettings)
  const showToast = useAppStore((state) => state.showToast)
  const [savingKey, setSavingKey] = useState<string | null>(null)
  const [browserStatus, setBrowserStatus] = useState<BrowserUseStatus | null>(null)
  const [browserBusy, setBrowserBusy] = useState<'connect' | 'stop' | null>(null)
  const browserGenRef = useRef(0)
  const browserMutatingRef = useRef(0)

  const refreshBrowserStatus = useCallback(async () => {
    if (browserMutatingRef.current > 0) return
    const gen = browserGenRef.current
    try {
      const next = await window.pi.browserUse.status()
      if (browserMutatingRef.current > 0 || browserGenRef.current !== gen) return
      setBrowserStatus(next)
    } catch {
      /* the status row stays as it was; the tool reports its own failure */
    }
  }, [])

  useEffect(() => {
    void refreshBrowserStatus()
  }, [refreshBrowserStatus])

  // The agent can start the browser from a tool call while this page is open,
  // so a reading taken once at mount would keep saying "Not running". Poll
  // only while the capability is on; a stopped service answers without
  // touching a browser.
  useEffect(() => {
    if (settings.browserUse !== true) return undefined
    const timer = window.setInterval(() => {
      void refreshBrowserStatus()
    }, 2500)
    return () => window.clearInterval(timer)
  }, [refreshBrowserStatus, settings.browserUse])

  // A switch stays on the old side until the settings file answers, exactly as
  // on the General page. Only the pressed row says it is updating.
  const saveToggle = (key: string, patch: Parameters<typeof updateSettings>[0]) => {
    if (savingKey) return
    const affectsBrowser = key.startsWith('browser')
    if (affectsBrowser) {
      browserGenRef.current += 1
      browserMutatingRef.current += 1
    }
    setSavingKey(key)
    void updateSettings(patch)
      .then(() => {
        if (affectsBrowser) {
          browserMutatingRef.current = Math.max(0, browserMutatingRef.current - 1)
          browserGenRef.current += 1
          void refreshBrowserStatus()
        }
      })
      .catch((error) => {
        if (affectsBrowser) {
          browserMutatingRef.current = Math.max(0, browserMutatingRef.current - 1)
        }
        showToast(t(errorText(error)), 'error')
      })
      .finally(() => setSavingKey((current) => (current === key ? null : current)))
  }

  const connectBrowser = async () => {
    if (browserBusy) return
    browserGenRef.current += 1
    browserMutatingRef.current += 1
    setBrowserBusy('connect')
    try {
      const next = await window.pi.browserUse.launch()
      browserGenRef.current += 1
      setBrowserStatus(next)
    } catch (error) {
      showToast(t(errorText(error)), 'error')
    } finally {
      browserMutatingRef.current = Math.max(0, browserMutatingRef.current - 1)
      setBrowserBusy(null)
    }
  }

  const stopBrowser = async () => {
    if (browserBusy) return
    browserGenRef.current += 1
    browserMutatingRef.current += 1
    setBrowserBusy('stop')
    try {
      const next = await window.pi.browserUse.stop()
      browserGenRef.current += 1
      setBrowserStatus(next)
    } catch (error) {
      showToast(t(errorText(error)), 'error')
    } finally {
      browserMutatingRef.current = Math.max(0, browserMutatingRef.current - 1)
      setBrowserBusy(null)
    }
  }

  const browserChoice =
    settings.browserUseEngine === 'app' ||
    settings.browserUseEngine === 'chrome' ||
    settings.browserUseEngine === 'edge'
      ? settings.browserUseEngine
      : 'auto'
  const browserRunning = browserStatus?.state === 'running'
  const browserStarting = browserStatus?.state === 'starting' || browserBusy === 'connect'
  const browserDetail = (() => {
    if (!browserStatus) return ''
    if (browserStatus.state === 'running') {
      const browser =
        browserStatus.browser === 'edge'
          ? 'Edge'
          : browserStatus.browser === 'in-app'
            ? t('In-app browser')
            : 'Chrome'
      const connected = t('Connected to {browser}').replace('{browser}', () => browser)
      const mode =
        browserStatus.browser === 'in-app'
          ? t('Right panel')
          : browserStatus.headless === false
            ? t('Window visible')
            : t('Headless')
      return `${connected} · ${mode}`
    }
    if (browserStatus.state === 'starting') return t('Connecting…')
    if (browserStatus.state === 'error') return browserStatus.error ? t(browserStatus.error) : t('Not connected')
    return t('Not running')
  })()

  return (
    <div className="settings-page settings-page--wide">
      <PageIntro
        description={t(
          'Enable, disable or remove installed plugins. Built-in capabilities are switched here too. New plugins are installed from the marketplace.'
        )}
      />

      <SettingsGroup title={t('Built-in capabilities')}>
        {/* Computer Use is a capability, not a task mode. The switch is the approval. */}
        <div className="settings-item-row settings-item-row--fixed-control">
          <div className="settings-item-row__info">
            <span className="settings-item-row__title">{t('Computer Use')}</span>
            <span className="settings-item-row__desc">
              {savingKey === 'computer'
                ? t('Updating…')
                : t('Let the agent see and operate this Windows desktop. Screenshots, clicks and keystrokes are not asked for one by one. Plan Mode still cannot use it.')}
            </span>
          </div>
          <Switch
            checked={settings.computerUse === true}
            onChange={(checked) => saveToggle('computer', { computerUse: checked })}
            busy={savingKey === 'computer'}
            disabled={savingKey !== null || browserBusy !== null}
            label={savingKey === 'computer' ? `${t('Computer Use')} · ${t('Updating…')}` : t('Computer Use')}
          />
        </div>

        <div className="settings-item-row settings-item-row--fixed-control">
          <div className="settings-item-row__info">
            <span className="settings-item-row__title">{t('Browser Use')}</span>
            <span className="settings-item-row__desc">
              {savingKey === 'browser'
                ? t('Updating…')
                : t('Let the agent open a page in the right-hand Browser panel and work on it while you watch, like a coding tool’s preview sidebar. Chrome or Edge can be chosen instead, each with its own automation profile. Use it instead of Computer Use for web pages and localhost apps.')}
            </span>
          </div>
          <Switch
            checked={settings.browserUse === true}
            onChange={(checked) => saveToggle('browser', { browserUse: checked })}
            busy={savingKey === 'browser'}
            disabled={savingKey !== null || browserBusy !== null}
            label={savingKey === 'browser' ? `${t('Browser Use')} · ${t('Updating…')}` : t('Browser Use')}
          />
        </div>

        {settings.browserUse === true ? (
          <>
            <div className="settings-item-row settings-item-row--fixed-control">
              <div className="settings-item-row__info">
                <span className="settings-item-row__title">{t('Browser')}</span>
                <span className="settings-item-row__desc">
                  {t('In-app opens the Browser panel in the right toolbar; Automatic picks Chrome, then Edge.')}
                </span>
              </div>
              <SettingsSelect
                label={t('Browser')}
                value={browserChoice}
                options={[
                  { value: 'app', label: t('In-app browser') },
                  { value: 'auto', label: t('Automatic') },
                  { value: 'chrome', label: 'Chrome' },
                  { value: 'edge', label: 'Edge' }
                ]}
                onChange={(value) => saveToggle('browser-engine', { browserUseEngine: value })}
                disabled={savingKey !== null || browserBusy !== null}
                busy={savingKey === 'browser-engine'}
              />
            </div>

            {browserChoice !== 'app' ? (
              <div className="settings-item-row settings-item-row--fixed-control">
                <div className="settings-item-row__info">
                  <span className="settings-item-row__title">{t('Show the browser window')}</span>
                  <span className="settings-item-row__desc">
                    {t('When off, the browser runs headless in the background and never takes focus.')}
                  </span>
                </div>
                <Switch
                  checked={settings.browserUseVisible === true}
                  onChange={(checked) => saveToggle('browser-visible', { browserUseVisible: checked })}
                  busy={savingKey === 'browser-visible'}
                  disabled={savingKey !== null || browserBusy !== null}
                  label={
                    savingKey === 'browser-visible'
                      ? `${t('Show the browser window')} · ${t('Updating…')}`
                      : t('Show the browser window')
                  }
                />
              </div>
            ) : null}

            {browserChoice === 'app' ? (
              <div className="settings-item-row">
                <div className="settings-item-row__info">
                  <span className="settings-item-row__title">{t('Browser panel')}</span>
                  <span className="settings-item-row__desc">
                    {t('The agent opens the right-hand Browser panel when it works on a page. Open it now to look at the same page.')}
                  </span>
                </div>
                <button
                  type="button"
                  className="btn btn--sm"
                  aria-busy={browserBusy === 'connect' || undefined}
                  disabled={browserBusy !== null || savingKey !== null}
                  onClick={() => void connectBrowser()}
                >
                  {browserBusy === 'connect' ? t('Opening…') : t('Open panel')}
                </button>
              </div>
            ) : browserStatus ? (
              <div className="settings-item-row">
                <div className="settings-item-row__info">
                  <span className="settings-item-row__title">{t('Browser status')}</span>
                  <span className="settings-item-row__desc">
                    <span title={browserStatus.error || undefined}>{browserDetail}</span>
                    {browserStatus.port ? <span> · {t('Port {port}').replace('{port}', String(browserStatus.port))}</span> : null}
                  </span>
                </div>
                {browserRunning ? (
                  <button
                    type="button"
                    className="btn btn--sm"
                    aria-busy={browserBusy === 'stop' || undefined}
                    disabled={browserBusy !== null || savingKey !== null}
                    onClick={() => void stopBrowser()}
                  >
                    {browserBusy === 'stop'
                      ? t('Stopping…')
                      : browserStatus?.browser === 'in-app'
                        ? t('Disconnect')
                        : t('Stop browser')}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn btn--sm"
                    aria-busy={browserStarting || undefined}
                    disabled={browserBusy !== null || savingKey !== null}
                    onClick={() => void connectBrowser()}
                  >
                    {browserStarting ? t('Connecting…') : t('Connect now')}
                  </button>
                )}
              </div>
            ) : null}
          </>
        ) : null}

      </SettingsGroup>

      <ResourceManager
        embedded
        only="plugin"
        onBack={() => useAppStore.getState().setDeskPage('marketplace')}
      />
    </div>
  )
}
