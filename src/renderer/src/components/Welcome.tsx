import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { ListChecks } from 'lucide-react'
import type { Workspace } from '@shared/types'
import { modelsFromProfiles, selectableModels } from '@shared/provider-models'
import { useAppStore } from '../store/useAppStore'
import { openingLabel, useT } from '../lib/i18n'
import { samePath } from '../lib/path'
import { ProjectSelector } from './ProjectSelector'
import { ProjectChecks } from './ProjectChecks'
import { PiLogo } from './PiLogo'
import { CwdWaitDetail } from './RunStatusRow'
import { ThreadErrorBanner } from './conversation/ErrorNotice'

/**
 * A new chat: project & branch selectors above the composer.
 *
 * There is deliberately no "open project folder" holding screen. A start with
 * no usable project is a projectless chat, so the composer is always here to
 * type into; picking a project is an option, not a prerequisite.
 */
export function Welcome({ children }: { children?: ReactNode }) {
  const workspace = useAppStore((state) => state.workspace)
  const checksWorkspace = useAppStore((state) => {
    const active = state.workspace
    return active && state.settings.workspaces.find(project =>
      project.id === active.id && samePath(project.path, active.path)
    )
  })
  const noProject = useAppStore((state) => state.settings.activeWorkspaceId == null)
  const status = useAppStore((state) => state.status.phase)
  const cwdWait = useAppStore((state) => state.cwdWait)
  const error = useAppStore((state) => state.error)
  const dismissError = useAppStore((state) => state.dismissError)
  const bootstrap = useAppStore((state) => state.bootstrap)
  const mainModels = useAppStore((state) => state.models)
  const catalogModels = useAppStore((state) => state.catalogModels)
  const disabledModelSpecs = useAppStore((state) => state.disabledModelSpecs)
  const t = useT()

  const models = useMemo(
    () => selectableModels(mainModels, catalogModels, disabledModelSpecs),
    [mainModels, catalogModels, disabledModelSpecs]
  )
  const [catalogLoaded, setCatalogLoaded] = useState(() => models.length > 0)
  const [providerProbeHasModels, setProviderProbeHasModels] = useState(() => models.length > 0)
  const [providerProbeFailed, setProviderProbeFailed] = useState(false)

  useEffect(() => {
    if (models.length > 0) {
      setCatalogLoaded(true)
      setProviderProbeHasModels(true)
      setProviderProbeFailed(false)
      return
    }
    const list = window.pi?.providers?.list
    if (typeof list !== 'function') {
      setCatalogLoaded(true)
      setProviderProbeHasModels(false)
      setProviderProbeFailed(false)
      return
    }
    let cancelled = false
    setProviderProbeFailed(false)
    void list()
      .then((profiles) => {
        if (cancelled) return
        const configured = Array.isArray(profiles) ? modelsFromProfiles(profiles).length > 0 : false
        setProviderProbeHasModels(configured)
        setProviderProbeFailed(false)
        setCatalogLoaded(true)
      })
      .catch(() => {
        if (!cancelled) {
          setProviderProbeFailed(true)
          setCatalogLoaded(true)
        }
      })
    return () => {
      cancelled = true
    }
  }, [models.length, catalogModels, disabledModelSpecs])

  const greeting = workspace
    ? t('What would you like to do in {project} today?')
    : t('What would you like to do with Pi today?')
  const projectAt = workspace ? greeting.indexOf('{project}') : -1

  return (
    <div className="welcome">
      <div className="welcome__inner">
        {cwdWait ? (
          <div className="welcome__pending" role="status">
            <span className="spinner" />
            <CwdWaitDetail cwdWait={cwdWait} />
          </div>
        ) : status === 'starting' ? (
          <div className="welcome__pending" role="status">
            <span className="spinner" />
            <span>{openingLabel(workspace, t)}</span>
          </div>
        ) : null}

        {error ? (
          <ThreadErrorBanner
            className="welcome__error"
            message={error}
            onRetry={() => void bootstrap()}
            retrying={status === 'starting'}
            onDismiss={dismissError}
          />
        ) : null}

        {!error && status !== 'starting' && catalogLoaded && !providerProbeFailed && !providerProbeHasModels && models.length === 0 ? (
          <div
            className="welcome__onboarding"
            role="status"
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 'var(--sp-3)',
              width: '100%',
              maxWidth: 'var(--composer-max, 768px)',
              padding: 'var(--sp-2) var(--sp-4)',
              marginBottom: 'var(--sp-3)',
              borderRadius: 'var(--r-md)',
              border: '1px solid var(--border-subtle)',
              background: 'var(--surface-raised)',
              color: 'var(--text-secondary)',
              fontSize: 'var(--text-xs)'
            }}
          >
            <span>{t('Set up a model provider in Settings to start chatting.')}</span>
            <button
              type="button"
              className="btn btn--sm"
              onClick={() =>
                window.dispatchEvent(
                  new CustomEvent('pi:open-settings', { detail: { page: 'models' } })
                )
              }
            >
              {t('Open Models settings')}
            </button>
          </div>
        ) : null}

        {!workspace && !noProject ? (
          <div className="welcome__top-selectors">
            <ProjectSelector placement="bottom" align="left" />
          </div>
        ) : null}

        <div className="welcome__hero">
          <PiLogo size={56} />
          <div className="welcome__greeting" role="heading" aria-level={1}>
            {projectAt >= 0 ? (
              <>
                {greeting.slice(0, projectAt)}
                <ProjectSelector variant="inline" placement="bottom" align="left" />
                {greeting.slice(projectAt + '{project}'.length)}
              </>
            ) : (
              greeting
            )}
          </div>
          {checksWorkspace ? (
            <WelcomeProjectChecks key={checksWorkspace.id + ':' + checksWorkspace.path} workspace={checksWorkspace} />
          ) : null}
        </div>

        {children ? <div className="welcome__composer">{children}</div> : null}
      </div>
    </div>
  )
}

function WelcomeProjectChecks({ workspace }: { workspace: Workspace }) {
  const [open, setOpen] = useState(false)
  const t = useT()
  const label = t('Project checks')
  return (
    <details className="welcome-checks" onToggle={event => setOpen(event.currentTarget.open)}>
      <summary className="btn btn--sm">
        <ListChecks size={15} aria-hidden="true" />
        {label}
      </summary>
      {open ? (
        <section className="welcome-checks__body" aria-label={label}>
          <ProjectChecks workspace={workspace} />
        </section>
      ) : null}
    </details>
  )
}
