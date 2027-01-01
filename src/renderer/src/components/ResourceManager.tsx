import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { createPortal } from 'react-dom'
import {
  AlertTriangle,
  ArrowLeft,
  Bot,
  ChevronRight,
  FolderOpen,
  Loader2,
  Package,
  Plus,
  RefreshCw,
  Server,
  Sparkles,
  Store,
  Trash2,
  X
} from 'lucide-react'
import type { ManagedPackage, MarketplaceActionResult } from '@shared/marketplace'
import type { McpConfig, McpStatusReport } from '@shared/types'
import {
  managedKindLabel,
  managedPackageMeta,
  managedPackageSummary,
  managedScopeLabel,
  mcpCapabilitySummary,
  mcpServerSummary,
  mcpToolCountLabel
} from '../lib/managed-resources'
import {
  forgetMcpServerStatus,
  mcpSignalOf,
  mcpStateLabel,
  mcpStatusForServer,
  readCachedMcpStatus,
  readCachedMcpStatusError,
  rememberMcpStatus,
  rememberMcpStatusError,
  subscribeMcpStatus,
  takeMcpStatusAutoCheck
} from '../lib/mcp-status'
import { formatClock } from '../lib/format'
import { ResourceDetails, type ResourceDetailTarget } from './ResourceDetails'
import { useDialogFocus } from '../hooks/useDialogFocus'
import { useT } from '../lib/i18n'
import { errorText } from '../lib/ipc-error'
import { subagentCalls } from '../lib/subagents'
import { useAppStore } from '../store/useAppStore'
import { ConfirmDialog } from './ConfirmDialog'
import { StatusSignal } from './StatusSignal'
import { Switch } from './Switch'
// The manager is drawn on two surfaces now — the marketplace's Manage view and
// the settings page — and a page that is not the marketplace must still carry
// the rules its rows are laid out with. Vite keeps one copy of the sheet.
import '../styles/marketplace.css'

const NPM_PACKAGE_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const RESOURCE_NAME_RE = /^[a-z0-9][a-z0-9-]{1,63}$/
const RESOURCE_NAME_MAX = 64
const RESOURCE_DESCRIPTION_MAX = 1024

const SUBAGENT_STATUS_LABEL: Record<string, string> = {
  proposed: 'Not run',
  queued: 'Queued',
  running: 'Running',
  dispatched: 'Dispatched',
  completed: 'Completed',
  failed: 'Failed',
  aborted: 'Stopped',
  timed_out: 'Timed out'
}

const THINKING_LEVEL_LABEL: Record<string, string> = {
  off: 'Off',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Xhigh'
}

export type CreateMode = 'github' | 'npm' | 'custom'
type ManageFilter = 'plugin' | 'skill' | 'mcp' | 'subagent'
type PendingInstall = { mode: 'github' | 'npm'; value: string }
type RemoveTarget =
  | { kind: 'package'; item: ManagedPackage }
  | { kind: 'mcp'; name: string }

interface CreateResourceDialogProps {
  onClose: () => void
  /** The option the create menu picked, so the dialog opens on that tab. */
  initialMode?: CreateMode
  /** The Settings page's own resource kind, so Skills opens on Skill. */
  initialKind?: 'plugin' | 'skill'
  /** `path` is set only for a locally created resource. */
  onCreated: (path?: string) => void
}

function messageOf(cause: unknown): string {
  return errorText(cause)
}

function shortOutput(output: string, limit = 220): string {
  const text = output.replace(/\s+/g, ' ').trim()
  if (!text) return ''
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
}

function failureText(result: MarketplaceActionResult, fallback: string): string {
  return shortOutput(result.output) || fallback
}

