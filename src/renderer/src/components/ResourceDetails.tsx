import { useRef } from 'react'
import { createPortal } from 'react-dom'
import { ExternalLink, Package, Server, Sparkles, X } from 'lucide-react'
import type { ManagedPackage } from '@shared/marketplace'
import type { McpServerInfo, McpServerStatus } from '@shared/types'
import { useNow } from '../hooks/useNow'
import { useDialogFocus } from '../hooks/useDialogFocus'
import { formatRelativeTime } from '../lib/format'
import { useT } from '../lib/i18n'
import {
  managedKindLabel,
  managedPackageUrl,
  managedScopeLabel,
  managedSourceLabel,
  mcpServerSummary
} from '../lib/managed-resources'
import { mcpSignalOf, mcpStateLabel } from '../lib/mcp-status'
import { StatusSignal } from './StatusSignal'
import { useAppStore } from '../store/useAppStore'
import '../styles/resource-detail.css'

export type ResourceDetailTarget =
  | { kind: 'package'; item: ManagedPackage }
  | { kind: 'mcp'; server: McpServerInfo; status?: McpServerStatus }

/**
 * The detail sheet behind one installed row.
 *
 * The row is a summary; this is the reading. A plugin or skill shows what its
 * package declares (version, description, skills, extensions); an MCP server
 * shows the capabilities Pi cached after its last connection, the tool names,
 * and the sanitized command/URL. Neither sheet exposes credential values.
 */
