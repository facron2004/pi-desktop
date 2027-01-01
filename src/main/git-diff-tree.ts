/**
 * A warm `git diff-tree --stdin` per repository, for commit reads.
 *
 * Opening a commit is two `git show` processes — the metadata with its
 * name-status, and the ± rows with the patch — 207–249 ms measured on this
 * machine, of which the work itself is milliseconds. `diff-tree` prints the same
 * things over one pipe: `--pretty=format:` puts the metadata in front of the
 * reply, `--numstat -p` puts the NUL-framed rows and the unified patch behind
 * it, and a warm reply is **~15 ms** (`output/audit/probe-diff-tree-protocol.mjs`).
 *
 * `--stdin` has no length prefix, so a reply is framed here with a unique
 * per-request sentinel line (`@@PI_END:<uuid>@@`): git echoes any non-OID line
 * verbatim and flushes stdout, so every commit — including empty, merge and
 * missing hashes — ends deterministically with zero leftover bytes in the pipe
 * and only computes each diff once. The marker begins with a NUL, which patch
 * text cannot contain (binary data is base85 in a patch), so a patch can never
 * look like a frame.
 *
 * Every answer is checked before it is believed: a reply that does not parse, a
 * merge commit (where `git show` builds a combined diff), a child that stops, a
 * timeout, or a file list that disagrees with the patch's own blocks all answer
 * `null`, and the caller keeps its two processes. A warm read is an optimisation
 * here, never the only road.
 */
import { randomUUID } from 'node:crypto'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'

/** A reply longer than this is not a commit read worth trusting. */
const MAX_REPLY_BYTES = 16 * 1024 * 1024
/** How long an idle helper is kept before it is stopped. */
const IDLE_MS = 60_000
/** How long one reply may take (a huge patch on a loaded machine). */
const REPLY_TIMEOUT_MS = 10_000

/** `\0COMMIT\x1f<sha>\x1f` — the frame, and the front of every reply. */
const MARKER_PREFIX = '\u0000COMMIT\u001f'
/** `diff-tree --stdin` only resolves full SHA-1 (40) or SHA-256 (64) hex OIDs. */
const FULL_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

export interface CommitDiffReply {
  /** The metadata fields, `\x1f`-separated: hash, subject, author, seconds, parents, body. */
  meta: string
  /** The NUL-framed `added\tremoved\t<path>` rows. */
  rows: string
  /** The unified patch, empty for a commit that changes nothing. */
  patch: string
  /** One letter per row (`A`, `M`, `D`, `R`, `C`), read from the patch's headers. */
  statuses: string[]
}

let helpersStarted = 0
let replyReads = 0
let replyFallbacks = 0

export interface DiffTreeStats {
  helpersStarted: number
  reads: number
  /** Reads that answered `null` (the caller kept its processes). */
  fallbacks: number
}

export function getDiffTreeStats(): DiffTreeStats {
  return { helpersStarted, reads: replyReads, fallbacks: replyFallbacks }
}

interface PendingRequest {
  hash: string
  /** Unique non-OID sentinel line echoed verbatim by `diff-tree --stdin`. */
  sentinel: Buffer
  /** Leading bytes already scanned for `sentinel`. */
  scannedBytes: number
  resolve: (reply: string | null) => void
  timer: NodeJS.Timeout
}

interface Helper {
  key: string
  child: ChildProcessWithoutNullStreams
  /** Raw stdout chunks accumulated for the active/next reply (avoids O(M^2) string flattening). */
  chunks: Buffer[]
  bufferedBytes: number
  /** The request waiting for its frame, if any. */
  pending: PendingRequest | null
  queue: (() => void)[]
  idle: NodeJS.Timeout | undefined
  closed: boolean
}

const helpers = new Map<string, Helper>()

/** Remove the first `count` bytes from `helper.chunks` in O(dropped chunks). */
function dropLeadingBytes(helper: Helper, count: number): void {
  let remaining = Math.min(count, helper.bufferedBytes)
  if (remaining <= 0) return
  helper.bufferedBytes -= remaining
  while (remaining > 0 && helper.chunks.length > 0) {
    const head = helper.chunks[0]!
    if (head.length <= remaining) {
      remaining -= head.length
      helper.chunks.shift()
    } else {
      helper.chunks[0] = head.subarray(remaining)
      remaining = 0
    }
  }
}

