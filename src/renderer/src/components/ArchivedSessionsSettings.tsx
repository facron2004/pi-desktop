import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Archive, ArchiveRestore, ChevronDown, Folder, Loader2, Search, Trash2, X } from 'lucide-react'
import {
  readCollapsedArchiveGroups,
  toggleCollapsedArchiveGroup,
  writeCollapsedArchiveGroups
} from '../lib/archive-fold'
import { formatDateTime, formatRelativeTime } from '../lib/format'
import { useNow } from '../hooks/useNow'
import { useT } from '../lib/i18n'
import { normalisePathKey } from '../lib/path'
import { groupArchivedByProject } from '../lib/sidebar-view'
import { archiveSessionKey } from '@shared/session-archive'
import { useAppStore } from '../store/useAppStore'
import { ConfirmDialog } from './ConfirmDialog'
import { SettingsSelect } from './settings/SettingsShared'
import '../styles/archived-settings.css'

type TimeFilter = 'all' | 'week' | 'month'

const TIME_FILTERS: TimeFilter[] = ['all', 'week', 'month']
const TIME_FILTER_LABEL: Record<TimeFilter, string> = {
  all: 'All time',
  week: 'Last 7 days',
  month: 'Last 30 days'
}
const TIME_FILTER_MS: Record<TimeFilter, number> = {
  all: 0,
  week: 7 * 24 * 60 * 60 * 1000,
  month: 30 * 24 * 60 * 60 * 1000
}

/**
 * Settings → Archived conversations.
 *
 * Archiving is a view preference: the session file stays on disk and only
 * leaves the sidebar. This page is the one place where archived files can be
 * found again, so it is laid out as a list to search: a search field and two
 * filters over the top, then the conversations grouped by the project they
 * belong to — an archived row is exactly the one whose folder is not obvious
 * from its surroundings. Every conversation is one card with its own actions;
 * the group headings fold, and the open/closed set is a view preference in
 * localStorage, like the memory page's groups.
 */
