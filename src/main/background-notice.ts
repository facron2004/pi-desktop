/**
 * The rule for a long shell command's own system notice.
 *
 * A run's settle already has a toast. A shell command that ran for ten seconds
 * is the other thing a reader who left the window wants to hear about: it ends
 * while the run is still going, and the next model request may be minutes away.
 * The rule is pure so the threshold, the focus gate and the words can be read
 * without an Electron Notification.
 */

/** How long a shell command must run before it earns its own notice. */
export const BACKGROUND_COMMAND_NOTIFY_MIN_MS = 10_000

export interface ShellEndNoticeInput {
  toolName: string
  /** Pi's monotonic reading of `execute()`; absent when the tool did not run. */
  durationMs?: number
  /** The conversation's run is still live when the command ends. */
  runActive: boolean
  notificationsEnabled: boolean
  /** The window is focused, so the reader is already watching. */
  windowFocused: boolean
}

/**
 * Whether this end of a tool call is a command notice: a shell call, ten
 * seconds or longer, during a live run, in a window nobody is looking at, with
 * desktop notifications on.
 */
export function shouldNotifyShellEnd(input: ShellEndNoticeInput): boolean {
  return (
    (input.toolName === 'bash' || input.toolName === 'powershell') &&
    input.durationMs !== undefined &&
    input.durationMs >= BACKGROUND_COMMAND_NOTIFY_MIN_MS &&
    input.runActive &&
    input.notificationsEnabled &&
    !input.windowFocused
  )
}

/** The command as one bounded line, the way a notification body can carry it. */
export function shellCommandLabel(command: string): string {
  const text = command.replace(/\s+/g, ' ').trim()
  return text.length > 100 ? `${text.slice(0, 99)}…` : text
}

/**
 * A command's notice reads as the command, never as the run. "Run finished"
 * here would be a lie: the agent is still working on what may be a much longer
 * task.
 */
export function shellEndNotice(command: string, failed: boolean, chinese: boolean): {
  heading: string
  body: string
} {
  const heading = failed
    ? chinese ? '命令失败' : 'Command failed'
    : chinese ? '命令已完成' : 'Command finished'
  const detail = shellCommandLabel(command)
  return { heading, body: detail ? `${heading} · ${detail}` : heading }
}
