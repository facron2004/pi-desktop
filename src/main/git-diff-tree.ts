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
 * `--stdin` has no length prefix, so a reply is framed here: the request is
 * written twice, the start of the second reply ends the first, and the duplicate
 * is dropped by the next request — a request ignores everything before its own
 * first marker, so the buffer never grows past one reply. The marker begins with
 * a NUL, which patch text cannot contain (binary data is base85 in a patch), so
 * a patch can never look like a frame.
 *
 * Every answer is checked before it is believed: a reply that does not parse, a
 * child that stops, a timeout, or a file list that disagrees with the patch's
 * own blocks all answer `null`, and the caller keeps its two processes. A warm
 * read is an optimisation here, never the only road.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'

/** A reply longer than this is not a commit read worth trusting. */
const MAX_REPLY_BYTES = 16 * 1024 * 1024
/** How long an idle helper is kept before it is stopped. */
const IDLE_MS = 60_000
/** How long one reply may take (a huge patch on a loaded machine). */
const REPLY_TIMEOUT_MS = 10_000

/** `\0COMMIT\x1f<sha>\x1f` — the frame, and the front of every reply. */
const MARKER_PREFIX = '\u0000COMMIT\u001f'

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

interface Helper {
  key: string
  child: ChildProcessWithoutNullStreams
  /** Bytes read but not yet framed into a reply. */
  buffer: string
  /** The request waiting for its frame, if any. */
  pending: { hash: string; marker: string; resolve: (reply: string | null) => void; timer: NodeJS.Timeout } | null
  queue: (() => void)[]
  idle: NodeJS.Timeout | undefined
  closed: boolean
}

const helpers = new Map<string, Helper>()

/** The reply for one commit, or null when the child cannot answer. */
function parseReply(reply: string, hash: string): CommitDiffReply | null {
  const marker = `${MARKER_PREFIX}${hash}\u001f`
  if (!reply.startsWith(marker)) return null
  // `-z` terminates every commit's output with a NUL, so the frame that ended
  // this reply left one behind it.
  const text = reply.replace(/\u0000+$/, '')
  const metaEnd = text.indexOf('\u0000', marker.length)
  if (metaEnd < 0) return null
  // The frame carries the hash; the meta keeps it as its first field, so the
  // field layout is the one the spawned `--format=%H%x1f…` read produces.
  const meta = `${hash}\u001f${text.slice(marker.length, metaEnd)}`
  const body = text.slice(metaEnd + 1).replace(/^[\0\n]+/, '')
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
    replyFallbacks += 1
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
    const first = helper.buffer.indexOf(pending.marker)
    if (first < 0) return
    const second = helper.buffer.indexOf(pending.marker, first + pending.marker.length)
    if (second < 0) return
    const reply = helper.buffer.slice(first, second)
    // Everything before the next request's own marker is the duplicate reply this
    // framing asked for; a request drops it when it looks for its marker.
    helper.buffer = helper.buffer.slice(second)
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
    buffer: '',
    pending: null,
    queue: [],
    idle: undefined,
    closed: false
  }
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    helper.buffer += chunk
    if (helper.buffer.length > MAX_REPLY_BYTES) {
      stopHelper(helper)
      return
    }
    drain(helper)
  })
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
        replyFallbacks += 1
        resolve(null)
        return
      }
      const marker = `${MARKER_PREFIX}${hash}\u001f`
      // Everything before this request's first marker is a duplicate reply or a
      // reply nobody is waiting for any more: the request's own reply starts at
      // its marker, so the prefix can go before more bytes arrive.
      const start = helper.buffer.indexOf(marker)
      if (start > 0) helper.buffer = helper.buffer.slice(start)
      const timer = setTimeout(() => {
        if (helper.pending?.hash !== hash) return
        stopHelper(helper)
      }, REPLY_TIMEOUT_MS)
      timer.unref?.()
      helper.pending = {
        hash,
        marker,
        timer,
        resolve: (reply) => {
          if (reply === null) replyFallbacks += 1
          else replyReads += 1
          resolve(reply)
          pump(helper)
        }
      }
      try {
        // The duplicate is the frame: the second reply's marker ends the first.
        helper.child.stdin.write(`${hash}\n${hash}\n`)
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
    const reply = await request(helper, hash)
    if (!reply) return null
    return parseReply(reply, hash)
  } finally {
    if (!helper.closed) {
      helper.idle = setTimeout(() => stopHelper(helper), IDLE_MS)
      helper.idle.unref?.()
    }
  }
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
