import type { ManagedPackage } from '@shared/marketplace'
import type { McpServerInfo } from '@shared/types'

type Translate = (text: string) => string

/** The one label vocabulary the resource rows and their detail sheet share. */
export function managedKindLabel(kind: ManagedPackage['kind'], t: Translate): string {
  if (kind === 'skill') return t('Skill')
  if (kind === 'plugin') return t('Plugin')
  return t('Package')
}

export function managedScopeLabel(
  scope: ManagedPackage['scope'] | McpServerInfo['scope'],
  t: Translate
): string {
  if (scope === 'both') return t('project override')
  return scope === 'project' ? t('project') : t('user')
}

/**
 * What a row says when the package itself has no description.
 *
 * The raw `npm:`/`git:`/`skills:` source is a configuration spelling, not a
 * sentence; it belongs in the detail sheet. The row names the kind of place
 * the package comes from.
 */
export function managedSourceLabel(source: string, t: Translate): string {
  const value = source.trim().toLowerCase()
  if (value.startsWith('npm:')) return t('npm package')
  if (value.startsWith('skills:')) return t('Skill package')
  if (value.startsWith('git:') || value.startsWith('github.com/')) return t('GitHub repository')
  if (/^[a-z]:[\\/]/.test(value) || value.startsWith('/') || value.startsWith('file:')) {
    return t('Local package')
  }
  return t('Package')
}

export function managedPackageSummary(item: ManagedPackage, t: Translate): string {
  return item.description?.trim() || managedSourceLabel(item.source, t)
}

/** A version and the resources the package declares, for the row's second line. */
export function managedPackageMeta(item: ManagedPackage, t: Translate): string {
  const parts: string[] = []
  if (item.version) {
    parts.push(/^v/i.test(item.version) ? item.version : `v${item.version}`)
  }
  if (item.skills?.length) {
    parts.push(t('{count} skills').replace('{count}', String(item.skills.length)))
  }
  if (item.extensions?.length) {
    parts.push(t('{count} extensions').replace('{count}', String(item.extensions.length)))
  }
  if (parts.length === 0 && item.author) parts.push(item.author)
  return parts.join(' · ')
}

export function managedPackageUrl(item: ManagedPackage): string | null {
  for (const raw of [item.homepage, item.repository]) {
    if (!raw) continue
    let url = raw.trim().replace(/^git\+/, '')
    if (url.startsWith('git://')) url = `https://${url.slice('git://'.length)}`
    if (/^github\.com\//i.test(url)) url = `https://${url}`
    if (!/^https?:\/\//i.test(url)) continue
    return url.replace(/\.git$/i, '')
  }
  return null
}

export function mcpServerSummary(server: McpServerInfo, t: Translate): string {
  if (server.description?.trim()) return server.description.trim()
  if (server.transport === 'http') return t('HTTP server')
  if (server.transport === 'stdio') return t('Local command')
  return t('MCP server')
}

/** "1 tool" is one tool; a count of one must not read like a crowd. */
export function mcpToolCountLabel(count: number, t: Translate): string {
  return t(count === 1 ? '{count} tool' : '{count} tools').replace('{count}', String(count))
}

/** The row's capability line; the detail sheet always shows all three counts. */
export function mcpCapabilitySummary(server: McpServerInfo, t: Translate): string {
  const capabilities = server.capabilities
  if (!capabilities) return t('Capabilities unknown')
  if (capabilities.discoveryFailed) return t('Discovery failed')
  const parts = [mcpToolCountLabel(capabilities.tools, t)]
  if (capabilities.resources > 0) {
    parts.push(t('{count} resources').replace('{count}', String(capabilities.resources)))
  }
  if (capabilities.prompts > 0) {
    parts.push(t('{count} prompts').replace('{count}', String(capabilities.prompts)))
  }
  return parts.join(' · ')
}