/** Extract `[start, end)` bytes from `helper.chunks` as one Buffer. */
function sliceChunks(chunks: readonly Buffer[], start: number, end: number): Buffer {
  const length = Math.max(0, end - start)
  if (length === 0) return Buffer.alloc(0)
  const parts: Buffer[] = []
  let offset = 0
  for (const chunk of chunks) {
    const chunkEnd = offset + chunk.length
    if (chunkEnd <= start) {
      offset = chunkEnd
      continue
    }
    if (offset >= end) break
    const localStart = Math.max(0, start - offset)
    const localEnd = Math.min(chunk.length, end - offset)
    parts.push(chunk.subarray(localStart, localEnd))
    offset = chunkEnd
  }
  return parts.length === 1 ? parts[0]! : Buffer.concat(parts, length)
}

/**
 * Find `marker` in `chunks` at or after `fromByte` in O(scanned bytes).
 *
 * Scans each chunk directly with native `Buffer.indexOf` and only stitches a
 * tiny `<= 2 * (marker.length - 1)` boundary window across chunk seams so even
 * 1-byte chunks find split markers without flattening the whole reply.
 */
function findMarkerInChunks(
  chunks: readonly Buffer[],
  totalBytes: number,
  marker: Buffer,
  fromByte: number
): number {
  const markerLen = marker.length
  if (markerLen === 0 || fromByte + markerLen > totalBytes) return -1
  let offset = 0
  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i]!
    const chunkEnd = offset + chunk.length
    if (chunkEnd <= fromByte) {
      offset = chunkEnd
      continue
    }
    const localStart = Math.max(0, fromByte - offset)
    const hit = chunk.indexOf(marker, localStart)
    if (hit >= 0) return offset + hit
    // Check seam ending in this chunk and starting in subsequent chunks.
    if (i + 1 < chunks.length && markerLen > 1) {
      const seamStart = Math.max(fromByte, chunkEnd - (markerLen - 1))
      const seamEnd = Math.min(totalBytes, chunkEnd + (markerLen - 1))
      if (seamEnd - seamStart >= markerLen) {
        const seam = sliceChunks(chunks, seamStart, seamEnd)
        const seamHit = seam.indexOf(marker)
        if (seamHit >= 0) return seamStart + seamHit
      }
    }
    offset = chunkEnd
  }
  return -1
}

/** The reply for one commit, or null when the child cannot answer. */
function parseReply(raw: string, hash: string): CommitDiffReply | null {
  const marker = `${MARKER_PREFIX}${hash}\u001f`
  const start = raw.indexOf(marker)
  // `-z` inserts leading NUL commit separators before subsequent replies,
  // never arbitrary bytes before our commit marker.
  if (start < 0 || raw.slice(0, start).replace(/\u0000/g, '') !== '') return null
  const reply = raw.slice(start)
  // Locate the metadata terminator before stripping trailing `-z` NULs so an
  // empty commit (whose output ends right at `%x00`) still frames cleanly.
  const metaEnd = reply.indexOf('\u0000', marker.length)
  if (metaEnd < 0) return null
  // The frame carries the hash; the meta keeps it as its first field, so the
  // field layout is the one the spawned `--format=%H%x1f…` read produces.
  const meta = `${hash}\u001f${reply.slice(marker.length, metaEnd)}`
  // Merge commits (2+ parents) have combined diffs in `git show`; let the
  // caller fall back to `git show` immediately instead of returning empty files.
  const parents = (meta.split('\u001f')[4] ?? '').trim().split(/\s+/).filter(Boolean)
  if (parents.length > 1) return null
  const body = reply.slice(metaEnd + 1).replace(/\u0000+$/, '').replace(/^[\0\n]+/, '')
  const { rows, patch } = splitRowsAndPatch(body)
  const statuses = statusesOfPatch(patch)
  // The rows and the patch's blocks are one list printed twice: a disagreement
  // means either parser is looking at something it does not understand.
  const rowCount = countRows(rows)
  if (rowCount !== statuses.length) return null
  return { meta, rows, patch, statuses }
}

/** Walk the NUL-framed rows; everything after them is the patch. */
function splitRowsAndPatch(raw: string): { rows: string; patch: string } {
  const row = /^(?:\d+|-)\t(?:\d+|-)\t/
  let index = 0
  while (index < raw.length) {
    const end = raw.indexOf('\u0000', index)
    if (end < 0) break
    const field = raw.slice(index, end)
    if (!row.test(field)) break
    index = end + 1
    // A rename's row ends at its tab, and its two paths follow as own fields.
    if (field.endsWith('\t')) {
      const oldPathEnd = raw.indexOf('\u0000', index)
      if (oldPathEnd < 0) break
      const newPathEnd = raw.indexOf('\u0000', oldPathEnd + 1)
      if (newPathEnd < 0) break
      index = newPathEnd + 1
    }
  }
  return { rows: raw.slice(0, index), patch: raw.slice(index).replace(/^[\0\n]+/, '') }
}

