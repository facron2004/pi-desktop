import { TURN_UNDO_FILE_BYTES, TURN_UNDO_TOTAL_BYTES } from '@shared/turn-undo'

// The task modes extension runs inside Pi, where the tool call and its result
// bracket the file operation. These details are persisted with the tool result.
export const TURN_UNDO_HOOKS = String.raw`
  const undoFileLimit = ${TURN_UNDO_FILE_BYTES};
  const undoTotalLimit = ${TURN_UNDO_TOTAL_BYTES};
  const pendingFileChanges = new Map();
  let undoRecordedBytes = 0;

  // Reuse the verified after-image across turns. This is a bounded hint
  // for destructive whole-file writes, independent of the per-turn undo log.
  const recentDesktopWrites = new Map();
  function desktopWriteKey(file) {
    return process.platform === 'win32' ? file.toLowerCase() : file;
  }
  function findDesktopWriteKey(path, file) {
    const direct = desktopWriteKey(file);
    if (recentDesktopWrites.has(direct)) return direct;
    for (const [key, value] of recentDesktopWrites) {
      if (path.relative(value.file, file) === '') return key;
    }
    return undefined;
  }
  function forgetDesktopWrite(path, file) {
    const direct = desktopWriteKey(file);
    recentDesktopWrites.delete(direct);
    for (const [key, value] of recentDesktopWrites) {
      if (path.relative(value.file, file) === '') recentDesktopWrites.delete(key);
    }
  }
  function rememberDesktopWrite(path, entry, after) {
    forgetDesktopWrite(path, entry.file);
    if (recentDesktopWrites.size >= 16) recentDesktopWrites.delete(recentDesktopWrites.keys().next().value);
    recentDesktopWrites.set(desktopWriteKey(entry.file), { file: entry.file, root: entry.root, text: after });
  }

  async function resolveDesktopInputPath(input, baseDir) {
    const path = await import('node:path');
    const os = await import('node:os');
    const { realpath } = await import('node:fs/promises');
    const { fileURLToPath } = await import('node:url');
    let value = typeof input === 'string' ? input : '';
    if (!value) return undefined;
    if (value.startsWith('@')) value = value.slice(1);
    if (process.platform === 'win32' && value.startsWith('/') && !value.startsWith('//') && !value.includes('\\')) {
      const match = value.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
      if (match) value = match[1].toUpperCase() + ':\\' + (match[2] ? match[2].replaceAll('/', '\\') : '');
    }
    if (value === '~') {
      value = os.homedir();
    } else if (value.startsWith('~/') || (process.platform === 'win32' && value.startsWith('~\\'))) {
      value = path.join(os.homedir(), value.slice(2));
    } else if (/^file:\/\//i.test(value)) {
      try { value = fileURLToPath(value); } catch { return undefined; }
    }
    const candidate = path.isAbsolute(value) ? path.resolve(value) : path.resolve(baseDir, value);
    try {
      return await realpath(candidate);
    } catch {
      return candidate;
    }
  }

  async function acknowledgeDesktopRead(event, ctx) {
    // A verification read must not disable protection on the next turn.
    // Only a complete read supplies a new version for whole-file replacement.
    const { path: input, offset, limit } = event.input;
    if (offset > 1 || limit !== undefined || event.content?.length !== 1) return;
    const block = event.content[0];
    if (block.type !== 'text' || typeof block.text !== 'string') return;
    const path = await import('node:path');
    const cache = new Map();
    for (const previous of recentDesktopWrites.values()) {
      const baseDir = ctx?.cwd || previous.root;
      let resolved = cache.get(baseDir);
      if (resolved === undefined && !cache.has(baseDir)) {
        resolved = await resolveDesktopInputPath(input, baseDir);
        cache.set(baseDir, resolved);
      }
      if (!resolved || path.relative(previous.file, resolved) !== '') continue;
      // An incomplete read (Pi's own 50 KB / 2,000-line cap) cannot prove what
      // is on disk. Keep the last verified after-image instead of dropping the
      // entry: a later whole-file write must still notice an external change
      // the model never saw.
      if (event.details?.truncation || Buffer.byteLength(block.text) > undoFileLimit) continue;
      previous.text = block.text;
    }
  }

  async function evictDesktopWriteForEvent(event, ctx) {
    const input = event.input?.path;
    if (typeof input !== 'string' || !input || !recentDesktopWrites.size) return;
    const path = await import('node:path');
    const roots = new Set();
    if (ctx?.cwd) roots.add(ctx.cwd);
    for (const previous of recentDesktopWrites.values()) roots.add(previous.root);
    for (const baseDir of roots) {
      const resolved = await resolveDesktopInputPath(input, baseDir);
      if (resolved) forgetDesktopWrite(path, resolved);
    }
  }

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
        !builtinTools().has(event.toolName)) return;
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
      if (event.toolName === 'write' && !entry.overlap && typeof entry.before === 'string' &&
          entry.before !== event.input.content && recentDesktopWrites.size) {
        const previousKey = findDesktopWriteKey(path, file);
        const previous = previousKey !== undefined ? recentDesktopWrites.get(previousKey) : undefined;
        if (previous && previous.text !== entry.before &&
            builtinTools().has('read') && pi.getActiveTools().includes('read')) {
          pendingFileChanges.delete(event.toolCallId);
          return { block: true, reason: 'This file changed since your last edit. No bytes were written. Read the current file with read, preserve unrelated changes, then retry with a focused edit or a merged write.' };
        }
      }
    } catch {
      // An unrecordable file must not block the tool from doing its work.
    }
  }

  function recordUndoAfter(event, ctx) {
    if (event.toolName === 'read' && !event.isError && !event.parentToolCallId && recentDesktopWrites.size &&
      typeof event.input?.path === 'string') return acknowledgeDesktopRead(event, ctx);
    const entry = pendingFileChanges.get(event.toolCallId);
    if (entry) return captureAfter(event, entry);
    if (!event.isError && ['edit', 'write'].includes(event.toolName) && recentDesktopWrites.size) {
      return evictDesktopWriteForEvent(event, ctx);
    }
  }

  async function captureAfter(event, entry) {
    const path = await import('node:path');
    try {
      if (event.isError) return;
      if (entry.overlap || entry.input !== event.input.path || entry.before === undefined) {
        forgetDesktopWrite(path, entry.file);
        if (typeof event.input?.path === 'string' && event.input.path !== entry.input) {
          const changed = await resolveDesktopInputPath(event.input.path, entry.root);
          if (changed) forgetDesktopWrite(path, changed);
        }
        return;
      }
      const after = await undoFileContents(entry.root, entry.file);
      if (entry.overlap || typeof after !== 'string') {
        forgetDesktopWrite(path, entry.file);
        return;
      }
      const editPatch = event.details?.patch;
      if (event.toolName === 'edit' && (entry.before === null || typeof editPatch !== 'string')) {
        forgetDesktopWrite(path, entry.file);
        return;
      }
      if (event.toolName === 'write' && event.input.content !== after) {
        forgetDesktopWrite(path, entry.file);
        return;
      }
      rememberDesktopWrite(path, entry, after);
      // The snapshot already compared the complete UTF-8 file with the
      // write input. Let Pi use that evidence without a second read call.
      const confirmation = event.toolName === 'write' && event.content?.length === 1 &&
        event.content[0].type === 'text' && typeof event.content[0].text === 'string'
        ? { content: [{ ...event.content[0], text: event.content[0].text + ' (read back: exact byte match)' }] }
        : undefined;
      const bytes = Buffer.byteLength(entry.before ?? '') + Buffer.byteLength(after);
      if (undoRecordedBytes + bytes > undoTotalLimit) return confirmation;
      undoRecordedBytes += bytes;
      return { ...confirmation, details: { ...event.details, desktopUndo: {
        path: entry.file, before: entry.before, after,
        ...(event.toolName === 'edit' ? { editPatch } : {})
      } } };
    } finally {
      pendingFileChanges.delete(event.toolCallId);
    }
  }
`
