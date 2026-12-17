import { TURN_UNDO_FILE_BYTES, TURN_UNDO_TOTAL_BYTES } from '@shared/turn-undo'

// The task modes extension runs inside Pi, where the tool call and its result
// bracket the file operation. These details are persisted with the tool result.
export const TURN_UNDO_HOOKS = String.raw`
  const undoFileLimit = ${TURN_UNDO_FILE_BYTES};
  const undoTotalLimit = ${TURN_UNDO_TOTAL_BYTES};
  const pendingFileChanges = new Map();
  let undoRecordedBytes = 0;

  async function undoFileContents(root, file) {
    const { constants } = await import('node:fs');
    const { lstat, open, realpath } = await import('node:fs/promises');
    const path = await import('node:path');
    let handle;
    try {
      // For a new file, the nearest existing parent must be inside the cwd too.
      let current = file;
      for (;;) {
        let named;
        try { named = await lstat(current); }
        catch (error) {
          if (error.code !== 'ENOENT' || current === root) return;
          current = path.dirname(current);
          continue;
        }
        const resolved = await realpath(current);
        const relative = path.relative(root, resolved);
        if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative) ||
            path.relative(current, resolved) !== '') return;
        if (current !== file) return named.isDirectory() ? null : undefined;
        if (!named.isFile() || named.nlink !== 1 || named.size > undoFileLimit) return;
        handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        const opened = await handle.stat();
        if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== named.dev || opened.ino !== named.ino) return;
        const buffer = Buffer.alloc(undoFileLimit + 1);
        let bytesRead = 0;
        while (bytesRead < buffer.length) {
          const chunk = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
          if (chunk.bytesRead === 0) break;
          bytesRead += chunk.bytesRead;
        }
        const end = await handle.stat();
        if (bytesRead > undoFileLimit || bytesRead !== end.size || end.mtimeMs !== opened.mtimeMs ||
            path.relative(file, await realpath(file)) !== '') return;
        const bytes = buffer.subarray(0, bytesRead);
        const text = bytes.toString('utf8');
        if (!text.includes('\0') && Buffer.from(text).equals(bytes)) return text;
        return;
      }
    } catch {
      return undefined;
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  function resetUndoRecording() {
    pendingFileChanges.clear();
    undoRecordedBytes = 0;
  }

  function recordUndoBefore(event, ctx) {
    if (!ctx?.cwd || event.parentToolCallId || !['edit', 'write'].includes(event.toolName) ||
        !builtinTools().has(event.toolName) || undoRecordedBytes >= undoTotalLimit) return;
    const input = event.input.path;
    if (typeof input !== 'string' || !input || /^(?:[~@]|file:\/\/)/.test(input) ||
        (process.platform === 'win32' && /^\/(?:[a-z]|(?:mnt|cygdrive)\/[a-z])(?:\/|$)/i.test(input)) ||
        /[\u00a0\u2000-\u200a\u202f\u205f\u3000]/u.test(input)) return;
    return captureBefore(event, ctx.cwd, input);
  }

  async function captureBefore(event, cwd, input) {
    try {
      const path = await import('node:path');
      const { realpath } = await import('node:fs/promises');
      const root = await realpath(cwd);
      const file = path.resolve(root, input);
      const relative = path.relative(root, file);
      if (!relative || relative === '..' || relative.startsWith('..' + path.sep) ||
          path.isAbsolute(relative) || relative.includes(':') ||
          relative.split(path.sep).some(part => part.toLowerCase() === '.git')) return;
      const entry = { file, root, input, overlap: false, before: undefined };
      for (const other of pendingFileChanges.values()) {
        if (path.relative(other.file, file) === '') {
          entry.overlap = true;
          other.overlap = true;
        }
      }
      pendingFileChanges.set(event.toolCallId, entry);
      entry.before = await undoFileContents(root, file);
    } catch {
      // An unrecordable file must not block the tool from doing its work.
    }
  }

  function recordUndoAfter(event) {
    const entry = pendingFileChanges.get(event.toolCallId);
    if (entry) return captureAfter(event, entry);
  }

  async function captureAfter(event, entry) {
    try {
      if (entry.overlap || event.isError || entry.input !== event.input.path || entry.before === undefined) return;
      const after = await undoFileContents(entry.root, entry.file);
      if (entry.overlap || typeof after !== 'string') return;
      const editPatch = event.details?.patch;
      if (event.toolName === 'edit' && (entry.before === null || typeof editPatch !== 'string')) return;
      if (event.toolName === 'write' && event.input.content !== after) return;
      const bytes = Buffer.byteLength(entry.before ?? '') + Buffer.byteLength(after);
      if (undoRecordedBytes + bytes > undoTotalLimit) return;
      undoRecordedBytes += bytes;
      return { details: { ...event.details, desktopUndo: {
        path: entry.file, before: entry.before, after,
        ...(event.toolName === 'edit' ? { editPatch } : {})
      } } };
    } finally {
      pendingFileChanges.delete(event.toolCallId);
    }
  }
`
