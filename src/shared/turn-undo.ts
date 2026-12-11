export const TURN_UNDO_FILE_BYTES = 128 * 1024
export const TURN_UNDO_TOTAL_BYTES = 768 * 1024

/** A successful built-in tool's before and after bytes, recorded in its Pi result. */
export interface TurnUndoEdit {
  path: string
  before: string | null
  after: string
  /** Built-in edit's independently computed patch, used to verify the recorded change. */
  editPatch?: string
}

export interface TurnUndoFile {
  path: string
  current: string
  restored: string | null
}

export type TurnUndoPreview =
  | { ok: true; revision: string; changes: TurnUndoFile[] }
  | { ok: false; reason: 'conflict' | 'unavailable' | 'stale'; paths: string[]; error?: string }
