import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft,
  ChevronsDownUp,
  ChevronsUpDown,
  Columns2,
  Copy,
  Ellipsis,
  FileDiff,
  FilePen,
  Folder,
  Files,
  GitCommit,
  GitCompare,
  MessageSquare,
  Rows3,
  Search,
  X
} from 'lucide-react'
import { collectChanges, countChangedFiles, fileChangeTools, type FileChange } from '../lib/changes'
import { formatChanges } from '../lib/diff-text'
import { basename, relativePath, resolveAgainst } from '../lib/path'
import { languageOf } from '../lib/files'
import { countLines, LOG_PAGE_LINES } from '../lib/log-output'
import { useAppStore } from '../store/useAppStore'
import { useGitLineCounts } from '../lib/use-git-line-counts'
import { diffStats } from '../lib/diff-fold'
import { CodeSnippet } from './CodeSnippet'
import { DiffView } from './DiffView'
import { FileIcon } from './FileIcon'
import { LogOutput } from './conversation/LogOutput'
import { FileTree } from './FileTree'
import { FileViewer } from './FileViewer'
import { CommitDialog } from './CommitDialog'
import { CommitDetailDialog } from './CommitDetailDialog'
import { ReviewView } from './ReviewView'
import { DiffScope } from './DiffScope'
import { Popover } from './Popover'
import { TextSearch } from './TextSearch'
import { useT } from '../lib/i18n'
import { errorText } from '../lib/ipc-error'
import { rowIndexAfterKey } from '../lib/row-nav'
import { useDialogFocus } from '../hooks/useDialogFocus'
import { readPageFile, rememberPageFile } from '../lib/panel-memory'

type Tab = 'changes' | 'files' | 'review'

const MIN_WIDTH = 300
const MAX_WIDTH = 920
const DEFAULT_WIDTH = 520
const EMPTY_CHANGES: FileChange[] = []
/** A reading younger than this answers the panel's own mount. */
const PROJECT_READ_FRESH_MS = 1_500

