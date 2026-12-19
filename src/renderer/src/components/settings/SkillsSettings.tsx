import { useState } from 'react'
import { useT } from '../../lib/i18n'
import { errorText } from '../../lib/ipc-error'
import { useAppStore } from '../../store/useAppStore'
import { ResourceManager } from '../ResourceManager'
import { Switch } from '../Switch'
import { PageIntro, SettingsGroup } from './SettingsShared'
// The one-line row and its control column are the agent page's own rules; this
// page draws the same row, so it carries the sheet with it.
import '../../styles/settings-agent.css'

/**
 * Settings → Extensions → Skills.
 *
 * The skills page of the same shelf the plugins page draws: one resource, no
 * filter row, and the create sheet opens on a skill rather than a plugin. The
 * list and its switch/remove actions are the marketplace manager's own. Above
 * it sits the one setting that decides whether an installed skill costs
 * context before anyone uses it.
 */
export function SkillsSettings() {
  const t = useT()
  const settings = useAppStore((state) => state.settings)
  const updateSettings = useAppStore((state) => state.updateSettings)
  const showToast = useAppStore((state) => state.showToast)
  const [saving, setSaving] = useState(false)
  // A skill is installed globally, and Pi puts every installed skill's name,
  // description and path in the system prompt of every conversation. That is
  // the shelf's real price — thousands of tokens before the reader types —
  // so the app's default keeps the section out of the prompt and loads a skill
  // only when the agent searches for one or the reader invokes /skill:name.
  const advertised = settings.skillContext === 'all'

  const save = (next: boolean) => {
    if (saving) return
    setSaving(true)
    void updateSettings({ skillContext: next ? 'all' : 'on-demand' })
      .catch((error) => showToast(t(errorText(error)), 'error'))
      .finally(() => setSaving(false))
  }

  return (
    <div className="settings-page settings-page--wide">
      <PageIntro
        description={t(
          'Enable, disable or remove installed skills. New skills are installed from the marketplace.'
        )}
      />
      <SettingsGroup title={t('Skill context')}>
        <div className="settings-item-row settings-item-row--agent">
          <div className="settings-item-row__info">
            <span className="settings-item-row__title">{t('Advertise installed skills')}</span>
            <span className="settings-item-row__desc">
              {saving
                ? t('Updating…')
                : advertised
                  ? t(
                      'Every installed skill is described in the system prompt of every conversation, so the model can pick one on its own. This spends context even when no skill is used.'
                    )
                  : t(
                      'Skills are not sent with the conversation. The agent searches them when a task needs one, and /skill:name still loads one directly.'
                    )}
            </span>
          </div>
          <Switch
            checked={advertised}
            onChange={save}
            label={
              saving
                ? `${t('Advertise installed skills')} · ${t('Updating…')}`
                : t('Advertise installed skills')
            }
            busy={saving}
            disabled={saving}
          />
        </div>
      </SettingsGroup>
      <ResourceManager
        embedded
        only="skill"
        createKind="skill"
        onBack={() => useAppStore.getState().setDeskPage('marketplace')}
      />
    </div>
  )
}