/** How many rows a NUL-framed numstat block holds (a rename spends two fields). */
function countRows(rows: string): number {
  const row = /^(?:\d+|-)\t(?:\d+|-)\t/
  const fields = rows.split('\u0000')
  let count = 0
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index] ?? ''
    if (!row.test(field)) continue
    count += 1
    if (field.endsWith('\t')) index += 2
  }
  return count
}

/**
 * The status letter of each file, from the patch's own headers.
 *
 * One block per file, in the order git printed the rows: a `diff --git` opens a
 * block and the first header that names a kind decides it. A patch line can only
 * start a block at the beginning of a line, because every line inside a hunk is
 * prefixed by a space, `+` or `-`.
 */
function statusesOfPatch(patch: string): string[] {
  const statuses: string[] = []
  let current: string | null = null
  const flush = (): void => {
    if (current) statuses.push(current)
    current = null
  }
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      flush()
      current = 'M'
      continue
    }
    if (current === null) continue
    if (line.startsWith('new file mode ')) current = 'A'
    else if (line.startsWith('deleted file mode ')) current = 'D'
    else if (line.startsWith('rename from ')) current = 'R'
    else if (line.startsWith('copy from ')) current = 'C'
  }
  flush()
  return statuses
}

function stopHelper(helper: Helper): void {
  if (helper.closed) return
  helper.closed = true
  helper.chunks = []
  helper.bufferedBytes = 0
  if (helper.idle) clearTimeout(helper.idle)
  helper.idle = undefined
  if (helpers.get(helper.key) === helper) helpers.delete(helper.key)
  try {
    helper.child.kill()
  } catch {
    /* already gone */
  }
  const pending = helper.pending
  helper.pending = null
  if (pending) {
    clearTimeout(pending.timer)
    pending.resolve(null)
  }
  const queued = helper.queue
  helper.queue = []
  for (const next of queued) next()
}

/** Frame whatever reply is complete, then hand the pipe to the next caller. */
function drain(helper: Helper): void {
  for (;;) {
    const pending = helper.pending
    if (!pending || helper.closed) return
    const overlap = Math.max(0, pending.sentinel.length - 1)
    const searchFrom = Math.max(0, pending.scannedBytes - overlap)
    const end = findMarkerInChunks(helper.chunks, helper.bufferedBytes, pending.sentinel, searchFrom)
    if (end < 0) {
      pending.scannedBytes = helper.bufferedBytes
      return
    }
    const reply = sliceChunks(helper.chunks, 0, end).toString('utf8')
    // Consume the reply together with its sentinel line so the next request
    // starts on a clean buffer with zero leftover bytes.
    dropLeadingBytes(helper, end + pending.sentinel.length)
    helper.pending = null
    clearTimeout(pending.timer)
    pending.resolve(reply)
  }
}

function startHelper(key: string, root: string): Helper | undefined {
  let child: ChildProcessWithoutNullStreams
  try {
    child = spawn(
      'git',
      [
        '-C',
        root,
        'diff-tree',
        '--stdin',
        '--root',
        '-r',
        '-M',
        '--no-color',
        // Print the metadata header even for empty and merge commits so they
        // never go silent on the pipe.
        '--always',
        // The metadata rides in front of the reply; the rows and the patch after.
        '--pretty=format:%x00COMMIT%x1f%H%x1f%s%x1f%an%x1f%at%x1f%P%x1f%b%x00',
        '--numstat',
        '-p',
        '-z'
      ],
      {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' }
      }
    )
  } catch {
    return undefined
  }
  helpersStarted += 1
  const helper: Helper = {
    key,
    child,
    chunks: [],
    bufferedBytes: 0,
    pending: null,
    queue: [],
    idle: undefined,
    closed: false
  }
  child.stdout.on('data', (chunk: Buffer) => {
    helper.chunks.push(chunk)
    helper.bufferedBytes += chunk.length
    if (helper.bufferedBytes > MAX_REPLY_BYTES) {
      stopHelper(helper)
      return
    }
    drain(helper)
  })
  child.stdin.on('error', () => stopHelper(helper))
  child.stdout.on('error', () => stopHelper(helper))
  child.stderr.on('error', () => stopHelper(helper))
  child.on('error', () => stopHelper(helper))
  child.on('exit', () => stopHelper(helper))
  // stderr is diagnostics, not protocol; drain it so a full pipe cannot stall.
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', () => {})
  helpers.set(key, helper)
  return helper
}