export function ResourceDetails({
  target,
  onClose
}: {
  target: ResourceDetailTarget
  onClose: () => void
}) {
  const t = useT()
  const language = useAppStore((state) => state.settings.language ?? 'en')
  const showToast = useAppStore((state) => state.showToast)
  const now = useNow()
  const dialogRef = useRef<HTMLDivElement>(null)
  useDialogFocus(dialogRef, onClose)

  const openExternal = (url: string) => {
    void window.pi.shell.openExternal(url).catch(() => {
      showToast(t('Could not open the link'), 'error')
    })
  }

  const item = target.kind === 'package' ? target.item : null
  const server = target.kind === 'mcp' ? target.server : null
  const status = target.kind === 'mcp' ? target.status : undefined
  const packageUrl = item ? managedPackageUrl(item) : null
  const cachedAt = server?.capabilities?.cachedAt ? Date.parse(server.capabilities.cachedAt) : NaN
  const hasCachedAt = Number.isFinite(cachedAt)
  const capabilities = server?.capabilities

  return createPortal(
    <div className="modal-layer" onMouseDown={onClose}>
      <div
        ref={dialogRef}
        className="modal modal--marketplace-detail resource-detail"
        role="dialog"
        aria-modal="true"
        aria-labelledby="resource-detail-title"
        tabIndex={-1}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="modal__head">
          <div className="resource-detail__identity">
            <span className="resource-detail__mark" data-kind={item?.kind ?? 'mcp'} aria-hidden="true">
              {item?.kind === 'skill' ? (
                <Sparkles size={20} />
              ) : item ? (
                <Package size={20} />
              ) : (
                <Server size={20} />
              )}
            </span>
            <div className="resource-detail__names">
              <h2 id="resource-detail-title" className="modal__title">
                {item?.name ?? server?.name}
              </h2>
              <div className="resource-detail__tags">
                {item ? (
                  <>
                    <span className="settings-tag" data-tone="accent">
                      {managedKindLabel(item.kind, t)}
                    </span>
                    <span className="settings-tag">
                      {managedScopeLabel(item.scope, t)}
                    </span>
                    <span className="settings-tag">
                      {item.enabled ? t('enabled') : t('disabled')}
                    </span>
                  </>
                ) : null}
                {server ? (
                  <>
                    <span className="settings-tag" data-tone="accent">
                      {server.transport === 'unknown' ? t('unknown') : server.transport}
                    </span>
                    <span className="settings-tag">{managedScopeLabel(server.scope, t)}</span>
                    <span className="settings-tag">
                      {server.enabled ? t('enabled') : t('disabled')}
                    </span>
                  </>
                ) : null}
              </div>
            </div>
          </div>
          <button
            type="button"
            className="icon-btn modal__close"
            aria-label={t('Close')}
            onClick={onClose}
          >
            <X size={15} />
          </button>
        </div>

        <div className="marketplace-detail__body resource-detail__body">
          {item ? (
            <>
              <p className="marketplace-detail__desc">
                {item.description || managedSourceLabel(item.source, t)}
              </p>

              <dl className="marketplace-detail__facts">
                {item.version ? (
                  <div className="marketplace-detail__fact">
                    <dt>{t('Version')}</dt>
                    <dd title={item.version}>{item.version}</dd>
                  </div>
                ) : null}
                {item.author ? (
                  <div className="marketplace-detail__fact">
                    <dt>{t('Author')}</dt>
                    <dd title={item.author}>{item.author}</dd>
                  </div>
                ) : null}
                <div className="marketplace-detail__fact">
                  <dt>{t('Scope')}</dt>
                  <dd>{managedScopeLabel(item.scope, t)}</dd>
                </div>
                <div className="marketplace-detail__fact">
                  <dt>{t('Status')}</dt>
                  <dd>{item.enabled ? t('enabled') : t('disabled')}</dd>
                </div>
              </dl>

              <div className="marketplace-detail__command">
                <span className="marketplace-detail__command-label">{t('Source')}</span>
                <code>{item.source}</code>
              </div>

              {item.path ? (
                <div className="marketplace-detail__command">
                  <span className="marketplace-detail__command-label">{t('Package folder')}</span>
                  <code className="resource-detail__path resource-detail__code">{item.path}</code>
                </div>
              ) : (
                <p className="resource-detail__note">
                  {t('The local package folder was not found; only the installed declaration is known.')}
                </p>
              )}

              {item.skills?.length ? (
                <section className="resource-detail__section" aria-labelledby="resource-detail-skills">
                  <h3 id="resource-detail-skills">
                    {t('Skills')} <span className="settings-badge">{item.skills.length}</span>
                  </h3>
                  <div className="resource-detail__skills">
                    {item.skills.map((skill) => (
                      <div className="resource-detail__skill" key={skill.path ?? skill.name}>
                        <span className="resource-detail__skill-mark" aria-hidden="true">
                          <Sparkles size={13} />
                        </span>
                        <div className="resource-detail__skill-text">
                          <span className="resource-detail__skill-name" title={skill.path ?? skill.name}>
                            {skill.name}
                          </span>
                          {skill.description ? (
                            <span className="resource-detail__skill-desc" title={skill.description}>
                              {skill.description}
                            </span>
                          ) : null}
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              ) : null}

              {item.extensions?.length ? (
                <section className="resource-detail__section" aria-labelledby="resource-detail-extensions">
                  <h3 id="resource-detail-extensions">
                    {t('Extensions')} <span className="settings-badge">{item.extensions.length}</span>
                  </h3>
                  <div className="resource-detail__extensions">
                    {item.extensions.map((extension) => (
                      <code key={extension} title={extension}>
                        {extension}
                      </code>
                    ))}
                  </div>
                </section>
              ) : null}
            </>
          ) : null}

          {server ? (
            <>
              <p className="marketplace-detail__desc">{mcpServerSummary(server, t)}</p>
              {status?.error ? (
                <p className="marketplace-manage__row-error" title={status.error}>
                  {status.error}
                </p>
              ) : null}

              <section className="resource-detail__section" aria-labelledby="resource-detail-capabilities">
                <h3 id="resource-detail-capabilities">{t('Capabilities')}</h3>
                {capabilities ? (
                  <>
                    <div className="resource-detail__stats">
                      <div className="resource-detail__stat">
                        <span className="resource-detail__stat-value">{capabilities.tools}</span>
                        <span className="resource-detail__stat-label">{t('Tools')}</span>
                      </div>
                      <div className="resource-detail__stat">
                        <span className="resource-detail__stat-value">{capabilities.resources}</span>
                        <span className="resource-detail__stat-label">{t('Resources')}</span>
                      </div>
                      <div className="resource-detail__stat">
                        <span className="resource-detail__stat-value">{capabilities.prompts}</span>
                        <span className="resource-detail__stat-label">{t('Prompts')}</span>
                      </div>
                    </div>
                    <p className="resource-detail__note">
                      {capabilities.discoveryFailed
                        ? t('The last discovery failed. Check the server or sign in.')
                        : hasCachedAt
                          ? t('Cached {time}').replace(
                              '{time}',
                              formatRelativeTime(cachedAt, language, now)
                            )
                          : t('Cached from the last connection.')}
                    </p>
                  </>
                ) : (
                  <p className="resource-detail__note">
                    {t('No cached capabilities. Pi records them when the server connects.')}
                  </p>
                )}
              </section>

              {capabilities?.toolsList?.length ? (
                <section className="resource-detail__section" aria-labelledby="resource-detail-tools">
                  <h3 id="resource-detail-tools">
                    {t('Tools')} <span className="settings-badge">{capabilities.tools}</span>
                  </h3>
                  {capabilities.tools > capabilities.toolsList.length ? (
                    <p className="resource-detail__note">
                      {t('Showing the first {count} tools.').replace(
                        '{count}',
                        String(capabilities.toolsList.length)
                      )}
                    </p>
                  ) : null}
                  <div className="resource-detail__tools">
                    {capabilities.toolsList.map((tool) => (
                      <div className="resource-detail__tool" key={tool.name}>
                        <span className="resource-detail__tool-name">{tool.name}</span>
                        {tool.description ? (
                          <span className="resource-detail__tool-desc" title={tool.description}>
                            {tool.description}
                          </span>
                        ) : null}
                      </div>
                    ))}
                  </div>
                </section>
              ) : null}

              <dl className="marketplace-detail__facts">
                {status ? (
                  <div className="marketplace-detail__fact">
                    <dt>{t('Connection')}</dt>
                    <dd>
                      <span className="mcp-status" data-status={mcpSignalOf(status.state)}>
                        <StatusSignal />
                        <span className="mcp-status__word">{mcpStateLabel(status.state, t)}</span>
                      </span>
                    </dd>
                  </div>
                ) : null}
                <div className="marketplace-detail__fact">
                  <dt>{t('Transport')}</dt>
                  <dd>{server.transport === 'unknown' ? t('unknown') : server.transport}</dd>
                </div>
                <div className="marketplace-detail__fact">
                  <dt>{t('Scope')}</dt>
                  <dd>{managedScopeLabel(server.scope, t)}</dd>
                </div>
                <div className="marketplace-detail__fact">
                  <dt>{t('Timeout')}</dt>
                  <dd>{server.timeout ? `${server.timeout} ms` : '—'}</dd>
                </div>
                <div className="marketplace-detail__fact">
                  <dt>{t('Environment variables')}</dt>
                  <dd title={server.envKeys.join(', ')}>
                    {server.envKeys.length ? server.envKeys.join(', ') : '—'}
                  </dd>
                </div>
                <div className="marketplace-detail__fact">
                  <dt>{t('Headers')}</dt>
                  <dd title={server.headerKeys.join(', ')}>
                    {server.headerKeys.length ? server.headerKeys.join(', ') : '—'}
                  </dd>
                </div>
              </dl>

              {server.command ? (
                <div className="marketplace-detail__command">
                  <span className="marketplace-detail__command-label">{t('Command')}</span>
                  <code className="resource-detail__code">
                    {[server.command, ...(server.args ?? [])].join(' ')}
                  </code>
                </div>
              ) : null}
              {server.url ? (
                <div className="marketplace-detail__command">
                  <span className="marketplace-detail__command-label">URL</span>
                  <code className="resource-detail__code">{server.url}</code>
                </div>
              ) : null}
            </>
          ) : null}
        </div>

        <div className="modal__foot">
          {packageUrl ? (
            <button type="button" className="btn" onClick={() => openExternal(packageUrl)}>
              <ExternalLink size={13} />
              {item?.homepage ? t('Open homepage') : t('Open repository')}
            </button>
          ) : null}
          <button type="button" className="btn" onClick={onClose}>
            {t('Close')}
          </button>
        </div>
      </div>
    </div>,
    document.body
  )
}
