import { useT } from '../../lib/i18n'
import { PageIntro, SettingsGroup } from './SettingsShared'
import '../../styles/personalization.css'

export function PersonalizationSettings({
  value,
  dirty,
  saving,
  onChange,
  onSave
}: {
  value: string
  dirty: boolean
  saving: boolean
  onChange: (value: string) => void
  onSave: () => void
}) {
  const t = useT()

  return (
    <div className="settings-page">
      <PageIntro
        description={t('Add instructions that Pi should follow across your workspaces.')}
      />

      <SettingsGroup title={t('Custom instructions')}>
        <div className="field">
          <label className="field__label" htmlFor="custom-instructions">
            {t('Instructions for Pi')}
          </label>
          <textarea
            id="custom-instructions"
            className="input settings-textarea"
            value={value}
            readOnly={saving}
            placeholder={t('For example, describe your preferred language, style, or workflow.')}
            onChange={(event) => onChange(event.target.value)}
          />
          <span className="field__hint">
            {t('Appended to Pi’s system prompt when the runtime starts. Project AGENTS.md files continue to provide project-specific context.')}
          </span>
        </div>
        <div className="personalization-actions">
          <span className="personalization-actions__status" role="status">
            {dirty ? t('Unsaved changes') : t('Saved')}
          </span>
          <button
            type="button"
            className="btn btn--primary"
            disabled={!dirty || saving}
            aria-busy={saving || undefined}
            onClick={onSave}
          >
            {saving ? t('Saving…') : t('Save')}
          </button>
        </div>
      </SettingsGroup>
    </div>
  )
}
