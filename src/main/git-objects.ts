/**
 * A warm `git cat-file --batch` per repository.
 *
 * A git object read used to start a `git show` process: 150–200 ms on this
 * machine, measured, of which the read itself is nothing. `git cat-file --batch`
 * answers the same questions over its stdio, so one child serves a whole review
 * session — the first read pays the child's start-up (169 ms measured, a
 * `git show` 176 ms) and each read after it **4–8 ms**, which is the read.
 *
 * The child is per worktree: a review of ten changed files costs one process and
 * nine cheap reads instead of ten processes. It is killed after an idle minute
 * and started again for the next read, so a helper never outlives the work; a
 * reply that cannot be framed ends it, because a helper that guesses is worse
 * than a process per read.
 *
 * Two things this deliberately does not do: it does not start a child until a
 * read needs one (a project the reader only looks at costs nothing), and it does
 * not answer a spec it cannot express — a path with a newline in it, or an object
 * larger than the buffer a spawned read would carry — so a caller keeps the
 * process for those and the answer stays what it was.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'

/** Objects larger than this are refused the way `git show`'s buffer refuses them. */
const MAX_OBJECT_BYTES = 8 * 1024 * 1024
/** How long an idle helper is kept before it is stopped. */
const IDLE_MS = 60_000
/** How long one object reply may take before a stalled child is killed. */
const REPLY_TIMEOUT_MS = 10_000
/** A reply header longer than this is not the batch protocol. */
const MAX_HEADER_BYTES = 4096

/** What the helpers have cost this process, for the instruments and the gate. */
let helpersStarted = 0
let helperReads = 0
let helperMisses = 0
let helperFallbacks = 0
let helperBytes = 0

export interface GitObjectStats {
  /** Children started (one per repository, until the idle stop). */
  helpersStarted: number
  /** Reads answered by a child. */
  reads: number
  /** Reads the child answered "missing". */
  misses: number
  /** Reads a caller had to take elsewhere: a spec or object the child cannot carry. */
  fallbacks: number
  /** Bytes of object content handed back. */
  bytes: number
}

export function getGitObjectStats(): GitObjectStats {
  return { helpersStarted, reads: helperReads, misses: helperMisses, fallbacks: helperFallbacks, bytes: helperBytes }
}

/** The answer to one object read. */
export interface GitObjectRead {
  /** The object's bytes, or null when git says there is no such object. */
  buffer: Buffer | null
  /**
   * True only when `cat-file --batch` answered `<spec> missing`: a spec git
   * cannot resolve. `ambiguous` and helper failures leave this unset and carry
   * `unavailable` instead, so a caller that only wants "no such side" never
   * confuses those with a missing file.
   */
  missing?: boolean
  /**
   * Set when the child could not answer and the caller should keep its process:
   * the spec cannot be expressed on one line, the object is larger than the
   * buffer a spawned read allows, the spec is ambiguous, or the child stopped.
   */
  unavailable?: string
}

interface Helper {
  /** The map key: the worktree this child resolves specs in. */
  key: string
  child: ChildProcessWithoutNullStreams
  /** Bytes read but not yet framed into a reply, in arrival order. */
  chunks: Buffer[]
  buffered: number
  /** The one request in flight; `cat-file --batch` answers one line at a time. */
  pending: ((reading: GitObjectRead) => void) | null
  /** Requests wait here so two callers never interleave in the pipe. */
  queue: (() => void)[]
  idle: NodeJS.Timeout | undefined
  closed: boolean
}

const helpers = new Map<string, Helper>()

/** Refuse a spec that cannot be one request line. */
function reasonForSpec(spec: string): string | undefined {
  if (!spec) return 'empty'
  if (spec.includes('\n') || spec.includes('\r')) return 'newline in the spec'
  return undefined
}

/**
 * The first line of the buffered bytes, with its raw length.
 *
 * The reply header is ASCII (`<oid> <type> <size>`), but a `missing` reply echoes
 * the spec, which can carry a filename in any encoding — so framing counts raw
 * bytes and never re-encodes the header.
 */
function peekHeader(helper: Helper): { text: string; bytes: number } | undefined {
  const parts: Buffer[] = []
  let bytes = 0
  for (const chunk of helper.chunks) {
    const newline = chunk.indexOf(10)
    if (newline >= 0) {
      parts.push(chunk.subarray(0, newline))
      return { text: Buffer.concat(parts).toString('utf8'), bytes: bytes + newline }
    }
    parts.push(chunk)
    bytes += chunk.length
    if (bytes > MAX_HEADER_BYTES) return { text: '', bytes: -1 }
  }
  return undefined
}

