import {
  BookOpen,
  Bot,
  Camera,
  ClipboardList,
  Clock,
  FilePen,
  FilePlus,
  FileSearch,
  FileText,
  FolderOpen,
  Globe,
  ImagePlus,
  Keyboard,
  ListChecks,
  MessageCircleQuestion,
  Monitor,
  MousePointerClick,
  Plug,
  SquareTerminal,
  Target,
  Terminal,
  TextSearch,
  Users,
  Wrench
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { ASK_USER_TOOL_NAME, SKILL_TOOL_NAME } from '@shared/types'
import type { ToolSummaryTone } from './tool-renderers'

/**
 * The glyph a tool call wears, one drawing per kind of work.
 *
 * A row is read at a glance before its verb is: a file, a pen, a terminal, a
 * magnifier. The name-level registry goes one step further than the tone —
 * `write` draws a new page while `edit` draws a pen over an existing one, `ls`
 * opens a folder while `grep` searches text — so a long trace reads as a
 * sequence of different work rather than a pile of identical cards. The state
 * is the icon's other half: while the call runs the same glyph takes the
 * accent ink (see the running rules in `conversation-stream.css`), and when it
 * settles it returns to quiet ink, so what ran and what is running stay
 * distinguishable without reading a word.
 */

const NAME_ICONS: Record<string, LucideIcon> = {
  // Reading and walking the project.
  read: FileText,
  ls: FolderOpen,
  grep: TextSearch,
  find: FileSearch,
  // Changing files: a new page versus a pen on the existing one.
  write: FilePlus,
  edit: FilePen,
  // The two shells keep their own prompt glyphs.
  bash: SquareTerminal,
  powershell: Terminal,
  // Delegation: one worker, or a team of them.
  subagent: Bot,
  swarm_spawn: Users,
  swarm_task: Users,
  swarm_message: Users,
  swarm_collect: Users,
  swarm_status: Users,
  swarm_disband: Users,
  // Plans, goals, checklists and questions.
  desktop_todo: ListChecks,
  desktop_goal_finish: Target,
  desktop_schedule: Clock,
  exit_plan_mode: ClipboardList,
  [ASK_USER_TOOL_NAME]: MessageCircleQuestion,
  // A skill is an instruction book: the door the agent opens instead of
  // carrying every book in the prompt.
  [SKILL_TOOL_NAME]: BookOpen,
  // Drawing pictures.
  generate_image: ImagePlus,
  // A page, opened somewhere else.
  browser: Globe
}

/** A tone's glyph, for a batch of calls that shares it. */
const TONE_ICONS: Record<ToolSummaryTone, LucideIcon> = {
  read: FileText,
  edit: FilePen,
  command: SquareTerminal,
  search: TextSearch,
  subagent: Bot,
  plan: ClipboardList,
  computer: Monitor,
  image: ImagePlus,
  generic: Wrench
}

function str(value: unknown): string {
  if (value === undefined || value === null) return ''
  return typeof value === 'string' ? value : ''
}

/** A browser call wears the action: a page, a click, a key or a screenshot. */
function browserIcon(args: unknown): LucideIcon {
  const action = args && typeof args === 'object' ? str((args as { action?: unknown }).action) : ''
  if (action === 'screenshot') return Camera
  if (action === 'click' || action === 'scroll') return MousePointerClick
  if (action === 'type' || action === 'press') return Keyboard
  return Globe
}

/** The glyph for a `computer` call follows the action it performs. */
function computerIcon(args: unknown): LucideIcon {
  const action = args && typeof args === 'object' ? str((args as { action?: unknown }).action) : ''
  if (action === 'type' || action === 'key') return Keyboard
  if (action === 'screenshot') return Camera
  if (action === 'click' || action === 'move' || action === 'scroll' || action === 'drag') {
    return MousePointerClick
  }
  return Monitor
}

/**
 * The icon of one tool call, by its name.
 *
 * `tone` is the caller's `summarizeTool` reading — the registry never
 * re-derives it. MCP tools arrive namespaced (`mcp__server__tool`) and wear
 * the plug, the connection to somewhere else. An unknown name is a normal
 * outcome (a project extension), so it falls back to the tone's glyph rather
 * than a question mark: the tone still says what kind of work it was.
 */
export function toolIconOf(toolName: string, tone: ToolSummaryTone, args?: unknown): LucideIcon {
  if (toolName === 'computer') return computerIcon(args)
  if (toolName === 'browser') return browserIcon(args)
  const known = NAME_ICONS[toolName]
  if (known) return known
  if (toolName.startsWith('mcp__')) return Plug
  if (toolName.startsWith('todo')) return ListChecks
  if (toolName.startsWith('swarm_')) return Users
  return TONE_ICONS[tone] ?? Wrench
}

/** The glyph for a batch of calls, from the tone `activityHeadline` chose. */
export function toneIconOf(tone: ToolSummaryTone): LucideIcon {
  return TONE_ICONS[tone] ?? Wrench
}
