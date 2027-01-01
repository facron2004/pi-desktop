import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { PiCliUpgradeProgress } from '@shared/types'
import {
  Archive,
  ArrowLeft,
  ArrowRightLeft,
  Bot,
  Brain,
  Cpu,
  Gauge,
  HardDrive,
  Info,
  Keyboard,
  MessageSquare,
  Package,
  Palette,
  Search,
  Server,
  SlidersHorizontal,
  Smartphone,
  Sparkles,
  UserRound,
  Webhook,
  X
} from 'lucide-react'
import { useT } from '../lib/i18n'
import { prefersReducedMotion } from '../lib/motion'
import { errorText } from '../lib/ipc-error'
import { useAppStore } from '../store/useAppStore'
import { searchSettings, type SettingsSearchResult } from '../lib/settings-search'
import type { SettingsPage } from '../lib/settings-pages'
import { SETTINGS_PAGE_LABELS } from '../lib/settings-pages'
import { lazyDoor } from '../lib/lazy-door'
import { FeatureLoading } from './FeatureLoading'
import {
  checkForAppUpdates,
  noteAppUpdateCheck,
  notePiCliUpdate
} from '../lib/app-update'
import '../styles/appearance.css'

// Each page is its own chunk, and each one opens through the door: React.lazy
// made the first visit to every page wait ~320 ms for its suspense round-trip
// (measured with output/audit/check-settings-page.mjs), which read as a blank
// settings pane.
const AboutSettings = lazyDoor(
  () => import('./settings/AboutSettings').then((m) => ({ default: m.AboutSettings })),
  <FeatureLoading />
)
const AgentSettings = lazyDoor(
  () => import('./settings/AgentSettings').then((m) => ({ default: m.AgentSettings })),
  <FeatureLoading />
)
const AppearanceSettings = lazyDoor(
  () => import('./settings/AppearanceSettings').then((m) => ({ default: m.AppearanceSettings })),
  <FeatureLoading />
)
const GeneralSettings = lazyDoor(
  () => import('./settings/GeneralSettings').then((m) => ({ default: m.GeneralSettings })),
  <FeatureLoading />
)
const PersonalizationSettings = lazyDoor(
  () => import('./settings/PersonalizationSettings').then((m) => ({ default: m.PersonalizationSettings })),
  <FeatureLoading />
)
const ShortcutsSettings = lazyDoor(
  () => import('./settings/ShortcutsSettings').then((m) => ({ default: m.ShortcutsSettings })),
  <FeatureLoading />
)
const UsageSettings = lazyDoor(
  () => import('./settings/UsageSettings').then((m) => ({ default: m.UsageSettings })),
  <FeatureLoading />
)
const PluginsSettings = lazyDoor(
  () => import('./settings/PluginsSettings').then((m) => ({ default: m.PluginsSettings })),
  <FeatureLoading />
)
const SkillsSettings = lazyDoor(
  () => import('./settings/SkillsSettings').then((m) => ({ default: m.SkillsSettings })),
  <FeatureLoading />
)
const McpSettings = lazyDoor(
  () => import('./settings/McpSettings').then((m) => ({ default: m.McpSettings })),
  <FeatureLoading />
)
const HooksSettings = lazyDoor(
  () => import('./settings/HooksSettings').then((m) => ({ default: m.HooksSettings })),
  <FeatureLoading />
)
const MemorySettings = lazyDoor(
  () => import('./MemorySettings').then((m) => ({ default: m.MemorySettings })),
  <FeatureLoading />
)
const ArchivedSessionsSettings = lazyDoor(
  () => import('./ArchivedSessionsSettings').then((m) => ({ default: m.ArchivedSessionsSettings })),
  <FeatureLoading />
)
const ModelsSettings = lazyDoor(
  () => import('./models/ModelsSettings').then((m) => ({ default: m.ModelsSettings })),
  <FeatureLoading />
)
const RemoteAccessSettings = lazyDoor(
  () => import('./RemoteAccessSettings').then((m) => ({ default: m.RemoteAccessSettings })),
  <FeatureLoading />
)
const ImChannelSettings = lazyDoor(
  () => import('./ImChannelSettings').then((m) => ({ default: m.ImChannelSettings })),
  <FeatureLoading />
)
const StorageSettings = lazyDoor(
  () => import('./settings/StorageSettings').then((m) => ({ default: m.StorageSettings })),
  <FeatureLoading />
)
const DataMigrationSettings = lazyDoor(
  () => import('./settings/DataMigrationSettings').then((m) => ({ default: m.DataMigrationSettings })),
  <FeatureLoading />
)

