import { memo, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { ArrowLeft, Check, ChevronDown } from 'lucide-react'
import type { AppLanguage } from '@shared/types'
import { draftKeyOf, useAppStore } from '../store/useAppStore'
import { useT } from '../lib/i18n'
import { sessionByFile } from '../lib/live-sessions'
import { formatElapsed } from '../lib/elapsed'
import { toolIconOf } from '../lib/tool-icons'
import { rowIndexAfterKey } from '../lib/row-nav'
import {
  TASK_STATE_LABEL,
  findTaskRecord,
  signalStatusOf,
  taskIndex,
  taskRecordsAcrossThreads,
  taskRecordsOfThread,
  type TaskRecord,
  type TaskState,
  type TaskTarget
} from '../lib/task-registry'
import { useNow } from '../hooks/useNow'
import { Popover, handleListboxTriggerKeyDown } from './Popover'
import { StatusSignal } from './StatusSignal'
import { LogOutput } from './conversation/LogOutput'
import '../styles/commands.css'

/** A stable empty list, so a selector that has nothing to read does not churn. */
const NO_RECORDS: TaskRecord[] = []

const FILTERS: { value: 'all' | TaskState; label: string }[] = [
  { value: 'all', label: 'All statuses' },
  { value: 'running', label: 'Running' },
  { value: 'completed', label: 'Completed' },
  { value: 'failed', label: 'Failed' },
  { value: 'stopped', label: 'Stopped' },
  { value: 'interrupted', label: 'Interrupted' },
  { value: 'unrecorded', label: 'No result recorded' }
]

function moveRowFocus(event: KeyboardEvent<HTMLUListElement>): void {
  const rows = Array.from(
    event.currentTarget.querySelectorAll<HTMLElement>('[data-command-row]')
  )
  const index = rows.indexOf(document.activeElement as HTMLElement)
  const next = rowIndexAfterKey(event.key, index, rows.length)
  if (next === undefined) return
  event.preventDefault()
  rows[next]?.focus()
}

function commandTime(record: TaskRecord, now: number, language: AppLanguage): string {
  if (record.state === 'running') {
    return record.startedAt !== undefined
      ? formatElapsed(Math.max(0, now - record.startedAt), language)
      : ''
  }
  return record.durationMs !== undefined ? formatElapsed(record.durationMs, language) : ''
}

function exitText(record: TaskRecord, t: (text: string) => string): string {
  return record.state !== 'running' && record.exitCode !== undefined && record.exitCode !== 0
    ? `${t('exit')} ${record.exitCode}`
    : ''
}

/** One row of the index: the command, how it ended, and where it ran. */
const CommandRow = memo(function CommandRow({
  record,
  now,
  language,
  sessionName,
  onSelect
}: {
  record: TaskRecord
  now: number
  language: AppLanguage
  sessionName?: string
  onSelect: (target: TaskTarget) => void
}) {
  const t = useT()
  const Icon = toolIconOf(record.toolName, 'command')
  const stateLabel = t(TASK_STATE_LABEL[record.state])
  const time = commandTime(record, now, language)
  const exit = exitText(record, t)
  const meta = [
    sessionName,
    record.source === 'you' ? t('Your command') : '',
    time,
    exit
  ].filter(Boolean).join(' · ')
  const description = [record.command, stateLabel, meta].filter(Boolean).join(' · ')
  return (
    <li className="commands__item">
      <button
        type="button"
        className="commands__row"
        data-status={signalStatusOf(record.state)}
        data-state={record.state}
        data-command-row
        title={description}
        aria-label={description}
        onClick={() => onSelect(record.target)}
      >
        <span className="commands__tile" aria-hidden="true">
          <Icon size={13} strokeWidth={2} />
        </span>
        <span className="commands__row-copy">
          <span className="commands__row-command">{record.label}</span>
          {meta ? <span className="commands__row-meta">{meta}</span> : null}
        </span>
        <span className="commands__row-state">{stateLabel}</span>
      </button>
    </li>
  )
})

export const CommandsPanel = memo(function CommandsPanel({
  target,
  onSelect
}: {
  /** The command the page is reading; `null` is the index. */
  target: TaskTarget | null
  onSelect: (target: TaskTarget | null) => void
}) {
  const t = useT()
  const language = useAppStore((state) => state.settings.language ?? 'en')
  const activeKey = useAppStore((state) => draftKeyOf(state))
  const sessions = useAppStore((state) => state.sessions)
  const threadsToolsRevision = useAppStore((state) => target ? 0 : state.threadsToolsRevision)
  const activeToolsRevision = useAppStore((state) => target ? 0 : state.activeToolsRevision)
  const [scope, setScope] = useState<'conversation' | 'loaded'>('conversation')
  const activeRunSignature = useAppStore((state) => {
    if (target || scope !== 'conversation') return ''
    return `${state.run.settled ? 1 : 0}:${state.run.runId ?? ''}:${state.run.outcome ?? ''}`
  })
  const threadsMetaVersion = useAppStore((state) =>
    !target && scope === 'loaded' ? state.threadsMetaVersion : 0
  )
  const targetProgressRevision = useAppStore((state) => {
    if (!target) return 0
    return target.sessionKey === draftKeyOf(state)
      ? state.activeToolProgressRevision
      : state.threadsToolProgressRevision
  })
  const targetRunSignature = useAppStore((state) => {
    if (!target) return ''
    const thread = state.threads[target.sessionKey]
    const run = thread ? thread.run : target.sessionKey === draftKeyOf(state) ? state.run : undefined
    if (!run) return ''
    return `${run.settled ? 1 : 0}:${run.runId ?? ''}:${run.outcome ?? ''}`
  })
  const activeHistoryTruncated = useAppStore((state) => state.historyTruncated)
  const showToast = useAppStore((state) => state.showToast)
  const loadToolOutput = useAppStore((state) => state.loadToolOutput)
  const stopSession = useAppStore((state) => state.stopSession)
  const stopInlineCommands = useAppStore((state) => state.stopInlineCommands)
  const insertIntoComposer = useAppStore((state) => state.insertIntoComposer)

  const [filter, setFilter] = useState<'all' | TaskState>('all')
  const [limit, setLimit] = useState(50)
  const [copied, setCopied] = useState<'command' | 'output' | null>(null)
  const [stopping, setStopping] = useState<'run' | 'inline' | null>(null)
  const headingRef = useRef<HTMLHeadingElement>(null)
  const copyTimer = useRef<number | null>(null)

  const nameOf = useCallback(
    (key: string) => {
      const meta = sessionByFile(sessions, key)
      const label = (meta?.name || meta?.preview ||
        useAppStore.getState().threads[key]?.items.find((item) => item.kind === 'user')?.text || '')
        .replace(/\s+/g, ' ').trim()
      if (label) return label.length > 60 ? `${label.slice(0, 59)}…` : label
      const file = key.split(/[\\/]/).pop() ?? key
      return file.replace(/\.jsonl$/i, '')
    },
    [sessions]
  )

  // The index is recomputed only when work changed: tool and inline-command
  // lifecycles and run settlement bump these inputs; streamed text deltas do not.
  const allRecords = useMemo(() => {
    if (target) return NO_RECORDS
    const state = useAppStore.getState()
    if (scope === 'conversation') {
      return taskRecordsOfThread(state.items, {
        sessionKey: activeKey,
        settled: state.run.settled,
        runId: state.run.runId,
        outcome: state.run.outcome
      })
    }
    return taskRecordsAcrossThreads(state.threads)
  }, [
    target,
    scope,
    activeKey,
    threadsToolsRevision,
    activeToolsRevision,
    activeRunSignature,
    threadsMetaVersion
  ])

  const records = useMemo(
    () => taskIndex(filter === 'all' ? allRecords : allRecords.filter(record => record.state === filter)),
    [allRecords, filter]
  )
  const visible = useMemo(() => records.slice(0, limit), [records, limit])
  const sessionNames = useMemo(() => {
    if (scope !== 'loaded') return undefined
    const names = new Map<string, string>()
    for (const { target: { sessionKey } } of visible) {
      if (!names.has(sessionKey)) names.set(sessionKey, nameOf(sessionKey))
    }
    return names
  }, [scope, visible, nameOf])

  useEffect(() => {
    setLimit(50)
  }, [scope, filter, activeKey])

  // The reader's next keystroke belongs to the page they just opened, not to
  // the control that opened it.
  useEffect(() => {
    headingRef.current?.focus()
  }, [target?.sessionKey, target?.taskKey])

  useEffect(() => {
    return () => {
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
    }
  }, [])

  // The selected command reads its own thread only when tool progress, tool
  // lifecycle, or the target run's settle/outcome identity moves — never on
  // pure assistant text deltas.
  const threadRecords = useMemo(() => {
    if (!target) return NO_RECORDS
    const state = useAppStore.getState()
    const thread = state.threads[target.sessionKey]
    if (!thread && target.sessionKey !== draftKeyOf(state)) return NO_RECORDS
    const { items, run } = thread ?? state
    return taskRecordsOfThread(items, {
      sessionKey: target.sessionKey,
      settled: run?.settled,
      runId: run?.runId,
      outcome: run?.outcome
    })
  }, [target, targetProgressRevision, targetRunSignature, activeKey])
  const threadHistoryTruncated = useAppStore((state) => {
    if (!target) return false
    const thread = state.threads[target.sessionKey]
    if (thread) return Boolean(thread.historyTruncated)
    return target.sessionKey === draftKeyOf(state) ? Boolean(state.historyTruncated) : false
  })
  const selected = useMemo(() => findTaskRecord(threadRecords, target), [target, threadRecords])
  const now = useNow(1000, selected?.state === 'running' || visible.some(record => record.state === 'running'))

  const output = selected
    ? selected.state === 'running'
      ? selected.progress ?? ''
      : selected.result ?? ''
    : ''

  // A reopened conversation carries a preview; opening the command is the
  // reader asking for the rest. A failure offers its own retry below.
  useEffect(() => {
    if (!selected || !selected.resultTruncated) return
    if (selected.state === 'running') return
    if (selected.resultLoading || selected.resultLoadFailed) return
    void loadToolOutput(selected.target.sessionKey, selected.target.taskKey)
  }, [
    selected?.target.sessionKey,
    selected?.target.taskKey,
    selected?.resultTruncated,
    selected?.state,
    selected?.resultLoading,
    selected?.resultLoadFailed,
    loadToolOutput
  ])

  const copy = useCallback(
    async (kind: 'command' | 'output', text: string) => {
      try {
        await navigator.clipboard.writeText(text)
        setCopied(kind)
        if (copyTimer.current !== null) window.clearTimeout(copyTimer.current)
        copyTimer.current = window.setTimeout(() => setCopied(null), 1400)
      } catch {
        showToast(t('The clipboard is not available'), 'error')
      }
    },
    [showToast, t]
  )

  const reuse = useCallback(async () => {
    if (!selected) return
    const state = useAppStore.getState()
    if (selected.target.sessionKey !== draftKeyOf(state)) {
      const meta = sessionByFile(state.sessions, selected.target.sessionKey)
      if (meta) await state.selectSession(meta, 'task-commands')
    }
    insertIntoComposer(selected.command, 'append', selected.target.sessionKey)
  }, [selected, insertIntoComposer])

  const stopRun = useCallback(async () => {
    if (!selected || stopping !== null) return
    setStopping('run')
    try {
      await stopSession(selected.target.sessionKey)
    } finally {
      setStopping(null)
    }
  }, [selected, stopping, stopSession])

  const stopInline = useCallback(async () => {
    if (!selected || stopping !== null) return
    setStopping('inline')
    try {
      await stopInlineCommands(selected.target.sessionKey)
    } finally {
      setStopping(null)
    }
  }, [selected, stopping, stopInlineCommands])

  const back = useCallback(() => onSelect(null), [onSelect])

  if (selected) {
    const Icon = toolIconOf(selected.toolName, 'command')
    const stateLabel = t(TASK_STATE_LABEL[selected.state])
    const time = commandTime(selected, now, language)
    const exit = exitText(selected, t)
    const sessionName = nameOf(selected.target.sessionKey)
    const live = selected.state === 'running'
    return (
      <div className="commands commands--detail" data-state={selected.state}>
        <header className="commands__head">
          <button
            type="button"
            className="icon-btn commands__back"
            aria-label={t('Back')}
            title={t('Back')}
            onClick={back}
          >
            <ArrowLeft size={16} strokeWidth={1.8} aria-hidden="true" />
          </button>
          <h2 className="commands__title" ref={headingRef} tabIndex={-1}>
            {t('Command')}
          </h2>
        </header>
        <div className="commands__scroll">
          <div className="commands__state-line" data-status={signalStatusOf(selected.state)}>
            <span className="commands__tile" aria-hidden="true">
              <Icon size={13} strokeWidth={2} />
            </span>
            <StatusSignal />
            <span className="commands__state-word">{stateLabel}</span>
            {time ? <span className="commands__state-time">{time}</span> : null}
            {exit ? <span className="commands__state-exit">{exit}</span> : null}
            {selected.sessionOnly ? (
              <span className="commands__tag">{t('Session only')}</span>
            ) : null}
          </div>
          <p className="commands__source" title={selected.target.sessionKey}>
            {sessionName}
          </p>
          {threadHistoryTruncated ? (
            <p className="commands__note commands__note--history">
              {t('Only the recent part of this conversation was read; older commands are not in this index.')}
            </p>
          ) : null}

          <section className="commands__section">
            <h3 className="commands__section-title">{t('Input')}</h3>
            <pre className="commands__command">{selected.command}</pre>
          </section>

          <section className="commands__section">
            <div className="commands__section-head">
              <h3 className="commands__section-title">{t('Output')}</h3>
              {live ? <span className="commands__live">{t('Running')}</span> : null}
            </div>
            {output ? (
              <LogOutput
                key={JSON.stringify([selected.target.sessionKey, selected.target.taskKey])}
                text={output}
                className="commands__log"
                follow={live}
                lineCount={live ? selected.outputLines : undefined}
                appendOnly={live && selected.source === 'you'}
              />
            ) : (
              <p className="commands__empty">{t(live ? 'No output yet' : 'No output.')}</p>
            )}
            {selected.resultTruncated ? (
              <p className="commands__note">
                {selected.resultLoading
                  ? t('Loading the full output…')
                  : selected.resultLoadFailed ? (
                    <>
                      {t('The full output could not be loaded.')}{' '}
                      <button
                        type="button"
                        className="commands__link"
                        onClick={() =>
                          void loadToolOutput(selected.target.sessionKey, selected.target.taskKey, {
                            retry: true
                          })
                        }
                      >
                        {t('Try again')}
                      </button>
                    </>
                  ) : null}
              </p>
            ) : null}
            {selected.truncated ? (
              <p className="commands__note">
                {selected.fullOutputError
                  ? selected.fullOutputError
                  : t('The recorded output was truncated.')}
              </p>
            ) : null}
          </section>

          <div className="commands__actions">
            <button
              type="button"
              className="commands__action"
              onClick={() => void copy('command', selected.command)}
            >
              {copied === 'command' ? t('Copied') : t('Copy command')}
            </button>
            <button
              type="button"
              className="commands__action"
              disabled={!output}
              onClick={() => void copy('output', output)}
            >
              {copied === 'output' ? t('Copied') : t('Copy output')}
            </button>
            <button
              type="button"
              className="commands__action"
              onClick={() => {
                window.dispatchEvent(
                  new CustomEvent('pi:terminal-run', { detail: { command: selected.command } })
                )
              }}
            >
              {t('Run in terminal')}
            </button>
            <button type="button" className="commands__action" onClick={() => void reuse()}>
              {t('Reuse this command')}
            </button>
            {live && selected.source === 'agent' ? (
              <button
                type="button"
                className="commands__action commands__action--danger"
                disabled={stopping !== null}
                aria-busy={stopping === 'run' || undefined}
                data-busy={stopping === 'run' || undefined}
                title={t('Ends the whole run. The command is not resumed, and queued messages are cleared.')}
                onClick={() => void stopRun()}
              >
                {stopping === 'run' ? t('Stopping…') : t('Stop the run')}
              </button>
            ) : null}
            {live && selected.source === 'you' ? (
              <button
                type="button"
                className="commands__action commands__action--danger"
                disabled={stopping !== null}
                aria-busy={stopping === 'inline' || undefined}
                data-busy={stopping === 'inline' || undefined}
                title={t('Stops every inline command you started in this conversation. The run keeps going.')}
                onClick={() => void stopInline()}
              >
                {stopping === 'inline' ? t('Stopping…') : t('Stop your commands')}
              </button>
            ) : null}
          </div>
        </div>
      </div>
    )
  }

  if (target) {
    return (
      <div className="commands commands--missing">
        <header className="commands__head">
          <button
            type="button"
            className="icon-btn commands__back"
            aria-label={t('Back')}
            title={t('Back')}
            onClick={back}
          >
            <ArrowLeft size={16} strokeWidth={1.8} aria-hidden="true" />
          </button>
          <h2 className="commands__title" ref={headingRef} tabIndex={-1}>
            {t('Command')}
          </h2>
        </header>
        <p className="commands__empty">{t('This command is not in a loaded conversation.')}</p>
      </div>
    )
  }

  return (
    <div className="commands">
      <header className="commands__head">
        <h2 className="commands__title" ref={headingRef} tabIndex={-1}>
          {t('Commands')}
        </h2>
      </header>
      <div className="commands__toolbar">
        <div
          className="commands__scopes"
          role="group"
          aria-label={t('Commands')}
          onKeyDown={(event) => {
            if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
            const target = (event.target as HTMLElement | null)?.closest<HTMLButtonElement>('button')
            if (!target) return
            const buttons = Array.from(
              event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')
            )
            const current = buttons.indexOf(target)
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
            className="commands__scope"
            data-active={scope === 'conversation' || undefined}
            aria-pressed={scope === 'conversation'}
            onClick={() => setScope('conversation')}
          >
            {t('This conversation')}
          </button>
          <button
            type="button"
            className="commands__scope"
            data-active={scope === 'loaded' || undefined}
            aria-pressed={scope === 'loaded'}
            onClick={() => setScope('loaded')}
          >
            {t('Loaded conversations')}
          </button>
        </div>
        <div className="commands__filter">
          <Popover
            align="right"
            width={200}
            className="commands__filter-popover"
            renderTrigger={({ open, toggle }) => {
              const currentFilter = FILTERS.find((entry) => entry.value === filter) ?? FILTERS[0]
              return (
                <button
                  type="button"
                  className="commands__filter-btn"
                  aria-haspopup="listbox"
                  aria-expanded={open}
                  aria-label={`${t('Filter commands')}: ${t(currentFilter.label)}`}
                  onClick={toggle}
                  onKeyDown={(event) => handleListboxTriggerKeyDown(event, open, toggle)}
                >
                  <span className="commands__filter-label">{t(currentFilter.label)}</span>
                  <ChevronDown
                    size={13}
                    className="commands__filter-chevron"
                    data-open={open || undefined}
                    aria-hidden="true"
                  />
                </button>
              )
            }}
          >
            {(close) => (
              <div className="commands__filter-menu" role="listbox" aria-label={t('Filter commands')}>
                {FILTERS.map((entry) => (
                  <button
                    key={entry.value}
                    type="button"
                    role="option"
                    aria-selected={entry.value === filter}
                    className="commands__filter-option"
                    onClick={() => {
                      setFilter(entry.value)
                      close()
                    }}
                  >
                    <span className="commands__filter-option-label">{t(entry.label)}</span>
                    {entry.value === filter ? (
                      <Check size={13} className="commands__filter-check" aria-hidden="true" />
                    ) : null}
                  </button>
                ))}
              </div>
            )}
          </Popover>
        </div>
      </div>
      {scope === 'conversation' && activeHistoryTruncated ? (
        <p className="commands__note commands__note--history">
          {t('Only the recent part of this conversation was read; older commands are not in this index.')}
        </p>
      ) : null}
      {visible.length > 0 ? (
        <>
          <ul className="commands__list" onKeyDown={moveRowFocus}>
            {visible.map((record) => (
              <CommandRow
                key={`${record.target.sessionKey}:${record.target.taskKey}`}
                record={record}
                now={record.state === 'running' ? now : 0}
                language={language}
                sessionName={sessionNames?.get(record.target.sessionKey)}
                onSelect={onSelect}
              />
            ))}
          </ul>
          {records.length > visible.length ? (
            <button
              type="button"
              className="commands__more"
              onClick={() => setLimit((value) => value + 50)}
            >
              {t('Show more commands')}
            </button>
          ) : null}
          <p className="commands__note">{t('A command that ran for at least two seconds stays on this list.')}</p>
        </>
      ) : filter !== 'all' && allRecords.length > 0 ? (
        <p className="commands__empty">
          {t('No commands match the filter.')}{' '}
          <button type="button" className="commands__link" onClick={() => setFilter('all')}>
            {t('Clear the filter')}
          </button>
        </p>
      ) : (
        <p className="commands__empty">
          {t(
            scope === 'conversation'
              ? 'No commands in this conversation yet.'
              : 'No commands in the loaded conversations yet.'
          )}
        </p>
      )}
    </div>
  )
})