/** Take exactly `count` bytes off the front of the buffer. */
function takeBytes(helper: Helper, count: number): Buffer {
  const pieces: Buffer[] = []
  let left = count
  while (left > 0 && helper.chunks.length > 0) {
    const chunk = helper.chunks[0]!
    if (chunk.length <= left) {
      pieces.push(chunk)
      helper.chunks.shift()
      left -= chunk.length
    } else {
      pieces.push(chunk.subarray(0, left))
      helper.chunks[0] = chunk.subarray(left)
      left = 0
    }
  }
  helper.buffered -= count
  return pieces.length === 1 ? pieces[0]! : Buffer.concat(pieces, count)
}

function stopHelper(helper: Helper, reason = 'the helper stopped'): void {
  if (helper.closed) return
  helper.closed = true
  helper.chunks = []
  helper.buffered = 0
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
  pending?.({ buffer: null, unavailable: reason })
  const queued = helper.queue
  helper.queue = []
  for (const next of queued) next()
}

/** Frame whatever replies are complete, then hand the pipe to the next caller. */
function drain(helper: Helper): void {
  for (;;) {
    const pending = helper.pending
    if (!pending || helper.closed) return
    const header = peekHeader(helper)
    if (!header) return
    if (header.bytes < 0) {
      stopHelper(helper, 'the reply header is not the batch protocol')
      return
    }
    // A `missing` or `ambiguous` reply echoes the spec verbatim before the last
    // space (`HEAD:dir/my file.ts missing`), so matching the suffix rather than
    // `split(' ').length === 2` keeps a space in a filename from being read as a
    // broken protocol — which used to kill a healthy helper and restart it on
    // the next read. `ambiguous` is not `missing`: an ambiguous short id keeps
    // its process so the error pane shows git's own ambiguity message.
    if (header.text.endsWith(' missing') || header.text.endsWith(' ambiguous')) {
      if (helper.buffered < header.bytes + 1) return
      const isMissing = header.text.endsWith(' missing')
      takeBytes(helper, header.bytes + 1)
      helper.pending = null
      pending(isMissing ? { buffer: null, missing: true } : { buffer: null, unavailable: 'ambiguous object name' })
      continue
    }
    const fields = header.text.split(' ')
    const size = Number(fields[2])
    if (fields.length !== 3 || !Number.isFinite(size) || size < 0) {
      // Not the batch protocol: stop rather than read the next reply wrong.
      stopHelper(helper, `unexpected reply: ${header.text.slice(0, 80)}`)
      return
    }
    if (size > MAX_OBJECT_BYTES) {
      // Do not buffer it: the spawned read this replaces refuses it too.
      stopHelper(helper, `object larger than ${MAX_OBJECT_BYTES} bytes`)
      return
    }
    if (helper.buffered < header.bytes + 1 + size + 1) return
    takeBytes(helper, header.bytes + 1)
    const body = takeBytes(helper, size)
    takeBytes(helper, 1)
    helper.pending = null
    pending({ buffer: body })
  }
}

/** Answer one queued request, then hand the pipe to the next caller. */
function pump(helper: Helper): void {
  if (helper.closed) return
  const next = helper.queue.shift()
  if (next) next()
}

