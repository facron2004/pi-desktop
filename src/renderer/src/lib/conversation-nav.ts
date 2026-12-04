/**
 * Moving from one conversation to the next with the keyboard.
 *
 * The list is whatever the caller is walking — the conversation rows the
 * sidebar is drawing, in the order they are drawn — so the step follows a
 * project fold, a pin or the archived filter exactly as the reader sees it.
 * The list wraps at both ends; an active conversation that is not in the list
 * starts at the first row going forward and the last row going back.
 */

export type ConversationStep = 1 | -1

export function neighbourConversation(
  files: readonly string[],
  active: string | null | undefined,
  step: ConversationStep
): string | undefined {
  if (files.length === 0) return undefined
  const index = active ? files.indexOf(active) : -1
  if (index === -1) return step > 0 ? files[0] : files[files.length - 1]
  const next = (index + step + files.length) % files.length
  return files[next]
}
