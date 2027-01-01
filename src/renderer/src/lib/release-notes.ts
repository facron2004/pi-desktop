import type { ReleaseNotes } from '@shared/types'

/**
 * Release notes are fetched once per version and kept for the rest of the
 * window's life. The main process owns the durable cache, so a restart still
 * has the notes in hand even when the network is gone.
 */
const notesByVersion = new Map<string, ReleaseNotes>()
const pendingByVersion = new Map<string, Promise<ReleaseNotes | null>>()

export function cachedAppReleaseNotes(version: string): ReleaseNotes | null {
  return notesByVersion.get(version) ?? null
}

export function loadAppReleaseNotes(version: string): Promise<ReleaseNotes | null> {
  if (!version) return Promise.resolve(null)
  const cached = notesByVersion.get(version)
  if (cached) return Promise.resolve(cached)
  const pending = pendingByVersion.get(version)
  if (pending) return pending
  const request = (async (): Promise<ReleaseNotes | null> => {
    try {
      const notes = await window.pi.app.releaseNotes?.(version)
      if (!notes || notes.version !== version || !notes.markdown.trim()) return null
      notesByVersion.set(version, notes)
      return notes
    } catch {
      // A missing or unreachable note is not a failed update: the caller says
      // so in the dialog and lets the reader try again.
      return null
    } finally {
      pendingByVersion.delete(version)
    }
  })()
  pendingByVersion.set(version, request)
  return request
}

/** Test seam: clear what one window remembered about release content. */
export function resetAppReleaseNotesCache(): void {
  notesByVersion.clear()
  pendingByVersion.clear()
}
