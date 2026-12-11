import { useState, type ReactNode } from 'react'
import { Check, ChevronDown } from 'lucide-react'
import { useT } from '../../lib/i18n'
import { errorText } from '../../lib/ipc-error'
import { useAppStore } from '../../store/useAppStore'
import { handleListboxTriggerKeyDown, Popover } from '../Popover'
import { Switch } from '../Switch'
// The picker's own sheet ships with the component: SettingsSelect is also used
// outside the settings dialog, which is a separate lazy chunk.
import '../../styles/appearance.css'

export interface SettingsSelectOption {
  value: string
  label: string
  /** A provider header; consecutive options with the same group share one. */
  group?: string
  disabled?: boolean
}

/**
 * The settings dropdown. It is a popover list rather than a native select:
 * the closed control keeps its label on one line with an ellipsis, and the
 * open list can group provider models under their own headings.
 */
export function SettingsSelect({
  label,
  value,
  options,
  onChange,
  className,
  menuWidth = 240,
  placeholder,
  disabled = false,
  busy = false
}: {
  label: string
  value: string
  options: SettingsSelectOption[]
  onChange: (value: string) => void
  className?: string
  menuWidth?: number
  placeholder?: string
  disabled?: boolean
  busy?: boolean
}) {
  const current = options.find((option) => option.value === value)
  const groups: { name: string; options: SettingsSelectOption[] }[] = []
  for (const option of options) {
    const name = option.group ?? ''
    const last = groups[groups.length - 1]
    if (last && last.name === name) last.options.push(option)
    else groups.push({ name, options: [option] })
  }
  return (
    <Popover
      align="right"
      width={menuWidth}
      className="settings-picker__popover"
      renderTrigger={({ open, toggle }) => (
        <button
          type="button"
          className={`settings-picker${className ? ` ${className}` : ''}`}
          aria-label={label}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-busy={busy || undefined}
          disabled={disabled}
          title={current?.label ?? placeholder}
          onClick={() => { if (!disabled) toggle() }}
          onKeyDown={(event) => { if (!disabled) handleListboxTriggerKeyDown(event, open, toggle) }}
        >
          <span className="settings-picker__label">
            {current?.label ?? placeholder ?? ''}
          </span>
          <ChevronDown size={13} className="settings-picker__chevron" data-open={open} />
        </button>
      )}
    >
      {(close) => (
        <div className="settings-picker__menu" role="listbox" aria-label={label}>
          {groups.map((group) => (
            <div className="settings-picker__group" key={group.name || '\u0000'}>
              {group.name ? (
                <div className="settings-picker__group-label" title={group.name}>
                  {group.name}
                </div>
              ) : null}
              {group.options.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  role="option"
                  aria-selected={option.value === value}
                  disabled={option.disabled}
                  className="settings-picker__option"
                  title={option.label}
                  onClick={() => {
                    onChange(option.value)
                    close()
                  }}
                >
                  <span className="settings-picker__option-label">{option.label}</span>
                  {option.value === value ? (
                    <Check size={13} className="settings-picker__check" />
                  ) : null}
                </button>
              ))}
            </div>
          ))}
        </div>
      )}
    </Popover>
  )
}

/**
 * The lead paragraph at the top of a settings page. The page's title is drawn
 * by the settings screen itself, so a page only adds the sentence that says
 * what these settings are for.
 */
export function PageIntro({ description }: { description: string }) {
  return (
    <header className="settings-page-head">
      <p>{description}</p>
    </header>
  )
}

export function SettingsGroup({
  title,
  action,
  className,
  children
}: {
  title?: string
  action?: ReactNode
  className?: string
  children: ReactNode
}) {
  return (
    <section className={className ? `settings-group ${className}` : 'settings-group'}>
      {title || action ? (
        <div className="settings-group__head">
          {title ? <h4>{title}</h4> : null}
          {action ? <div className="settings-group__action">{action}</div> : null}
        </div>
      ) : null}
      <div className="settings-group__card">
        <div className="settings-fields">{children}</div>
      </div>
    </section>
  )
}

export function ProjectSafetySettings() {
  const settings = useAppStore((state) => state.settings)
  const updateSettings = useAppStore((state) => state.updateSettings)
  const showToast = useAppStore((state) => state.showToast)
  const t = useT()
  const [saving, setSaving] = useState(false)
  const saveTrust = (value: boolean) => {
    if (saving) return
    setSaving(true)
    void updateSettings({ trustProject: value })
      .catch((error: unknown) => showToast(t(errorText(error)), 'error'))
      .finally(() => setSaving(false))
  }

  return (
    <SettingsGroup title={t('Project safety')}>
      <div className="settings-item-row settings-item-row--fixed-control">
        <div className="settings-item-row__info">
          <span className="settings-item-row__title">
            {t('Trust project-local extensions and settings')}
          </span>
          <span className="settings-item-row__desc">
            {saving
              ? t('Updating…')
              : t('Project-local extensions can execute code. Enable this only for projects you trust.')}
          </span>
          <span className="settings-item-row__desc">
            {t('Saved immediately. Restart Pi Desktop to apply this to the Pi runtime. MCP configuration uses this setting the next time it is read.')}
          </span>
          <span className="settings-item-row__desc">
            {t('Projects without their own choice follow this default.')}
          </span>
        </div>
        <Switch
          checked={settings.trustProject === true}
          onChange={saveTrust}
          label={saving ? `${t('Trust project-local extensions and settings')} · ${t('Updating…')}` : t('Trust project-local extensions and settings')}
          busy={saving}
        />
      </div>
    </SettingsGroup>
  )
}