export function ArchivedSessionsSettings() {
  const settings = useAppStore((state) => state.settings)
  const sessions = useAppStore((state) => state.sessions)
  const restoreSessionFromStore = useAppStore((state) => state.restoreSession)
  const deleteSession = useAppStore((state) => state.deleteSession)
  const t = useT()
  const now = useNow()
  const pageRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const pendingFocusRef = useRef<{ file: string; nextFile: string | null } | null>(null)
  const [collapsed, setCollapsed] = useState<Set<string>>(() => readCollapsedArchiveGroups())
  const [query, setQuery] = useState('')
  const [time, setTime] = useState<TimeFilter>('all')
  const [project, setProject] = useState('all')
  const [pendingDelete, setPendingDelete] = useState<{ file: string; name: string } | null>(null)
  // Same wait as the sidebar: the confirm closes before the runtime has stopped.
  const [deletingFiles, setDeletingFiles] = useState<ReadonlySet<string>>(() => new Set())
  const [restoringFiles, setRestoringFiles] = useState<ReadonlySet<string>>(() => new Set())

  const rows = useMemo(() => {
    const archived = new Set((settings.archivedSessions ?? []).map(archiveSessionKey))
    return sessions.filter((session) => archived.has(archiveSessionKey(session.file)))
  }, [settings.archivedSessions, sessions])
  const rowsRef = useRef(rows)
  rowsRef.current = rows

  const projectName = useCallback(
    (path: string): string | undefined => {
      const key = normalisePathKey(path)
      return settings.workspaces.find((workspace) => normalisePathKey(workspace.path) === key)?.name
    },
    [settings.workspaces]
  )

  // The groups follow the sidebar's project order, and archived chats that never
  // had a folder close the list — the same shape the sidebar's archived section
  // uses, so the two places read alike.
  const groupsOf = useCallback(
    (list: typeof rows) =>
      groupArchivedByProject(list, {
        projectName,
        projectlessName: t('Chats without a project'),
        order: settings.projectOrder
      }),
    [projectName, settings.projectOrder, t]
  )

  // Every archived conversation, unfiltered: the project filter only offers
  // folders that actually hold one, and a filter must not empty its own menu.
  const allGroups = useMemo(() => groupsOf(rows), [groupsOf, rows])

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase()
    const since = time === 'all' ? 0 : Date.now() - TIME_FILTER_MS[time]
    return rows.filter((session) => {
      if (since > 0 && (session.updatedAt ?? 0) < since) return false
      if (!needle) return true
      const haystack = `${session.name ?? ''}\n${session.preview ?? ''}`.toLowerCase()
      return haystack.includes(needle)
    })
  }, [rows, query, time])

  const groups = useMemo(() => {
    const shaped = groupsOf(visible)
    if (project === 'all') return shaped
    return shaped.filter((group) => (group.key || 'projectless') === project)
  }, [groupsOf, visible, project])

  // A project filter whose last card was just restored has no option left to
  // stand for it: the controlled select would have nothing to show over an
  // empty list, so it falls back to "all" instead of reading blank.
  useEffect(() => {
    if (project === 'all') return
    if (allGroups.some((group) => (group.key || 'projectless') === project)) return
    setProject('all')
  }, [allGroups, project])

  const clearFilters = () => {
    setQuery('')
    setTime('all')
    setProject('all')
    requestAnimationFrame(() => searchRef.current?.focus())
  }

  const findNextVisibleFile = useCallback(
    (targetFile: string): string | null => {
      const targetKey = archiveSessionKey(targetFile)
      const ordered = groups.flatMap((group) => group.sessions)
      const index = ordered.findIndex((session) => archiveSessionKey(session.file) === targetKey)
      if (index < 0) return null
      return ordered[index + 1]?.file ?? ordered[index - 1]?.file ?? null
    },
    [groups]
  )

  const focusArchiveTarget = useCallback((preferredFile: string | null) => {
    requestAnimationFrame(() => {
      const root = pageRef.current
      if (!root) return
      const nextBtn = preferredFile
        ? root.querySelector<HTMLButtonElement>(
            `[data-archived-file="${CSS.escape(preferredFile)}"] .archived-session__restore`
          )
        : null
      if (nextBtn && !nextBtn.disabled) {
        nextBtn.focus()
        return
      }
      if (searchRef.current) {
        searchRef.current.focus()
        return
      }
      root.focus()
    })
  }, [])

  useEffect(() => {
    const pending = pendingFocusRef.current
    if (!pending) return
    const pendingKey = archiveSessionKey(pending.file)
    const stillExists = rows.some((session) => archiveSessionKey(session.file) === pendingKey)
    if (stillExists) {
      if (deletingFiles.has(pending.file) && document.activeElement === document.body) {
        focusArchiveTarget(pending.nextFile)
      }
      return
    }
    pendingFocusRef.current = null
    focusArchiveTarget(pending.nextFile)
  }, [rows, deletingFiles, focusArchiveTarget])

  const restoreSession = async (file: string) => {
    if (restoringFiles.has(file) || deletingFiles.has(file)) return
    pendingFocusRef.current = { file, nextFile: findNextVisibleFile(file) }
    setRestoringFiles((current) => {
      if (current.has(file)) return current
      const next = new Set(current)
      next.add(file)
      return next
    })
    try {
      await restoreSessionFromStore(file)
    } finally {
      setRestoringFiles((current) => {
        if (!current.has(file)) return current
        const next = new Set(current)
        next.delete(file)
        return next
      })
      if (pendingFocusRef.current?.file === file) {
        requestAnimationFrame(() => {
          if (pendingFocusRef.current?.file !== file) return
          const stillExists = rowsRef.current.some(
            (session) => archiveSessionKey(session.file) === archiveSessionKey(file)
          )
          if (!stillExists) return
          pendingFocusRef.current = null
          if (document.activeElement === document.body) {
            focusArchiveTarget(file)
          }
        })
      }
    }
  }

  const toggle = (key: string) => {
    setCollapsed((current) => {
      const next = toggleCollapsedArchiveGroup(current, key)
      writeCollapsedArchiveGroups(next)
      return next
    })
  }

  const filtering = Boolean(query.trim()) || time !== 'all' || project !== 'all'
  const shownCount = groups.reduce((total, group) => total + group.sessions.length, 0)

  const handleSearchNavKey = (event: React.KeyboardEvent<HTMLInputElement>): boolean => {
    if (event.altKey || event.ctrlKey || event.metaKey) return false
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return false
    const items = [
      ...(pageRef.current?.querySelectorAll<HTMLElement>(
        '.archived-session button:not(:disabled), .archived-group__head'
      ) ?? [])
    ]
    if (items.length === 0) return false
    event.preventDefault()
    const next = event.key === 'ArrowDown' ? items[0] : items[items.length - 1]
    next?.focus()
    return true
  }

  const onPageKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (rows.length === 0) return
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
    if (event.altKey || event.ctrlKey || event.metaKey || event.key !== '/') return
    const target = event.target
    if (
      target instanceof HTMLElement &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT' ||
        target.isContentEditable)
    ) {
      return
    }
    event.preventDefault()
    event.stopPropagation()
    searchRef.current?.focus()
    searchRef.current?.select()
  }

  return (
    <div className="settings-page archived-page" ref={pageRef} tabIndex={-1} onKeyDown={onPageKeyDown}>
      <header className="settings-page-head">
        <p>{t('Archived conversations leave the sidebar and stay on disk. Restore one to bring it back.')}</p>
      </header>

      {rows.length === 0 ? (
        <div className="settings-empty">
          <Archive size={16} aria-hidden="true" />
          <span>{t('No archived conversations.')}</span>
        </div>
      ) : (
        <>
          <div className="archive-toolbar">
            <div className="archive-search">
              <Search size={14} aria-hidden="true" />
              <input
                ref={searchRef}
                type="search"
                data-escape-clears=""
                value={query}
                placeholder={t('Search archived conversations')}
                aria-label={t('Search archived conversations')}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return
                  if (handleSearchNavKey(event)) return
                  if (event.key !== 'Escape' || !query) return
                  // The first Escape clears the field; the settings page's own
                  // Escape (close the page) only gets the next one.
                  event.preventDefault()
                  event.stopPropagation()
                  setQuery('')
                }}
              />
              {query ? (
                <button
                  type="button"
                  className="icon-btn archive-search__clear"
                  aria-label={t('Clear search')}
                  title={t('Clear search')}
                  onClick={() => {
                    setQuery('')
                    searchRef.current?.focus()
                  }}
                >
                  <X size={14} aria-hidden="true" />
                </button>
              ) : null}
            </div>
            {/* The filters are the settings page's own listbox pickers, not
                native selects: the open list is drawn on the app's overlay
                surface, with the same rows, check and dismissal as every
                other settings dropdown. */}
            <SettingsSelect
              className="archive-filter"
              label={t('Archived by time')}
              value={time}
              options={TIME_FILTERS.map((value) => ({ value, label: t(TIME_FILTER_LABEL[value]) }))}
              onChange={(value) => setTime(value as TimeFilter)}
              menuWidth={160}
            />
            <SettingsSelect
              className="archive-filter"
              label={t('Archived by project')}
              value={project}
              options={[
                { value: 'all', label: t('All projects') },
                ...allGroups.map((group) => ({
                  value: group.key || 'projectless',
                  label: group.name
                }))
              ]}
              onChange={setProject}
              menuWidth={240}
            />
          </div>

          {filtering && groups.length > 0 ? (
            <p className="archive-summary">
              {t('{shown} of {total} archived conversations')
                .replace('{shown}', String(shownCount))
                .replace('{total}', String(rows.length))}
            </p>
          ) : null}

          {groups.length === 0 ? (
            <div className="settings-empty archived-empty">
              <Search size={16} aria-hidden="true" />
              <span>{t('No archived conversations match these filters.')}</span>
              <button type="button" className="btn btn--sm" onClick={clearFilters}>
                {t('Clear filters')}
              </button>
            </div>
          ) : (
            <div className="archived-groups">
              {groups.map((group) => {
                // A filter opens every group, for the same reason the sidebar's
                // search does: a hit inside a folded group would be invisible.
                const open = filtering || !collapsed.has(group.key)
                return (
                  <div className="archived-group" key={group.key || 'projectless'}>
                    <button
                      type="button"
                      className="archived-group__head"
                      aria-expanded={open}
                      onClick={() => toggle(group.key)}
                    >
                      <Folder className="archived-group__icon" size={15} aria-hidden="true" />
                      <span className="archived-group__name" title={group.key ? group.name : undefined}>
                        {group.name}
                      </span>
                      <span className="archived-group__count">
                        {group.sessions.length === 1
                          ? t('1 conversation')
                          : t('{count} conversations').replace('{count}', String(group.sessions.length))}
                      </span>
                      <ChevronDown
                        className="archived-group__caret"
                        data-open={open ? 'true' : undefined}
                        size={14}
                        aria-hidden="true"
                      />
                    </button>

                    {open ? (
                      <div className="archived-group__rows">
                        {group.sessions.map((session) => {
                          const title = session.name || session.preview || t('Untitled session')
                          const deleting = deletingFiles.has(session.file)
                          const restoring = restoringFiles.has(session.file)
                          return (
                            <div
                              className="archived-session"
                              key={session.file}
                              data-archived-file={session.file}
                              aria-busy={deleting || restoring || undefined}
                            >
                              <div className="archived-session__main">
                                <span className="archived-session__title" title={title}>
                                  {title}
                                </span>
                                <span
                                  className="archived-session__meta"
                                  title={formatRelativeTime(session.updatedAt, settings.language, now)}
                                >
                                  {formatDateTime(session.updatedAt, settings.language)}
                                </span>
                              </div>
                              <div className="archived-session__actions">
                                {deleting ? (
                                  <span className="archived-session__deleting" role="status">
                                    <Loader2 size={13} className="spin" aria-hidden="true" />
                                    {t('Deleting…')}
                                  </span>
                                ) : (
                                  <>
                                    <button
                                      type="button"
                                      className="icon-btn archived-session__delete"
                                      aria-label={t('Delete this conversation')}
                                      title={t('Delete this conversation')}
                                      disabled={restoring}
                                      onClick={() => setPendingDelete({ file: session.file, name: title })}
                                    >
                                      <Trash2 size={14} aria-hidden="true" />
                                    </button>
                                    <button
                                      type="button"
                                      className="btn btn--sm archived-session__restore"
                                      disabled={restoring}
                                      aria-busy={restoring || undefined}
                                      onClick={() => void restoreSession(session.file)}
                                    >
                                      {restoring ? (
                                        <Loader2 size={13} className="spin" aria-hidden="true" />
                                      ) : (
                                        <ArchiveRestore size={13} aria-hidden="true" />
                                      )}
                                      {t(restoring ? 'Updating…' : 'Unarchive')}
                                    </button>
                                  </>
                                )}
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    ) : null}
                  </div>
                )
              })}
            </div>
          )}
        </>
      )}

      {pendingDelete ? (
        <ConfirmDialog
          title={t('Delete this conversation?')}
          body={t('This deletes the session file from disk and cannot be undone.')}
          detail={pendingDelete.name}
          confirmLabel={t('Delete')}
          tone="danger"
          onConfirm={() => {
            const target = pendingDelete
            pendingFocusRef.current = { file: target.file, nextFile: findNextVisibleFile(target.file) }
            setPendingDelete(null)
            setDeletingFiles((current) => {
              if (current.has(target.file)) return current
              const next = new Set(current)
              next.add(target.file)
              return next
            })
            void deleteSession(target.file).finally(() => {
              setDeletingFiles((current) => {
                if (!current.has(target.file)) return current
                const next = new Set(current)
                next.delete(target.file)
                return next
              })
            })
          }}
          onCancel={() => setPendingDelete(null)}
        />
      ) : null}
    </div>
  )
}