/** Accept `owner/repo`, `github.com/owner/repo`, or a full GitHub URL. */
function normaliseGithubRepository(value: string): string | null {
  let text = value.trim()
  if (!text) return null
  if (/^(?:https?:\/\/)?(?:www\.)?github\.com\//i.test(text)) {
    try {
      const url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`)
      const host = url.hostname.toLowerCase()
      if (host !== 'github.com' && host !== 'www.github.com') return null
      const parts = url.pathname.replace(/^\/+|\/+$/g, '').split('/')
      if (parts.length < 2) return null
      text = `${parts[0]}/${parts[1].replace(/\.git$/i, '')}`
    } catch {
      return null
    }
  }
  text = text.replace(/\/+$/, '').replace(/\.git$/i, '')
  return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(text) ? text : null
}

export function CreateResourceDialog({
  onClose,
  onCreated,
  initialMode = 'github',
  initialKind = 'plugin'
}: CreateResourceDialogProps) {
  const t = useT()
  const dialogRef = useRef<HTMLFormElement>(null)

  const [mode, setMode] = useState<CreateMode>(initialMode)
  const [githubRepository, setGithubRepository] = useState('')
  const [npmPackage, setNpmPackage] = useState('')
  const [kind, setKind] = useState<'plugin' | 'skill'>(initialKind)
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const requestClose = useCallback(() => {
    if (!busy) onClose()
  }, [busy, onClose])
  useDialogFocus(dialogRef, requestClose)
  const [pendingInstall, setPendingInstall] = useState<PendingInstall | null>(null)
  // An install is a `pi install` process that can run for a minute. Without a
  // line of its own output the dialog was a still picture with a 13px spinner,
  // which reads as a frozen window; the main process relays the CLI's newest
  // line here while it runs.
  const [progressLine, setProgressLine] = useState('')
  const [elapsedSeconds, setElapsedSeconds] = useState(0)
  // What is being installed, copied when the run starts: the inputs stay visible
  // during the install and must not rename a run that is already under way.
  const [installingLabel, setInstallingLabel] = useState('')
  const runIdRef = useRef('')

  // Only the lines of this dialog's own install: a second window, or a card
  // install started from the list, must not paint over this run.
  useEffect(() => {
    const subscribe = window.pi?.marketplace?.onInstallProgress
    if (typeof subscribe !== 'function') return
    return subscribe((progress) => {
      if (!runIdRef.current || progress.runId !== runIdRef.current) return
      setProgressLine(progress.line)
    })
  }, [])

  // A second counter, so a long download still says the app is alive even when
  // npm has been quiet for a while.
  useEffect(() => {
    if (!busy) {
      setElapsedSeconds(0)
      return
    }
    const started = Date.now()
    setElapsedSeconds(0)
    const timer = window.setInterval(
      () => setElapsedSeconds(Math.round((Date.now() - started) / 1000)),
      1000
    )
    return () => window.clearInterval(timer)
  }, [busy])

  useEffect(() => {
    if (!busy) setProgressLine('')
  }, [busy])

  const selectMode = (next: CreateMode) => {
    if (busy) return
    setMode(next)
    setError('')
  }

  const createResource = async () => {
    const trimmedName = name.trim()
    const trimmedDescription = description.trim()
    if (!trimmedName) {
      setError(t('Enter a name.'))
      return
    }
    if (!RESOURCE_NAME_RE.test(trimmedName)) {
      setError(t('Use 2–64 lowercase letters, numbers, or hyphens for the name.'))
      return
    }
    if (!trimmedDescription) {
      setError(t('Enter a description.'))
      return
    }
    if (trimmedDescription.length > RESOURCE_DESCRIPTION_MAX) {
      setError(t('Description is too long.'))
      return
    }
    const createFn = window.pi?.marketplace?.createResource
    if (typeof createFn !== 'function') {
      setError(t('The marketplace is not available in this build.'))
      return
    }
    setBusy(true)
    setError('')
    try {
      const result = await createFn({
        kind,
        name: trimmedName,
        description: trimmedDescription
      })
      if (result.ok) onCreated(result.path)
      else setError(failureText(result, t('Create failed')))
    } catch (cause) {
      setError(shortOutput(messageOf(cause)) || t('Create failed'))
    } finally {
      setBusy(false)
    }
  }

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (busy) return
    setError('')
    if (mode === 'custom') {
      void createResource()
      return
    }
    const marketplace = window.pi?.marketplace
    if (mode === 'github') {
      const repository = normaliseGithubRepository(githubRepository)
      if (!repository) {
        setError(t('Enter a GitHub repository as owner/repo or a GitHub URL.'))
        return
      }
      if (typeof marketplace?.installGitRepository !== 'function') {
        setError(t('The marketplace is not available in this build.'))
        return
      }
      setPendingInstall({ mode: 'github', value: repository })
      return
    }
    const packageName = npmPackage.trim()
    if (!NPM_PACKAGE_RE.test(packageName)) {
      setError(t('Invalid npm package name.'))
      return
    }
    if (typeof marketplace?.installNpm !== 'function') {
      setError(t('The marketplace is not available in this build.'))
      return
    }
    setPendingInstall({ mode: 'npm', value: packageName })
  }

  const runPendingInstall = async (target: PendingInstall) => {
    setPendingInstall(null)
    const marketplace = window.pi?.marketplace
    const installFn =
      target.mode === 'github' ? marketplace?.installGitRepository : marketplace?.installNpm
    if (typeof installFn !== 'function') {
      setError(t('The marketplace is not available in this build.'))
      return
    }
    // Mint the id before the call: the progress events that arrive while it
    // runs are matched against this run only.
    const runId =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(16).slice(2)}`
    runIdRef.current = runId
    setInstallingLabel(target.value)
    setBusy(true)
    setError('')
    try {
      const result = await installFn(target.value, runId)
      if (result.ok) onCreated()
      else setError(failureText(result, t('Install failed')))
    } catch (cause) {
      setError(shortOutput(messageOf(cause)) || t('Install failed'))
    } finally {
      runIdRef.current = ''
      setBusy(false)
    }
  }

  const busyLabel = mode === 'custom' ? t('Creating…') : t('Installing…')
  // The dialog used to keep saying "Create plugin or skill" while it was
  // installing a package, so the one line above the spinner described the
  // wrong action. Install modes name what is being installed.
  const title =
    mode === 'npm'
      ? t('Install an npm package')
      : mode === 'github'
        ? t('Install a GitHub repository')
        : t('Create plugin or skill')

  // Portalled to the body for the same reason `ConfirmDialog` is: a fixed layer
  // is laid out and stacked inside its nearest positioned/scoped ancestor, and
  // the settings screen's content is one. Left in the page, the create sheet
  // sat *under* the settings navigation — an aria-modal dialog with a live
  // sidebar behind it — so the portal is what makes the modal cover the window
  // it is asking about.
  return createPortal(
    <>
      <div className="modal-layer" onMouseDown={requestClose}>
        <form
          ref={dialogRef}
          className="modal marketplace-create"
          role="dialog"
          aria-modal="true"
          aria-labelledby="marketplace-create-title"
          tabIndex={-1}
          onSubmit={submit}
          onMouseDown={(event) => event.stopPropagation()}
        >
          <div className="modal__head">
            <h2 id="marketplace-create-title" className="modal__title">
              {title}
            </h2>
            <button
              type="button"
              className="icon-btn modal__close"
              aria-label={t('Close')}
              disabled={busy}
              onClick={requestClose}
            >
              <X size={15} />
            </button>
          </div>

          <div className="modal__body marketplace-create__body">
            <div className="segmented marketplace-create__tabs" role="group" aria-label={t('Create plugin or skill')}>
              <button
                type="button"
                data-active={mode === 'github'}
                aria-pressed={mode === 'github'}
                disabled={busy}
                onClick={() => selectMode('github')}
              >
                {t('GitHub repository')}
              </button>
              <button
                type="button"
                data-active={mode === 'npm'}
                aria-pressed={mode === 'npm'}
                disabled={busy}
                onClick={() => selectMode('npm')}
              >
                {t('npm package')}
              </button>
              <button
                type="button"
                data-active={mode === 'custom'}
                aria-pressed={mode === 'custom'}
                disabled={busy}
                onClick={() => selectMode('custom')}
              >
                {t('Create your own')}
              </button>
            </div>

            {mode === 'github' ? (
              <label className="marketplace-create__field">
                <span className="marketplace-create__label">{t('GitHub repository')}</span>
                <input
                  className="input"
                  value={githubRepository}
                  autoFocus
                  spellCheck={false}
                  disabled={busy}
                  placeholder={t('owner/repo or https://github.com/owner/repo')}
                  onChange={(event) => {
                    setGithubRepository(event.target.value)
                    if (error) setError('')
                  }}
                />
              </label>
            ) : mode === 'npm' ? (
              <label className="marketplace-create__field">
                <span className="marketplace-create__label">{t('npm package')}</span>
                <input
                  className="input"
                  value={npmPackage}
                  autoFocus
                  spellCheck={false}
                  disabled={busy}
                  placeholder={t('npm package name, e.g. pi-web-access')}
                  onChange={(event) => {
                    setNpmPackage(event.target.value)
                    if (error) setError('')
                  }}
                />
              </label>
            ) : (
              <>
                <div className="marketplace-create__field">
                  <span className="marketplace-create__label">{t('Type')}</span>
                  <div className="segmented segmented--tight marketplace-create__kind" role="group" aria-label={t('Type')}>
                    <button
                      type="button"
                      data-active={kind === 'plugin'}
                      aria-pressed={kind === 'plugin'}
                      disabled={busy}
                      onClick={() => setKind('plugin')}
                    >
                      {t('Plugin')}
                    </button>
                    <button
                      type="button"
                      data-active={kind === 'skill'}
                      aria-pressed={kind === 'skill'}
                      disabled={busy}
                      onClick={() => setKind('skill')}
                    >
                      {t('Skill')}
                    </button>
                  </div>
                </div>
                <label className="marketplace-create__field">
                  <span className="marketplace-create__label">{t('Name')}</span>
                  <input
                    className="input"
                    value={name}
                    maxLength={RESOURCE_NAME_MAX}
                    autoFocus
                    disabled={busy}
                    placeholder={t('Name')}
                    onChange={(event) => {
                      setName(event.target.value)
                      if (error) setError('')
                    }}
                  />
                </label>
                <label className="marketplace-create__field">
                  <span className="marketplace-create__label">{t('Description')}</span>
                  <textarea
                    className="input marketplace-create__textarea"
                    value={description}
                    maxLength={RESOURCE_DESCRIPTION_MAX}
                    rows={4}
                    disabled={busy}
                    placeholder={t('Description')}
                    onChange={(event) => {
                      setDescription(event.target.value)
                      if (error) setError('')
                    }}
                  />
                </label>
              </>
            )}

            {busy ? (
              <div className="marketplace-create__progress" role="status" aria-live="polite">
                <Loader2 size={14} className="spin" aria-hidden="true" />
                <div className="marketplace-create__progress-text">
                  <span className="marketplace-create__progress-title">
                    {mode === 'custom'
                      ? t('Creating…')
                      : t('Installing {name}…').replace('{name}', () => installingLabel)}
                  </span>
                  {mode === 'custom' ? null : (
                    <span
                      className="marketplace-create__progress-line"
                      title={progressLine || undefined}
                    >
                      {progressLine || t('Waiting for the package manager…')}
                    </span>
                  )}
                </div>
                <span className="marketplace-create__progress-time">{elapsedSeconds}s</span>
              </div>
            ) : null}

            {error ? (
              <p className="marketplace-create__error" role="alert">
                <AlertTriangle size={13} />
                <span>{t(error)}</span>
              </p>
            ) : null}
          </div>

          <div className="modal__foot">
            <button type="button" className="btn" disabled={busy} onClick={requestClose}>
              {t('Cancel')}
            </button>
            <button type="submit" className="btn btn--primary" disabled={busy}>
              {busy ? <Loader2 size={13} className="spin" /> : mode === 'custom' ? <Plus size={13} /> : <Package size={13} />}
              {busy ? busyLabel : mode === 'custom' ? t('Create') : t('Install')}
            </button>
          </div>
        </form>
      </div>

      {pendingInstall ? (
        <ConfirmDialog
          title={t('Install {name}?').replace('{name}', () => pendingInstall.value)}
          body={t(
            'Third-party plugins and skills run with full system permissions. Only install sources you trust.'
          )}
          // Say what will be fetched, not only what it is called: the reader is
          // deciding whether to trust a source.
          detail={
            pendingInstall.mode === 'npm'
              ? `npm:${pendingInstall.value}`
              : `git:github.com/${pendingInstall.value}`
          }
          confirmLabel="Install"
          onConfirm={() => void runPendingInstall(pendingInstall)}
          onCancel={() => setPendingInstall(null)}
        />
      ) : null}
    </>,
    document.body
  )
}

export function ResourceManager({
  onBack,
  embedded = false,
  only,
  createKind = 'plugin'
}: {
  onBack: () => void
  /**
   * Settings embeds the manager as one page of its own. The page already draws
   * the title, so the manager drops its head and shows the marketplace and
   * create doors as a toolbar instead.
   */
  embedded?: boolean
  /**
   * One resource per Settings page: the manager then draws that section only
   * and has no filter row to leave it. The marketplace's Manage view keeps the
   * full set of tabs.
   */
  only?: ManageFilter
  /** The kind a create from this page starts on (Skills opens on Skill). */
  createKind?: 'plugin' | 'skill'
}) {
  const t = useT()
  const showToast = useAppStore((state) => state.showToast)
  const [createOpen, setCreateOpen] = useState(false)
  const [packages, setPackages] = useState<ManagedPackage[]>([])
  const [mcpConfig, setMcpConfig] = useState<McpConfig | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [packagesError, setPackagesError] = useState('')
  const [mcpError, setMcpError] = useState('')
  const [busy, setBusy] = useState<{ key: string; action: 'update' | 'remove' } | null>(null)
  const busyKey = busy?.key ?? null
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({})
  const [removeTarget, setRemoveTarget] = useState<RemoveTarget | null>(null)
  const [detail, setDetail] = useState<ResourceDetailTarget | null>(null)
  const [filter, setFilter] = useState<ManageFilter>(only ?? 'plugin')
  const settings = useAppStore((state) => state.settings)
  // Only the tool nodes matter here, and a text delta gives `items` a new
  // identity on every frame — this page is open while a background run
  // streams, so subscribing to it would repaint the whole page per frame.
  // The revision moves only when a tool does; same read as the task rail.
  const activeToolsRevision = useAppStore((state) => state.activeToolsRevision)
  const requestSeqRef = useRef(0)
  const mountedRef = useRef(true)
  const listRef = useRef<HTMLDivElement>(null)
  const packageSectionRef = useRef<HTMLElement>(null)
  const refreshRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      requestSeqRef.current += 1
    }
  }, [])

  const load = useCallback(
    async (mode: 'initial' | 'refresh' = 'initial') => {
      const seq = ++requestSeqRef.current
      if (mode === 'refresh') setRefreshing(true)
      else setLoading(true)
      setPackagesError('')
      setMcpError('')
      const managedFn = window.pi?.marketplace?.managed
      const readFn = window.pi?.mcp?.read
      const [packagesResult, mcpResult] = await Promise.allSettled([
        // An older preload has no package manager; that is an empty list, not
        // a red error banner over a page that still has MCP servers to show.
        typeof managedFn === 'function' ? managedFn() : Promise.resolve([] as ManagedPackage[]),
        typeof readFn === 'function'
          ? readFn()
          : Promise.reject(new Error(t('The MCP configuration is not available in this build.')))
      ])
      if (!mountedRef.current || seq !== requestSeqRef.current) return
      if (packagesResult.status === 'fulfilled') setPackages(packagesResult.value)
      else {
        setPackages([])
        setPackagesError(messageOf(packagesResult.reason))
      }
      if (mcpResult.status === 'fulfilled') setMcpConfig(mcpResult.value)
      else {
        setMcpConfig(null)
        setMcpError(messageOf(mcpResult.reason))
      }
      setLoading(false)
      setRefreshing(false)
    },
    [t]
  )

  useEffect(() => {
    void load()
  }, [load])

  // The connection check. It is a one-shot `pi mcp list`, so it is asked for
  // once per project per app run (the first time the MCP section is shown)
  // and again only when the reader presses the button.
  const statusProjectKey = settings.activeWorkspaceId ?? ''
  const [statusReport, setStatusReport] = useState<McpStatusReport | null>(() =>
    readCachedMcpStatus(settings.activeWorkspaceId ?? '')
  )
  const [statusBusy, setStatusBusy] = useState(false)
  const [statusError, setStatusError] = useState(
    () => readCachedMcpStatusError(settings.activeWorkspaceId ?? '') ?? ''
  )
  const statusSeqRef = useRef(0)

  useEffect(() => {
    // The project on screen owns the reading; a switch must not paint the
    // previous project's servers as this one's status.
    statusSeqRef.current += 1
    setStatusReport(readCachedMcpStatus(statusProjectKey))
    setStatusError(readCachedMcpStatusError(statusProjectKey) ?? '')
    setStatusBusy(false)
  }, [statusProjectKey])

  useEffect(
    () =>
      subscribeMcpStatus(statusProjectKey, () => {
        // The check can finish while this page is closed; a remount learns the
        // reading here, and an unmounted page still keeps it in the cache.
        setStatusReport(readCachedMcpStatus(statusProjectKey))
        setStatusError(readCachedMcpStatusError(statusProjectKey) ?? '')
      }),
    [statusProjectKey]
  )

  const checkStatus = useCallback(async (): Promise<void> => {
    const checkStatusFn = window.pi?.mcp?.checkStatus
    if (typeof checkStatusFn !== 'function') {
      rememberMcpStatusError(
        statusProjectKey,
        t('The MCP configuration is not available in this build.')
      )
      return
    }
    const projectKey = statusProjectKey
    const seq = ++statusSeqRef.current
    setStatusBusy(true)
    try {
      const report = await checkStatusFn()
      // Cache before asking whether this component is still mounted: the
      // reader may have left the page while the check ran, and the reading
      // belongs to the project, not to the component that asked for it. A
      // check that did not answer is an error beside the last good reading,
      // never a replacement for it.
      if (report.error) rememberMcpStatusError(projectKey, report.error)
      else rememberMcpStatus(projectKey, report)
    } catch (cause) {
      rememberMcpStatusError(projectKey, messageOf(cause))
    } finally {
      if (mountedRef.current && seq === statusSeqRef.current) setStatusBusy(false)
    }
  }, [statusProjectKey, t])

  useEffect(() => {
    if (filter !== 'mcp' || !mcpConfig || mcpConfig.servers.length === 0) return
    if (!takeMcpStatusAutoCheck(statusProjectKey)) return
    void checkStatus()
  }, [filter, mcpConfig, statusProjectKey, checkStatus])

  const clearRowError = (key: string) => {
    setRowErrors((prev) => {
      if (!(key in prev)) return prev
      const next = { ...prev }
      delete next[key]
      return next
    })
  }

  const putRowError = (key: string, message: string) => {
    setRowErrors((prev) => ({ ...prev, [key]: message }))
  }

  // One control for both kinds of row: a package is switched through its
  // `packages` declaration and a locally discovered resource through Pi's exact
  // `-path`/`+path` filter. The main process owns which one this row is.
  const changeResource = async (item: ManagedPackage, enabled: boolean) => {
    const key = `package:${item.id}`
    const setEnabledFn = window.pi?.marketplace?.setPackageEnabled
    if (typeof setEnabledFn !== 'function') {
      putRowError(key, t('The marketplace is not available in this build.'))
      return
    }
    setBusy({ key, action: 'update' })
    clearRowError(key)
    try {
      const result = await setEnabledFn(item.id, enabled)
      if (result.ok) {
        setPackages((prev) =>
          prev.map((candidate) => (candidate.id === item.id ? { ...candidate, enabled } : candidate))
        )
      } else {
        putRowError(key, failureText(result, t('Could not update the package.')))
      }
    } catch (cause) {
      putRowError(key, shortOutput(messageOf(cause)) || t('Could not update the package.'))
    } finally {
      setBusy(null)
    }
  }

  const changeMcp = async (server: McpConfig['servers'][number], enabled: boolean) => {
    const key = `mcp:${server.name}`
    const setEnabledFn = window.pi?.mcp?.setEnabled
    if (typeof setEnabledFn !== 'function') {
      putRowError(key, t('The MCP configuration is not available in this build.'))
      return
    }
    setBusy({ key, action: 'update' })
    clearRowError(key)
    try {
      const result = await setEnabledFn(server.name, enabled)
      if (result.ok) {
        setMcpConfig((prev) =>
          prev
            ? {
                ...prev,
                servers: prev.servers.map((candidate) =>
                  candidate.name === server.name ? { ...candidate, enabled } : candidate
                )
              }
            : prev
        )
        // The reading described the server as it was configured a moment ago;
        // until the next check it says nothing about the new arrangement.
        forgetMcpServerStatus(statusProjectKey, server.name)
      } else {
        putRowError(key, failureText(result, t('Could not update the MCP server.')))
      }
    } catch (cause) {
      putRowError(key, shortOutput(messageOf(cause)) || t('Could not update the MCP server.'))
    } finally {
      setBusy(null)
    }
  }

  const removePackageRow = async (item: ManagedPackage): Promise<boolean> => {
    const key = `package:${item.id}`
    const removeFn = window.pi?.marketplace?.removePackage
    if (typeof removeFn !== 'function') {
      putRowError(key, t('The marketplace is not available in this build.'))
      return false
    }
    setBusy({ key, action: 'remove' })
    clearRowError(key)
    try {
      const result = await removeFn(item.id)
      if (result.ok) {
        setPackages((prev) => prev.filter((candidate) => candidate.id !== item.id))
        return true
      }
      putRowError(key, failureText(result, t('Could not remove the package.')))
      return false
    } catch (cause) {
      putRowError(key, shortOutput(messageOf(cause)) || t('Could not remove the package.'))
      return false
    } finally {
      setBusy(null)
    }
  }

  const removeMcpRow = async (name: string): Promise<boolean> => {
    const key = `mcp:${name}`
    const removeFn = window.pi?.mcp?.remove
    if (typeof removeFn !== 'function') {
      putRowError(key, t('The MCP configuration is not available in this build.'))
      return false
    }
    setBusy({ key, action: 'remove' })
    clearRowError(key)
    try {
      const result = await removeFn(name)
      if (result.ok) {
        setMcpConfig((prev) =>
          prev ? { ...prev, servers: prev.servers.filter((server) => server.name !== name) } : prev
        )
        return true
      }
      putRowError(key, failureText(result, t('Could not remove the MCP server.')))
      return false
    } catch (cause) {
      putRowError(key, shortOutput(messageOf(cause)) || t('Could not remove the MCP server.'))
      return false
    } finally {
      setBusy(null)
    }
  }

  // A locally discovered extension or skill is a file on disk rather than a
  // `packages` declaration. Its switch is still real — Pi reads an exact
  // `-path`/`+path` entry in the scope's `extensions`/`skills` array as an
  // override of its auto-discovery — but there is no declaration to remove, so
  // the row offers the folder it lives in where a package offers Delete.
  //
  // The row names itself by id, never by its path. A skill's `path` is a
  // directory and an extension's is a `.ts` file, and `shell:openPath` may
  // only hand the OS the documents this app wrote (an image or a Markdown/HTML
  // export inside a project), so it refused every local row. The marketplace's
  // folder door is the same one the shop's cards use: the main process
  // resolves the id through the scan that produced the row and opens that
  // folder itself.
  const openLocalResource = (item: ManagedPackage) => {
    const openFolder = window.pi?.marketplace?.openPackageFolder
    if (typeof openFolder !== 'function') {
      showToast(t('Could not open the package folder'), 'error')
      return
    }
    void openFolder(item.id)
      .then((result) => {
        if (result.ok) return
        const reason = shortOutput(result.output)
        showToast(
          reason
            ? `${t('Could not open the package folder')}: ${reason}`
            : t('Could not open the package folder'),
          'error'
        )
      })
      .catch((cause: unknown) => {
        showToast(`${t('Could not open the package folder')}: ${messageOf(cause)}`, 'error')
      })
  }

  const confirmRemove = async () => {
    const target = removeTarget
    if (!target || busy?.action === 'remove') return
    const removedIndex =
      target.kind === 'package'
        ? packageRows.findIndex((item) => item.id === target.item.id)
        : servers.findIndex((server) => server.name === target.name)
    try {
      const removed =
        target.kind === 'package'
          ? await removePackageRow(target.item)
          : await removeMcpRow(target.name)
      if (!removed) return
      requestAnimationFrame(() => {
        const rows = listRef.current?.querySelectorAll<HTMLElement>('.marketplace-manage__row')
        if (rows && rows.length > 0) {
          const nextRow = rows[Math.min(Math.max(removedIndex, 0), rows.length - 1)]
          const targetControl =
            nextRow?.querySelector<HTMLButtonElement>('.marketplace-manage__delete') ??
            nextRow?.querySelector<HTMLButtonElement>('.resource-row__open')
          targetControl?.focus()
          return
        }
        const emptyAction = packageSectionRef.current?.querySelector<HTMLButtonElement>('.settings-empty button')
        ;(emptyAction ?? refreshRef.current)?.focus()
      })
    } finally {
      setRemoveTarget(null)
    }
  }

  // A create or an install can add a package; the list is re-read rather than
  // guessed at, because the install writes into Pi's settings, not this state.
  // An install also needs the app restarted before Pi loads it, and the toast
  // is the only place that tells the reader so.
  const finishCreate = (path?: string) => {
    setCreateOpen(false)
    if (path) {
      // A scaffold is a local resource, not a package entry: the refreshed
      // list finds it by scanning Pi's folders, and the toast's Open action
      // goes straight to the file that was just written.
      showToast(`${t('Created')}: ${path}`, 'info', undefined, path, 'Open the created file')
    } else {
      showToast(`${t('Install complete')}. ${t('Restart Pi Desktop to load it.')}`)
    }
    void load('refresh')
  }

  const servers = mcpConfig?.servers ?? []
  const language = settings.language ?? 'en'
  const checkedClock = statusReport
    ? formatClock(Date.parse(statusReport.checkedAt), undefined, language)
    : ''
  const pluginPackages = useMemo(
    () => packages.filter((item) => item.kind !== 'skill'),
    [packages]
  )
  const skillPackages = useMemo(
    () => packages.filter((item) => item.kind === 'skill'),
    [packages]
  )
  const subagentTasks = useMemo(
    () => subagentCalls(useAppStore.getState().items).flatMap((call) => call.tasks),
    [activeToolsRevision]
  )
  const packageRows = filter === 'skill' ? skillPackages : pluginPackages

  return (
    <div className="marketplace-manage">
      {embedded ? (
        <div className="marketplace-manage__top">
          {/* The MCP page is not a shop: servers are configured in Pi, so the
              only door that page has is a re-read of the configuration. */}
          <div className="marketplace-manage__embedded-actions">
            {only === 'mcp' || only === 'subagent' ? null : (
              <>
                <button type="button" className="btn btn--sm btn--primary" onClick={onBack}>
                  <Store size={13} />
                  {t('Browse the marketplace')}
                </button>
                <button type="button" className="btn btn--sm" onClick={() => setCreateOpen(true)}>
                  <Plus size={13} />
                  {t('Create or install')}
                </button>
              </>
            )}
          </div>
          <button
            ref={refreshRef}
            type="button"
            className="btn btn--sm"
            disabled={loading || refreshing}
            onClick={() => void load('refresh')}
          >
            <RefreshCw size={13} className={refreshing ? 'spin' : undefined} />
            {refreshing ? t('Refreshing…') : t('Refresh')}
          </button>
        </div>
      ) : (
        <div className="marketplace-manage__top">
          <button type="button" className="btn btn--sm" onClick={onBack}>
            <ArrowLeft size={13} />
            {t('Back to marketplace')}
          </button>
          <button
            ref={refreshRef}
            type="button"
            className="btn btn--sm"
            disabled={loading || refreshing}
            onClick={() => void load('refresh')}
          >
            <RefreshCw size={13} className={refreshing ? 'spin' : undefined} />
            {refreshing ? t('Refreshing…') : t('Refresh')}
          </button>
        </div>
      )}

      {/* The settings page owns the title and the sentence above this manager;
          a second head inside it would repeat what the reader just read. */}
      {embedded ? null : (
        <header className="marketplace-manage__head">
          <h2>{t('Manage plugins & skills')}</h2>
          <p>
            {t(
              'Enable, disable, or remove installed packages, local skills and extensions, and MCP servers.'
            )}
          </p>
        </header>
      )}

      {only ? null : (
        <div
          className="segmented marketplace-manage__filters"
          role="group"
          aria-label={t('Resource types')}
          onKeyDown={(event) => {
            if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
            const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button'))
            const current = buttons.indexOf(event.target as HTMLButtonElement)
            if (current < 0 || buttons.length === 0) return
            let next = -1
            if (event.key === 'ArrowRight') next = (current + 1) % buttons.length
            else if (event.key === 'ArrowLeft') next = (current - 1 + buttons.length) % buttons.length
            else if (event.key === 'Home') next = 0
            else if (event.key === 'End') next = buttons.length - 1
            if (next < 0) return
            event.preventDefault()
            buttons[next]?.focus()
            buttons[next]?.click()
          }}
        >
          <button
            type="button"
            data-active={filter === 'plugin'}
            aria-pressed={filter === 'plugin'}
            onClick={() => setFilter('plugin')}
          >
            <Package size={13} />
            {t('Plugins')}
            <span className="marketplace-tab__count">{pluginPackages.length}</span>
          </button>
          <button
            type="button"
            data-active={filter === 'skill'}
            aria-pressed={filter === 'skill'}
            onClick={() => setFilter('skill')}
          >
            <Sparkles size={13} />
            {t('Skills')}
            <span className="marketplace-tab__count">{skillPackages.length}</span>
          </button>
          <button
            type="button"
            data-active={filter === 'mcp'}
            aria-pressed={filter === 'mcp'}
            onClick={() => setFilter('mcp')}
          >
            <Server size={13} />
            {t('MCP')}
            <span className="marketplace-tab__count">{servers.length}</span>
          </button>
          <button
            type="button"
            data-active={filter === 'subagent'}
            aria-pressed={filter === 'subagent'}
            onClick={() => setFilter('subagent')}
          >
            <Bot size={13} />
            {t('Subagent')}
            <span className="marketplace-tab__count">{subagentTasks.length}</span>
          </button>
        </div>
      )}

      {loading ? (
        <div className="marketplace-manage__loading" role="status">
          <Loader2 size={16} className="spin" />
          {t('Loading…')}
        </div>
      ) : (
        <>
          {(filter === 'plugin' || filter === 'skill') && packagesError ? (
            <div className="marketplace-banner" role="alert">
              <AlertTriangle size={14} />
              <span>{shortOutput(t(packagesError), 240)}</span>
              <button
                type="button"
                className="btn btn--sm"
                disabled={loading || refreshing}
                aria-busy={refreshing || undefined}
                onClick={() => void load('refresh')}
              >
                {t('Retry')}
              </button>
            </div>
          ) : null}

          {filter === 'plugin' || filter === 'skill' ? (
          <section ref={packageSectionRef} className="marketplace-manage__section">
            <div className="marketplace-manage__section-head">
              <h3>{filter === 'skill' ? t('Installed skills') : t('Installed plugins')}</h3>
              <span className="settings-badge">{packageRows.length}</span>
            </div>
            {packageRows.length === 0 ? (
              <div className="settings-empty">
                <span>
                  {filter === 'skill' ? t('No skills are installed.') : t('No plugins are installed.')}
                </span>
                <button type="button" className="btn btn--sm" onClick={onBack}>
                  {t('Browse the marketplace')}
                </button>
              </div>
            ) : (
              <div ref={listRef} className="settings-card-list">
                {packageRows.map((item) => {
                  const key = `package:${item.id}`
                  const rowBusy = busy?.key === key
                  const updating = rowBusy && busy?.action === 'update'
                  const removing = rowBusy && busy?.action === 'remove'
                  return (
                    <div
                      className="settings-card marketplace-manage__row"
                      data-busy={rowBusy || undefined}
                      key={item.id}
                    >
                      <button
                        type="button"
                        className="settings-card__main resource-row__open"
                        onClick={() => setDetail({ kind: 'package', item })}
                        aria-label={`${t('View details')}: ${item.name}`}
                        title={t('View details')}
                      >
                        <span className="resource-row__text">
                          <span className="settings-card__title-row">
                            {item.kind === 'skill' ? <Sparkles size={13} /> : <Package size={13} />}
                            <span className="settings-card__title">{item.name}</span>
                            <span className="settings-tag">{managedKindLabel(item.kind, t)}</span>
                            <span className="settings-tag">
                              {managedScopeLabel(item.scope, t)}
                            </span>
                          </span>
                          <span
                            className="resource-row__summary"
                            title={item.description || undefined}
                          >
                            {managedPackageSummary(item, t)}
                          </span>
                          {managedPackageMeta(item, t) ? (
                            <span className="resource-row__meta">
                              {managedPackageMeta(item, t)}
                            </span>
                          ) : null}
                          {rowErrors[key] ? (
                            <span className="marketplace-manage__row-error">{t(rowErrors[key])}</span>
                          ) : null}
                        </span>
                        <ChevronRight size={14} className="resource-row__chevron" aria-hidden="true" />
                      </button>
                      <div className="settings-card__actions">
                        {/* A local resource is switched exactly like a package;
                            only what the switch writes differs. */}
                        <Switch
                          checked={item.enabled}
                          onChange={(value) => void changeResource(item, value)}
                          label={`${item.name}: ${updating ? t('Updating…') : item.enabled ? t('enabled') : t('disabled')}`}
                          disabled={busyKey !== null}
                          busy={updating}
                        />
                        {item.local ? (
                          <button
                            type="button"
                            className="icon-btn marketplace-manage__open"
                            title={t('Open the folder')}
                            aria-label={`${t('Open the folder')}: ${item.name}`}
                            onClick={() => openLocalResource(item)}
                          >
                            <FolderOpen size={13} aria-hidden="true" />
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="icon-btn marketplace-manage__delete"
                            title={`${t(removing ? 'Removing…' : 'Remove')}: ${item.name}`}
                            aria-label={`${t(removing ? 'Removing…' : 'Remove')}: ${item.name}`}
                            aria-busy={removing || undefined}
                            disabled={busyKey !== null}
                            onClick={() => setRemoveTarget({ kind: 'package', item })}
                          >
                            {removing ? <Loader2 size={13} className="spin" aria-hidden="true" /> : <Trash2 size={13} aria-hidden="true" />}
                          </button>
                        )}
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </section>
          ) : null}

          {filter === 'mcp' && mcpError ? (
            <div className="marketplace-banner" role="alert">
              <AlertTriangle size={14} />
              <span>{shortOutput(t(mcpError), 240)}</span>
              <button
                type="button"
                className="btn btn--sm"
                disabled={loading || refreshing}
                aria-busy={refreshing || undefined}
                onClick={() => void load('refresh')}
              >
                {t('Retry')}
              </button>
            </div>
          ) : null}
          {filter === 'mcp' && mcpConfig?.errors.length ? (
            <div className="marketplace-banner" role="alert">
              <AlertTriangle size={14} />
              <span>{mcpConfig.errors.map((message) => shortOutput(t(message), 240)).join(' · ')}</span>
            </div>
          ) : null}
          {filter === 'mcp' && statusError ? (
            <div className="marketplace-banner" role="alert">
              <AlertTriangle size={14} />
              <span>{shortOutput(t(statusError), 260)}</span>
              <button
                type="button"
                className="btn btn--sm"
                onClick={() => void checkStatus()}
                disabled={statusBusy}
              >
                {t(statusBusy ? 'Checking…' : 'Retry')}
              </button>
            </div>
          ) : null}
          {filter === 'mcp' && statusReport?.errors.length ? (
            <div className="marketplace-banner" role="alert">
              <AlertTriangle size={14} />
              <span>
                {statusReport.errors.map((message) => shortOutput(t(message), 240)).join(' · ')}
              </span>
            </div>
          ) : null}
          {filter === 'mcp' && statusReport?.note ? (
            <div className="marketplace-banner" role="status">
              <AlertTriangle size={14} />
              <span>{shortOutput(t(statusReport.note), 260)}</span>
            </div>
          ) : null}

          {filter === 'mcp' ? (
          <section className="marketplace-manage__section">
            <div className="marketplace-manage__section-head">
              <h3>{t('MCP servers')}</h3>
              <span className="settings-badge">{servers.length}</span>
              {checkedClock ? (
                <span className="marketplace-manage__checked">
                  {t('Checked {time}').replace('{time}', () => checkedClock)}
                </span>
              ) : null}
              <button
                type="button"
                className="btn btn--sm marketplace-manage__check"
                onClick={() => void checkStatus()}
                disabled={statusBusy || servers.length === 0}
                aria-busy={statusBusy || undefined}
              >
                {statusBusy ? (
                  <Loader2 size={13} className="spin" aria-hidden="true" />
                ) : (
                  <RefreshCw size={13} aria-hidden="true" />
                )}
                {t(statusBusy ? 'Checking…' : 'Check status')}
              </button>
            </div>
            {servers.length === 0 ? (
              <div className="settings-empty">{t('No MCP servers are configured.')}</div>
            ) : (
              <div ref={listRef} className="settings-card-list">
                {servers.map((server) => {
                  const key = `mcp:${server.name}`
                  const rowBusy = busy?.key === key
                  const updating = rowBusy && busy?.action === 'update'
                  const removing = rowBusy && busy?.action === 'remove'
                  const checked = mcpStatusForServer(statusReport, server)
                  // A disabled entry was not connected by the check, whatever
                  // the last reading said before it was switched off. A server
                  // the answered check did not name (Pi skipped its entry, or
                  // the project config was ignored) says so instead of
                  // borrowing another server's word.
                  const state = checked
                    ? server.enabled
                      ? checked.state
                      : 'disabled'
                    : statusReport
                      ? server.enabled
                        ? 'unknown'
                        : 'disabled'
                      : undefined
                  const liveMeta =
                    state === 'connected' && checked
                      ? [
                          mcpToolCountLabel(checked.toolCount, t),
                          ...(checked.resources ? [t('Offers resources')] : [])
                        ].join(' · ')
                      : null
                  return (
                    <div
                      className="settings-card marketplace-manage__row"
                      data-busy={rowBusy || undefined}
                      key={server.name}
                    >
                      <button
                        type="button"
                        className="settings-card__main resource-row__open"
                        onClick={() => setDetail({ kind: 'mcp', server, status: checked })}
                        aria-label={`${t('View details')}: ${server.name}${
                          state ? ` — ${mcpStateLabel(state, t)}` : ''
                        }`}
                        title={t('View details')}
                      >
                        <span className="resource-row__text">
                          <span className="settings-card__title-row">
                            <Server size={13} />
                            <span className="settings-card__title">{server.name}</span>
                            {state ? (
                              <span className="mcp-status" data-status={mcpSignalOf(state)}>
                                <StatusSignal />
                                <span className="mcp-status__word">{mcpStateLabel(state, t)}</span>
                              </span>
                            ) : null}
                            <span className="settings-tag">
                              {server.transport === 'unknown' ? t('unknown') : server.transport}
                            </span>
                            <span className="settings-tag">
                              {managedScopeLabel(server.scope, t)}
                            </span>
                          </span>
                          <span
                            className="resource-row__summary"
                            title={mcpServerSummary(server, t)}
                          >
                            {mcpServerSummary(server, t)}
                          </span>
                          <span className="resource-row__meta">
                            {liveMeta ?? mcpCapabilitySummary(server, t)}
                          </span>
                          {state && state !== 'connected' && state !== 'disabled' && checked?.error ? (
                            <span className="marketplace-manage__row-error" title={t(checked.error)}>
                              {shortOutput(t(checked.error), 220)}
                            </span>
                          ) : null}
                          {rowErrors[key] ? (
                            <span className="marketplace-manage__row-error">{t(rowErrors[key])}</span>
                          ) : null}
                        </span>
                        <ChevronRight size={14} className="resource-row__chevron" aria-hidden="true" />
                      </button>
                      <div className="settings-card__actions">
                        <Switch
                          checked={server.enabled}
                          onChange={(value) => void changeMcp(server, value)}
                          label={`${server.name}: ${updating ? t('Updating…') : server.enabled ? t('enabled') : t('disabled')}`}
                          disabled={busyKey !== null}
                          busy={updating}
                        />
                        <button
                          type="button"
                          className="icon-btn marketplace-manage__delete"
                          title={`${t(removing ? 'Removing…' : 'Remove')}: ${server.name}`}
                          aria-label={`${t(removing ? 'Removing…' : 'Remove')}: ${server.name}`}
                          aria-busy={removing || undefined}
                          disabled={busyKey !== null}
                          onClick={() => setRemoveTarget({ kind: 'mcp', name: server.name })}
                        >
                          {removing ? <Loader2 size={13} className="spin" aria-hidden="true" /> : <Trash2 size={13} aria-hidden="true" />}
                        </button>
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </section>
          ) : null}

          {filter === 'subagent' ? (
          <section className="marketplace-manage__section">
            <div className="marketplace-manage__section-head">
              <h3>{t('Subagent')}</h3>
              <span className="settings-badge">{subagentTasks.length}</span>
            </div>
            <div className="settings-card-list">
              <div className="settings-card marketplace-manage__row">
                <div className="settings-card__main">
                  <div className="settings-card__title-row">
                    <Bot size={13} />
                    <span className="settings-card__title">{t('Subagent tool')}</span>
                    <span className="settings-tag" data-tone="accent">{t('built-in')}</span>
                  </div>
                  <span className="marketplace-manage__source">
                    {t('Built-in delegation tool available in every conversation.')}
                  </span>
                </div>
              </div>
              <div className="settings-card marketplace-manage__row">
                <div className="settings-card__main">
                  <div className="settings-card__title-row">
                    <Package size={13} />
                    <span className="settings-card__title">{t('Default subagent model')}</span>
                  </div>
                  <span className="marketplace-manage__source">
                    {settings.subagentModel
                      ? settings.subagentProvider &&
                        !settings.subagentModel.includes('/') &&
                        !settings.subagentModel.startsWith(`${settings.subagentProvider}/`)
                        ? `${settings.subagentProvider}/${settings.subagentModel}`
                        : settings.subagentModel
                      : t('Follow the conversation')}
                  </span>
                </div>
              </div>
              <div className="settings-card marketplace-manage__row">
                <div className="settings-card__main">
                  <div className="settings-card__title-row">
                    <Bot size={13} />
                    <span className="settings-card__title">{t('Subagent reasoning effort')}</span>
                  </div>
                  <span className="marketplace-manage__source">
                    {settings.subagentThinking
                      ? t(THINKING_LEVEL_LABEL[settings.subagentThinking] ?? settings.subagentThinking)
                      : t('Follow the conversation')}
                  </span>
                </div>
              </div>
              {subagentTasks.length > 0 ? (
                subagentTasks.map((task) => (
                  <div className="settings-card marketplace-manage__row" key={task.id}>
                    <div className="settings-card__main">
                      <div className="settings-card__title-row">
                        <Bot size={13} />
                        <span className="settings-card__title">{task.task}</span>
                        <span className="settings-tag">{t(SUBAGENT_STATUS_LABEL[task.status] ?? task.status)}</span>
                      </div>
                      {task.cwd ? (
                        <span className="marketplace-manage__source" title={task.cwd}>{task.cwd}</span>
                      ) : null}
                    </div>
                  </div>
                ))
              ) : (
                <div className="settings-empty">{t('No subagent activity yet')}</div>
              )}
            </div>
          </section>
          ) : null}
        </>
      )}

      {removeTarget ? (
        <ConfirmDialog
          title={t('Remove {name}?').replace(
            '{name}',
            () => (removeTarget.kind === 'package' ? removeTarget.item.name : removeTarget.name)
          )}
          body={t('This removes it from the Pi configuration. This cannot be undone.')}
          confirmLabel={busy?.action === 'remove' ? 'Removing…' : 'Remove'}
          confirmBusy={busy?.action === 'remove'}
          tone="danger"
          onConfirm={() => void confirmRemove()}
          onCancel={() => {
            if (busy?.action !== 'remove') setRemoveTarget(null)
          }}
        />
      ) : null}

      {createOpen ? (
        <CreateResourceDialog
          initialMode="custom"
          initialKind={createKind}
          onClose={() => setCreateOpen(false)}
          onCreated={finishCreate}
        />
      ) : null}

      {detail ? (
        <ResourceDetails target={detail} onClose={() => setDetail(null)} />
      ) : null}
    </div>
  )
}
