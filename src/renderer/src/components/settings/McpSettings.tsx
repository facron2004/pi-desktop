import { useT } from '../../lib/i18n'
import { useAppStore } from '../../store/useAppStore'
import { ResourceManager } from '../ResourceManager'
import { PageIntro } from './SettingsShared'

/**
 * Settings → Extensions → MCP.
 *
 * MCP servers are configured in Pi, not installed from the marketplace, so
 * this page has one door — Refresh — and draws only the server list. The
 * enable switch and remove action rewrite the same `mcp.json` entries the
 * marketplace's Manage view edits.
 */
export function McpSettings() {
  const t = useT()
  return (
    <div className="settings-page settings-page--wide">
      <PageIntro
        description={t(
          'Enable, disable or remove the MCP servers configured for Pi, and check whether they connect.'
        )}
      />
      <ResourceManager
        embedded
        only="mcp"
        onBack={() => useAppStore.getState().setDeskPage('marketplace')}
      />
    </div>
  )
}
