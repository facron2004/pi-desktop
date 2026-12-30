/**
 * Reading a workspace file through a handle that was already verified.
 *
 * These are the two doors the Files viewer, the `read` preview and the project's
 * text search read through, and they share one shape: a cap, a decode that
 * refuses what it cannot read as text, and a *second* stat after the read so a
 * file that changed while it was being read is reported as truncated rather
 * than served half-old. They lived in `src/main/ipc.ts` until the text search
 * moved into its own module; the search needed the same reader, and a module
 * that reads files should not have to import the IPC layer to get it.
 */
import { constants, type BigIntStats } from 'node:fs'
import { open, stat, type FileHandle } from 'node:fs/promises'
import { decodeBoundedTextBuffer } from './text-decode'

/** The most of one file a viewer or a search reads. */
export const MAX_FILE_BYTES = 512 * 1024

/**
 * `O_NONBLOCK` keeps a FIFO or a device from parking the open forever; it has no
 * meaning for a regular file, so it is added where the platform offers it.
 */
export const READ_FILE_FLAGS = constants.O_NONBLOCK === undefined
  ? 'r'
  : constants.O_RDONLY | constants.O_NONBLOCK

/**
 * Read one file by path, bounded.
 *
 * The caller named this path itself (a picture beside a conversation, a helper
 * under the app's data folder), so it is a stat and an open rather than the
 * workspace gate. A path a *queried* root produced goes through
 * `openWorkspaceFile` instead.
 */
export async function readBoundedFile(
  target: string,
  maxBytes = MAX_FILE_BYTES
): Promise<{ content: string; truncated: boolean; size: number } | null> {
  let handle: FileHandle | undefined
  try {
    const beforeOpen = await stat(target)
    if (!beforeOpen.isFile()) return null
    handle = await open(target, READ_FILE_FLAGS)
    return await readBoundedHandle(handle, maxBytes)
  } catch {
    return null
  } finally {
    if (handle) await handle.close().catch(() => {})
  }
}

/**
 * Read one open handle, bounded, and say whether its content is what was read.
 *
 * `truncated` covers both ways the answer is not the whole file: the cap was
 * reached, or the file changed between the read and the stat after it. A search
 * treats both as "not a result", because a hit in the part nobody read is a
 * result the reader cannot find.
 */
export async function readBoundedHandle(
  handle: FileHandle,
  maxBytes: number,
  onBytesRead?: (totalRead: number) => void,
  initialStats?: BigIntStats,
  mode: 'display' | 'search' = 'display'
): Promise<{ content: string; truncated: boolean; size: number } | null> {
  try {
    const stats = initialStats ?? await handle.stat({ bigint: true })
    if (!stats.isFile()) return null
    const byteLimit = BigInt(maxBytes)
    const truncated = stats.size > byteLimit
    const bytesToRead = Number(truncated ? byteLimit : stats.size)
    let content = ''
    if (bytesToRead > 0) {
      const buffer = Buffer.allocUnsafe(bytesToRead)
      let totalRead = 0
      while (totalRead < bytesToRead) {
        const { bytesRead } = await handle.read(buffer, totalRead, bytesToRead - totalRead, totalRead)
        if (bytesRead === 0) break
        totalRead += bytesRead
        onBytesRead?.(totalRead)
      }
      content = decodeBoundedTextBuffer(buffer.subarray(0, totalRead), mode)
    }
    const after = await handle.stat({ bigint: true })
    const changedDuringRead =
      stats.size !== after.size || stats.mtimeNs !== after.mtimeNs || stats.ctimeNs !== after.ctimeNs
    return {
      content,
      truncated: truncated || changedDuringRead,
      size: Number(after.size)
    }
  } catch {
    return null
  }
}
