/**
 * The music library the right-side panel plays.
 *
 * The renderer never reads a music file itself: the main process scans one
 * user-picked folder and streams tracks over a private scheme. These types and
 * the extension table are shared so both sides agree on what a track is and on
 * which files the player may open.
 */

/** The private scheme the main process serves tracks under. */
export const MUSIC_SCHEME = 'pi-media'

/**
 * The audio formats Chromium can decode, keyed by extension.
 *
 * The list is deliberately short: every entry is a file the `<audio>` element
 * can actually play. A format the app cannot decode would appear in the
 * playlist and then fail when it is picked, which reads as a broken player
 * rather than an unsupported file.
 */
export const MUSIC_AUDIO_MIME: Readonly<Record<string, string>> = {
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.m4b': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.webm': 'audio/webm'
}

/** One playable file, named by its path relative to the library folder. */
export interface MusicTrack {
  /** Relative path with `/` separators; also the track's identity. */
  path: string
  /** File name without its extension, ready to show. */
  name: string
  size: number
}

/** The result of scanning a music folder. */
export interface MusicLibrary {
  /** Canonical absolute path of the folder. */
  folder: string
  tracks: MusicTrack[]
  /** True when a scan cap stopped the walk before every file was reached. */
  truncated: boolean
}

/**
 * The URL one track is played from.
 *
 * Every segment is encoded on its own, so a folder or file name containing
 * `#`, `?`, `%` or a space survives the round trip through the private
 * scheme. The main process resolves the decoded path inside the configured
 * folder and refuses anything that escapes it.
 */
export function musicTrackUrl(relativePath: string): string {
  const segments = relativePath
    .split('/')
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
  return `${MUSIC_SCHEME}://track/${segments.join('/')}`
}
