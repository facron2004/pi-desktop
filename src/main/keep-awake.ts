import { powerSaveBlocker } from 'electron'

/**
 * Holds the display awake while the `keepAwake` setting is on.
 *
 * `prevent-display-sleep` is the mode that matches the switch: the screen never
 * turns off and the system does not go to sleep with it. Its sibling,
 * `prevent-app-suspension`, would keep the app running while letting the screen
 * go dark — not what a reader who turned "Keep the screen awake" on asked for.
 *
 * One blocker belongs to the whole process, so applying the same state twice
 * is a no-op: toggling a settings switch is not a reason to stack blockers.
 */
let blockerId: number | null = null

export function applyKeepAwake(enabled: boolean): void {
  if (!enabled) {
    if (blockerId === null) return
    if (powerSaveBlocker.isStarted(blockerId)) powerSaveBlocker.stop(blockerId)
    blockerId = null
    return
  }
  // A blocker that is no longer started (the OS ended it, or another writer
  // stopped the id) is replaced rather than trusted, or the switch would claim
  // a hold the process does not actually have.
  if (blockerId !== null && powerSaveBlocker.isStarted(blockerId)) return
  blockerId = powerSaveBlocker.start('prevent-display-sleep')
}

/** The live blocker's id, or null while the screen follows the power plan. */
export function keepAwakeBlockerId(): number | null {
  return blockerId
}