export function InspectorPanel({
  onClose,
  overlay,
  initialTab = 'changes',
  onTabChange,
  file,
  onOpenFile,
  onResize,
  onResizeEnd,
  embedded = false,
  fileTreeOpen = true,
  textSearchOpen: controlledTextSearchOpen,
  onTextSearchOpenChange
}: {
  onClose: () => void
  overlay: boolean
  initialTab?: Tab
  onTabChange?: (tab: Tab) => void
  /** The file to show, when the panel was asked for a specific one. */
  file: { path: string; line?: number } | null
  onOpenFile: (file: { path: string; line?: number } | null) => void
  onResize?: (width: number) => void
  onResizeEnd?: (width: number) => void
  /**
   * Draw inside the side panel: the panel owns the header and the width, so
   * the tabs, the close button and the resize edge are not drawn here.
   */
  embedded?: boolean
  /** Whether the Files page shows its tree aside. The panel header owns the toggle. */
  fileTreeOpen?: boolean
  /** Controlled full-text search toggle for the Files page. */
  textSearchOpen?: boolean
  onTextSearchOpenChange?: (open: boolean) => void
}) {
  const panelRef = useRef<HTMLElement>(null)
  useDialogFocus(panelRef, onClose, overlay)
  const [tab, setTab] = useState<Tab>(initialTab)
  const [changeScope, setChangeScope] = useState<'auto' | 'local' | 'conversation'>('auto')
  const changeTab = (next: Tab) => {
    setTab(next)
    onTabChange?.(next)
    onOpenFile(null)
  }
  const showingChanges = tab === 'changes' && file === null
  const fileTools = useAppStore((state) => fileChangeTools(state.items))
  const activeSessionFile = useAppStore((state) => state.activeSessionFile)
  const workspace = useAppStore((state) => state.workspace)
  const settings = useAppStore((state) => state.settings)
  const updateSettings = useAppStore((state) => state.updateSettings)
  const insertIntoComposer = useAppStore((state) => state.insertIntoComposer)
  const showToast = useAppStore((state) => state.showToast)
  const git = useAppStore((state) => state.git)
  const commitRequest = useAppStore((state) => state.commitRequest)
  const consumeCommitRequest = useAppStore((state) => state.consumeCommitRequest)
  const refreshGit = useAppStore((state) => state.refreshGit)
  // The Changes and Review lists show each file's ± line counts, which a
  // background status read skips (the panel's own refresh carries them).
  useGitLineCounts()
  const t = useT()
  const diffSplit = settings.diffSplit === true
  const changedFileCount = useMemo(() => countChangedFiles(fileTools), [fileTools])
  const changes = useMemo(
    () => (showingChanges ? collectChanges(fileTools) : EMPTY_CHANGES),
    [fileTools, showingChanges]
  )
  const showingGitFallback =
    tab === 'changes' && Boolean(git?.isRepo) &&
    (changeScope === 'local' || (changeScope === 'auto' && changes.length === 0))
  const effectiveChangesCount =
    changedFileCount > 0 ? changedFileCount : git?.isRepo ? git.files.length : 0
  const [commitOpen, setCommitOpen] = useState(false)
  const [commitHash, setCommitHash] = useState<string | null>(null)

  // The panel is the place the review happens, so it asks git for a fresh
  // working tree when it opens — unless the same tree was just read: at launch the
  // project's own read has already landed, and a second process for the same
  // answer is 300–600 ms of main-process work in the first seconds.
  useEffect(() => {
    const state = useAppStore.getState()
    if (state.git && Date.now() - state.gitReadAt < PROJECT_READ_FRESH_MS) return
    void refreshGit()
  }, [refreshGit])

  // The app's own `/commit` command and the launcher ask for this dialog
  // through the store instead of reaching into the component tree.
  useEffect(() => {
    if (!commitRequest) return
    setCommitOpen(true)
    consumeCommitRequest()
  }, [commitRequest, consumeCommitRequest])

  // The lines that were added and removed over all the files, for the head of
  // the panel. The same numbers are shown per file.
  const stats = useMemo(
    () =>
      changes.map((change) => {
        const total = change.diffs.reduce(
          (acc, block) => {
            const one = diffStats(block)
            return { added: acc.added + one.added, removed: acc.removed + one.removed }
          },
          { added: 0, removed: 0 }
        )
        return { path: change.path, ...total }
      }),
    [changes]
  )
  const totals = useMemo(
    () =>
      stats.reduce(
        (acc, one) => ({ added: acc.added + one.added, removed: acc.removed + one.removed }),
        { added: 0, removed: 0 }
      ),
    [stats]
  )

  // The files the agent touched, narrowed down by a search on the path.
  const [fileFilter, setFileFilter] = useState('')
  const [fileFilterOpen, setFileFilterOpen] = useState(false)
  const fileFilterRef = useRef<HTMLInputElement>(null)
  const changesListRef = useRef<HTMLDivElement>(null)
  // `undefined` means the reader decides, one run at a time.
  const [expandAll, setExpandAll] = useState<boolean | undefined>(undefined)
  const [savingDiff, setSavingDiff] = useState(false)
  // The changed file whose diff is in the main pane. The list on the right is
  // the tree MCode uses; selecting a row swaps the diff without collapsing the
  // list back into an accordion. The choice survives leaving the page for the
  // terminal or another tab: it is the reader's place, keyed by conversation.
  const selectionScope = `changes:${activeSessionFile ?? workspace?.path ?? ''}`
  const [selectedChangePath, setSelectedChangePath] = useState<string | null>(() =>
    readPageFile(`changes:${useAppStore.getState().activeSessionFile ?? useAppStore.getState().workspace?.path ?? ''}`)
  )
  const selectChangePath = useCallback(
    (next: string | null) => {
      setSelectedChangePath(next)
      rememberPageFile(`changes:${useAppStore.getState().activeSessionFile ?? useAppStore.getState().workspace?.path ?? ''}`, next)
    },
    []
  )
  useEffect(() => {
    setSelectedChangePath(readPageFile(selectionScope))
    setChangeScope('auto')
  }, [activeSessionFile, selectionScope, workspace?.path])
  // Full-text search is a wide-pane mode, not a third tab in the tree: the
  // tree's own two indexes are the navigation, and the search opens over the
  // preview when the reader asks for it.
  const [internalTextSearchOpen, setInternalTextSearchOpen] = useState(false)
  const textSearchOpen = controlledTextSearchOpen ?? internalTextSearchOpen
  const setTextSearchOpen = useCallback(
    (next: boolean) => {
      if (onTextSearchOpenChange) onTextSearchOpenChange(next)
      else setInternalTextSearchOpen(next)
    },
    [onTextSearchOpenChange]
  )
  // MCode's Files page keeps the file tree in a right-hand sidebar beside the
  // preview, so reading a file does not replace the way back to the project.
  // The panel header owns the button that folds it away; App keeps the state.

  // The paths of the changed files, relative to the project, so the list
  // means the same thing to the user and to the agent.
  const relativePaths = useMemo(
    () => changes.map((change) => relativePath(workspace?.path ?? '', change.path)),
    [changes, workspace?.path]
  )

  // The changed files that survive the search, with their line counts.
  const entries = useMemo(() => {
    const needle = fileFilter.trim().toLowerCase()
    return changes
      .map((change, index) => ({ change, stat: stats[index], path: relativePaths[index] }))
      .filter((entry) => !needle || entry.path.toLowerCase().includes(needle))
  }, [changes, stats, relativePaths, fileFilter])
  const visibleTotals = useMemo(
    () => entries.reduce((acc, entry) => ({ added: acc.added + entry.stat.added, removed: acc.removed + entry.stat.removed }), { added: 0, removed: 0 }),
    [entries]
  )
  const selectedEntry =
    entries.find((entry) => entry.change.path === selectedChangePath) ?? entries[0] ?? null
  const selectedChange = selectedEntry?.change ?? null
  const selectedName = selectedChange ? basename(selectedChange.path) : ''
  const selectedContent =
    selectedChange && !selectedChange.diffs.length ? selectedChange.content : ''
  const selectedPaged = !!selectedContent && countLines(selectedContent) > LOG_PAGE_LINES

  const scopeControl = git?.isRepo ? (
    <DiffScope
      value={showingGitFallback || tab === 'review' ? 'local' : 'conversation'}
      onChange={(scope) => {
        setChangeScope(scope)
        if (tab === 'review') changeTab('changes')
      }}
    />
  ) : <span className="review__scope">{t('Conversation changes')}</span>

  const copyPaths = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(relativePaths.join('\n'))
      showToast(
        relativePaths.length === 1
          ? t('The path was copied')
          : `${relativePaths.length} ${t('paths were copied')}`
      )
    } catch {
      showToast(t('The clipboard is not available'), 'error')
    }
  }, [relativePaths, showToast, t])

  /**
   * Take every change out of the app.
   *
   * The diff of a review or the body of a commit is written somewhere else,
   * and picking it out of the panel line by line is a waste of a minute.
   */
  const copyDiff = useCallback(async () => {
    const text = formatChanges(changes, relativePaths)
    if (!text.trim()) {
      showToast(t('There is no diff to copy yet'), 'warning')
      return
    }
    try {
      await navigator.clipboard.writeText(text)
      showToast(t('The diff was copied'))
    } catch {
      showToast(t('The clipboard is not available'), 'error')
    }
  }, [changes, relativePaths, showToast, t])

  /**
   * Hand the list of changed files to the agent.
   *
   * The prompt is put in the composer rather than sent, so the user can say
   * something else about the changes before it goes out.
   */
  const askAboutChanges = useCallback(() => {
    const list = changes
      .map((change, index) => {
        const one = stats[index]
        const size =
          change.kind === 'write' && !one.added && !one.removed
            ? 'new file'
            : `${one.added ? `+${one.added}` : ''} ${one.removed ? `−${one.removed}` : ''}`.trim()
        return `- ${relativePaths[index]}${size ? ` (${size})` : ''}`
      })
      .join('\n')
    insertIntoComposer(
      settings.language === 'zh-CN'
        ? `请检查你刚才对这些文件所做的修改，并说明修改内容和原因：\n${list}`
        : `Review the changes you just made to these files and tell me what you changed and why:\n${list}`,
      'append'
    )
    showToast(t('The file list is in the composer'))
  }, [changes, stats, relativePaths, insertIntoComposer, showToast, settings.language, t])

  // The open file lives in the app shell, so a diff in the thread can send
  // the reader to a line of a file.
  const openFile = file
  const setOpenFile = onOpenFile

  useEffect(() => {
    setTab(initialTab)
  }, [initialTab])

  // Development aid: open a file straight away so screenshots can show the
  // viewer. Set by the main process via PI_DESKTOP_OPEN_FILE. A relative
  // path is taken from the project root.
  useEffect(() => {
    const dev = (window as unknown as { __piDesktopDev?: { openFile?: string } }).__piDesktopDev
    if (!dev?.openFile) return
    setTab('files')
    const root = useAppStore.getState().workspace?.path
    setOpenFile({ path: root ? resolveAgainst(root, dev.openFile) : dev.openFile })
  }, [setOpenFile])

  // Drag the left edge to make the panel wider or narrower.
  const widthRef = useRef(0)
  const startResize = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (!onResize || event.button !== 0) return
      event.preventDefault()
      const handle = event.currentTarget
      const panel = handle.parentElement
      const startX = event.clientX
      const startWidth = panel?.getBoundingClientRect().width ?? 420
      widthRef.current = startWidth

      const move = (moveEvent: PointerEvent) => {
        const width = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, startWidth - (moveEvent.clientX - startX)))
        widthRef.current = width
        onResize(width)
      }
      // A cancelled gesture (window loses focus, capture is lost) never sends
      // pointerup. Without these the body keeps the resize cursor and the
      // pointermove listener, so the panel resizes with no button held.
      let finished = false
      const up = () => {
        if (finished) return
        finished = true
        handle.removeEventListener('pointermove', move)
        handle.removeEventListener('pointerup', up)
        handle.removeEventListener('pointercancel', up)
        handle.removeEventListener('lostpointercapture', up)
        document.body.classList.remove('is-resizing')
        onResizeEnd?.(widthRef.current)
      }

      handle.setPointerCapture(event.pointerId)
      handle.addEventListener('pointermove', move)
      handle.addEventListener('pointerup', up)
      handle.addEventListener('pointercancel', up)
      handle.addEventListener('lostpointercapture', up)
      document.body.classList.add('is-resizing')
    },
    [onResize, onResizeEnd]
  )

  const resetWidth = useCallback(() => {
    if (!onResize) return
    widthRef.current = DEFAULT_WIDTH
    onResize(DEFAULT_WIDTH)
    onResizeEnd?.(DEFAULT_WIDTH)
  }, [onResize, onResizeEnd])

  const handleResizeKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (!onResize || event.nativeEvent.isComposing) return
    const current = panelRef.current?.getBoundingClientRect().width ?? widthRef.current
    const step = event.shiftKey ? 48 : 16
    let next: number | undefined
    // The divider is on the panel's left edge: moving it left makes the panel wider.
    if (event.key === 'ArrowLeft') next = current + step
    else if (event.key === 'ArrowRight') next = current - step
    else if (event.key === 'Home') next = MIN_WIDTH
    else if (event.key === 'End') next = MAX_WIDTH
    if (next === undefined) return
    event.preventDefault()
    const clamped = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.round(next)))
    widthRef.current = clamped
    onResize(clamped)
    onResizeEnd?.(clamped)
  }

  return (
    <>
      <aside
        ref={panelRef}
        className={embedded ? 'drawer drawer--embedded' : 'drawer'}
        role={overlay ? 'dialog' : undefined}
        aria-modal={overlay ? true : undefined}
        tabIndex={overlay ? -1 : undefined}
        aria-label={t('Project inspector')}
      >
        {embedded ? null : (
          <div
            className="drawer__resizer"
            role="separator"
            aria-orientation="vertical"
            aria-label={t('Resize the panel')}
            title={onResize ? t('Double-click to reset width') : undefined}
            aria-valuemin={MIN_WIDTH}
            aria-valuemax={MAX_WIDTH}
            aria-valuenow={Math.round(panelRef.current?.getBoundingClientRect().width ?? widthRef.current ?? 420)}
            tabIndex={0}
            onKeyDown={handleResizeKeyDown}
            onPointerDown={startResize}
            onDoubleClick={resetWidth}
          />
        )}
        {embedded ? null : (
          <header className="drawer__head">
          <div className="drawer__tabs">
            <button
              className="drawer__tab"
              data-active={tab === 'changes'}
              aria-pressed={tab === 'changes'}
              aria-label={t('Changes')}
              title={t('Changes')}
              onClick={() => changeTab('changes')}
            >
              <FileDiff size={13} />
              <span className="drawer__tab-label">{t('Changes')}</span>
              {effectiveChangesCount > 0 ? (
                <span className="drawer__count">{effectiveChangesCount}</span>
              ) : null}
            </button>
            <button
              className="drawer__tab"
              data-active={tab === 'files'}
              aria-pressed={tab === 'files'}
              aria-label={t('Files')}
              onClick={() => changeTab('files')}
              title={t('Files')}
            >
              <Files size={14} />
              <span className="drawer__tab-label">{t('Files')}</span>
            </button>
            <button
              className="drawer__tab"
              data-active={tab === 'review'}
              aria-pressed={tab === 'review'}
              aria-label={t('Review')}
              title={t('Review the uncommitted changes of the project')}
              onClick={() => changeTab('review')}
            >
              <GitCompare size={14} />
              <span className="drawer__tab-label">{t('Review')}</span>
              {git?.isRepo && git.files.length > 0 ? (
                <span className="drawer__count">{git.files.length}</span>
              ) : null}
            </button>

          </div>
          <button className="icon-btn" onClick={onClose} title={t('Close')} aria-label={t('Close')}>
            <X size={16} />
          </button>
          </header>
        )}
        {/* The panes stay mounted, so the file tree keeps the folders the user
            opened while a file is on screen. */}
        <div className="drawer__stack">
          <div className="drawer__pane" data-active={tab === 'files'}>
            <div className="file-workspace" data-tree={fileTreeOpen ? 'open' : 'closed'}>
              <div className="file-workspace__main">
                {textSearchOpen ? (
                  <TextSearch
                    root={workspace?.path ?? ''}
                    onOpenFile={(file) => {
                      setTextSearchOpen(false)
                      setOpenFile(file)
                    }}
                    onClose={() => setTextSearchOpen(false)}
                  />
                ) : openFile ? (
                  <FileViewer
                    file={openFile.path}
                    root={workspace?.path}
                    line={openFile.line}
                  />
                ) : (
                  <div className="file-workspace__empty">
                    <Files size={22} strokeWidth={1.5} />
                    <p>{t('Select a file from the tree to preview it here.')}</p>
                    <button
                      type="button"
                      className="file-workspace__text-search"
                      onClick={() => setTextSearchOpen(true)}
                    >
                      <Search size={13} aria-hidden="true" />
                      {t('Search inside the project files')}
                    </button>
                  </div>
                )}
              </div>
              <aside className="file-workspace__tree">
                <div className="file-workspace__tree-body">
                  <FileTree
                    root={workspace?.path ?? ''}
                    onOpen={(path) => {
                      setTextSearchOpen(false)
                      setOpenFile({ path })
                    }}
                  />
                </div>
              </aside>
            </div>
          </div>

          <div
            className="drawer__pane"
            data-active={!openFile && (tab === 'review' || showingGitFallback)}
          >
            <ReviewView
              key={workspace?.path}
              onOpenFile={setOpenFile}
              onCommit={() => setCommitOpen(true)}
              scopeControl={scopeControl}
              active={!openFile && (tab === 'review' || showingGitFallback)}
            />
          </div>

          <div
            className="drawer__pane"
            data-active={!openFile && tab === 'changes' && !showingGitFallback}
          >
            <div
              className="drawer__body drawer__body--changes"
              onKeyDown={(event) => {
                if (
                  event.key !== '/' ||
                  event.altKey ||
                  event.ctrlKey ||
                  event.metaKey ||
                  event.shiftKey ||
                  event.nativeEvent.isComposing ||
                  event.nativeEvent.keyCode === 229
                ) return
                const target = event.target
                const editable =
                  target instanceof HTMLElement &&
                  (target.tagName === 'INPUT' ||
                    target.tagName === 'TEXTAREA' ||
                    target.tagName === 'SELECT' ||
                    target.isContentEditable)
                if (editable) return
                event.preventDefault()
                if (fileFilterOpen) {
                  fileFilterRef.current?.focus()
                  fileFilterRef.current?.select()
                } else {
                  setFileFilterOpen(true)
                }
              }}
            >
              <div className="review__bar">
                {scopeControl}
                <span className="review__totals" title={t('Lines added and removed over all files')}>
                  {totals.added ? <span data-kind="add">+{totals.added}</span> : null}
                  {totals.removed ? <span data-kind="del">−{totals.removed}</span> : null}
                </span>
                <div className="review__actions">
                  <button className="icon-btn" onClick={() => { if (fileFilterOpen) setFileFilter(''); setFileFilterOpen((value) => !value) }} title={t('Filter the changed files')} aria-label={t('Filter the changed files')} aria-pressed={fileFilterOpen} data-active={fileFilterOpen}>
                    <Search size={14} />
                  </button>
                  <button className="icon-btn" disabled={!selectedChange?.diffs.length} onClick={() => setExpandAll((value) => value === true ? false : true)} title={expandAll === true ? t('Fold the unchanged lines') : t('Show the unchanged lines')} aria-label={expandAll === true ? t('Fold the unchanged lines') : t('Show the unchanged lines')}>
                    {expandAll === true ? <ChevronsDownUp size={14} /> : <ChevronsUpDown size={14} />}
                  </button>
                  <button
                    className="icon-btn"
                    disabled={savingDiff}
                    aria-busy={savingDiff || undefined}
                    onClick={() => {
                      if (savingDiff) return
                      setSavingDiff(true)
                      void updateSettings({ diffSplit: !diffSplit })
                        .catch((error: unknown) => showToast(t(errorText(error)), 'error'))
                        .finally(() => setSavingDiff(false))
                    }}
                    title={savingDiff ? t('Updating…') : diffSplit ? t('Unified diff') : t('Side-by-side diff')}
                    aria-label={savingDiff ? t('Updating…') : diffSplit ? t('Unified diff') : t('Side-by-side diff')}
                  >
                    {diffSplit ? <Rows3 size={14} /> : <Columns2 size={14} />}
                  </button>
                  <Popover
                    align="right"
                    width={220}
                    renderTrigger={({ open, toggle }) => (
                      <button className="icon-btn" type="button" aria-label={t('More actions')} title={t('More actions')} aria-haspopup="menu" aria-expanded={open} onClick={toggle}>
                        <Ellipsis size={15} />
                      </button>
                    )}
                  >
                    {(close) => (
                      <div role="menu" aria-label={t('More actions')}>
                        <button className="popover__item" role="menuitem" disabled={changes.length === 0} onClick={() => { close(); void copyDiff() }}>
                          <FileDiff size={13} /> {t('Copy the diff')}
                        </button>
                        <button className="popover__item" role="menuitem" disabled={changes.length === 0} onClick={() => { close(); void copyPaths() }}>
                          <Copy size={13} /> {t('Copy paths')}
                        </button>
                        <button className="popover__item" role="menuitem" disabled={changes.length === 0} onClick={() => { close(); askAboutChanges() }}>
                          <MessageSquare size={13} /> {t('Ask Pi')}
                        </button>
                        {git?.isRepo ? (
                          <button className="popover__item" role="menuitem" disabled={git.clean} onClick={() => { close(); setCommitOpen(true) }}>
                            <GitCommit size={13} /> {t('Commit')}
                          </button>
                        ) : null}
                      </div>
                    )}
                  </Popover>
                </div>
              </div>

              <div className="change-workspace">
                <div className="change-workspace__main">
                  {selectedEntry && selectedChange ? (
                    <div className="change-preview">
                      <div className="change-preview__bar">
                        <FileIcon name={selectedName} />
                        <span className="change-preview__name" title={selectedChange.path}>{selectedName}</span>
                        <code className="change-preview__path" title={selectedChange.path}>{selectedEntry.path}</code>
                        <span className="change-preview__stats">
                          {selectedEntry.stat.added ? <span data-kind="add">+{selectedEntry.stat.added}</span> : null}
                          {selectedEntry.stat.removed ? <span data-kind="del">−{selectedEntry.stat.removed}</span> : null}
                        </span>
                        {selectedChange.edits > 1 ? (
                          <span className="change__badge">{selectedChange.edits} {t('edits')}</span>
                        ) : null}
                        <button className="icon-btn" title={t('Open in folder')} aria-label={`${t('Open in folder')}: ${selectedName}`} onClick={() => void window.pi.fs.reveal(selectedChange.path)}>
                          <Folder size={14} />
                        </button>
                        <button className="icon-btn" title={t('Open in editor')} aria-label={`${t('Open in editor')}: ${selectedName}`} onClick={() => setOpenFile({ path: selectedChange.path })}>
                          <FilePen size={14} />
                        </button>
                      </div>
                      <div className="change-preview__body">
                        {selectedChange.diffs.length > 0 ? (
                          <DiffView
                            key={selectedChange.path}
                            diffs={selectedChange.diffs}
                            mode={diffSplit ? 'split' : 'unified'}
                            onOpenLine={(line) => setOpenFile({ path: selectedChange.path, line })}
                            expandAll={expandAll}
                            onExpandAllChange={setExpandAll}
                          />
                        ) : selectedPaged ? (
                          <LogOutput text={selectedContent} />
                        ) : selectedContent ? (
                          <CodeSnippet code={selectedContent} language={languageOf(selectedName)} wrap />
                        ) : (
                          <pre className="tool__pre">{t('Written to disk.')}</pre>
                        )}
                      </div>
                    </div>
                  ) : (
                    <div className="drawer__empty">
                      {changes.length === 0
                        ? !git
                          ? <span role="status">{t('Reading Git status')}</span>
                          : <>
                            {git.isRepo && git.files.length > 0
                              ? t('This conversation has not changed any files.')
                              : t('No files have been changed yet.')}
                            <br />
                            {git.isRepo && git.files.length > 0
                              ? t('The working tree has changes from outside this conversation.')
                              : t('Edits and new files show up here as Pi works.')}
                          </>
                        : <>{t('No changed file matches')} “{fileFilter}”.</>}
                    </div>
                  )}
                </div>

                <aside className="change-workspace__files" aria-label={t('File changes')}>
                  <div className="change-files__head">
                    <span>{entries.length} {entries.length === 1 ? t('file') : t('files')}</span>
                    <span className="review__totals">
                      {visibleTotals.added ? <span data-kind="add">+{visibleTotals.added}</span> : null}
                      {visibleTotals.removed ? <span data-kind="del">−{visibleTotals.removed}</span> : null}
                    </span>
                  </div>
                  {fileFilterOpen ? (
                    <div className="review__filter-row">
                      <div className="review__filter">
                        <Search size={12} />
                        <input
                          ref={fileFilterRef}
                          autoFocus
                          value={fileFilter}
                          aria-label={t('Filter the changed files')}
                          placeholder={t('Filter the changed files')}
                          onChange={(event) => setFileFilter(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
                            if (event.key === 'Escape') {
                              event.preventDefault()
                              event.stopPropagation()
                              if (fileFilter) setFileFilter('')
                              else setFileFilterOpen(false)
                              return
                            }
                            if (event.key === 'ArrowDown') {
                              const first = changesListRef.current?.querySelector<HTMLElement>('[data-change-file]')
                              if (first) {
                                event.preventDefault()
                                first.focus()
                              }
                              return
                            }
                            if (event.key === 'ArrowUp') {
                              const rows = changesListRef.current?.querySelectorAll<HTMLElement>('[data-change-file]')
                              const last = rows && rows.length > 0 ? rows[rows.length - 1] : null
                              if (last) {
                                event.preventDefault()
                                last.focus()
                              }
                              return
                            }
                            if (event.key === 'Enter') {
                              const first = changesListRef.current?.querySelector<HTMLElement>('[data-change-file]')
                              if (first) {
                                event.preventDefault()
                                first.focus()
                                first.click()
                              }
                            }
                          }}
                        />
                        {fileFilter ? (
                          <button type="button" className="icon-btn" onClick={() => { setFileFilter(''); fileFilterRef.current?.focus() }} title={t('Clear the filter')} aria-label={t('Clear the filter')}>
                            <X size={11} />
                          </button>
                        ) : null}
                      </div>
                    </div>
                  ) : null}
                  <div
                    ref={changesListRef}
                    className="change-files__list"
                    onKeyDown={(event) => {
                      // The same keyboard column as the Review page's list: the
                      // arrows walk the changed files and show each diff.
                      if (event.altKey || event.ctrlKey || event.metaKey) return
                      const target = event.target
                      if (!(target instanceof HTMLElement) || !target.matches('[data-change-file]')) return
                      const rows = [
                        ...event.currentTarget.querySelectorAll<HTMLElement>('[data-change-file]')
                      ]
                      const next = rowIndexAfterKey(event.key, rows.indexOf(target), rows.length)
                      if (next === undefined) return
                      event.preventDefault()
                      rows[next].focus()
                      rows[next].click()
                    }}
                  >
                    {entries.map(({ change, stat: one, path }) => {
                      const name = basename(change.path)
                      return (
                        <button
                          key={change.path}
                          type="button"
                          className="change-file"
                          data-active={selectedChange?.path === change.path || undefined}
                          data-change-file={change.path}
                          title={path}
                          onClick={() => selectChangePath(change.path)}
                        >
                          <FileIcon name={name} />
                          <span className="change-file__body">
                            <span className="change-file__name">{name}</span>
                          </span>
                          <span className="change-file__stats">
                            {one.added ? <span data-kind="add">+{one.added}</span> : null}
                            {one.removed ? <span data-kind="del">−{one.removed}</span> : null}
                          </span>
                        </button>
                      )
                    })}
                  </div>
                </aside>
              </div>
            </div>
          </div>



          <div className="drawer__pane" data-active={Boolean(openFile) && tab !== 'files'}>
            {openFile && tab !== 'files' ? (
              <div className="drawer__body drawer__body--flush">
                <div className="viewer__back">
                  <button className="ghost-btn" onClick={() => setOpenFile(null)}>
                    <ArrowLeft size={12} />
                    {t('Back')}
                  </button>
                </div>
                <FileViewer file={openFile.path} root={workspace?.path} line={openFile.line} />
              </div>
            ) : null}
          </div>
        </div>
      </aside>

      {commitOpen ? (
        <CommitDialog
          onClose={() => setCommitOpen(false)}
          onOpenCommit={(hash) => setCommitHash(hash)}
        />
      ) : null}
      {commitHash ? (
        <CommitDetailDialog hash={commitHash} onClose={() => setCommitHash(null)} />
      ) : null}
    </>
  )
}
