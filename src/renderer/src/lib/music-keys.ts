/**
 * Hardware media keys, mapped to what the player does with them.
 *
 * Chromium already routes a keyboard's media keys to the page when the app owns
 * the active media session, but that path only exists once something has played
 * and is not present on every platform. The window listens for the same keys so
 * a reader with a media-key keyboard can play, pause and skip without opening
 * the panel — and only when the app has a track, so it never swallows the keys
 * of whatever else is playing.
 */

export type MusicKeyAction = 'toggle' | 'next' | 'previous'

const KEY_ACTIONS: Record<string, MusicKeyAction> = {
  MediaPlayPause: 'toggle',
  MediaPlay: 'toggle',
  MediaPause: 'toggle',
  MediaTrackNext: 'next',
  MediaTrackPrevious: 'previous'
}

/** The player action a key means, or null for every other key. */
export function musicKeyAction(key: string): MusicKeyAction | null {
  return KEY_ACTIONS[key] ?? null
}
