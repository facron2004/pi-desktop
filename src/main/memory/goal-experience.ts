import { GOAL_CONTINUE_CUSTOM_TYPE, TASK_MODE_STATUS_KEY, type GoalExperience } from '@shared/types'
import { containsSecret } from './redact'

// Transfer the approach and the conditions for testing it. Never transfer a
// goal, a command, a result body, its private operation key or a previous pass.
export function readGoalExperience(raw: unknown): GoalExperience | undefined {
  if (!raw || typeof raw !== 'object') return
  const item = raw as Record<string, unknown>
  const clean = (value: unknown, limit: number): string =>
    typeof value === 'string' && value.length <= limit && !containsSecret(value)
      ? value.replace(/[\s\p{Cc}]+/gu, ' ').trim() : ''
  const name = clean(item.name, 100)
  const check = clean(item.check, 160)
  const problem = clean(item.problem, 120)
  const appliesWhen = clean(item.appliesWhen, 120)
  if (!name || !check || (item.problem && !problem) || (item.appliesWhen && !appliesWhen)) return
  return { name, check, ...(problem ? { problem } : {}), ...(appliesWhen ? { appliesWhen } : {}) }
}

export function goalExperienceText(method: GoalExperience): string {
  return [method.problem, method.name, method.appliesWhen, method.check].filter(Boolean).join(' · ')
}

interface GoalCheckpoint {
  type: string
  customType?: unknown
  display?: unknown
  details?: { goalRound?: Work }
  data?: { goal?: { text?: unknown; work?: Work } }
}
interface Work {
  version?: unknown
  methods?: { effective?: unknown; ineffective?: unknown }
}

function sameLabel(left: string, right: string): boolean {
  const normalize = (value: string) => value.toLowerCase().replace(/[.!?。！？]+$/, '')
  return normalize(left) === normalize(right)
}

// Only the last checkpoint of each goal on the selected branch has authority.
// An older success can have been superseded or the goal explicitly deleted.
export function verifiedGoalExperiences(branch: readonly GoalCheckpoint[]): GoalExperience[] {
  let current: { text: string; work?: Work } | undefined
  let kept: GoalExperience[] = []
  function finish() {
    const work = current?.work
    if (work?.version !== 1 || !work.methods) return
    const read = (items: unknown) => Array.isArray(items) ? items.slice(0, 6).flatMap(item => {
      if (typeof item?.evidence !== 'string' || !item.evidence.trim()) return []
      const method = readGoalExperience(item)
      return method ? [method] : []
    }) : []
    const confirmed = read(work.methods.effective)
    const replaced = [...confirmed, ...read(work.methods.ineffective)]
    kept = [...confirmed, ...kept.filter(old => !replaced.some(method =>
      sameLabel(old.name, method.name) && sameLabel(old.check, method.check) &&
      (!old.problem || !method.problem || sameLabel(old.problem, method.problem))
    ))].slice(0, 6)
  }
  for (const entry of branch) {
    if (entry.type === 'custom' && entry.customType === TASK_MODE_STATUS_KEY) {
      const goal = entry.data?.goal
      if (typeof goal?.text !== 'string' || !goal.text.trim()) { current = undefined; continue }
      if (current && (current.text !== goal.text || (!goal.work && current.work))) finish()
      current = { text: goal.text, work: goal.work }
    } else if (current && entry.type === 'custom_message' && entry.display === false &&
        entry.customType === GOAL_CONTINUE_CUSTOM_TYPE && entry.details?.goalRound?.version === 1) {
      current.work = entry.details.goalRound
    }
  }
  finish()
  return kept
}
