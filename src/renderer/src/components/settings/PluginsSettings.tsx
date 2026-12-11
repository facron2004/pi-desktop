import { useT } from '../../lib/i18n'
import { useAppStore } from '../../store/useAppStore'
import { ResourceManager } from '../ResourceManager'
import { PageIntro } from './SettingsShared'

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
 * Browsing for something new is the one thing that leaves: the marketplace is
 * an 880px shop and this page is a settings column, so its door opens the desk
 * page rather than a second, narrower copy of the catalog.
 */
export function PluginsSettings() {
  const t = useT()
  return (
    <div className="settings-page settings-page--wide">
      <PageIntro
        description={t(
          'Enable, disable or remove installed plugins. New plugins are installed from the marketplace.'
        )}
      />
      <ResourceManager
        embedded
        only="plugin"
        onBack={() => useAppStore.getState().setDeskPage('marketplace')}
      />
    </div>
  )
}
