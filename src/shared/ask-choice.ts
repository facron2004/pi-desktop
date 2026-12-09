/**
 * The recommended-choice marker a model writes into a question option.
 *
 * Pi's `select` hands the client one bare string per option, and an extension
 * has nowhere else to put a recommendation: Codex solves the same problem by
 * telling the model to put its recommendation first and to end that label with
 * `(Recommended)`. The marker therefore travels inside the option text — which
 * is also the value the agent receives back — so every surface that *draws* an
 * option reads it off here and keeps the label clean.
 *
 * One reader for all of them: the question card, the transcript's record of the
 * answer and the remote phone. A second copy of this rule is how the card and
 * the record would start disagreeing about what the reader chose.
 */
export interface AskChoice {
  /** The choice as it should be read, without the marker. */
  label: string
  /** The model recommended this choice. */
  recommended: boolean
}

/**
 * A trailing marker in either language the UI is written in.
 *
 * Only the end of the label counts: a choice whose own text merely mentions
 * recommending something ("Recommend the fix") is not a recommendation.
 */
const RECOMMENDED_MARKER = /\s*[（(]\s*(?:recommended|recommend|推荐)\s*[)）]\s*$/i

/**
 * The marker pattern as source text, so the Pi-side reader can be generated
 * from the same rule instead of re-typing it.
 *
 * `desktop_ask_user` runs inside Pi and cannot import this module, so
 * `task-modes.ts` interpolates this string into the extension it generates. One
 * pattern, two engines — a second copy is how the card and the tool would start
 * disagreeing about what a recommendation is.
 */
export const RECOMMENDED_MARKER_SOURCE = RECOMMENDED_MARKER.source

/** Read one option string back into its label and whether it was recommended. */
export function askChoiceOf(option: string): AskChoice {
  const text = option.trim()
  const match = RECOMMENDED_MARKER.exec(text)
  if (!match) return { label: text, recommended: false }
  const label = text.slice(0, match.index).trim()
  // A label that is nothing but the marker says nothing once it is stripped:
  // the row would read as an empty choice, so the text stays as it came.
  if (!label) return { label: text, recommended: false }
  return { label, recommended: true }
}

/** The label a reader should see for an option, marker removed. */
export function askChoiceLabel(option: string): string {
  return askChoiceOf(option).label
}
