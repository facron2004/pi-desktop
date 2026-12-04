import { createReadStream } from 'node:fs'
import { lstat, readdir, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import { MUSIC_AUDIO_MIME, type MusicLibrary, type MusicTrack } from '@shared/music'
import { resolveWorkspaceLocation } from './workspace-files'

/**
 * The music folder: scanning, path resolution and the private media stream.
 *
 * The renderer may not touch the disk, and an `<audio>` element may not read a
 * local path from a `file://` page, so playback goes through the `pi-media`
 * scheme handled here. Every request is resolved inside the one folder the
 * reader picked, the same way a workspace file is resolved: the lexical path is
 * checked first, then both sides are canonicalised so a link cannot point out.
 *
 * Nothing in this module imports Electron, so the walk and the range parsing
 * are exercised directly by `tests/music.test.ts`.
 */

/** More tracks than any playlist can show; the walk says it stopped instead. */
export const MAX_MUSIC_TRACKS = 5_000
/** Bound the walk even when a folder holds far more files than audio. */
export const MAX_MUSIC_ENTRIES = 50_000
/** Deep enough for Album/CD 1/… and not for a whole drive. */
export const MAX_MUSIC_DEPTH = 12

/** Directories that never hold the reader's music and make the walk expensive. */
const SKIPPED_DIRECTORIES = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  'System Volume Information',
  '$RECYCLE.BIN'
])

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

export interface MusicScanOptions {
  maxTracks?: number
  maxEntries?: number
  maxDepth?: number
}

/**
 * Walk one folder and return every playable file under it.
 *
 * The folder is canonicalised first, and links are skipped: a link inside the
 * music folder is not proof about where it points, which is the same rule a
 * session folder's links follow. A directory that cannot be read is skipped —
 * one unreadable album must not empty the library.
 */
export async function scanMusicFolder(
  folder: string,
  options: MusicScanOptions = {}
): Promise<MusicLibrary> {
  const resolved = path.resolve(folder)
  // A drive root is not a library: walking one would scan the whole disk, and
  // the settings guard refuses to save it, so the scan refuses it too.
  if (path.dirname(resolved) === resolved) {
    throw new Error('The music folder cannot be a filesystem root.')
  }
  const root = await realpath(resolved)
  const info = await stat(root)
  if (!info.isDirectory()) throw new Error('The music path is not a folder.')

  const maxTracks = options.maxTracks ?? MAX_MUSIC_TRACKS
  const maxEntries = options.maxEntries ?? MAX_MUSIC_ENTRIES
  const maxDepth = options.maxDepth ?? MAX_MUSIC_DEPTH

  const tracks: MusicTrack[] = []
  let entries = 0
  let truncated = false

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (truncated) return
    let dirents
    try {
      dirents = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    dirents.sort((left, right) => collator.compare(left.name, right.name))
    for (const entry of dirents) {
      if (tracks.length >= maxTracks || entries >= maxEntries) {
        truncated = true
        return
      }
      if (entry.name.startsWith('.')) continue
      const full = path.join(dir, entry.name)
      // `lstat` rather than the directory entry's own type: a junction is a
      // link on Windows, and following one would leave the folder the reader
      // picked. A link is skipped, never walked through.
      let entryInfo
      try {
        entryInfo = await lstat(full)
      } catch {
        continue
      }
      if (entryInfo.isSymbolicLink()) continue
      entries += 1
      if (entryInfo.isDirectory()) {
        if (SKIPPED_DIRECTORIES.has(entry.name)) continue
        if (depth >= maxDepth) {
          truncated = true
          continue
        }
        await walk(full, depth + 1)
        continue
      }
      if (!entryInfo.isFile()) continue
      const extension = path.extname(entry.name).toLowerCase()
      if (!MUSIC_AUDIO_MIME[extension]) continue
      tracks.push({
        path: path.relative(root, full).split(path.sep).join('/'),
        name: path.basename(entry.name, path.extname(entry.name)),
        size: entryInfo.size
      })
    }
  }

  await walk(root, 0)
  tracks.sort((left, right) => collator.compare(left.path, right.path))
  return { folder: root, tracks, truncated }
}

/** One playable file resolved inside the configured folder. */
export interface ResolvedMusicTrack {
  /** Canonical absolute path of the file. */
  target: string
  mime: string
  size: number
}

