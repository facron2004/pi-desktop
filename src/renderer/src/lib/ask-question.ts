import { ASK_USER_TOOL_NAME } from '@shared/types'
import { askChoiceOf, type AskChoice } from '@shared/ask-choice'
import type { ToolItem } from './thread'

/**
 * One choice a question offered, as the record reads it.
 *
 * The label is the reader's words, without the `(Recommended)` marker the model
 * wrote to say which one it would pick; `recommended` is that marker, kept as a
 * fact of its own so the record can say "this was the recommendation" long
 * after the choice is no longer on screen.
 */
export interface AskOption extends AskChoice {
  /** The string Pi was told, marker included: the value a select answered. */
  value: string
  /** The reader picked this one. */
  chosen: boolean
}

/**
 * The question a `desktop_ask_user` call asked, and the answer it got.
 *
 * The card that asks it offers the choices *and* a line for answering in the
 * reader's own words (DSH's ask card does the same), and both come back as the
 * select's value. A reply that is not one of the offered labels is therefore
 * still an answer — `custom` says so — and the record has to show it, because
 * the options alone would not say what the reader decided.
 */
export interface AskQuestionDetail {
  question: string
  options: AskOption[]
  /** The chosen label, or the words the reader typed. */
  answer: string | null
  /** The answer was typed rather than picked from the options. */
  custom: boolean
  /** A result exists, so a pending question is never described as declined. */
  answered: boolean
  /** The recommendation the model wrote, when it named one. */
  recommended: string | null
}

/**
 * Read a question call for the transcript.
 *
 * The options come from the call's own arguments when the result carries no
 * details yet — a call that is still waiting, or one whose process died before
 * it answered. They are also what the question card reads while the question is
 * live, so a marker means the same thing in both places.
 */
export function askQuestionDetail(item: ToolItem): AskQuestionDetail | null {
  if (item.toolName !== ASK_USER_TOOL_NAME) return null
  const details = item.details && typeof item.details === 'object'
    ? (item.details as { question?: unknown; options?: unknown; answer?: unknown; custom?: unknown; recommended?: unknown })
    : undefined
  const rawOptions = Array.isArray(details?.options)
    ? details.options
    : Array.isArray(item.args?.options)
      ? item.args.options
      : []
  const labels = rawOptions.filter(
    (option): option is string => typeof option === 'string' && Boolean(option.trim())
  )
  const question = typeof details?.question === 'string'
    ? details.question.trim()
    : typeof item.args?.question === 'string'
      ? item.args.question.trim()
      : ''
  if (!question && labels.length === 0) return null
  const picked = typeof details?.answer === 'string' && details.answer ? details.answer : null
  const answered = details !== undefined && 'answer' in details
  // The record names the recommendation itself; a label marker is only the
  // fallback for a call whose details were written before that field existed.
  const recorded = typeof details?.recommended === 'string' ? details.recommended : null
  // The picked row is matched on the option's own string, before the marker is
  // stripped: two labels that read the same once stripped are still two
  // different options, and only the one the client sent back was chosen.
  // One recommendation at most: the card tags a single row, and a record with
  // two marked options (hand-written, or written before the tool refused a
  // second marker) still names one advised choice.
  let recommendedSeen = false
  const options: AskOption[] = labels.map((option) => {
    const choice = askChoiceOf(option)
    const recommended =
      !recommendedSeen && (recorded !== null ? choice.label === recorded : choice.recommended)
    if (recommended) recommendedSeen = true
    return {
      value: option,
      label: choice.label,
      recommended,
      chosen: picked !== null && picked === option
    }
  })
  const chosen = options.find((option) => option.chosen)
  // Older records carry no `custom` flag: an answer outside the offered labels
  // was typed by definition.
  const custom = picked !== null && (details?.custom === true || chosen === undefined)
  const answer = picked === null ? null : chosen?.label ?? picked
  return {
    question,
    options,
    answer,
    custom,
    answered,
    recommended: options.find((option) => option.recommended)?.label ?? null
  }
}

