import { memo } from 'react'
import { CircleAlert } from 'lucide-react'
import type { ToolItem } from '../../lib/thread'
import { toneIconOf } from '../../lib/tool-icons'
import { useT } from '../../lib/i18n'
import { activityHeadline } from '../ToolGroup'

/**
 * The one line a folded turn keeps about its work.
 *
 * Codex closes a turn on the answer's run time and a short verb phrase —
 * "编辑了文件 · 运行了命令" — so a settled answer still says what the agent
 * did without opening the execution record. Pi folds the tool rows themselves
 * (the run summary is the door back in); this is the caption that keeps the
 * turn's shape readable while they are hidden. It is a caption, not a second
 * disclosure: the run summary owns the toggle, so this row adds no Tab stop.
 */
export const TurnActivity = memo(function TurnActivity({ tools }: { tools: ToolItem[] }) {
  const t = useT()
  if (tools.length === 0) return null
  const activity = activityHeadline(tools, t)
  const Icon = activity.status === 'error' ? CircleAlert : toneIconOf(activity.tone)
  // A settled batch speaks in verbs ("Edited file · Ran command"); a batch
  // that failed or never ran has no verb phrase of its own, so the caption
  // names its calls instead ("1 file read · 1 failed call") rather than
  // falling back to the group head's generic "Activity".
  const label = activity.status === 'ok' ? activity.label : activity.summary || activity.label
  return (
    <div className="turn-activity" data-status={activity.status}>
      <span className="turn-activity__icon" aria-hidden="true">
        <Icon size={13} />
      </span>
      <span className="turn-activity__label">{label}</span>
      {activity.failedCount > 0 ? (
        <span className="turn-activity__failure">
          {t(`${activity.failedCount} ${activity.failedCount === 1 ? 'failed call' : 'failed calls'}`)}
        </span>
      ) : null}
    </div>
  )
})
