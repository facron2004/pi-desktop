import { memo, useEffect, useRef, useState, type MutableRefObject } from 'react'
import { PanelLeft, PanelLeftClose, PanelLeftOpen } from 'lucide-react'
import type { AppEditCommand } from '@shared/types'
import { useAppStore } from '../store/useAppStore'
import { useT } from '../lib/i18n'
import { formatPlatformShortcut, keysFor, withChordHint, type ShortcutId } from '../lib/shortcuts'
import { Popover } from './Popover'
import { checkForAppUpdates } from '../lib/app-update'

type MenuItem =
  | { separator: true }
  | {
      label: string
      onSelect: () => void
      /** The chord the action answers to, already formatted for this platform. */
      shortcut?: string
      disabled?: boolean
      /** Destructive items read in the danger colour. */
      danger?: boolean
    }

interface MenuBarEntry {
  trigger: HTMLButtonElement | null
  open: boolean
  close: () => void
}

interface MenuGroupProps {
  label: string
  items: MenuItem[]
  width?: number
  /** Keep focus and selection on the underlying field when opening or clicking items. */
  preserveFocus?: boolean
  index: number
  entriesRef: MutableRefObject<MenuBarEntry[]>
}

/**
 * One top-level menu. Items are separated by the same hairline the other
 * popovers use; a chord sits on the right edge so the list reads like a
 * desktop menu rather than a list of buttons.
 */
function MenuGroup({
  label,
  items,
  width = 220,
  preserveFocus = false,
  index,
  entriesRef
}: MenuGroupProps) {
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const latestRef = useRef({ open: false, close: () => {} })

  useEffect(() => {
    entriesRef.current[index] = {
      trigger: triggerRef.current,
      open: latestRef.current.open,
      close: latestRef.current.close
    }
  })

  return (
    <Popover
      width={width}
      className="app-menu__popover"
      renderTrigger={({ open, toggle, close }) => {
        latestRef.current = { open, close }
        return (
          <button
            ref={triggerRef}
            className="app-menu__trigger no-drag"
            type="button"
            aria-haspopup="menu"
            aria-expanded={open}
            onMouseDown={preserveFocus ? (event) => event.preventDefault() : undefined}
            onClick={toggle}
          >
            {label}
          </button>
        )
      }}
    >
      {(close) => (
        <div role="menu" aria-label={label}>
          {items.map((item, index) =>
            'separator' in item ? (
              <div className="popover__divider" role="separator" key={`separator-${index}`} />
            ) : (
              <button
                className={`popover__item${item.danger ? ' popover__item--danger' : ''}`}
                type="button"
                role="menuitem"
                key={item.label}
                disabled={item.disabled}
                onMouseDown={preserveFocus ? (event) => event.preventDefault() : undefined}
                onClick={() => {
                  close()
                  item.onSelect()
                }}
              >
                <span className="popover__item-text">{item.label}</span>
                {item.shortcut ? <span className="app-menu__chord">{item.shortcut}</span> : null}
              </button>
            )
          )}
        </div>
      )}
    </Popover>
  )
}