export type { SettingsPage } from '../lib/settings-pages'

const PAGES = [
  { id: 'general', label: SETTINGS_PAGE_LABELS.general, Icon: SlidersHorizontal },
  { id: 'agent', label: SETTINGS_PAGE_LABELS.agent, Icon: Bot },
  { id: 'models', label: SETTINGS_PAGE_LABELS.models, Icon: Cpu },
  { id: 'appearance', label: SETTINGS_PAGE_LABELS.appearance, Icon: Palette },
  { id: 'usage', label: SETTINGS_PAGE_LABELS.usage, Icon: Gauge },
  { id: 'plugins', label: SETTINGS_PAGE_LABELS.plugins, Icon: Package },
  { id: 'skills', label: SETTINGS_PAGE_LABELS.skills, Icon: Sparkles },
  { id: 'mcp', label: SETTINGS_PAGE_LABELS.mcp, Icon: Server },
  { id: 'hooks', label: SETTINGS_PAGE_LABELS.hooks, Icon: Webhook },
  { id: 'shortcuts', label: SETTINGS_PAGE_LABELS.shortcuts, Icon: Keyboard },
  { id: 'personalization', label: SETTINGS_PAGE_LABELS.personalization, Icon: UserRound },
  { id: 'remote', label: SETTINGS_PAGE_LABELS.remote, Icon: Smartphone },
  { id: 'im-channels', label: SETTINGS_PAGE_LABELS['im-channels'], Icon: MessageSquare },
  { id: 'storage', label: SETTINGS_PAGE_LABELS.storage, Icon: HardDrive },
  { id: 'migration', label: SETTINGS_PAGE_LABELS.migration, Icon: ArrowRightLeft },
  { id: 'memory', label: SETTINGS_PAGE_LABELS.memory, Icon: Brain },
  { id: 'archived', label: SETTINGS_PAGE_LABELS.archived, Icon: Archive },
  { id: 'about', label: SETTINGS_PAGE_LABELS.about, Icon: Info }
] as const

/**
 * The nav's groups: the sections are read as six groups, the way a
 * preferences window is scanned — a heading, then the rows under it.
 */
const NAV_GROUPS: { id: string; label: string; pages: SettingsPage[] }[] = [
  { id: 'preferences', label: 'Preferences', pages: ['general', 'appearance', 'shortcuts', 'personalization'] },
  { id: 'agent', label: 'Agent', pages: ['agent', 'models', 'usage'] },
  { id: 'extensions', label: 'Extensions', pages: ['plugins', 'skills', 'mcp', 'hooks'] },
  { id: 'connections', label: 'Connections', pages: ['remote', 'im-channels'] },
  { id: 'data', label: 'Data', pages: ['storage', 'migration', 'memory', 'archived'] },
  { id: 'other', label: 'Other', pages: ['about'] }
]

/** The exit beat, a frame past the stylesheet's `--dur-fast` (120ms). */
const SETTINGS_EXIT_MS = 140

/**
 * Settings as a page of the app, not a card over it.
 *
 * The dialog covered the conversation it was opened from, put a scrim over the
 * whole window and sat in the middle of it; settings are a place the reader
 * goes to, like the plugins or the scheduled tasks, so the page owns the main
 * column and the sidebar stays where it is. The sections, the search and every
 * page below it are unchanged.
 */
