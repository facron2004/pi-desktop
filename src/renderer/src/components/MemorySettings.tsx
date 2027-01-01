import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ChevronRight, FolderOpen, Loader2, Sparkles, Trash2 } from 'lucide-react'
import type { MemoryEntry, MemoryKind, MemoryState } from '@shared/types'
import { useT } from '../lib/i18n'
import { dateTimeFormat } from '../lib/intl'
import { errorText } from '../lib/ipc-error'
import { basename, normalisePathKey } from '../lib/path'
import { rowIndexAfterKey } from '../lib/row-nav'
import {
  readCollapsedMemoryGroups,
  toggleCollapsedMemoryGroup,
  writeCollapsedMemoryGroups
} from '../lib/memory-fold'
import { useAppStore } from '../store/useAppStore'
import '../styles/memory-settings.css'
import { ConfirmDialog } from './ConfirmDialog'
import { ModelSelect, useModelChoices } from './settings/ModelSelect'
import { SettingsGroup } from './settings/SettingsShared'
import { Switch } from './Switch'

const KIND_LABEL: Record<MemoryKind, string> = {
  preference: 'Preference',
  environment: 'Environment',
  knowledge: 'Knowledge',
  failure: 'Failure'
}

interface MemoryGroup {
  key: string
  title: string
  path?: string
  entries: MemoryEntry[]
}

/** A short, locale-aware date for a memory row. */
function formatMemoryDate(timestamp: number, language: string): string {
  if (!timestamp) return ''
  return dateTimeFormat(
    language === 'zh-CN' ? 'zh-CN' : 'en',
    'memory-date',
    { year: 'numeric', month: 'short', day: 'numeric' }
  ).format(new Date(timestamp))
}

/** One line of the memory, short enough to read inside a confirmation. */
function memoryPreview(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim()
  return oneLine.length > 120 ? `${oneLine.slice(0, 119)}…` : oneLine
}

/**
 * Settings → Memory.
 *
 * The memory store is owned by the main process; this page is a projection of
 * `MemoryState` plus the extraction switches in `AppSettings`. Every mutation
 * returns the new state, so the list never keeps a second copy of its own.
 */
