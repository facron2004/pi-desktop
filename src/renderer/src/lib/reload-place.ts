import { samePath } from './path'

/**
 * The place a window was reading, so a reload can come back to it.
 *
 * A window reload is not a launch: the crash recovery reloads a window whose
 * renderer died, and a reader can ask for one. Both used to come back on a
 * brand-new chat, because the start always opens the project and never the
 * conversation — and a run that was streaming when the window went away kept
 * writing into a transcript nobody could see any more (the in-app Browser page
 * dying with the reload is what made the agent's next `browser reload` answer
 * "The in-app Browser page is closed."). The record lives in `sessionStorage`:
 * it survives a reload of the same window and dies with the window, which is
 * exactly the difference between "the same window came back" and "the app was
 * launched".
 */
export interface ReloadPlace {
  version: 1
  /** The project the conversation belongs to, or null for a projectless chat. */
  workspace: string | null
  /** The conversation on screen, when Pi had written it to disk. */
  sessionFile: string | null
  /** The draft (new chat) on screen, before it had a session file. */
  draftId: string | null
}

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

export const RELOAD_PLACE_KEY = 'pi-desktop.reload-place.v1'

function defaultStorage(): StorageLike | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage
  } catch {
    // A storage that cannot be reached is not a reason to fail a launch.
    return null
  }
}

/** The place on screen, or null when the window had none worth keeping. */
export function rememberReloadPlace(
  place: ReloadPlace,
  storage: StorageLike | null = defaultStorage()
): void {
  if (!storage) return
  try {
    storage.setItem(RELOAD_PLACE_KEY, JSON.stringify(place))
  } catch {
    /* a full or unavailable storage means the next reload starts a new chat */
  }
}

/** Read the place the previous renderer of this window left, if any. */
export function readReloadPlace(storage: StorageLike | null = defaultStorage()): ReloadPlace | null {
  if (!storage) return null
  try {
    const raw = storage.getItem(RELOAD_PLACE_KEY)
    if (!raw) return null
    return parseReloadPlace(raw)
  } catch {
    return null
  }
}

export function clearReloadPlace(storage: StorageLike | null = defaultStorage()): void {
  if (!storage) return
  try {
    storage.removeItem(RELOAD_PLACE_KEY)
  } catch {
    /* nothing to undo */
  }
}

/**
 * Normalise one stored field: an empty string is "no view", not a name.
 * Anything that is neither a string nor absent is corruption — `undefined`
 * tells the caller the whole record is untrusted.
 */
function placeField(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') return undefined
  return value.trim() ? value : null
}

export function parseReloadPlace(raw: string): ReloadPlace | null {
  try {
    const value = JSON.parse(raw) as Partial<ReloadPlace> | null
    if (!value || typeof value !== 'object') return null
    if (value.version !== 1) return null
    const workspace = placeField(value.workspace)
    const sessionFile = placeField(value.sessionFile)
    const draftId = placeField(value.draftId)
    if (workspace === undefined || sessionFile === undefined || draftId === undefined) return null
    return { version: 1, workspace, sessionFile, draftId }
  } catch {
    return null
  }
}

/**
 * The place belongs to the project being restored.
 *
 * A projectless chat records `workspace: null` and only matches the launch
 * that restores no project at all; a named project matches by path, the way
 * every other project comparison in the renderer does. A place with no
 * conversation on it (neither a session file nor a draft) is not a place to
 * come back to — the normal restore is the same screen anyway.
 */
export function placeForWorkspace(
  place: ReloadPlace | null,
  workspacePath: string | null | undefined
): ReloadPlace | null {
  if (!place) return null
  if (!place.sessionFile && !place.draftId) return null
  const target = workspacePath ?? null
  if (place.workspace === null || target === null) return place.workspace === target ? place : null
  return samePath(place.workspace, target) ? place : null
}
