import { memo, useEffect, useState } from 'react'
import { Play, Settings2, Square, Trash2 } from 'lucide-react'
import {
  MAX_CHECK_COMMAND_LENGTH, MAX_CHECK_NAME_LENGTH, MAX_PROJECT_CHECKS, normalizeProjectChecks,
  type ProjectCheck, type ProjectCheckLog, type ProjectCheckResult, type ProjectChecksSnapshot
} from '@shared/project-checks'
import type { Workspace } from '@shared/types'
import { draftKeyOf, resolveThreadKey, useAppStore } from '../store/useAppStore'
import { stripAnsi } from '../lib/ansi'
import { errorTextOr } from '../lib/ipc-error'
import { useT } from '../lib/i18n'
import { lastLines } from '../lib/log-output'
import { samePath } from '../lib/path'
import { ConfirmDialog } from './ConfirmDialog'
import { LogOutput } from './conversation/LogOutput'
import '../styles/project-checks.css'

const NO_CHECKS: ProjectCheck[] = []
const EMPTY_SNAPSHOT: ProjectChecksSnapshot = { results: {} }
const CHECK_LABELS = {
  running: 'Running',
  stopping: 'Stopping…',
  stopped: 'Stopped',
  passed: 'Passed',
  failed: 'Failed',
  stale: 'Needs rerun'
} as const
const STALE_LABELS = {
  changedDuringRun: 'The workspace changed while this check was running.',
  changedAfterRun: 'The workspace changed after this check finished.',
  unverified: 'Pi could not verify the workspace state.'
} as const
const CHECK_DRAFT_MAX_LINES = 120
const CHECK_DRAFT_MAX_CHARS = 6000

