import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { ReleaseNotes } from '@shared/types'
import { releaseDownloadUrl } from './app-updates'

/** The release asset that carries the Markdown shown in the update dialog. */
export const RELEASE_NOTES_ASSET = 'RELEASE_NOTES.md'
/** Cache folder inside the Electron userData directory. */
export const UPDATE_NOTES_DIR = 'update-notes'
/** Largest release note accepted from disk or the network. */
export const MAX_RELEASE_NOTES_BYTES = 64 * 1024
/** How long the notes download may take before it is abandoned. */
export const RELEASE_NOTES_TIMEOUT_MS = 10_000

const RELEASE_VERSION_PATTERN = /^\d+\.\d+\.\d+$/
const MAX_VERSION_LENGTH = 64

/**
 * Whether a value can name a release note file.
 *
 * Only a plain `major.minor.patch` version is allowed: the value becomes a
 * path segment on disk and a URL segment on the release host, so anything with
 * a slash, a prefix or extra characters is refused before either is built.
 */
export function isReleaseVersion(version: unknown): version is string {
  return typeof version === 'string' && version.length <= MAX_VERSION_LENGTH && RELEASE_VERSION_PATTERN.test(version)
}

/** Trim a note and drop a leading BOM; an empty result is no note at all. */
function normalizeNotes(text: string): string | null {
  const trimmed = text.replace(/^\uFEFF/, '').trim()
  return trimmed.length > 0 ? trimmed : null
}

/**
 * Read a regular file up to `maxBytes`.
 *
 * Path-based stat/read calls are used on purpose: Electron patches them for
 * `app.asar`, where the bundled notes live in an installed build. The size is
 * checked before reading and the bytes actually read are checked again, so an
 * oversized file is never turned into a note.
 */
function readBoundedText(file: string, maxBytes: number): string | null {
  try {
    const stats = statSync(file)
    if (!stats.isFile() || stats.size > maxBytes) return null
    const bytes = readFileSync(file)
    if (bytes.length > maxBytes) return null
    return normalizeNotes(bytes.toString('utf8'))
  } catch {
    return null
  }
}

/**
 * The release notes bundled into the app for `version`.
 *
 * The repository's `docs/releases/v<version>.md` is the one source of release
 * content: the release workflow publishes it as the GitHub release body, and
 * electron-builder ships it inside the app so the running version reads its
 * notes offline. Missing, empty, oversized or unreadable files are no notes.
 */
export function bundledReleaseNotes(version: string, appPath: string): string | null {
  if (!isReleaseVersion(version)) return null
  try {
    return readBoundedText(
      path.join(appPath, 'docs', 'releases', `v${version}.md`),
      MAX_RELEASE_NOTES_BYTES
    )
  } catch {
    return null
  }
}

/** Release notes kept in the user's data folder for `version`, if any. */
export function readCachedReleaseNotes(userDataDir: string, version: string): string | null {
  if (!isReleaseVersion(version) || typeof userDataDir !== 'string' || !userDataDir) return null
  try {
    return readBoundedText(
      path.join(userDataDir, UPDATE_NOTES_DIR, `v${version}.md`),
      MAX_RELEASE_NOTES_BYTES
    )
  } catch {
    return null
  }
}

/**
 * Remember release notes under the user's data folder.
 *
 * The write is atomic, so a crash mid-write leaves the previous note (or none)
 * rather than a half-written file. A failed write is only a lost cache — the
 * caller already has the markdown — so it is reported and swallowed.
 */
export function writeCachedReleaseNotes(userDataDir: string, version: string, markdown: string): void {
  if (!isReleaseVersion(version) || typeof userDataDir !== 'string' || !userDataDir) return
  if (typeof markdown !== 'string') return
  const text = normalizeNotes(markdown)
  if (!text || Buffer.byteLength(text, 'utf8') > MAX_RELEASE_NOTES_BYTES) return
  let temporary: string | undefined
  try {
    const directory = path.join(userDataDir, UPDATE_NOTES_DIR)
    mkdirSync(directory, { recursive: true })
    const file = path.join(directory, `v${version}.md`)
    temporary = `${file}.${randomUUID()}.tmp`
    writeFileSync(temporary, text, { encoding: 'utf8', mode: 0o600 })
    renameSync(temporary, file)
    temporary = undefined
  } catch (error) {
    console.error('[pi-desktop] failed to cache release notes:', error)
  } finally {
    if (temporary) {
      try {
        rmSync(temporary, { force: true })
      } catch {
        /* the temporary file may not exist */
      }
    }
  }
}

/**
 * Read the response body with the byte cap enforced while it streams in.
 *
 * A declared `Content-Length` rejects an oversized note before any byte is
 * read; a missing or wrong length still stops at the same cap while reading.
 */
async function readBoundedResponse(response: Response): Promise<string | null> {
  const declared = response.headers.get('content-length')
  if (declared !== null) {
    const length = Number(declared)
    if (!Number.isFinite(length) || length < 0 || length > MAX_RELEASE_NOTES_BYTES) return null
  }
  const body = response.body
  if (!body) {
    const text = await response.text()
    return Buffer.byteLength(text, 'utf8') > MAX_RELEASE_NOTES_BYTES ? null : normalizeNotes(text)
  }
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      total += value.byteLength
      if (total > MAX_RELEASE_NOTES_BYTES) {
        await reader.cancel().catch(() => {})
        return null
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return normalizeNotes(Buffer.concat(chunks).toString('utf8'))
}

/**
 * Download one release's notes from the public release asset.
 *
 * Every failure — invalid version, network error, non-OK answer, oversized or
 * empty body — answers `null` instead of throwing: the updater has a fallback,
 * and a missing note must never fail an update.
 */
export async function fetchReleaseNotes(
  version: string,
  fetcher: typeof fetch = fetch
): Promise<string | null> {
  if (!isReleaseVersion(version)) return null
  try {
    const response = await fetcher(releaseDownloadUrl(version, RELEASE_NOTES_ASSET), {
      redirect: 'follow',
      headers: { 'User-Agent': 'Pi-Desktop' },
      signal: AbortSignal.timeout(RELEASE_NOTES_TIMEOUT_MS)
    })
    if (!response.ok) return null
    return await readBoundedResponse(response)
  } catch {
    return null
  }
}

/** Where the main process looks for the release notes of one version. */
export interface ReleaseNotesOptions {
  userDataDir: string
  appPath: string
  currentVersion: string
  fetcher?: typeof fetch
}

/**
 * Release notes for `version`, trying the most trustworthy source first.
 *
 * The running version ships its own notes inside the app, so they win over
 * anything cached or fetched. Any other version is read from the cache and
 * then downloaded; a download is remembered for the next launch. Never throws:
 * an unreachable or invalid note is `null`.
 */
export async function loadReleaseNotes(
  version: string,
  options: ReleaseNotesOptions
): Promise<ReleaseNotes | null> {
  try {
    if (!isReleaseVersion(version)) return null
    if (version === options.currentVersion) {
      const bundled = bundledReleaseNotes(version, options.appPath)
      if (bundled) return { version, markdown: bundled, source: 'bundled' }
    }
    const cached = readCachedReleaseNotes(options.userDataDir, version)
    if (cached) return { version, markdown: cached, source: 'cache' }
    const remote = await fetchReleaseNotes(version, options.fetcher ?? fetch)
    if (!remote) return null
    writeCachedReleaseNotes(options.userDataDir, version, remote)
    return { version, markdown: remote, source: 'remote' }
  } catch {
    return null
  }
}