function pump(helper: Helper): void {
  if (helper.closed) return
  const next = helper.queue.shift()
  if (next) next()
}

function request(helper: Helper, hash: string): Promise<string | null> {
  return new Promise<string | null>((resolve) => {
    const run = (): void => {
      if (helper.closed) {
        resolve(null)
        return
      }
      const sentinelLine = `@@PI_END:${randomUUID()}@@`
      const sentinel = Buffer.from(`${sentinelLine}\n`, 'utf8')
      const entry: PendingRequest = {
        hash,
        sentinel,
        scannedBytes: 0,
        timer: setTimeout(() => {
          if (helper.pending !== entry) return
          stopHelper(helper)
        }, REPLY_TIMEOUT_MS),
        resolve: (reply) => {
          resolve(reply)
          pump(helper)
        }
      }
      entry.timer.unref?.()
      helper.pending = entry
      try {
        // Git echoes the non-OID sentinel verbatim and flushes stdout right
        // after the commit output (or immediately when the hash is unknown).
        helper.child.stdin.write(`${hash}\n${sentinelLine}\n`)
      } catch {
        stopHelper(helper)
        return
      }
      drain(helper)
    }
    if (helper.pending) helper.queue.push(run)
    else run()
  })
}

/** One commit's metadata, rows and patch through the warm `diff-tree`. */
export async function readCommitDiff(root: string, hash: string): Promise<CommitDiffReply | null> {
  if (!root || !hash) return null
  // An escape hatch for a machine where the child misbehaves: the spawned read is
  // then the only road, exactly as it was before this file existed.
  if (process.env.PI_DESKTOP_GIT_CHILDREN === 'off') return null
  const normalized = hash.trim().toLowerCase()
  // Short hashes are echoed verbatim by `diff-tree --stdin` instead of being
  // expanded; bypass the warm child so the caller resolves them with `git show`.
  if (!FULL_OID.test(normalized)) {
    replyFallbacks += 1
    return null
  }
  const key = process.platform === 'win32' ? root.toLowerCase() : root
  let helper = helpers.get(key)
  if (!helper || helper.closed) helper = startHelper(key, root)
  if (!helper) {
    replyFallbacks += 1
    return null
  }
  if (helper.idle) clearTimeout(helper.idle)
  helper.idle = undefined
  try {
    const reply = await request(helper, normalized)
    const parsed = reply !== null ? parseReply(reply, normalized) : null
    if (!parsed) {
      replyFallbacks += 1
      return null
    }
    replyReads += 1
    return parsed
  } finally {
    if (!helper.closed) {
      helper.idle = setTimeout(() => stopHelper(helper), IDLE_MS)
      helper.idle.unref?.()
    }
  }
}

/**
 * Start the `diff-tree` child for a repository the reader is about to look
 * into, without sending a request.
 *
 * The history dialog reads its list before the reader picks a commit, and the
 * first commit view otherwise pays the child's start-up (187–215 ms measured,
 * the same cold start `warmGitObjects` removes for file views). Starting the
 * child is all the warm-up needs: no request is sent, so the reply counters
 * stay what the reads themselves made them.
 *
 * A child started here idles away after the same minute a child started by a
 * read does — the next real request clears that timer exactly as it takes
 * over the pipe — so a reader who never opens a commit pays one background
 * process for that minute and nothing else.
 */
export function warmGitDiffTree(root: string): void {
  if (!root || process.env.PI_DESKTOP_GIT_CHILDREN === 'off') return
  const key = process.platform === 'win32' ? root.toLowerCase() : root
  const existing = helpers.get(key)
  if (existing && !existing.closed) return
  const helper = startHelper(key, root)
  if (!helper) return
  helper.idle = setTimeout(() => stopHelper(helper), IDLE_MS)
  helper.idle.unref?.()
}

/**
 * Stop every `diff-tree` child.
 *
 * Resolves once they have exited, so a caller about to remove a repository — a
 * test's fixture — knows the handles are closed.
 */
export async function stopDiffTreeHelpers(): Promise<void> {
  const children = [...helpers.values()].map((helper) => helper.child)
  for (const helper of [...helpers.values()]) stopHelper(helper)
  await Promise.all(
    children.map(
      (child) =>
        new Promise<void>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) {
            resolve()
            return
          }
          const timer = setTimeout(resolve, 2_000)
          timer.unref?.()
          child.once('exit', () => {
            clearTimeout(timer)
            resolve()
          })
        })
    )
  )
}

process.once('exit', () => {
  for (const helper of helpers.values()) {
    try {
      helper.child.kill()
    } catch {
      /* already gone */
    }
  }
})