/**
 * Resolve a track the renderer asked for.
 *
 * `relativePath` arrives from a URL, so it is data, not a path: it is only
 * accepted when the result stays inside `folder` after both sides are
 * canonicalised. The extension must also name a format the player can decode,
 * which keeps this door from serving a settings file or a picture.
 */
export async function resolveMusicTrack(
  folder: string,
  relativePath: string
): Promise<ResolvedMusicTrack | null> {
  if (typeof folder !== 'string' || !folder) return null
  if (typeof relativePath !== 'string' || !relativePath || relativePath.includes('\0')) return null
  const extension = path.extname(relativePath).toLowerCase()
  const mime = MUSIC_AUDIO_MIME[extension]
  if (!mime) return null
  const location = await resolveWorkspaceLocation(folder, relativePath.split('/').join(path.sep))
  if (!location) return null
  try {
    const info = await stat(location.target)
    if (!info.isFile()) return null
    return { target: location.target, mime, size: info.size }
  } catch {
    return null
  }
}

export interface MusicByteRange {
  start: number
  end: number
}

/**
 * The one requested byte range, `invalid` when it cannot be honoured, or `null`
 * when the whole file was asked for.
 *
 * The media element seeks with `Range`, so this is what makes a long track
 * skippable without downloading it twice. Multi-range requests are answered
 * with their first range: Chromium asks for one at a time, and a multipart
 * response would be more parser than this player needs.
 */
export function parseMusicRange(
  header: string | null,
  size: number
): MusicByteRange | 'invalid' | null {
  if (!header) return null
  const match = /^\s*bytes=(\d*)-(\d*)\s*(?:,.*)?$/i.exec(header)
  if (!match) return null
  const rawStart = match[1]
  const rawEnd = match[2]
  if (!rawStart && !rawEnd) return null
  if (size <= 0) return 'invalid'
  if (!rawStart) {
    const suffix = Number(rawEnd)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return 'invalid'
    return { start: Math.max(0, size - suffix), end: size - 1 }
  }
  const start = Number(rawStart)
  const end = rawEnd ? Number(rawEnd) : size - 1
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
    return 'invalid'
  }
  if (start >= size) return 'invalid'
  return { start, end: Math.min(end, size - 1) }
}

/**
 * Answer one `pi-media://track/<relative path>` request.
 *
 * A missing folder, a path outside it, a non-audio file and a missing file are
 * all a plain 404: the renderer has no business distinguishing them, and the
 * audio element only needs to know it could not play.
 */
export async function serveMusicRequest(
  folder: string | undefined,
  request: Request
): Promise<Response> {
  if (!folder) return new Response(null, { status: 404 })
  let relativePath: string
  try {
    const url = new URL(request.url)
    if (url.hostname !== 'track') return new Response(null, { status: 404 })
    relativePath = decodeURIComponent(url.pathname.replace(/^\/+/, ''))
  } catch {
    return new Response(null, { status: 400 })
  }
  if (!relativePath) return new Response(null, { status: 404 })

  const track = await resolveMusicTrack(folder, relativePath)
  if (!track) return new Response(null, { status: 404 })

  const baseHeaders = {
    'Content-Type': track.mime,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store'
  }
  const range = parseMusicRange(request.headers.get('range'), track.size)
  if (range === 'invalid') {
    return new Response(null, {
      status: 416,
      headers: { ...baseHeaders, 'Content-Range': `bytes */${track.size}` }
    })
  }
  if (request.method === 'HEAD') {
    return new Response(null, {
      status: 200,
      headers: { ...baseHeaders, 'Content-Length': String(track.size) }
    })
  }

  if (range) {
    const length = range.end - range.start + 1
    const stream = createReadStream(track.target, { start: range.start, end: range.end })
    return new Response(Readable.toWeb(stream) as unknown as ReadableStream, {
      status: 206,
      headers: {
        ...baseHeaders,
        'Content-Length': String(length),
        'Content-Range': `bytes ${range.start}-${range.end}/${track.size}`
      }
    })
  }

  const stream = createReadStream(track.target)
  return new Response(Readable.toWeb(stream) as unknown as ReadableStream, {
    status: 200,
    headers: { ...baseHeaders, 'Content-Length': String(track.size) }
  })
}