function EditChecksDialog({ workspace, onClose }: { workspace: Workspace; onClose: () => void }) {
  const t = useT()
  const updateSettings = useAppStore(state => state.updateSettings)
  const [draft, setDraft] = useState(workspace.checks ?? NO_CHECKS)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const valid = normalizeProjectChecks(draft)
  const blank = draft.some(item => !item.name.trim() || !item.command.trim())

  const save = async () => {
    if (saving || valid.length !== draft.length) return
    setError('')
    setSaving(true)
    try {
      const { workspaces } = await window.pi.settings.get()
      const registered = workspaces.find(item => item.id === workspace.id)
      if (!registered || !samePath(registered.path, workspace.path)) {
        setError('The project folder changed before the checks could be saved.')
        return
      }
      if (JSON.stringify(registered.checks ?? []) !== JSON.stringify(workspace.checks ?? [])) {
        setError('The saved checks changed. Reopen this dialog to edit the latest list.')
        return
      }
      await updateSettings({
        workspaces: workspaces.map(item => item.id === workspace.id ? { ...item, checks: valid } : item)
      }, { workspaces })
      onClose()
    } catch (error) {
      setError(errorTextOr(error, 'Could not save the project checks.'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <ConfirmDialog
      className="modal--project-checks"
      title={t('Configure project checks')}
      body={t('Commands run in this project’s primary folder using the system shell.')}
      detail={error ? t(error) : blank ? t('Each check needs a name and a command.') : undefined}
      confirmLabel={saving ? 'Saving…' : 'Save'}
      confirmDisabled={saving || valid.length !== draft.length}
      confirmBusy={saving}
      onConfirm={() => void save()}
      onCancel={() => { if (!saving) onClose() }}
    >
      <div className="project-checks__editor">
        {draft.map((check, index) => (
          <div key={check.id} className="project-checks__fields">
            <label>
              <span>{t('Check name')}</span>
              <input value={check.name} maxLength={MAX_CHECK_NAME_LENGTH} placeholder={t('Unit tests')}
                onChange={event => setDraft(current => current.map(item => item.id === check.id
                  ? { ...item, name: event.target.value } : item))} />
            </label>
            <label>
              <span>{t('Command')}</span>
              <input className="project-checks__command" value={check.command} maxLength={MAX_CHECK_COMMAND_LENGTH}
                placeholder="npm test" spellCheck={false}
                onChange={event => setDraft(current => current.map(item => item.id === check.id
                  ? { ...item, command: event.target.value } : item))} />
            </label>
            <button type="button" className="icon-btn project-checks__remove"
              aria-label={`${t('Remove check')} ${check.name || index + 1}`}
              onClick={() => setDraft(current => current.filter(item => item.id !== check.id))}>
              <Trash2 size={15} />
            </button>
          </div>
        ))}
        <button type="button" className="btn btn--sm" disabled={draft.length >= MAX_PROJECT_CHECKS}
          onClick={() => setDraft(current => [...current, { id: crypto.randomUUID(), name: '', command: '' }])}>
          {t('Add check')}
        </button>
      </div>
    </ConfirmDialog>
  )
}

function CheckLogDialog({ workspace, check, result, onStop, onClose, onAddedToComposer }: {
  workspace: Workspace
  check: ProjectCheck
  result: ProjectCheckResult | undefined
  onStop: (check: ProjectCheck, result: ProjectCheckResult) => void
  onClose: () => void
  onAddedToComposer?: () => void
}) {
  const t = useT()
  const [targetKey] = useState(() => draftKeyOf(useAppStore.getState()))
  const [loaded, setLoaded] = useState<{ runId: string; finishedAt?: number; command: string; log: ProjectCheckLog | null }>()
  const { id, path } = workspace
  const { id: checkId, command } = check
  const running = result?.status === 'running' || result?.status === 'stopping'
  const runId = result?.runId
  const finishedAt = result?.finishedAt
  const current = loaded?.runId === runId && loaded?.finishedAt === finishedAt && loaded?.command === command
    ? loaded : undefined
  const log = current?.log
  const detail = result ? [
    t(CHECK_LABELS[result.status]),
    result.exitCode != null ? `${t('exit')} ${result.exitCode}` : '',
    result.staleReason ? t(STALE_LABELS[result.staleReason]) : ''
  ].filter(Boolean).join(' · ') : undefined

  useEffect(() => {
    if (!runId) return
    let active = true
    let timer: number | undefined
    const read = async () => {
      try {
        const next = await window.pi.projectChecks.log(id, path, checkId, runId)
        if (active) setLoaded({ runId, finishedAt, command, log: next })
      } catch {
        if (active) setLoaded({ runId, finishedAt, command, log: null })
      }
      if (active && running) timer = window.setTimeout(() => void read(), 750)
    }
    void read()
    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [id, path, checkId, command, runId, running, finishedAt])

  const addToComposer = () => {
    if (!log || !detail || running) return
    const state = useAppStore.getState()
    const key = resolveThreadKey(draftKeyOf(state))
    if (!key || key !== resolveThreadKey(targetKey) || state.workspace?.id !== id || !samePath(state.workspace.path, path)) {
      state.showToast('The conversation changed. Reopen the check log to add it.', 'warning')
      return
    }
    // A draft beginning with ! or / can execute as a command on submit.
    if (/^[!/]/.test(state.drafts[key]?.text.trimStart() ?? '')) {
      state.showToast('Finish the command draft before adding the check log.', 'warning')
      return
    }

    const output = stripAnsi(log.output).replace(/\r\n?/g, '\n').trimEnd()
    const excerpt = Array.from(lastLines(output, CHECK_DRAFT_MAX_LINES)).slice(-CHECK_DRAFT_MAX_CHARS).join('')
    const indent = (text: string) => text.replace(/^/gm, '    ')
    state.insertIntoComposer([
      `${t('Project checks')} · ${check.name}\n${detail}`,
      `${t('Command')}\n\n${indent(check.command)}`,
      t('Check log'),
      log.truncated || excerpt.length < output.length ? t('Showing the end of the check log.') : '',
      excerpt ? indent(excerpt) : t('No output.')
    ].filter(Boolean).join('\n\n'), 'append', key)
    onClose()
    onAddedToComposer?.()
    state.showToast('Added to the composer')
    requestAnimationFrame(() => {
      if (resolveThreadKey(draftKeyOf(useAppStore.getState())) === resolveThreadKey(key) &&
          !document.querySelector('[aria-modal="true"]')) {
        window.dispatchEvent(new CustomEvent('pi:focus-composer', { detail: { target: 'main' } }))
      }
    })
  }

  const confirmLabel = running ? (result?.status === 'stopping' ? 'Stopping…' : 'Stop check') : 'Add check log to composer'
  const logPlaceholder = !current ? 'Loading…' : !log ? 'Could not read the check log.' : running ? 'No output yet' : 'No output.'

  return (
    <ConfirmDialog className="modal--project-checks" title={check.name} body={t('Check log')}
      detail={detail}
      confirmLabel={confirmLabel}
      confirmDisabled={running ? result?.status === 'stopping' : !log}
      confirmBusy={result?.status === 'stopping'}
      cancelLabel="Close" onConfirm={() => {
        if (!running) addToComposer()
        else if (result?.status === 'running') onStop(check, result)
      }}
      onCancel={onClose}>
      <pre className="project-checks__log-command">{check.command}</pre>
      {log?.truncated ? <p className="confirm__detail">{t('Showing the end of the check log.')}</p> : null}
      {log?.output ? <LogOutput text={log.output} /> :
        <p className="confirm__detail">{t(logPlaceholder)}</p>}
    </ConfirmDialog>
  )
}

export const ProjectChecks = memo(function ProjectChecks({ workspace, allowConfigure = true, onAddedToComposer }: {
  workspace: Workspace
  allowConfigure?: boolean
  onAddedToComposer?: () => void
}) {
  const t = useT()
  const showToast = useAppStore(state => state.showToast)
  const [snapshot, setSnapshot] = useState<ProjectChecksSnapshot | null>()
  const { results, batch } = snapshot ?? EMPTY_SNAPSHOT
  const [editing, setEditing] = useState(false)
  const [logId, setLogId] = useState<string>()
  const [starting, setStarting] = useState<{ checkId?: string }>()
  const [refresh, setRefresh] = useState(0)
  const { path, id } = workspace
  const checks = workspace.checks ?? NO_CHECKS
  const batchActive = Boolean(batch)
  const running = starting !== undefined || batchActive || Object.values(results).some(result =>
    result.status === 'running' || result.status === 'stopping'
  )
  const logCheck = checks.find(check => check.id === logId)
  const hasChecks = checks.length > 0
  const startingAll = starting !== undefined && starting.checkId === undefined

  useEffect(() => {
    if (!hasChecks && !batchActive) return
    let active = true
    let timer: number | undefined
    const read = async () => {
      try {
        if (document.visibilityState !== 'hidden') {
          const next = await window.pi.projectChecks.list(id, path)
          if (active) setSnapshot(next)
        }
      } catch {
        // A project can be removed while the rail is open.
        if (active) setSnapshot(null)
      }
      if (active) timer = window.setTimeout(() => void read(), running ? 1000 : 3000)
    }
    void read()
    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [id, path, hasChecks, batchActive, running, refresh, checks])

  const start = async (check?: ProjectCheck) => {
    if (running) return
    setStarting({ checkId: check?.id })
    try {
      if (check) await window.pi.projectChecks.run(id, path, check.id)
      else await window.pi.projectChecks.runAll(id, path)
    } catch (error) {
      showToast(t(errorTextOr(error, 'Could not run the project check.')), 'error')
    } finally {
      setStarting(undefined)
      setRefresh(value => value + 1)
    }
  }

  const stop = async (check: ProjectCheck, result: ProjectCheckResult) => {
    try {
      await window.pi.projectChecks.stop(id, path, check.id, result.runId)
    } catch (error) {
      showToast(t(errorTextOr(error, 'Could not stop the project check.')), 'error')
    } finally {
      setRefresh(value => value + 1)
    }
  }

  const stopAll = async () => {
    if (!batch || batch.stopping) return
    try {
      await window.pi.projectChecks.stopAll(id, path, batch.runId)
    } catch (error) {
      showToast(t(errorTextOr(error, 'Could not stop the project check.')), 'error')
    } finally {
      setRefresh(value => value + 1)
    }
  }

  return (
    <>
      {checks.length > 1 || batch ? (
        <button type="button" className="task-panel__row" disabled={batch ? batch.stopping : running}
          aria-busy={startingAll || batch?.stopping || undefined}
          onClick={() => batch ? void stopAll() : void start()}>
          {batch ? <Square size={14} className="task-panel__row-icon" /> : <Play size={14} className="task-panel__row-icon" />}
          <span className="task-panel__row-label">
            {t(batch ? (batch.stopping ? 'Stopping…' : 'Stop all checks') : (startingAll ? 'Running' : 'Run all checks'))}
          </span>
        </button>
      ) : null}
      {hasChecks ? (
        <ul className="project-checks__list">
          {checks.map(check => {
            const result = Object.hasOwn(results, check.id) ? results[check.id] : undefined
            const status = result?.status === 'stopping' ? 'stopping' :
              starting?.checkId === check.id ? 'running' : result?.status
            const queued = batch?.queuedIds.includes(check.id)
            const statusLabel = queued ? 'Queued' : status ? CHECK_LABELS[status] :
              snapshot === null ? 'Unavailable' : snapshot ? 'Not run' : 'Loading…'
            // `starting` paints the row as running before the process exists, so
            // the button must not offer a stop that cannot be pressed yet.
            const launching = starting?.checkId === check.id && result?.status !== 'running' && result?.status !== 'stopping'
            const showStop = result?.status === 'running' || result?.status === 'stopping'
            const actionLabel = result?.status === 'stopping'
              ? t('Stopping…')
              : launching
                ? t('Running')
                : showStop
                  ? t('Stop check')
                  : t('Run check')
            return (
              <li key={check.id} className="project-checks__row">
                <button type="button" className="project-checks__name" title={check.command}
                  disabled={!result} onClick={() => setLogId(check.id)}>
                  <span>{check.name}</span>
                  <small data-status={queued ? 'queued' : status} role="status">
                    {t(statusLabel)}
                  </small>
                </button>
                <button type="button" className="icon-btn" aria-label={`${actionLabel} ${check.name}`}
                  aria-busy={launching || result?.status === 'stopping' || undefined}
                  title={actionLabel} disabled={launching || (showStop ? result?.status !== 'running' : running)}
                  onClick={() => showStop && result ? void stop(check, result) : void start(check)}>
                  {showStop ? <Square size={14} /> : <Play size={14} />}
                </button>
              </li>
            )
          })}
        </ul>
      ) : null}
      {allowConfigure ? (
        <button type="button" className="task-panel__row" disabled={running} onClick={() => setEditing(true)}>
          <Settings2 size={14} className="task-panel__row-icon" />
          <span className="task-panel__row-label">{t('Configure project checks')}</span>
        </button>
      ) : null}
      {editing ? <EditChecksDialog workspace={workspace} onClose={() => setEditing(false)} /> : null}
      {logCheck ? <CheckLogDialog key={logCheck.id} workspace={workspace} check={logCheck}
        result={results[logCheck.id]} onStop={(check, result) => void stop(check, result)}
        onClose={() => setLogId(undefined)} onAddedToComposer={onAddedToComposer} /> : null}
    </>
  )
})