export const AppMenuBar = memo(function AppMenuBar({
  sidebarOpen,
  taskRailOpen,
  toolsPanelOpen,
  settingsOpen = false,
  hasItems,
  canCompact,
  onToggleSidebar,
  onToggleTaskPanel,
  onToggleToolsPanel,
  onNewChat,
  onNewProject,
  onExportConversation,
  onExportMarkdown,
  onOpenChanges,
  onOpenFiles,
  onOpenReview,
  onOpenCommands,
  onOpenBrowser,
  onOpenImages,
  onOpenSwarm,
  onOpenScheduledTasks,
  onOpenMarketplace,
  onToggleSideChat,
  onToggleTerminal,
  onOpenSessionTree,
  onSearchConversation,
  onCompact,
  onOpenSettings,
  onOpenShortcuts,
  onOpenLauncher,
  onOpenAbout
}: {
  sidebarOpen: boolean
  taskRailOpen: boolean
  toolsPanelOpen: boolean
  settingsOpen?: boolean
  hasItems: boolean
  canCompact: boolean
  onToggleSidebar: () => void
  onToggleTaskPanel: () => void
  onToggleToolsPanel: () => void
  onNewChat: () => void
  onNewProject: () => void
  onExportConversation: () => void
  onExportMarkdown: () => void
  onOpenChanges: () => void
  onOpenFiles: () => void
  onOpenReview: () => void
  onOpenCommands: () => void
  onOpenBrowser: () => void
  onOpenImages: () => void
  onOpenSwarm: () => void
  onOpenScheduledTasks: () => void
  onOpenMarketplace: () => void
  onToggleSideChat: () => void
  onToggleTerminal: () => void
  onOpenSessionTree: () => void
  onSearchConversation: () => void
  onCompact: () => void
  onOpenSettings: () => void
  onOpenShortcuts: () => void
  onOpenLauncher: () => void
  onOpenAbout: () => void
}) {
  const t = useT()
  const shortcutBindings = useAppStore((state) => state.settings.shortcutBindings)
  const platform = useAppStore((state) => state.info?.platform)
  // After a click the pointer usually stays on the button; the arrow must not
  // pop back up until the pointer leaves and returns.
  const [toggleHoverMuted, setToggleHoverMuted] = useState(false)
  const lastEditTargetRef = useRef<HTMLElement | null>(null)
  const groupsRef = useRef<HTMLElement | null>(null)
  const menuEntriesRef = useRef<MenuBarEntry[]>([])

  useEffect(() => {
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target
      if (!(target instanceof HTMLElement)) return
      if (target.closest('.app-menu, .app-menu__popover')) return
      lastEditTargetRef.current = target
    }
    document.addEventListener('focusin', onFocusIn, true)
    return () => document.removeEventListener('focusin', onFocusIn, true)
  }, [])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return
      if (event.altKey || event.ctrlKey || event.metaKey) return
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'ArrowDown') {
        return
      }
      const active = document.activeElement
      if (!(active instanceof HTMLElement)) return
      const inBar = Boolean(groupsRef.current?.contains(active))
      const inPopover = Boolean(active.closest('.app-menu__popover'))
      if (!inBar && !inPopover) return

      const entries = menuEntriesRef.current
      if (!entries.length) return
      const openIndex = entries.findIndex((entry) => entry?.open)

      if (event.key === 'ArrowDown') {
        if (openIndex >= 0 || !inBar) return
        if (!active.classList.contains('app-menu__trigger')) return
        event.preventDefault()
        active.click()
        return
      }

      const delta = event.key === 'ArrowRight' ? 1 : -1
      const currentIndex =
        openIndex >= 0
          ? openIndex
          : entries.findIndex((entry) => entry?.trigger === active)
      if (currentIndex < 0) return

      const nextIndex = (currentIndex + delta + entries.length) % entries.length
      const nextTrigger = entries[nextIndex]?.trigger
      if (!nextTrigger) return

      event.preventDefault()
      if (openIndex >= 0) {
        entries[openIndex]?.close()
        nextTrigger.focus()
        nextTrigger.click()
        return
      }
      nextTrigger.focus()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [])

  /** A menu chord, using the reader's own bindings and platform glyphs. */
  const chord = (id: ShortcutId) =>
    formatPlatformShortcut(keysFor(id, shortcutBindings).join('+'), platform)
  /** A browser-native chord (undo, copy…), still with the platform's modifier. */
  const nativeChord = (value: string) => formatPlatformShortcut(value, platform)

  const editAction = (command: AppEditCommand) => () => {
    const target = lastEditTargetRef.current
    const selection = window.getSelection()
    // In Chromium/Electron, selecting text inside an <input> or <textarea>
    // places `window.getSelection()` on its parent node with `childNodes[offset] === target`.
    const selectionBelongsToTarget = Boolean(
      target &&
        target.isConnected &&
        selection &&
        ((selection.anchorNode && target.contains(selection.anchorNode)) ||
          selection.anchorNode?.childNodes[selection.anchorOffset] === target ||
          selection.focusNode?.childNodes[selection.focusOffset] === target)
    )
    const hasExternalSelection = Boolean(
      command === 'copy' &&
        selection &&
        !selection.isCollapsed &&
        !selectionBelongsToTarget
    )
    if (!hasExternalSelection && target && target.isConnected) {
      target.focus({ preventScroll: true })
    }
    const invoke = window.pi?.app?.editCommand
    if (invoke) {
      void invoke(command)
      return
    }
    document.execCommand(command)
  }

  const docsUrl = 'https://github.com/facron2004/pi-desktop#readme'
  const issuesUrl = 'https://github.com/facron2004/pi-desktop/issues'

  return (
    <header className="app-menu drag-region">
      <div className="app-menu__navigation no-drag">
        <button
          className="app-menu__button"
          type="button"
          disabled={settingsOpen}
          aria-label={sidebarOpen ? t('Hide sidebar') : t('Show sidebar')}
          title={withChordHint(sidebarOpen ? t('Hide sidebar') : t('Show sidebar'), 'toggle-sidebar', shortcutBindings, platform)}
          aria-expanded={sidebarOpen}
          data-active={sidebarOpen}
          data-hover-muted={toggleHoverMuted || undefined}
          onMouseLeave={() => setToggleHoverMuted(false)}
          onClick={(event) => {
            if (event.detail > 0) setToggleHoverMuted(true)
            onToggleSidebar()
          }}
        >
          <span className="app-menu__toggle-icon" aria-hidden="true">
            {/* The plain outline is always drawn. The arrow-carrying glyphs
                are stacked over it and only fade in under the pointer, so the
                corner stays quiet at rest. */}
            <PanelLeft className="app-menu__toggle-glyph" size={16} strokeWidth={1.7} />
            <PanelLeftOpen
              className="app-menu__toggle-glyph app-menu__toggle-glyph--closed"
              size={16}
              strokeWidth={1.7}
            />
            <PanelLeftClose
              className="app-menu__toggle-glyph app-menu__toggle-glyph--open"
              size={16}
              strokeWidth={1.7}
            />
          </span>
        </button>
      </div>

      <nav ref={groupsRef} className="app-menu__groups no-drag" aria-label={t('Application menus')}>
        <MenuGroup
          index={0}
          entriesRef={menuEntriesRef}
          label={t('File')}
          items={[
            { label: t('New chat'), onSelect: onNewChat, shortcut: chord('new-chat') },
            { label: `${t('New project')}…`, onSelect: onNewProject },
            { separator: true },
            {
              label: `${t('Export conversation')}…`,
              onSelect: onExportConversation,
              disabled: !hasItems || settingsOpen
            },
            {
              label: `${t('Export as Markdown')}…`,
              onSelect: onExportMarkdown,
              disabled: !hasItems || settingsOpen
            }
          ]}
        />
        <MenuGroup
          index={1}
          entriesRef={menuEntriesRef}
          label={t('Edit')}
          preserveFocus
          items={[
            { label: t('Undo'), onSelect: editAction('undo'), shortcut: nativeChord('Ctrl+Z') },
            {
              label: t('Redo'),
              onSelect: editAction('redo'),
              shortcut: nativeChord(platform === 'darwin' ? 'Ctrl+Shift+Z' : 'Ctrl+Y')
            },
            { separator: true },
            { label: t('Cut'), onSelect: editAction('cut'), shortcut: nativeChord('Ctrl+X') },
            { label: t('Copy'), onSelect: editAction('copy'), shortcut: nativeChord('Ctrl+C') },
            { label: t('Paste'), onSelect: editAction('paste'), shortcut: nativeChord('Ctrl+V') },
            { label: t('Delete'), onSelect: editAction('delete'), shortcut: 'Del' },
            { separator: true },
            { label: t('Select all'), onSelect: editAction('selectAll'), shortcut: nativeChord('Ctrl+A') },
            { separator: true },
            {
              label: `${t('Settings')}…`,
              onSelect: onOpenSettings,
              shortcut: chord('open-settings')
            }
          ]}
        />
        <MenuGroup
          index={2}
          entriesRef={menuEntriesRef}
          label={t('View')}
          width={240}
          items={[
            {
              label: sidebarOpen ? t('Hide sidebar') : t('Show sidebar'),
              onSelect: onToggleSidebar,
              shortcut: chord('toggle-sidebar'),
              disabled: settingsOpen
            },
            {
              label: toolsPanelOpen ? t('Hide tools panel') : t('Show tools panel'),
              onSelect: onToggleToolsPanel,
              shortcut: chord('toggle-tools-panel'),
              disabled: settingsOpen
            },
            {
              label: taskRailOpen ? t('Hide task status') : t('Show task status'),
              onSelect: () => onToggleTaskPanel(),
              shortcut: chord('toggle-task-rail'),
              disabled: settingsOpen
            },
            { separator: true },
            {
              label: t('Side chat'),
              onSelect: onToggleSideChat,
              shortcut: chord('toggle-side-chat'),
              disabled: settingsOpen
            },
            { label: t('Review changes'), onSelect: onOpenChanges, shortcut: chord('open-changes'), disabled: settingsOpen },
            { label: t('Review'), onSelect: onOpenReview, shortcut: chord('open-review'), disabled: settingsOpen },
            { label: t('Commands'), onSelect: onOpenCommands, shortcut: chord('open-commands'), disabled: settingsOpen },
            { label: t('Project files'), onSelect: onOpenFiles, shortcut: chord('open-files'), disabled: settingsOpen },
            { label: t('Browser'), onSelect: onOpenBrowser, shortcut: chord('open-browser'), disabled: settingsOpen },
            { label: t('Images'), onSelect: onOpenImages, shortcut: chord('open-images'), disabled: settingsOpen },
            { label: t('Swarm'), onSelect: onOpenSwarm, shortcut: chord('open-swarm'), disabled: settingsOpen },
            {
              label: t('Terminal'),
              onSelect: onToggleTerminal,
              shortcut: chord('toggle-terminal'),
              disabled: settingsOpen
            },
            { separator: true },
            {
              label: t('Scheduled tasks'),
              onSelect: onOpenScheduledTasks,
              shortcut: chord('open-scheduled'),
              disabled: settingsOpen
            },
            {
              label: t('Plugin and skill marketplace'),
              onSelect: onOpenMarketplace,
              shortcut: chord('open-marketplace'),
              disabled: settingsOpen
            },
            { separator: true },
            {
              label: t('Session tree'),
              onSelect: onOpenSessionTree,
              shortcut: chord('session-tree'),
              disabled: !hasItems || settingsOpen
            },
            {
              label: t('Search conversation'),
              onSelect: onSearchConversation,
              shortcut: chord('search-conversation'),
              disabled: !hasItems || settingsOpen
            },
            { label: t('Compact'), onSelect: onCompact, disabled: !canCompact || settingsOpen }
          ]}
        />
        <MenuGroup
          index={3}
          entriesRef={menuEntriesRef}
          label={t('Help')}
          items={[
            {
              label: t('Documentation'),
              onSelect: () => void window.pi.shell.openExternal(docsUrl)
            },
            {
              label: t('Keyboard shortcuts'),
              onSelect: onOpenShortcuts,
              shortcut: chord('shortcut-list')
            },
            {
              label: t('Command palette'),
              onSelect: onOpenLauncher,
              shortcut: chord('command-palette')
            },
            { separator: true },
            {
              // A new release appears on the round button beside Settings; a
              // check that found nothing says so in its own notice.
              label: `${t('Check for updates')}…`,
              onSelect: () => {
                void checkForAppUpdates().catch(() => {
                  // The notice owns the message; a rejection here is already
                  // reported by the check itself.
                })
              }
            },
            {
              label: t('Report an issue'),
              onSelect: () => void window.pi.shell.openExternal(issuesUrl)
            },
            { label: t('About Pi Desktop'), onSelect: onOpenAbout }
          ]}
        />
      </nav>
    </header>
  )
})
