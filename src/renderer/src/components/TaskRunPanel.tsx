import { memo } from 'react'
import type { ToolItem } from '../lib/thread'
import { BACKGROUND_COMMAND_LABEL } from '../lib/task-panel'
import { formatElapsed } from '../lib/elapsed'
import { toolIconOf } from '../lib/tool-icons'
import { useNow } from '../hooks/useNow'
import { useAppStore } from '../store/useAppStore'
import { useT } from '../lib/i18n'
import { StatusSignal } from './StatusSignal'
import { LogOutput } from './conversation/LogOutput'
import '../styles/task-run.css'

function commandOf(item: ToolItem): string {
  const command = item.args.command
  return typeof command === 'string' ? command : ''
}

function durationOf(item: ToolItem): number | undefined {
  if (typeof item.durationMs === 'number') return item.durationMs
  if (item.startedAt !== undefined && item.finishedAt !== undefined) {
    return Math.max(0, item.finishedAt - item.startedAt)
  }
  return undefined
}

/**
 * One background task's input and output, in the tool panel.
 *
 * The rail's rows are a glance; this page is the reading. It shows the exact
 * command Pi ran (the input) and the tool's newest output — the partial result
 * while it runs, the result once it ended — with the same traffic-light signal
 * the row wears. The conversation's rule still holds: the transcript is the
 * full record, so the page offers the door back to it instead of growing a
 * second transcript.
 */
export const TaskRunPanel = memo(function TaskRunPanel({ taskId }: { taskId: string | null }) {
  const t = useT()
  const language = useAppStore((state) => state.settings.language ?? 'en')
  const item = useAppStore((state) => {
    if (!taskId) return undefined
    const found = state.items.find((entry) => entry.kind === 'tool' && entry.id === taskId)
    return found?.kind === 'tool' ? found : undefined
  })
  const running = item?.status === 'running'
  const now = useNow(1000, running)
  if (!item) {
    return (
      <div className="task-run task-run--empty">
        <p className="task-run__empty">{t('This background task is not in this conversation.')}</p>
      </div>
    )
  }
  const Icon = toolIconOf(item.toolName, 'command')
  const stateLabel =
    item.status === 'proposed' ? t('Not run') : t(BACKGROUND_COMMAND_LABEL[item.status])
  const command = commandOf(item)
  const elapsed = running
    ? item.startedAt !== undefined
      ? Math.max(0, now - item.startedAt)
      : undefined
    : durationOf(item)
  const time = elapsed !== undefined ? formatElapsed(elapsed, language) : ''
  const exit =
    item.status === 'error' && item.exitCode !== undefined && item.exitCode !== 0
      ? `${t('exit')} ${item.exitCode}`
      : ''
  const output = running ? item.progress : item.result
  const reveal = () => {
    window.dispatchEvent(new CustomEvent('pi:reveal-tool-call', { detail: { toolId: item.id } }))
  }
  return (
    <div className="task-run" data-status={item.status}>
      <header className="task-run__head">
        <span className="task-run__tile" aria-hidden="true">
          <Icon size={14} strokeWidth={2} />
        </span>
        <StatusSignal />
        <span className="task-run__state">{stateLabel}</span>
        {time ? <span className="task-run__time">{time}</span> : null}
        {exit ? <span className="task-run__exit">{exit}</span> : null}
        <button type="button" className="task-run__action" onClick={reveal}>
          {t('Show in conversation')}
        </button>
      </header>
      <div className="task-run__body">
        <section className="task-run__section">
          <h2 className="task-run__section-title">{t('Input')}</h2>
          {command ? (
            <pre className="task-run__command">{command}</pre>
          ) : (
            <p className="task-run__empty">{t('No input.')}</p>
          )}
        </section>
        <section className="task-run__section">
          <h2 className="task-run__section-title">{t('Output')}</h2>
          {output ? (
            <LogOutput text={output} className="task-run__log" />
          ) : (
            <p className="task-run__empty">{t(running ? 'No output yet' : 'No output.')}</p>
          )}
        </section>
      </div>
    </div>
  )
})
