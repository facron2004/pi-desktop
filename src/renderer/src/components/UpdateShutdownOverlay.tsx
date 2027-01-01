import appIcon from '../assets/app-icon.png'
import { useT } from '../lib/i18n'
import '../styles/update-shutdown.css'

/**
 * The centered strip shown while the app is shutting down into the installer.
 *
 * The restart click starts maintenance in the main process and ends with the
 * window closing, so this strip is the last thing on screen: it names the
 * stage, says the app will come back on its own, and animates while the
 * installer takes over. A failed restart returns the record to `ready`, the
 * strip disappears at once, and the popover carries the reason and the retry.
 */
export function UpdateShutdownOverlay({ stage }: { stage: 'preparing' | 'installing' }) {
  const t = useT()
  const detail =
    stage === 'installing'
      ? t('Pi Desktop will close and reopen automatically to finish updating.')
      : t('Closing background tasks and preparing to restart.')
  return (
    <div
      className="update-shutdown"
      role="status"
      aria-live="assertive"
      aria-label={t('Restarting to install the update…')}
    >
      <div className="update-shutdown__card" data-stage={stage}>
        <img className="update-shutdown__icon" src={appIcon} alt="" aria-hidden="true" />
        <div className="update-shutdown__title">{t('Restarting to install the update…')}</div>
        <div className="update-shutdown__detail" role="status">
          {detail}
        </div>
        <div className="update-shutdown__track" data-indeterminate="true" aria-hidden="true">
          <span className="update-shutdown__cell" />
          <span className="update-shutdown__cell" />
          <span className="update-shutdown__cell" />
          <span className="update-shutdown__cell" />
          <span className="update-shutdown__cell" />
          <span className="update-shutdown__cell" />
        </div>
      </div>
    </div>
  )
}