function request(helper: Helper, spec: string): Promise<GitObjectRead> {
  const reason = reasonForSpec(spec)
  if (reason) {
    helperFallbacks += 1
    return Promise.resolve({ buffer: null, unavailable: reason })
  }
  return new Promise<GitObjectRead>((resolve) => {
    const run = (): void => {
      if (helper.closed) {
        helperFallbacks += 1
        resolve({ buffer: null, unavailable: 'the helper stopped' })
        return
      }
      const timer = setTimeout(() => {
        if (helper.pending !== onReply) return
        stopHelper(helper, 'the helper timed out')
      }, REPLY_TIMEOUT_MS)
      timer.unref?.()
      const onReply = (reading: GitObjectRead): void => {
        clearTimeout(timer)
        if (reading.unavailable) helperFallbacks += 1
        else if (reading.buffer) {
          helperReads += 1
          helperBytes += reading.buffer.length
        } else helperMisses += 1
        resolve(reading)
        pump(helper)
      }
      helper.pending = onReply
      try {
        helper.child.stdin.write(`${spec}\n`)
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

function startHelper(key: string, root: string): Helper | undefined {
  let child: ChildProcessWithoutNullStreams
  try {
    child = spawn('git', ['-C', root, 'cat-file', '--batch'], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' }
    })
  } catch {
    return undefined
  }
  helpersStarted += 1
  const helper: Helper = {
    key,
    child,
    chunks: [],
    buffered: 0,
    pending: null,
    queue: [],
    idle: undefined,
    closed: false
  }
  child.stdout.on('data', (chunk: Buffer) => {
    helper.chunks.push(chunk)
    helper.buffered += chunk.length
    drain(helper)
  })
  child.stdin.on('error', () => stopHelper(helper))
  child.stdout.on('error', () => stopHelper(helper))
  child.stderr.on('error', () => stopHelper(helper))
  child.on('error', () => stopHelper(helper))
  child.on('exit', () => stopHelper(helper))
  // stderr is diagnostics, not protocol; drain it so a full pipe cannot stall.
  child.stderr.on('data', () => {})
  helpers.set(key, helper)
  return helper
}

/**
 * Read objects through a warm child, one repository at a time.
 *
 * `root` is the worktree the specs are resolved in; `specs` are git revision
 * specs (`<commit>:<path>`, a commit id, `HEAD:README.md`). The result is one
 * reading per spec, in the same order.
 */
export async function readGitObjects(root: string, specs: readonly string[]): Promise<GitObjectRead[]> {
  if (!root || specs.length === 0) return []
  // An escape hatch for a machine where the child misbehaves: every read then
  // keeps its process, exactly as it did before this file existed.
  if (process.env.PI_DESKTOP_GIT_CHILDREN === 'off') {
    return specs.map(() => ({ buffer: null, unavailable: 'the warm children are turned off' }))
  }
  const key = process.platform === 'win32' ? root.toLowerCase() : root
  let helper = helpers.get(key)
  if (!helper || helper.closed) helper = startHelper(key, root)
  if (!helper) return specs.map(() => ({ buffer: null, unavailable: 'the helper did not start' }))
  if (helper.idle) clearTimeout(helper.idle)
  helper.idle = undefined
  try {
    const readings: GitObjectRead[] = []
    for (const spec of specs) {
      const reading = await request(helper, spec)
      if (reading.buffer && reading.buffer.length > MAX_OBJECT_BYTES) {
        helperFallbacks += 1
        readings.push({ buffer: null, unavailable: `object larger than ${MAX_OBJECT_BYTES} bytes` })
        continue
      }
      readings.push(reading)
    }
    return readings
  } finally {
    if (!helper.closed) {
      helper.idle = setTimeout(() => stopHelper(helper), IDLE_MS)
      helper.idle.unref?.()
    }
  }
}

/** Read one object; a null buffer means git says it is not there. */
export async function readGitObject(root: string, spec: string): Promise<GitObjectRead> {
  const [reading] = await readGitObjects(root, [spec])
  return reading ?? { buffer: null }
}

/**
 * Start the child for a repository the reader is about to look at.
 *
 * A review's first file view pays the child's start-up — 169–202 ms measured,
 * about what the `git show` it replaces costs — and every view after it 4–12 ms.
 * The panel that shows diffs asks for its ± line counts before it draws them, so
 * that read is the moment the reader said "I am about to look at files": the
 * child is started there, and the first click is a warm read.
 *
 * Nothing waits for it. A child started here is idle-stopped after a minute
 * exactly as one started by a read is, so a reader who never opens a file pays
 * one background process for that minute and nothing else.
 */
export function warmGitObjects(root: string): void {
  if (!root) return
  const key = process.platform === 'win32' ? root.toLowerCase() : root
  if (helpers.has(key)) return
  // The HEAD commit object is a few hundred bytes, and reading it is what opens
  // the object database: the first read pays for the child's start-up itself.
  void readGitObject(root, 'HEAD').catch(() => {
    /* a warm-up that fails changes nothing: the next read starts its own child */
  })
}

/**
 * Stop every child.
 *
 * Resolves once they have exited, so a caller that is about to remove a
 * repository folder — a test's fixture — knows the handles are closed. Windows
 * refuses a delete while a process still holds one inside the folder.
 */
export async function stopGitObjectHelpers(): Promise<void> {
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