export function SettingsScreen({
  onClose,
  initialPage = 'general',
  closeSignal = 0
}: {
  onClose: () => void
  initialPage?: SettingsPage
  /** A shell request to leave (the `Ctrl+,` toggle); each new value asks once. */
  closeSignal?: number
}) {
  const settings = useAppStore((state) => state.settings)
  const updateSettings = useAppStore((state) => state.updateSettings)
  const refreshInfo = useAppStore((state) => state.refreshInfo)
  const showToast = useAppStore((state) => state.showToast)
  const t = useT()
  const pageRef = useRef<HTMLElement>(null)
  const [closing, setClosing] = useState(false)
  const closingRef = useRef(false)
  const closeTimerRef = useRef<number | null>(null)
  // The page replaces the conversation, so the keyboard moves with the view:
  // Escape and Ctrl+F work without a click into it first. A ring on the
  // container itself would read as a control, so the stylesheet removes it.
  useEffect(() => {
    pageRef.current?.focus()
  }, [])

  /**
   * Leave the way the page arrived: the two columns retire on the fast beat,
   * then the shell gets the window back. A second press cannot restart it, and
   * reduce motion skips the beat entirely rather than waiting on an animation
   * the reader asked not to see.
   */
  const requestClose = useCallback(() => {
    if (closingRef.current) return
    closingRef.current = true
    if (prefersReducedMotion()) {
      onClose()
      return
    }
    setClosing(true)
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null
      onClose()
    }, SETTINGS_EXIT_MS)
  }, [onClose])
  // A close requested while the page mounts (a chord during a lazy chunk load)
  // arrives as a newer signal; the first value only seeds the comparison.
  const lastCloseSignal = useRef(closeSignal)
  useEffect(() => {
    if (closeSignal === lastCloseSignal.current) return
    lastCloseSignal.current = closeSignal
    requestClose()
  }, [closeSignal, requestClose])
  useEffect(
    () => () => {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current)
        closeTimerRef.current = null
      }
    },
    []
  )

  // If a portaled Popover inside settings closes and drops focus onto <body>,
  // a second Escape still closes Settings instead of leaking or doing nothing.
  useEffect(() => {
    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      const target = event.target instanceof Node ? event.target : null
      if (target && pageRef.current?.contains(target)) return
      const active = document.activeElement
      if (active && active !== document.body) return
      if (document.querySelector('.popover-wrap[data-open="true"], .popover-wrap [aria-expanded="true"], [role="dialog"], select:open')) {
        return
      }
      event.preventDefault()
      requestClose()
    }
    window.addEventListener('keydown', onWindowKeyDown)
    return () => window.removeEventListener('keydown', onWindowKeyDown)
  }, [requestClose])

  const [page, setPage] = useState<SettingsPage>(initialPage)
  const [pageQuery, setPageQuery] = useState('')
  // The row a result named, so opening its page can point at it instead of
  // leaving the reader to scan for the label they just typed.
  const [hit, setHit] = useState<{ text: string; seq: number } | undefined>(undefined)
  const contentRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const navRef = useRef<HTMLElement>(null)
  // The search reads the curated index in lib/settings-search.ts, never the
  // lazy pages themselves: mounting all seventeen to read their labels would
  // start provider, update and memory requests the reader never asked for.
  const pageResults = useMemo(() => searchSettings(PAGES, pageQuery, t), [pageQuery, t])
  /** Open a result from a click, Enter in the field or a keyboard pick. */
  const openResult = useCallback((result: SettingsSearchResult) => {
    setPage(result.page)
    setPageQuery('')
    setHit((current) => result.match
      ? { text: result.match, seq: (current?.seq ?? 0) + 1 }
      : undefined)
  }, [])
  const [customInstructions, setCustomInstructions] = useState(settings.customInstructions ?? '')
  const customInstructionsRef = useRef(customInstructions)
  customInstructionsRef.current = customInstructions
  const savedInstructionsRef = useRef(settings.customInstructions ?? '')

  useEffect(() => {
    setPage(initialPage)
  }, [initialPage])

  useEffect(() => {
    const next = settings.customInstructions ?? ''
    const previous = savedInstructionsRef.current
    savedInstructionsRef.current = next
    // Do not overwrite a newer draft when an earlier save lands.
    setCustomInstructions((current) => (current === previous ? next : current))
  }, [settings.customInstructions])

  // Other settings save immediately; personalization is the one draft field.
  // Its page carries the Save button, and the flush on unmount stays as the
  // safety net: leaving the settings screen mid-edit cannot lose the last
  // characters. There is no timer any more — a Save control the reader can
  // press is the door, not an autosave they never see.
  const instructionsDirty = customInstructions.trim() !== (settings.customInstructions?.trim() ?? '')
  const [savingInstructions, setSavingInstructions] = useState(false)
  const saveInstructions = async () => {
    if (savingInstructions) return
    setSavingInstructions(true)
    try {
      await updateSettings({ customInstructions: customInstructions.trim() || undefined })
    } finally {
      setSavingInstructions(false)
    }
  }

  useEffect(
    () => () => {
      const value = customInstructionsRef.current.trim() || undefined
      const saved = savedInstructionsRef.current.trim() || undefined
      if (value !== saved) void updateSettings({ customInstructions: value })
    },
    [updateSettings]
  )

  // A chosen result opens its page and then finds the row it named. The page is
  // lazy, so the row may not exist on the first frame: poll for a moment, flash
  // the deepest matching label, and clear the mark after the animation.
  useEffect(() => {
    if (!hit) return
    let cancelled = false
    let attempts = 0
    let retryTimer: number | undefined
    let highlightTimer: number | undefined
    const clear = () => {
      contentRef.current?.querySelectorAll('.settings-hit').forEach((node) => {
        node.classList.remove('settings-hit')
      })
    }
    const find = () => {
      retryTimer = undefined
      if (cancelled) return
      const container = contentRef.current
      if (!container) return
      const node = findSettingLabel(container, hit.text)
      if (!node) {
        if (attempts < 20) {
          attempts += 1
          retryTimer = window.setTimeout(find, 80)
        }
        return
      }
      clear()
      node.classList.add('settings-hit')
      // The page just changed under the pointer; an animated scroll would make
      // the reader wait to see where the label landed.
      node.scrollIntoView({ block: 'center' })
      highlightTimer = window.setTimeout(() => node.classList.remove('settings-hit'), 1800)
    }
    const frame = requestAnimationFrame(find)
    return () => {
      cancelled = true
      cancelAnimationFrame(frame)
      if (retryTimer !== undefined) window.clearTimeout(retryTimer)
      if (highlightTimer !== undefined) window.clearTimeout(highlightTimer)
      clear()
    }
  }, [hit])

  // The full update reading lives in the shared module, not in a component:
  // closing Settings, reopening it, or toggling a switch in between must not
  // throw away the version the reader just checked for. This page only starts
  // checks — the answer is read by the sidebar button and the notice.
  const [checkingUpdates, setCheckingUpdates] = useState(false)
  const [upgradingCli, setUpgradingCli] = useState(false)
  const [piCliProgress, setPiCliProgress] = useState<PiCliUpgradeProgress | null>(null)

  useEffect(
    () =>
      window.pi.app.onPiCliUpgradeProgress((progress) => {
        setPiCliProgress(progress)
      }),
    []
  )

  const handleCheck = async (silent = false) => {
    setCheckingUpdates(true)
    try {
      const result = await (silent ? window.pi.app.checkUpdate() : checkForAppUpdates())
      // A failed check keeps the last good reading in the shared module, so the
      // page must read that rather than the failure: a machine that is offline
      // right now has not stopped having the version it found yesterday.
      noteAppUpdateCheck(result)
    } catch {
      // The shared result card owns errors from a manual check.
    } finally {
      setCheckingUpdates(false)
    }
  }

  const handleUpgradeCli = async () => {
    setUpgradingCli(true)
    setPiCliProgress({ stage: 'preparing', percent: 0 })
    try {
      const res = await window.pi.app.upgradePiCli()
      if (res.success) {
        // The registry check below can fail on a slow network; the version that
        // just started is a fact either way, and the badge must not keep
        // offering the update that was installed.
        if (res.version) notePiCliUpdate({ current: res.version, hasUpdate: false })
        showToast(t('Upgrade completed'))
        await refreshInfo()
        const result = await window.pi.app.checkUpdate()
        noteAppUpdateCheck(result)
      } else {
        showToast(res.error ? `${t('Upgrade failed')}: ${t(res.error)}` : t('Upgrade failed'), 'error')
      }
    } catch (err: unknown) {
      const msg = errorText(err)
      showToast(`${t('Upgrade failed')}: ${t(msg)}`, 'error')
    } finally {
      setUpgradingCli(false)
      setPiCliProgress(null)
    }
  }

  const currentPage = PAGES.find((entry) => entry.id === page) ?? PAGES[0]
  // The nav reads as groups until the reader types: a search is a flat list of
  // hits, and a heading over one hit would only push it down.
  const navSections = NAV_GROUPS.map((group) => ({
    id: group.id,
    label: group.label,
    results: pageResults.filter((result) => group.pages.includes(result.page))
  })).filter((section) => section.results.length > 0)

  const renderPageRow = (result: (typeof pageResults)[number]) => {
    const target = PAGES.find((entry) => entry.id === result.page)
    if (!target) return null
    const Icon = target.Icon
    return (
      <button
        key={result.page}
        type="button"
        data-settings-page={result.page}
        data-active={page === result.page}
        aria-current={page === result.page ? 'page' : undefined}
        onClick={() => openResult(result)}
      >
        <Icon size={15} />
        <span className="settings-nav__text">
          <span>{result.label}</span>
          {result.match ? <span className="settings-nav__match">{result.match}</span> : null}
        </span>
      </button>
    )
  }

  return (
    <section
      ref={pageRef}
      className="settings-screen"
      data-closing={closing || undefined}
      aria-labelledby="settings-title"
      tabIndex={-1}
      onKeyDown={(event) => {
        // The conversation's Ctrl+F searches the transcript and belongs to the
        // conversation; while settings owns the column the same chord reaches
        // the settings search (Ctrl+Shift+F stays free).
        if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f') {
          event.preventDefault()
          searchRef.current?.focus()
          searchRef.current?.select()
          return
        }
        if (
          event.key === '/' &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.altKey &&
          !event.shiftKey &&
          !event.defaultPrevented &&
          !(event.nativeEvent.isComposing || event.keyCode === 229)
        ) {
          const target = event.target as HTMLElement | null
          const root = pageRef.current
          if (
            (!target ||
              !target.closest(
                'input, textarea, select, [contenteditable="true"], [contenteditable=""], [role="dialog"]'
              )) &&
            !root?.querySelector(
              '.popover-wrap[data-open="true"], .popover-wrap [aria-expanded="true"], [role="dialog"]'
            )
          ) {
            event.preventDefault()
            searchRef.current?.focus()
            searchRef.current?.select()
            return
          }
        }
        // The page answers Escape the way the dialog did. A field that consumed
        // it first (the search clears before it) has prevented the default.
        if (event.key === 'Escape' && !event.defaultPrevented) {
          const root = pageRef.current
          // An open popover (`Popover.tsx` marks `.popover-wrap[data-open="true"]`)
          // or nested modal dialog handles Escape first via its own listener.
          if (root?.querySelector('.popover-wrap[data-open="true"], .popover-wrap [aria-expanded="true"], [role="dialog"]')) {
            return
          }
          // Let Chromium close an open native `<select>` without triggering the
          // page close or letting `Composer`'s window stop-on-Escape listener fire.
          if (root?.querySelector('select:open')) {
            event.stopPropagation()
            return
          }
          event.preventDefault()
          requestClose()
        }
      }}
    >
      <div className="settings-pane">
        {/* The pane's top strip is the window's drag region now that the title
            bar is not drawn; the back control opts out. */}
        <div className="settings-pane__top">
          <button
            type="button"
            className="settings-back"
            onClick={requestClose}
            aria-label={t('Back to app')}
            title={t('Back to app')}
          >
            <ArrowLeft size={15} aria-hidden="true" />
            <span>{t('Back to app')}</span>
          </button>
        </div>
        <nav
          ref={navRef}
          className="settings-nav"
          aria-label={t('Settings sections')}
            onKeyDown={(event) => {
              // The field and the page list are one keyboard column: the
              // arrows walk it, and the first or last row hands focus back to
              // the field. Enter on a row is the button's own activation.
              if (event.altKey || event.ctrlKey || event.metaKey) return
              if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
              const buttons = [...(navRef.current?.querySelectorAll<HTMLButtonElement>('[data-settings-page]') ?? [])]
              if (!buttons.length) return
              event.preventDefault()
              const active = document.activeElement
              if (active === searchRef.current) {
                (event.key === 'ArrowDown' ? buttons[0] : buttons[buttons.length - 1]).focus()
                return
              }
              const index = buttons.indexOf(active as HTMLButtonElement)
              if (index < 0) return
              if (event.key === 'ArrowDown') {
                if (index === buttons.length - 1) searchRef.current?.focus()
                else buttons[index + 1].focus()
              } else if (index === 0) {
                searchRef.current?.focus()
              } else {
                buttons[index - 1].focus()
              }
            }}
          >
            <label className="settings-nav__search">
              <Search size={13} aria-hidden="true" />
              <input
                ref={searchRef}
                type="search"
                value={pageQuery}
                data-escape-clears=""
                onChange={(event) => setPageQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return
                  if (event.key === 'Escape') {
                    if (!pageQuery) return
                    // The first Escape clears the field; the dialog's own
                    // Escape only gets the next one.
                    event.preventDefault()
                    event.stopPropagation()
                    setPageQuery('')
                    return
                  }
                  // Enter takes the top result, so a typed search is one
                  // keystroke away from the row it found.
                  if (event.key === 'Enter' && !event.shiftKey && pageQuery.trim() && pageResults[0]) {
                    event.preventDefault()
                    openResult(pageResults[0])
                  }
                }}
                placeholder={t('Search settings…')}
                aria-label={t('Search settings')}
                spellCheck={false}
              />
              {pageQuery ? (
                <button
                  type="button"
                  onClick={() => {
                    setPageQuery('')
                    searchRef.current?.focus()
                  }}
                  aria-label={t('Clear the search')}
                  title={t('Clear the search')}
                >
                  <X size={12} />
                </button>
              ) : null}
            </label>
            {pageQuery.trim()
              ? pageResults.map((result) => renderPageRow(result))
              : navSections.map((section) => (
                  <div className="settings-nav__group" key={section.id}>
                    <div className="settings-nav__group-label">{t(section.label)}</div>
                    {section.results.map((result) => renderPageRow(result))}
                  </div>
                ))}
            {pageResults.length === 0 ? (
              <div className="settings-nav__empty" role="status">{t('No settings found')}</div>
            ) : null}
            {pageQuery.trim() && pageResults.length > 0 ? (
              <span className="sr-only" role="status" aria-live="polite">
                {t('{count} settings found').replace('{count}', String(pageResults.length))}
              </span>
            ) : null}
          </nav>
        </div>

      <div className="settings-main">
        <header className="settings-main__head">
          <h1 id="settings-title" className="settings-main__title">{t(currentPage.label)}</h1>
        </header>
        <div className="settings-content" ref={contentRef}>
            <Suspense fallback={<FeatureLoading />}>
              {page === 'general' ? <GeneralSettings /> : null}
              {page === 'agent' ? <AgentSettings /> : null}
              {page === 'models' ? <ModelsSettings /> : null}
              {page === 'appearance' ? <AppearanceSettings revealHit={hit} /> : null}
              {page === 'usage' ? <UsageSettings /> : null}
              {page === 'plugins' ? <PluginsSettings /> : null}
              {page === 'skills' ? <SkillsSettings /> : null}
              {page === 'mcp' ? <McpSettings /> : null}
              {page === 'hooks' ? <HooksSettings /> : null}
              {page === 'shortcuts' ? <ShortcutsSettings /> : null}
              {page === 'personalization' ? (
                <PersonalizationSettings
                  value={customInstructions}
                  dirty={instructionsDirty}
                  saving={savingInstructions}
                  onChange={setCustomInstructions}
                  onSave={() => void saveInstructions()}
                />
              ) : null}
              {page === 'remote' ? <RemoteAccessSettings /> : null}
              {page === 'im-channels' ? <ImChannelSettings /> : null}
              {page === 'storage' ? <StorageSettings /> : null}
              {page === 'migration' ? <DataMigrationSettings /> : null}
              {page === 'memory' ? <MemorySettings /> : null}
              {page === 'archived' ? <ArchivedSessionsSettings /> : null}
              {page === 'about' ? (
                <AboutSettings
                  checking={checkingUpdates}
                  upgradingCli={upgradingCli}
                  piCliProgress={piCliProgress}
                  onCheck={handleCheck}
                  onUpgradeCli={handleUpgradeCli}
                />
              ) : null}
            </Suspense>
        </div>
      </div>
    </section>
  )
}

/**
 * The element a search result named, inside the page that just opened.
 *
 * Settings rows grew their own markup page by page, so there is no shared
 * anchor to point at. The label text is the one thing they have in common:
 * take the deepest element whose trimmed text is exactly that label, so a
 * wrapper row is not what flashes.
 */
function findSettingLabel(root: HTMLElement, label: string): HTMLElement | null {
  const needle = label.trim()
  if (!needle) return null
  const matches = [...root.querySelectorAll<HTMLElement>('*')].filter(
    (node) => node.textContent?.trim() === needle
  )
  const textMatch = matches.find((node) => !matches.some((other) => other !== node && node.contains(other)))
  if (textMatch) return textMatch
  return [...root.querySelectorAll<HTMLElement>('[aria-label]')].find(
    (node) => node.getAttribute('aria-label')?.trim() === needle
  ) ?? null
}
