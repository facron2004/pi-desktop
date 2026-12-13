import type { ImportScanResult, ImportSessionInfo, ImportSourceId, ImportSourceSummary } from '@shared/types'

/**
 * The migration page's readings about one source, as pure projections.
 *
 * The page draws four states per source — the newest slice of its sessions,
 * whether anything is left to import, how many, and whether it is done — and
 * each one used to be a comparison written inline in the JSX. Keeping them here
 * means the button label, the badge and the list footer can never disagree
 * about the same source.
 */
export const IMPORT_SESSION_LIMIT = 20

/** The newest slice a source card lists; the summary carries the total. */
export function sessionsOfSource(
  scan: ImportScanResult,
  id: ImportSourceId
): ImportSessionInfo[] {
  return scan.sessions.filter((session) => session.source === id).slice(0, IMPORT_SESSION_LIMIT)
}

/** Sessions the ledger has not written yet. */
export function remainingOfSource(source: ImportSourceSummary): number {
  return Math.max(0, source.sessions - source.imported)
}

/** A source with sessions and no work left: the card shows a badge, not a button. */
export function isSourceFullyImported(source: ImportSourceSummary): boolean {
  return source.sessions > 0 && remainingOfSource(source) === 0
}

/** No source has anything to import, so the page says what to do next. */
export function everySourceEmpty(scan: ImportScanResult): boolean {
  return (
    scan.sources.length > 0 &&
    scan.sources.every((source) => !source.exists || source.sessions === 0)
  )
}
