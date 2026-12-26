/**
 * Files attached to a composer draft.
 *
 * A non-image file is an attachment, not visible prose. The composer shows its
 * icon and name in the attachment strip, and turns it into the `@"<path>"` token
 * only when the message is sent — that keeps the token out of the textarea
 * without losing the path Pi needs to read the file.
 */

import { normalisePathKey } from './path'

export interface ComposerDraftFile {
  id: string
  path: string
  name: string
}

const WINDOWS_ABSOLUTE = /^(?:[a-zA-Z]:[\\/]|\\\\|\/\/[^/\\]+\/[^/\\]+(?:\/|$))/
const UNIX_ABSOLUTE = /^\//

export function isAbsoluteFilePath(value: string): boolean {
  return WINDOWS_ABSOLUTE.test(value) || UNIX_ABSOLUTE.test(value)
}

function normalizeFileSeparators(value: string): string {
  return WINDOWS_ABSOLUTE.test(value) ? value.replace(/\\/g, '/') : value
}

function composerFileKey(file: ComposerDraftFile): string {
  return WINDOWS_ABSOLUTE.test(file.path) ? normalisePathKey(file.path) : file.path
}

/** The name shown in the attachment chip; the full path stays in the title. */
export function fileNameFromPath(value: string): string {
  const trimmed = normalizeFileSeparators(value).replace(/\/+$/, '')
  const name = trimmed.slice(trimmed.lastIndexOf('/') + 1)
  // A path copied out of a browser can still carry percent escapes in the
  // basename; show the readable name while keeping the real path for Pi.
  if (!name.includes('%')) return name
  try {
    const decoded = decodeURIComponent(name)
    return decoded && !decoded.includes('\uFFFD') ? decoded : name
  } catch {
    return name
  }
}

export function makeComposerFile(filePath: string): ComposerDraftFile {
  return {
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`,
    path: filePath,
    name: fileNameFromPath(filePath)
  }
}

/** The token Pi receives for one attached file. */
export function composerFileToken(file: ComposerDraftFile): string {
  return '@' + JSON.stringify(normalizeFileSeparators(file.path))
}

/** Merge new files into an existing list, dropping a path already present. */
export function mergeComposerFiles(
  current: readonly ComposerDraftFile[],
  added: readonly ComposerDraftFile[]
): ComposerDraftFile[] {
  const seen = new Set(current.map(composerFileKey))
  const next = [...current]
  for (const file of added) {
    const key = composerFileKey(file)
    if (seen.has(key)) continue
    seen.add(key)
    next.push(file)
  }
  return next
}

/**
 * Pull standalone absolute-path tokens out of existing draft text.
 *
 * Older builds put `@"C:/..."` lines directly in the textarea; opening such a
 * draft should show the chips the new composer uses instead of leaving the
 * encoded path on screen. Only a whole line that is an absolute path is lifted:
 * `@relative/path` mentions the user typed stay text.
 */
export function extractFilePathMentions(text: string): {
  text: string
  files: ComposerDraftFile[]
} {
  const files: ComposerDraftFile[] = []
  const kept: string[] = []
  let keepFrom = 0
  // Visit each line with an @ once, even when it contains several. Copy
  // intervening prose only when a file actually has to be removed.
  let at = text.indexOf('@')
  while (at !== -1) {
    const start = at === 0 ? 0 : text.lastIndexOf('\n', at - 1) + 1
    const end = text.indexOf('\n', at)
    const trimmed = text.slice(start, end === -1 ? text.length : end).trim()
    at = end === -1 ? -1 : text.indexOf('@', end + 1)
    const match = /^@(?:"((?:[^"\\]|\\.)*)"|(\S.*))$/.exec(trimmed)
    if (!match) continue
    let candidate = match[2] ?? ''
    if (match[1] !== undefined) {
      try {
        candidate = JSON.parse(`"${match[1]}"`) as string
      } catch {
        candidate = match[1]
      }
    }
    if (!isAbsoluteFilePath(candidate)) continue
    if (start > keepFrom) kept.push(text.slice(keepFrom, start - 1))
    keepFrom = end === -1 ? text.length + 1 : end + 1
    files.push(makeComposerFile(candidate))
  }
  if (!files.length) return { text, files }
  if (keepFrom <= text.length) kept.push(text.slice(keepFrom))
  return {
    text: kept.join('\n').replace(/^\n+/, '').replace(/\n{3,}/g, '\n\n'),
    files
  }
}

/**
 * What the `@` list says when it has no rows to show.
 *
 * "No file matches that name." was printed for every empty state: a search
 * still running, a search that failed, a name too long to search, a chat with no
 * project — where no search happened at all — and a search that really found
 * nothing. Only the last one is about the name. The line names the reason
 * instead, in this order:
 *
 * 1. no project: nothing can be searched, whatever the name is;
 * 2. the query is too long for the search the composer is allowed to make;
 * 3. a search is running;
 * 4. the search failed (the next keystroke retries it);
 * 5. the finished search found nothing.
 */
export interface MentionEmptyState {
  noProject?: boolean
  queryTooLong?: boolean
  searching?: boolean
  failed?: boolean
}

export function mentionEmptyLine(state: MentionEmptyState): string {
  if (state.noProject) return 'Open a project to reference its files.'
  if (state.queryTooLong) return 'That name is too long to search.'
  if (state.searching) return 'Searching files…'
  if (state.failed) return 'The file search failed. Type to try again.'
  return 'No file matches that name.'
}
