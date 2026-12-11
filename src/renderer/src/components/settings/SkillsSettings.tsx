import { useT } from '../../lib/i18n'
import { useAppStore } from '../../store/useAppStore'
import { ResourceManager } from '../ResourceManager'
import { PageIntro } from './SettingsShared'

/**
 * Settings → Extensions → Skills.
 *
 * The skills page of the same shelf the plugins page draws: one resource, no
 * filter row, and the create sheet opens on a skill rather than a plugin. The
 * list and its switch/remove actions are the marketplace manager's own.
 */
export function SkillsSettings() {
  const t = useT()
  return (
    <div className="settings-page settings-page--wide">
      <PageIntro
        description={t(
          'Enable, disable or remove installed skills. New skills are installed from the marketplace.'
        )}
      />
      <ResourceManager
        embedded
        only="skill"
        createKind="skill"
        onBack={() => useAppStore.getState().setDeskPage('marketplace')}
      />
    </div>
  )
}
