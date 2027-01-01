import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Check, FileDiff, Loader2, Plus, Search, X } from 'lucide-react'
import type { GitBranches } from '@shared/types'
import { useAppStore } from '../store/useAppStore'
import { useT } from '../lib/i18n'
import { summariseDiff } from '../lib/task-panel'
import { Popover } from './Popover'
import { BranchMark } from './BranchMark'
import '../styles/branch-menu.css'

/**
 * The branch chip and direct branch switcher menu.
 *
 * Structure:
 * - Top: Instant search box with clear button
 * - Middle: Branch list with changed files count badge on the SAME line as the branch
 * - Bottom: "Create and checkout branch", and a worktree switch row. Turning
 *   it on only arms the next session. The worktree is created when that empty
 *   conversation sends its first prompt, not when the switch is turned on.
 *
 * Other checkouts are not listed here. A branch that is checked out in another
 * worktree still routes to that worktree when it is chosen, and the folder
 * itself opens like any other project.
 */
export const BranchMenu = memo(function BranchMenu({
  onOpenChanges,
  placement = 'top',
  align = 'left'
}: {
  onOpenChanges: () => void
  placement?: 'top' | 'bottom' | 'right'
  align?: 'left' | 'right'
}) {
  const gitChipRef = useRef<HTMLButtonElement>(null)
  const git = useAppStore((state) => state.git)
  const gitReadAt = useAppStore((state) => state.gitReadAt)
  const workspace = useAppStore((state) => state.workspace)
  const expectedRoot = workspace?.path ?? ''
  const refreshGit = useAppStore((state) => state.refreshGit)
  const switchProject = useAppStore((state) => state.switchProject)
  const showToast = useAppStore((state) => state.showToast)
  const pendingWorktree = useAppStore((state) => state.pendingWorktree)
  const setPendingWorktree = useAppStore((state) => state.setPendingWorktree)
  const t = useT()

  const [loaded, setLoaded] = useState<{ root: string; data: GitBranches }>()
  const data = loaded?.root === expectedRoot ? loaded.data : undefined
  const loadRequest = useRef(0)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState(false)
  const [busy, setBusy] = useState<string | undefined>(undefined)
  const [searchQuery, setSearchQuery] = useState('')
  const [highlighted, setHighlighted] = useState(0)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const branchListRef = useRef<HTMLDivElement | null>(null)
  const createBranchButtonRef = useRef<HTMLButtonElement | null>(null)
  const [showNew, setShowNew] = useState(false)
  const [newBranch, setNewBranch] = useState('')

  useEffect(() => {
    setHighlighted(0)
  }, [searchQuery])

  useEffect(() => {
    branchListRef.current
      ?.querySelector('[data-highlighted="true"]')
      ?.scrollIntoView({ block: 'nearest' })
  }, [highlighted])

  const load = useCallback(async () => {
    const request = ++loadRequest.current
    setLoading(true)
    setLoadError(false)
    try {
      const data = await window.pi.git.branches(expectedRoot)
      if (request === loadRequest.current) setLoaded({ root: expectedRoot, data })
    } catch {
      if (request === loadRequest.current) {
        setLoaded(undefined)
        setLoadError(true)
      }
    } finally {
      if (request === loadRequest.current) setLoading(false)
    }
  }, [expectedRoot])

  const filteredBranches = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (!data?.branches) return []
    if (!q) return data.branches
    return data.branches.filter((b) => b.name.toLowerCase().includes(q))
  }, [data?.branches, searchQuery])

  useEffect(() => {
    setHighlighted((current) =>
      filteredBranches.length ? Math.min(current, filteredBranches.length - 1) : 0
    )
  }, [filteredBranches.length])

  // An unread status is not "there is no repository". The chip stays so the
  // row does not jump, and it is not a button until a branch exists.
  if (!git?.isRepo) {
    if (git || gitReadAt !== 0) return null
    return (
      <span className="session-bar__item git-chip" data-pending="true" role="status">
        <BranchMark size={13} className="git-chip__icon" />
        <span className="git-chip__branch">{t('Reading Git status')}</span>
      </span>
    )
  }

  // The badge reads the diff, not the file count: how many lines the working
  // tree added and removed. A tree of only untracked files has no line counts,
  // so it falls back to the file count.
  const diff = summariseDiff(git)
  const diffLabel = diff?.hasLineStats ? ` · +${diff.added} -${diff.removed}` : ''

  const chooseBranch = async (name: string, close: () => void) => {
    if (busy) return
    if (name === data?.current) {
      close()
      return
    }
    setBusy(name)
    try {
      // A branch already checked out in another worktree cannot be switched to
      // here; go to that worktree instead, which is what its row means.
      const existingWorktree = data?.worktrees.find(
        (worktree) => worktree.branch === name && !worktree.current
      )
      if (existingWorktree) {
        await switchProject(existingWorktree.path, { allowWhileRunning: true })
        close()
        return
      }

      const result = await window.pi.git.switchBranch(name, expectedRoot)
      if (!result.ok) {
        showToast(result.error ?? t('Could not switch branch'), 'error')
        return
      }
      await refreshGit()
      await load()
      showToast(`${t('Switched to')} ${name}`)
      close()
    } finally {
      setBusy(undefined)
    }
  }

  const createNewBranch = async (close: () => void) => {
    const name = newBranch.trim()
    if (!name || busy) return
    setBusy('create')
    try {
      const result = await window.pi.git.createBranch(name, true, expectedRoot)
      if (!result.ok) {
        showToast(result.error ?? t('Could not create the branch'), 'error')
        return
      }
      await refreshGit()
      await load()
      setNewBranch('')
      setShowNew(false)
      showToast(`${t('Created and switched to')} ${name}`)
      close()
    } finally {
      setBusy(undefined)
    }
  }

  /** 'create' has its own button word; a branch switch is the other wait. */
  const busyLabel = busy && busy !== 'create' ? 'Switching…' : null

  return (
    <Popover
      key="branch-menu"
      placement={placement}
      align={align}
      className="branch-menu--docked"
      width={232}
      renderTrigger={({ open, toggle }) => (
        <button
          ref={gitChipRef}
          type="button"
          className="session-bar__item git-chip"
          data-active={open}
          aria-expanded={open}
          aria-haspopup="menu"
          aria-label={t('Branch: {name}').replace('{name}', () => git.branch ?? (git.head ? `#${git.head}` : t('Repository')))}
          onClick={(event) => {
            if (!open) {
              setSearchQuery('')
              setHighlighted(0)
              setShowNew(false)
              setNewBranch('')
              void load()
            }
            toggle(event)
          }}
          title={git.branch ? `${t('Branch')}: ${git.branch}` : t('Configure local environment')}
        >
          <BranchMark size={13} className="git-chip__icon" />
          <span className="git-chip__branch">
            {git.branch ?? (git.head ? `#${git.head}` : t('Repository'))}
          </span>
        </button>
      )}
    >
      {(close) => (
        <div
          className="branch-menu"
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return
            const active = document.activeElement
            if (
              !(active instanceof HTMLElement) ||
              active === searchInputRef.current ||
              active.tagName === 'INPUT' ||
              active.tagName === 'TEXTAREA' ||
              active.tagName === 'SELECT' ||
              active.isContentEditable
            ) return
            if (event.key === '/' && searchInputRef.current) {
              event.preventDefault()
              event.stopPropagation()
              searchInputRef.current.focus()
              searchInputRef.current.select()
              return
            }
            if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
            const items = Array.from(
              event.currentTarget.querySelectorAll<HTMLElement>(
                '[role="menu"] [role="menuitem"]:not(:disabled):not([aria-disabled="true"]), [role="menu"] [role="menuitemcheckbox"]:not(:disabled)'
              )
            )
            if (items.length === 0) return
            event.preventDefault()
            event.stopPropagation()
            const index = items.indexOf(active)
            const next =
              event.key === 'Home'
                ? 0
                : event.key === 'End'
                  ? items.length - 1
                  : event.key === 'ArrowDown'
                    ? (index + 1) % items.length
                    : index <= 0
                      ? items.length - 1
                      : index - 1
            items[next]?.focus()
          }}
        >
          {/* Top Search Bar */}
          <div className="branch-menu__search">
            <Search size={13} className="branch-menu__search-icon" />
            <input
              ref={searchInputRef}
              type="text"
              className="branch-menu__search-input"
              aria-label={t('Search branches')}
              placeholder={t('Search branches')}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
                if (event.key === 'Escape' && searchQuery) {
                  event.preventDefault()
                  event.stopPropagation()
                  setSearchQuery('')
                  return
                }
                const count = filteredBranches.length
                if (!count) return
                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                  event.preventDefault()
                  event.stopPropagation()
                  setHighlighted((current) => {
                    const next = event.key === 'ArrowDown' ? current + 1 : current - 1
                    return (next + count) % count
                  })
                  return
                }
                if (event.key === 'Home' || event.key === 'End') {
                  event.preventDefault()
                  event.stopPropagation()
                  setHighlighted(event.key === 'Home' ? 0 : count - 1)
                  return
                }
                if (event.key !== 'Enter') return
                const picked = filteredBranches[Math.min(highlighted, count - 1)]
                if (!picked) return
                event.preventDefault()
                event.stopPropagation()
                void chooseBranch(picked.name, close)
              }}
              autoFocus
            />
            {searchQuery ? (
              <button
                type="button"
                className="branch-menu__search-clear"
                onClick={() => {
                  setSearchQuery('')
                  searchInputRef.current?.focus()
                }}
                aria-label={t('Clear')}
              >
                <X size={11} />
              </button>
            ) : null}
          </div>

          <div className="branch-menu__divider" />

          {git.detached ? (
            <p className="branch-menu__note">
              {t('HEAD is detached. Switch to a branch so new commits are kept.')}
            </p>
          ) : null}

          {loadError ? (
            <div className="branch-menu__note branch-menu__note--error" role="status">
              <span>{t('Could not load branches and worktrees.')}</span>
              <button
                type="button"
                className="branch-menu__retry"
                disabled={loading}
                onClick={() => void load()}
              >
                {t('Try again')}
              </button>
            </div>
          ) : null}

          {/* Branch List */}
          <div className="branch-menu__list" ref={branchListRef} role="menu" aria-label={t('Branches')}>
            {filteredBranches.map((branch, index) => {
              const isCurrent = Boolean(branch.current)
              const hasUncommitted = isCurrent && (git.files?.length ?? 0) > 0
              return (
                <div className="branch-menu__branch" role="presentation" key={branch.name}>
                  <button
                    type="button"
                    role="menuitem"
                    className="branch-menu__row"
                    data-current={isCurrent || undefined}
                    data-highlighted={index === highlighted || undefined}
                    disabled={Boolean(busy)}
                    aria-busy={busy === branch.name || undefined}
                    onMouseEnter={() => setHighlighted(index)}
                    onClick={() => void chooseBranch(branch.name, close)}
                    title={branch.subject ?? branch.name}
                  >
                    <BranchMark size={13} className="branch-menu__icon" />
                    <span className="branch-menu__name">{branch.name}</span>
                    {isCurrent ? <Check size={12} className="branch-menu__check" /> : null}
                  </button>
                  {/* Changed-files shortcut sits beside the branch button so
                      neither interactive control is nested inside the other. */}
                  {hasUncommitted ? (
                    <button
                      type="button"
                      className="branch-menu__changes-badge"
                      role="menuitem"
                      aria-label={`${git.files.length} ${t('uncommitted files')}${diffLabel} · ${t('Review changes')}`}
                      title={`${git.files.length} ${t('uncommitted files')}${diffLabel} · ${t('Review changes')}`}
                      disabled={Boolean(busy)}
                      onClick={() => {
                        if (busy) return
                        close()
                        onOpenChanges()
                      }}
                    >
                      <FileDiff size={11} />
                      {diff?.hasLineStats ? (
                        <>
                          <span className="branch-menu__badge-add">+{diff.added}</span>
                          <span className="branch-menu__badge-del">-{diff.removed}</span>
                        </>
                      ) : (
                        <span>{git.files.length}</span>
                      )}
                    </button>
                  ) : null}
                </div>
              )
            })}

            {!loading && !loadError && filteredBranches.length === 0 ? (
              <div className="branch-menu__empty">{t('No matching branches')}</div>
            ) : null}

            {loading && !data ? (
              <div className="branch-menu__note">
                <Loader2 size={11} className="spin" /> {t('Reading the branches…')}
              </div>
            ) : null}
          </div>

          <div className="branch-menu__divider" />

          {/* Bottom actions. The worktree row is a switch: turning it on is the
              create, not a door into another form. */}
          <div className="branch-menu__footer">
            {showNew ? (
              <form
                className="branch-menu__create-form"
                onSubmit={(event) => {
                  event.preventDefault()
                  void createNewBranch(close)
                }}
              >
                <div className="branch-menu__create-row">
                  <input
                    type="text"
                    className="branch-menu__create-input"
                    autoFocus
                    aria-label={t('Branch name')}
                    placeholder={t('Branch name')}
                    value={newBranch}
                    spellCheck={false}
                    onChange={(event) => setNewBranch(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
                      if (event.key === 'Escape') {
                        // The field owns Escape while it is open: mark it, or
                        // another handler that closes on Escape would also act.
                        event.preventDefault()
                        event.stopPropagation()
                        setShowNew(false)
                        setNewBranch('')
                        requestAnimationFrame(() => createBranchButtonRef.current?.focus())
                      }
                    }}
                  />
                  <button
                    type="submit"
                    className="branch-menu__create-btn branch-menu__create-btn--submit"
                    disabled={!newBranch.trim() || Boolean(busy)}
                    aria-busy={busy === 'create' || undefined}
                    aria-label={t(busy === 'create' ? 'Creating…' : 'Create and checkout branch')}
                    title={t(busy === 'create' ? 'Creating…' : 'Create and checkout branch')}
                  >
                    {busy === 'create' ? <Loader2 size={11} className="spin" /> : <Check size={12} />}
                  </button>
                  <button
                    type="button"
                    className="branch-menu__create-btn branch-menu__create-btn--cancel"
                    onClick={() => {
                      setShowNew(false)
                      setNewBranch('')
                      requestAnimationFrame(() => createBranchButtonRef.current?.focus())
                    }}
                    aria-label={t('Cancel')}
                    title={t('Cancel')}
                  >
                    <X size={12} />
                  </button>
                </div>
              </form>
            ) : (
              <div className="branch-menu__footer-actions" role="menu" aria-label={t('Branch actions')}>
                <button
                  ref={createBranchButtonRef}
                  className="branch-menu__action-btn branch-menu__action-btn--primary"
                  type="button"
                  role="menuitem"
                  onClick={() => setShowNew(true)}
                >
                  <Plus size={13} strokeWidth={1.8} />
                  <span>{t('Create and checkout branch')}</span>
                </button>
                <button
                  className="branch-menu__action-btn branch-menu__action-btn--primary"
                  type="button"
                  role="menuitemcheckbox"
                  data-worktree-button
                  aria-checked={pendingWorktree}
                  disabled={Boolean(busy)}
                  title={t('The worktree is created when the session starts')}
                  onClick={() => setPendingWorktree(!pendingWorktree)}
                >
                  <span>{t('Add worktree')}</span>
                  {/* The row owns the press and the state; the switch is its
                      reading, drawn once from the shared `.switch` shape. */}
                  <span
                    className="switch branch-menu__switch"
                    data-checked={pendingWorktree || undefined}
                    aria-hidden="true"
                  >
                    <span className="switch__thumb" />
                  </span>
                </button>
              </div>
            )}
          </div>

          {busyLabel ? (
            <div className="branch-menu__busy">
              <Loader2 size={11} className="spin" />
              <span>{t(busyLabel)}</span>
            </div>
          ) : null}
        </div>
      )}
    </Popover>
  )
})
