import type { ComposerDraft } from '../store/useAppStore'

/**
 * The composer's ghost-text suggestion, as a projection of three facts: the
 * prediction the main process produced, the conversation it belongs to, and
 * whether the box is still untouched. Nothing here calls the model — the
 * request, the acceptance and the clearing live in the store and the composer;
 * these are the rules they share, so a test can hold them without a DOM.
 */
export interface PromptPrediction {
  /** The conversation the suggestion was made for (a session file key). */
  key: string
  text: string
}

/** A suggestion belongs to an empty box: no prompt, chip, picture or attachment. */
export function composerDraftAcceptsPrediction(draft: ComposerDraft | undefined): boolean {
  if (!draft) return true
  if (draft.text.trim()) return false
  if (draft.command || draft.use || draft.image) return false
  if ((draft.images?.length ?? 0) > 0) return false
  if ((draft.files?.length ?? 0) > 0) return false
  return true
}

export interface PredictionVisibility {
  enabled: boolean
  prediction: PromptPrediction | undefined
  /** The composer's own conversation key (session file, or a draft key). */
  key: string
  /** The draft is empty — no text, chip, picture or attachment. */
  emptyDraft: boolean
  canCompose: boolean
  /** A run is live; the next message is a steer, not a new prompt to predict. */
  runActive: boolean
  /** A command or file list is open; the keys belong to it, not to the ghost. */
  listOpen: boolean
}

/** The suggestion text to draw behind the box, or an empty string for none. */
export function visiblePromptPrediction(input: PredictionVisibility): string {
  if (
    !input.enabled ||
    !input.key ||
    !input.emptyDraft ||
    !input.canCompose ||
    input.runActive ||
    input.listOpen
  ) {
    return ''
  }
  const prediction = input.prediction
  if (!prediction || prediction.key !== input.key) return ''
  return prediction.text.trim()
}

/**
 * Tab fills the suggestion into the box. The ghost is only ever drawn over an
 * empty draft, so text that arrived in the meantime (a paste, another window)
 * is left exactly as the reader wrote it instead of being overwritten.
 */
export function acceptPromptPrediction(text: string, suggestion: string): string {
  return text.trim() ? text : suggestion
}
