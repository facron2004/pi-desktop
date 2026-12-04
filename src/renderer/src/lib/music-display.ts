import type { MusicTrack } from '@shared/music'

/**
 * The readings the music page takes from a track.
 *
 * Nothing here touches an audio element or the store: the page, the player and
 * the tests all read the same functions, so a playing time, a filtered list and
 * an album line cannot drift between them.
 */

/** `m:ss`, or `h:mm:ss` once a track runs past an hour. */
export function formatPlaybackTime(seconds: number | null | undefined): string {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return '0:00'
  const whole = Math.floor(seconds)
  const hours = Math.floor(whole / 3600)
  const minutes = Math.floor((whole % 3600) / 60)
  const rest = whole % 60
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`
  }
  return `${minutes}:${String(rest).padStart(2, '0')}`
}

/** The folder line under a track name: `Album / CD 1`, or nothing at the root. */
export function trackAlbum(track: Pick<MusicTrack, 'path'>): string {
  const parts = track.path.split('/')
  parts.pop()
  return parts.join(' / ')
}

/** The last segment of a folder path, whichever separator it arrived with. */
export function musicFolderName(folder: string | undefined): string {
  if (!folder) return ''
  const parts = folder.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? folder
}

/**
 * The tracks the query matches, in library order.
 *
 * An empty query is the whole library. The match is case-insensitive across
 * both the name the row shows and the full relative path, so an artist folder
 * finds its songs even when the file names are only numbers.
 */
export function filterMusicTracks(tracks: readonly MusicTrack[], query: string): MusicTrack[] {
  const needle = query.trim().toLocaleLowerCase()
  if (!needle) return [...tracks]
  return tracks.filter(
    (track) =>
      track.name.toLocaleLowerCase().includes(needle) ||
      track.path.toLocaleLowerCase().includes(needle)
  )
}
