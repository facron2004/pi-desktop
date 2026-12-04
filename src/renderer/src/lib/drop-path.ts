/**
 * What a drop onto the window names.
 *
 * A folder dragged from Explorer arrives as a `File` whose real path only the
 * preload can read (`fs.pathForFile`); the same drag also carries a
 * `text/uri-list` with a `file://` URL. The list is what makes the gesture
 * testable without the OS and what still works when a file object is not
 * readable; the plain-text line is the last resort for launchers that only
 * send a path. None of this decides whether the path is a folder — the main
 * process does, and refuses anything else.
 */

/** Convert one `file://` URL to a local path, or null when it is not one. */
export function localPathFromFileUri(uri: string): string | null {
  const trimmed = uri.trim()
  if (!trimmed) return null
  try {
    const url = new URL(trimmed)
    if (url.protocol !== 'file:') return null
    const decoded = decodeURIComponent(url.pathname)
    if (url.host) {
      // file://server/share → \\server\share
      return `\\\\${url.host}${decoded.replace(/\//g, '\\')}`
    }
    // file:///E:/project → E:/project (the leading slash belongs to the URL)
    return /^\/[A-Za-z]:/.test(decoded) ? decoded.slice(1) : decoded
  } catch {
    return null
  }
}

/** The first file URL in a `text/uri-list` payload. */
export function pathFromUriList(text: string | undefined): string | null {
  if (!text) return null
  for (const line of text.split(/\r?\n/)) {
    const candidate = localPathFromFileUri(line)
    if (candidate) return candidate
  }
  return null
}

/**
 * The local path one drop names: the file's own path first (the most direct
 * answer), then the URI list, then a plain-text path.
 */
export function folderPathFromDrop(options: {
  filePaths?: readonly string[]
  uriList?: string
  text?: string
}): string | null {
  for (const candidate of options.filePaths ?? []) {
    const trimmed = candidate.trim()
    if (trimmed) return trimmed
  }
  const fromList = pathFromUriList(options.uriList)
  if (fromList) return fromList
  const text = options.text?.trim()
  if (!text || text.includes('\n') || text.length > 4096) return null
  return text
}