export function MemorySettings() {
  const settings = useAppStore((store) => store.settings)
  const updateSettings = useAppStore((store) => store.updateSettings)
  const t = useT()
  const language = settings.language ?? 'en'

  const [state, setState] = useState<MemoryState | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [learning, setLearning] = useState(false)
  const [clearing, setClearing] = useState(false)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [confirmClear, setConfirmClear] = useState(false)
  /** The entry a delete is waiting on: the list has no undo, so it asks first. */
  const [pendingDelete, setPendingDelete] = useState<MemoryEntry | null>(null)
  const [status, setStatus] = useState<{ tone: 'info' | 'error'; text: string } | null>(null)
  /** Project groups the reader folded; a view preference, not memory state. */
  const [collapsed, setCollapsed] = useState<Set<string>>(() => readCollapsedMemoryGroups())
  const loadRequestRef = useRef(0)
  const aliveRef = useRef(true)
  const learnButtonRef = useRef<HTMLButtonElement>(null)
  const pendingDeleteFocusRef = useRef<{ id: string; nextId: string | null } | null>(null)

  const toggleGroup = (key: string): void => {
    const next = toggleCollapsedMemoryGroup(collapsed, key)
    setCollapsed(next)
    writeCollapsedMemoryGroups(next)
  }
  const [model, setModel] = useState(settings.memoryModel ?? '')
  // A switch stays on the old side until the settings file answers. One write
  // at a time, so two patches cannot overwrite each other.
  const [savingKey, setSavingKey] = useState<string | null>(null)
  const { groups: modelGroups } = useModelChoices()

  const errorTextOf = useCallback(
    (error: unknown) => t(errorText(error)),
    [t]
  )

  const saveChoice = (key: string, patch: Parameters<typeof updateSettings>[0]) => {
    if (savingKey) return
    setSavingKey(key)
    setStatus(null)
    void updateSettings(patch)
      .catch((error: unknown) => {
        setStatus({ tone: 'error', text: errorTextOf(error) })
      })
      .finally(() => setSavingKey((current) => (current === key ? null : current)))
  }

  const loadMemories = useCallback(async () => {
    const seq = ++loadRequestRef.current
    setLoading(true)
    setLoadError(null)
    try {
      const next = await window.pi.memory.get()
      if (!aliveRef.current || seq !== loadRequestRef.current) return
      setState(next)
    } catch (error: unknown) {
      if (!aliveRef.current || seq !== loadRequestRef.current) return
      setLoadError(`${t('Could not load memories')}: ${errorTextOf(error)}`)
    } finally {
      if (aliveRef.current && seq === loadRequestRef.current) setLoading(false)
    }
  }, [t, errorTextOf])

  useEffect(() => {
    aliveRef.current = true
    void loadMemories()
    const unsubscribe = window.pi.memory.onChanged((next) => {
      if (aliveRef.current) {
        setState(next)
        setLoadError(null)
      }
    })
    return () => {
      aliveRef.current = false
      loadRequestRef.current += 1
      unsubscribe()
    }
  }, [loadMemories])

  // The settings dialog can stay open while another window changes the value.
  useEffect(() => {
    setModel(settings.memoryModel ?? '')
  }, [settings.memoryModel])

  const groups = useMemo<MemoryGroup[]>(() => {
    const byGroup = new Map<string, MemoryGroup>()
    for (const entry of state?.entries ?? []) {
      const key = entry.scope === 'global' ? 'global' : `project:${normalisePathKey(entry.projectPath ?? '')}`
      let group = byGroup.get(key)
      if (!group) {
        group = {
          key,
          title:
            entry.scope === 'global'
              ? t('Global')
              : entry.projectName || basename(entry.projectPath ?? '') || t('Project'),
          path: entry.scope === 'project' ? entry.projectPath : undefined,
          entries: []
        }
        byGroup.set(key, group)
      }
      group.entries.push(entry)
    }
    return [...byGroup.values()].sort((left, right) => {
      if (left.key === 'global') return -1
      if (right.key === 'global') return 1
      return left.title.localeCompare(right.title)
    })
  }, [state, t])

  const learnFromRecent = async () => {
    setLearning(true)
    setStatus(null)
    try {
      const result = await window.pi.memory.generate({ limit: 3 })
      if (result.error) {
        setStatus({ tone: 'error', text: t(result.error) })
      } else if (result.added > 0) {
        setStatus({
          tone: 'info',
          text: t('Learned {count} new memories.').replace('{count}', String(result.added))
        })
      } else {
        setStatus({
          tone: 'info',
          text: result.skipped ? t(result.skipped) : t('No durable memories found')
        })
      }
    } catch (error) {
      setStatus({
        tone: 'error',
        text: `${t('Could not learn from recent conversations')}: ${errorTextOf(error)}`
      })
    } finally {
      setLearning(false)
    }
  }

  const findNextMemoryId = useCallback(
    (targetId: string): string | null => {
      const ordered = groups.flatMap((group) => (collapsed.has(group.key) ? [] : group.entries))
      const index = ordered.findIndex((entry) => entry.id === targetId)
      if (index < 0) return null
      return ordered[index + 1]?.id ?? ordered[index - 1]?.id ?? null
    },
    [collapsed, groups]
  )

  useEffect(() => {
    const pending = pendingDeleteFocusRef.current
    if (!pending || deletingId !== null) return
    const entries = state?.entries ?? []
    if (entries.some((entry) => entry.id === pending.id)) return
    pendingDeleteFocusRef.current = null
    requestAnimationFrame(() => {
      const nextBtn = pending.nextId
        ? document.querySelector<HTMLButtonElement>(
            `[data-memory-id="${CSS.escape(pending.nextId)}"] .memory-row__delete`
          )
        : null
      if (nextBtn && !nextBtn.disabled) {
        nextBtn.focus()
        return
      }
      learnButtonRef.current?.focus()
    })
  }, [deletingId, state])

  const removeEntry = async (id: string) => {
    if (clearing || deletingId !== null) return
    pendingDeleteFocusRef.current = { id, nextId: findNextMemoryId(id) }
    setDeletingId(id)
    setStatus(null)
    try {
      const next = await window.pi.memory.remove(id)
      if (aliveRef.current) setState(next)
    } catch (error) {
      pendingDeleteFocusRef.current = null
      if (aliveRef.current) {
        setStatus({
          tone: 'error',
          text: `${t('Could not delete the memory')}: ${errorTextOf(error)}`
        })
      }
    } finally {
      if (aliveRef.current) {
        setDeletingId(null)
        setPendingDelete(null)
      }
    }
  }

  const clearAll = async () => {
    if (clearing || learning || deletingId !== null) return
    setClearing(true)
    setStatus(null)
    try {
      const next = await window.pi.memory.clear()
      if (aliveRef.current) {
        setState(next)
        setStatus({ tone: 'info', text: t('All memories cleared') })
      }
    } catch (error) {
      if (aliveRef.current) {
        setStatus({
          tone: 'error',
          text: `${t('Could not clear memories')}: ${errorTextOf(error)}`
        })
      }
    } finally {
      if (aliveRef.current) {
        setClearing(false)
        setConfirmClear(false)
      }
    }
  }

  const openFolder = async () => {
    setStatus(null)
    try {
      await window.pi.memory.openFolder()
    } catch (error) {
      setStatus({
        tone: 'error',
        text: `${t('Could not open the memory folder')}: ${errorTextOf(error)}`
      })
    }
  }

  // A picker commits the moment it changes; there is no draft to lose.
  const pickModel = (spec: string) => {
    const value = spec.trim() || undefined
    if (value === (settings.memoryModel?.trim() || undefined)) return
    saveChoice('model', { memoryModel: value })
  }

  const entryCount = state?.entries.length ?? 0

  return (
    <div className="settings-page">
      <header className="settings-page-head">
        <p>{t('Pi learns durable facts from your conversations and carries them into new sessions.')}</p>
      </header>

      <section className="memory-learning-card">
        <div className="memory-learning-card__head">
          <span className="memory-learning-card__icon" aria-hidden="true">
            <Sparkles size={16} />
          </span>
          <div className="memory-learning-card__heading">
            <h4>{t('Learning')}</h4>
            <p>{t('Learning sends conversation text to the selected model provider to extract memories. Stored memories stay in this app’s data folder; extraction does not modify the conversation.')}</p>
          </div>
        </div>

        <div className="memory-learning-card__rows">
          <div className="memory-learning-card__row">
            <div className="memory-learning-card__copy">
              <span className="memory-learning-card__title">{t('Use memories in new conversations')}</span>
              <span className="memory-learning-card__hint">
                {savingKey === 'use' ? t('Updating…') : t('Pi adds what it has learned to new conversations in this app.')}
              </span>
            </div>
            <Switch
              checked={settings.memoriesEnabled !== false}
              onChange={(value) => saveChoice('use', { memoriesEnabled: value })}
              label={savingKey === 'use' ? `${t('Use memories in new conversations')} · ${t('Updating…')}` : t('Use memories in new conversations')}
              busy={savingKey === 'use'}
              disabled={savingKey !== null && savingKey !== 'use'}
            />
          </div>

          <div className="memory-learning-card__row">
            <div className="memory-learning-card__copy">
              <span className="memory-learning-card__title">{t('Learn from finished conversations')}</span>
              <span className="memory-learning-card__hint">
                {savingKey === 'learn' ? t('Updating…') : t('When a conversation finishes, Pi learns durable facts from it in the background.')}
              </span>
            </div>
            <Switch
              checked={settings.memoryGeneration !== false}
              onChange={(value) => saveChoice('learn', { memoryGeneration: value })}
              label={savingKey === 'learn' ? `${t('Learn from finished conversations')} · ${t('Updating…')}` : t('Learn from finished conversations')}
              busy={savingKey === 'learn'}
              disabled={savingKey !== null && savingKey !== 'learn'}
            />
          </div>

          <div className="memory-learning-card__row">
            <div className="memory-learning-card__copy">
              <span className="memory-learning-card__title">
                {t('Skip external or unverified tool context')}
              </span>
              <span className="memory-learning-card__hint">
                {savingKey === 'skip' ? t('Updating…') : t('Chats with outside data or legacy tools whose source is unknown are not used for learning by default.')}
              </span>
            </div>
            <Switch
              checked={settings.memorySkipExternalContext !== false}
              onChange={(value) => saveChoice('skip', { memorySkipExternalContext: value })}
              label={savingKey === 'skip' ? `${t('Skip external or unverified tool context')} · ${t('Updating…')}` : t('Skip external or unverified tool context')}
              busy={savingKey === 'skip'}
              disabled={savingKey !== null && savingKey !== 'skip'}
            />
          </div>
        </div>

        <div className="memory-learning-card__row">
          <div className="memory-learning-card__copy">
            <span className="memory-learning-card__title">{t('Extraction model')}</span>
            <span className="memory-learning-card__hint">
              {savingKey === 'model' ? t('Updating…') : t('Model used to extract memories. Leave empty to use the current model.')}
            </span>
          </div>
          <ModelSelect
            className="memory-learning-card__model-select"
            label={savingKey === 'model' ? `${t('Extraction model')} · ${t('Updating…')}` : t('Extraction model')}
            value={model}
            groups={modelGroups}
            emptyLabel={t('Empty uses the current model')}
            onChange={pickModel}
            disabled={savingKey !== null}
            busy={savingKey === 'model'}
          />
        </div>

      </section>

      <SettingsGroup
        title={t('Stored memories')}
        action={state ? (
          <div className="settings-inline-actions">
            <span className="settings-badge">
              {entryCount} {t('memories')}
            </span>
          </div>
        ) : undefined}
      >
        <div className="memory-actions">
            <button
              ref={learnButtonRef}
              type="button"
              className="btn btn--sm"
              onClick={() => void learnFromRecent()}
              disabled={learning || clearing || deletingId !== null || state?.generating === true}
            >
              {learning ? <Loader2 size={13} className="memory-spin" /> : <Sparkles size={13} />}
              {learning ? t('Learning…') : t('Learn from recent')}
            </button>
            <button type="button" className="btn btn--sm" onClick={() => void openFolder()}>
              <FolderOpen size={13} />
              {t('Open folder')}
            </button>
            <button
              type="button"
              className="btn btn--sm btn--danger"
              onClick={() => setConfirmClear(true)}
              // Not gated on entryCount: the confirmation also clears the
              // per-session ledger, which is the only way back when every
              // conversation was skipped and nothing was ever stored.
              disabled={clearing || learning || deletingId !== null || state?.generating === true}
            >
              <Trash2 size={13} />
              {clearing ? t('Clearing…') : t('Clear all')}
            </button>
          </div>

          {state?.lastError ? (
            <div className="memory-status" data-tone="error">
              {t(state.lastError)}
            </div>
          ) : null}

          {state?.generating || (state?.pending ?? 0) > 0 ? (
            <div className="memory-status">
              {state?.generating ? <Loader2 size={12} className="memory-spin" /> : null}
              <span>
                {state?.generating
                  ? t('Learning in the background…')
                  : `${state?.pending ?? 0} ${t('conversations waiting')}`}
              </span>
            </div>
          ) : null}

          {status ? (
            <div
              className="memory-status"
              data-tone={status.tone}
              role={status.tone === 'error' ? 'alert' : 'status'}
            >
              {status.text}
            </div>
          ) : null}

          {loading ? (
            <div className="settings-empty" role="status">{t('Loading memories…')}</div>
          ) : loadError && !state ? (
            <div className="memory-status" data-tone="error" role="alert">
              <span>{loadError}</span>
              <button
                type="button"
                className="btn btn--sm"
                onClick={() => void loadMemories()}
              >
                {t('Try again')}
              </button>
            </div>
          ) : groups.length === 0 ? (
            <div className="settings-empty">
              {t('No memories yet. Finished conversations will appear here after Pi learns from them.')}
            </div>
          ) : (
            <div
              className="memory-list"
              onKeyDown={(event) => {
                if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
                const target = (event.target as HTMLElement | null)?.closest<HTMLButtonElement>('button')
                if (!target) return
                if (target.classList.contains('memory-group__head')) {
                  const expanded = target.getAttribute('aria-expanded') === 'true'
                  if (event.key === 'ArrowRight' && !expanded) {
                    event.preventDefault()
                    target.click()
                    return
                  }
                  if (event.key === 'ArrowLeft' && expanded) {
                    event.preventDefault()
                    target.click()
                    return
                  }
                  const heads = Array.from(
                    event.currentTarget.querySelectorAll<HTMLButtonElement>('.memory-group__head:not(:disabled)')
                  )
                  const next = rowIndexAfterKey(event.key, heads.indexOf(target), heads.length)
                  if (next === undefined) return
                  event.preventDefault()
                  heads[next]?.focus()
                  return
                }
                if (target.classList.contains('memory-row__delete')) {
                  const buttons = Array.from(
                    event.currentTarget.querySelectorAll<HTMLButtonElement>('.memory-row__delete:not(:disabled)')
                  )
                  const next = rowIndexAfterKey(event.key, buttons.indexOf(target), buttons.length)
                  if (next === undefined) return
                  event.preventDefault()
                  buttons[next]?.focus()
                }
              }}
            >
              {groups.map((group) => {
                const isCollapsed = collapsed.has(group.key)
                return (
                  <section className="memory-group" key={group.key}>
                    <button
                      type="button"
                      className="memory-group__head"
                      aria-expanded={!isCollapsed}
                      onClick={() => toggleGroup(group.key)}
                    >
                      <span className="memory-group__title">{group.title}</span>
                      {group.path ? (
                        <span className="memory-group__path" title={group.path}>
                          {group.path}
                        </span>
                      ) : null}
                      <ChevronRight
                        size={12}
                        className="memory-group__caret"
                        data-open={!isCollapsed || undefined}
                        aria-hidden="true"
                      />
                    </button>
                    {!isCollapsed ? (
                      <ul className="memory-rows">
                        {group.entries.map((entry) => (
                          <li className="memory-row" key={entry.id} data-memory-id={entry.id}>
                            <span className="memory-kind" data-kind={entry.kind}>
                              {t(KIND_LABEL[entry.kind])}
                            </span>
                            <div className="memory-row__body">
                              <span className="memory-row__text">{entry.text}</span>
                              <span className="memory-row__meta">
                                {entry.source ? (
                                  <span className="memory-row__source" title={entry.source}>
                                    {basename(entry.source)}
                                  </span>
                                ) : null}
                                {entry.source ? <span aria-hidden="true">·</span> : null}
                                <span>{formatMemoryDate(entry.updatedAt, language)}</span>
                              </span>
                            </div>
                            <button
                              type="button"
                              className="icon-btn memory-row__delete"
                              onClick={() => setPendingDelete(entry)}
                              // Deleting during a background pass bumps the
                              // ledger generation and discards the whole pass
                              // silently, the way Clear all already guards.
                              disabled={learning || clearing || deletingId !== null || state?.generating === true}
                              aria-busy={deletingId === entry.id || undefined}
                              aria-label={`${t(deletingId === entry.id ? 'Deleting…' : 'Delete memory')}: ${memoryPreview(entry.text)}`}
                              aria-haspopup="dialog"
                              title={t(deletingId === entry.id ? 'Deleting…' : 'Delete memory')}
                            >
                              {deletingId === entry.id ? (
                                <Loader2 size={13} className="memory-spin" aria-hidden="true" />
                              ) : (
                                <Trash2 size={13} aria-hidden="true" />
                              )}
                            </button>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </section>
                )
              })}
            </div>
          )}

          <details className="memory-preview">
            <summary>{t('Preview')}</summary>
            <pre>{state?.summary?.trim() || t('Nothing stored yet.')}</pre>
          </details>
      </SettingsGroup>

      {confirmClear ? (
        <ConfirmDialog
          title={t('Clear all memories?')}
          body={t(
            'This removes every memory entry and the per-session learning record, so earlier conversations can be learned again. This cannot be undone.'
          )}
          confirmLabel={t(clearing ? 'Clearing…' : 'Clear all')}
          confirmBusy={clearing}
          confirmDisabled={clearing}
          tone="danger"
          onConfirm={() => void clearAll()}
          onCancel={() => {
            if (clearing) return
            setConfirmClear(false)
          }}
        />
      ) : null}

      {pendingDelete ? (
        <ConfirmDialog
          title={t('Delete this memory?')}
          // The reader has to see which memory they are about to lose; a
          // generic "are you sure" over a list of similar rows confirms
          // nothing. The replacer is a function so the text cannot be read as
          // a `$` pattern by `String.replace`.
          body={t(
            '“{text}” will be removed from this app’s memory and will not be used in new conversations. This cannot be undone.'
          ).replace('{text}', () => memoryPreview(pendingDelete.text))}
          confirmLabel={t(deletingId === pendingDelete.id ? 'Deleting…' : 'Delete')}
          confirmBusy={deletingId === pendingDelete.id}
          confirmDisabled={deletingId === pendingDelete.id}
          tone="danger"
          onConfirm={() => {
            void removeEntry(pendingDelete.id)
          }}
          onCancel={() => {
            if (deletingId !== null) return
            setPendingDelete(null)
          }}
        />
      ) : null}
    </div>
  )
}
