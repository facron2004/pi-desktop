import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { test, type TestContext } from 'node:test'
import { createTwoFilesPatch } from 'diff'
import { undoTurnFiles } from '../src/main/git'
import { TURN_UNDO_HOOKS } from '../src/main/pi/turn-undo'
import type { TurnUndoEdit } from '../src/shared/turn-undo'

async function worktree(t: TestContext) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'pi-turn-undo-test-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true })
  git('init', '-q')
  git('config', 'core.autocrlf', 'false')
  return {
    root,
    git,
    edit: (name: string, before: string | null, after: string): TurnUndoEdit => ({ path: path.join(root, name), before, after }),
    write: (name: string, value: string) => writeFile(path.join(root, name), value),
    read: (name: string) => readFile(path.join(root, name), 'utf8')
  }
}

test('preview is read-only and undo preserves earlier edits, later edits, and the index', async t => {
  const repo = await worktree(t)
  const name = 'src 文 件.txt'
  const staged = 'starting\nvalue\na\nb\nc\nend\n'
  const before = staged.replace('starting', 'my earlier change').replace('value', 'my earlier value')
  const after = before.replace('my earlier value', 'Pi changed this')
  const current = after.replace('\na\n', '\nmy later change\n')
  await repo.write(name, staged)
  repo.git('add', '--', name)
  await repo.write(name, current)
  const edit = repo.edit(name, before, after)
  edit.editPatch = createTwoFilesPatch(name, name, before, after)
  const preview = await undoTurnFiles(repo.root, repo.root, [edit])
  assert.equal(preview.ok, true)
  if (!preview.ok) return
  const expected = before.replace('\na\n', '\nmy later change\n')
  assert.deepEqual(preview.changes, [{ path: name, current, restored: expected }])
  assert.equal(await repo.read(name), current)
  const result = await undoTurnFiles(repo.root, repo.root, [edit], preview.revision)
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(await repo.read(name), expected)
  assert.equal(repo.git('show', `:${name}`), staged)
})

test('any conflict blocks the whole turn, including a clean file', async t => {
  const repo = await worktree(t)
  const clean = repo.edit('clean.txt', 'before\n', 'after\n')
  const conflict = repo.edit('conflict.txt', 'before\n', 'after\n')
  await repo.write('clean.txt', clean.after)
  await repo.write('conflict.txt', 'my overlapping edit\n')
  assert.deepEqual(await undoTurnFiles(repo.root, repo.root, [clean, conflict]), {
    ok: false, reason: 'conflict', paths: ['conflict.txt']
  })
  assert.equal(await repo.read('clean.txt'), clean.after)
  assert.equal(await repo.read('conflict.txt'), 'my overlapping edit\n')
})

test('an edit after preview invalidates confirmation even when it could be merged', async t => {
  const repo = await worktree(t)
  const edit = repo.edit('file.txt', 'before\na\nb\nc\nend\n', 'after\na\nb\nc\nend\n')
  await repo.write('file.txt', edit.after)
  const preview = await undoTurnFiles(repo.root, repo.root, [edit])
  assert.equal(preview.ok, true)
  if (!preview.ok) return
  const updated = edit.after.replace('end', 'changed after preview')
  await repo.write('file.txt', updated)
  assert.deepEqual(await undoTurnFiles(repo.root, repo.root, [edit], preview.revision), {
    ok: false, reason: 'stale', paths: []
  })
  assert.equal(await repo.read('file.txt'), updated)
})

test('a turn can undo a rewrite and remove unchanged new files, including an empty file', async t => {
  const repo = await worktree(t)
  const first = repo.edit('rewritten.txt', '\uFEFFmy\r\nold', 'Pi\r\nchanged')
  const second = repo.edit('rewritten.txt', first.after, 'Pi\r\nchanged again')
  const added = repo.edit('new.txt', null, 'new file\n')
  const empty = repo.edit('empty.txt', null, '')
  const edits = [first, second, added, empty]
  await Promise.all([repo.write('rewritten.txt', second.after), repo.write('new.txt', added.after), repo.write('empty.txt', '')])
  const preview = await undoTurnFiles(repo.root, repo.root, edits)
  assert.equal(preview.ok, true)
  if (!preview.ok) return
  assert.deepEqual(preview.changes.map(file => file.restored), [first.before, null, null])
  const result = await undoTurnFiles(repo.root, repo.root, edits, preview.revision)
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(await repo.read('rewritten.txt'), first.before)
  await assert.rejects(repo.read('new.txt'), { code: 'ENOENT' })
  await assert.rejects(repo.read('empty.txt'), { code: 'ENOENT' })
})

test('a modified new file and discontinuous or unverified records fail closed', async t => {
  const repo = await worktree(t)
  const name = 'file.txt'
  await repo.write(name, 'manual addition\n')
  assert.deepEqual(await undoTurnFiles(repo.root, repo.root, [repo.edit(name, null, 'new\n')]), {
    ok: false, reason: 'conflict', paths: [name]
  })
  assert.deepEqual(await undoTurnFiles(repo.root, repo.root, [
    repo.edit(name, 'first\n', 'second\n'), repo.edit(name, 'changed outside tool\n', 'manual addition\n')
  ]), { ok: false, reason: 'unavailable', paths: [name] })
  assert.deepEqual(await undoTurnFiles(repo.root, repo.root, [{
    ...repo.edit(name, 'first\n', 'manual addition\n'),
    editPatch: createTwoFilesPatch(name, name, 'first\n', 'second\n')
  }]), { ok: false, reason: 'unavailable', paths: [name] })
})

test('undo preserves CRLF when Git normalizes files in the index', async t => {
  const repo = await worktree(t)
  repo.git('config', 'core.autocrlf', 'true')
  const name = 'file.txt'
  const edit = repo.edit(name, 'manual\r\nbefore\r\n', 'manual\r\nafter\r\n')
  await repo.write(name, edit.before!)
  repo.git('add', '--', name)
  await repo.write(name, edit.after)
  const preview = await undoTurnFiles(repo.root, repo.root, [edit])
  assert.equal(preview.ok, true)
  if (!preview.ok) return
  const result = await undoTurnFiles(repo.root, repo.root, [edit], preview.revision)
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(await repo.read(name), edit.before)
})

test('a nested workspace cannot undo a recorded file elsewhere in the repository', async t => {
  const repo = await worktree(t)
  const workspace = path.join(repo.root, 'nested')
  await mkdir(workspace)
  const edit = repo.edit('file.txt', 'before\n', 'after\n')
  await repo.write('file.txt', edit.after)
  const result = await undoTurnFiles(repo.root, workspace, [edit])
  assert.deepEqual(result, { ok: false, reason: 'unavailable', paths: [edit.path] })
  assert.equal(await repo.read('file.txt'), edit.after)
})

test('Pi hooks record only successful writes and reject overlapping snapshots', async t => {
  const repo = await worktree(t)
  type Event = { toolName: string; toolCallId: string; input: { path: string; content: string }; isError?: boolean }
  const { recordUndoBefore, recordUndoAfter } = new Function('builtinTools',
    `${TURN_UNDO_HOOKS}\nreturn { recordUndoBefore, recordUndoAfter };`
  )(() => new Set(['write'])) as {
    recordUndoBefore(event: Event, ctx: { cwd: string }): Promise<void>
    recordUndoAfter(event: Event): Promise<unknown>
  }
  const ctx = { cwd: repo.root }
  const call = (toolCallId: string, content: string): Event => ({ toolName: 'write', toolCallId, input: { path: 'file.txt', content } })
  const first = call('first', 'Pi content\n')
  await repo.write('file.txt', 'existing content\n')
  await recordUndoBefore(first, ctx)
  await repo.write('file.txt', first.input.content)
  assert.deepEqual(await recordUndoAfter(first), {
    details: { desktopUndo: repo.edit('file.txt', 'existing content\n', first.input.content) }
  })
  const second = call('second', 'second\n')
  const third = call('third', 'third\n')
  await recordUndoBefore(second, ctx)
  await recordUndoBefore(third, ctx)
  await repo.write('file.txt', second.input.content)
  assert.equal(await recordUndoAfter(second), undefined)
  await repo.write('file.txt', third.input.content)
  assert.equal(await recordUndoAfter(third), undefined)
})

test('write receipts confirm a complete byte match only for verified successful snapshots', async t => {
  const repo = await worktree(t)
  const hooks = new Function('builtinTools',
    `${TURN_UNDO_HOOKS}\nreturn { recordUndoBefore, recordUndoAfter };`
  )(() => new Set(['write']))
  const ctx = { cwd: repo.root }
  const content = '第一行\r\nsecond\n'
  const result = async (name: string, disk: string, isError = false) => {
    const event = {
      toolName: 'write', toolCallId: name, input: { path: name, content },
      content: [{ type: 'text', text: 'Successfully wrote to ' + name }],
      details: { extra: true }, isError
    }
    await hooks.recordUndoBefore(event, ctx)
    await repo.write(name, disk)
    return hooks.recordUndoAfter(event)
  }
  assert.deepEqual(await result('ok.txt', content), {
    content: [{ type: 'text', text: 'Successfully wrote to ok.txt (read back: exact byte match)' }],
    details: { extra: true, desktopUndo: repo.edit('ok.txt', null, content) }
  })
  assert.equal(await result('different.txt', content.replace('\r\n', '\n')), undefined)
  assert.equal(await result('failed.txt', content, true), undefined)
  assert.equal(await result('large.txt', 'x'.repeat(128 * 1024 + 1)), undefined)
})

test('a later turn must reread an externally changed file before replacing it, preserving undo', async t => {
  const repo = await worktree(t)
  const ctx = { cwd: repo.root }
  const tools = ['read', 'edit', 'write']
  let active = tools
  const hooks = new Function('builtinTools', 'pi',
    `${TURN_UNDO_HOOKS}\nreturn { recordUndoBefore, recordUndoAfter, resetUndoRecording };`
  )(() => new Set(tools), { getActiveTools: () => active })
  const write = (id: string, content: string) => ({
    toolName: 'write', toolCallId: id, input: { path: 'report.txt', content }
  })
  const read = (text: string) => ({
    toolName: 'read', input: { path: './report.txt' }, content: [{ type: 'text', text }]
  })
  const first = write('first', 'original')
  await hooks.recordUndoBefore(first, ctx)
  await repo.write('report.txt', first.input.content)
  await hooks.recordUndoAfter(first)
  await hooks.recordUndoAfter(read(first.input.content))
  hooks.resetUndoRecording()

  const external = 'original\napproved'
  await repo.write('report.txt', external)
  const stale = write('stale', 'updated')
  const refusal = await hooks.recordUndoBefore(stale, ctx)
  assert.equal(refusal.block, true)
  assert.match(refusal.reason, /changed since your last edit/i)
  await hooks.recordUndoAfter({ ...read(external), isError: true })
  await hooks.recordUndoAfter({ ...read(external), input: { path: 'other.txt' } })
  await hooks.recordUndoAfter({ ...read(external), input: { path: 'report.txt', limit: 2 } })
  assert.equal((await hooks.recordUndoBefore(write('retry', 'updated'), ctx)).block, true)
  assert.equal(await repo.read('report.txt'), external)

  const edit = { toolName: 'edit', toolCallId: 'edit', input: { path: 'report.txt' } }
  assert.equal(await hooks.recordUndoBefore(edit, ctx), undefined)
  await hooks.recordUndoAfter({ ...edit, isError: true })
  active = ['write']
  assert.equal(await hooks.recordUndoBefore(stale, ctx), undefined)
  await hooks.recordUndoAfter({ ...stale, isError: true })
  active = tools
  await hooks.recordUndoAfter(read(external))
  await repo.write('report.txt', 'another update')
  assert.equal((await hooks.recordUndoBefore(write('late', 'updated'), ctx)).block, true)
  await repo.write('report.txt', external)
  await hooks.recordUndoAfter(read(external))
  const merged = write('merged', 'updated\napproved')
  assert.equal(await hooks.recordUndoBefore(merged, ctx), undefined)
  await repo.write('report.txt', merged.input.content)
  assert.deepEqual(await hooks.recordUndoAfter(merged), {
    details: { desktopUndo: repo.edit('report.txt', external, merged.input.content) }
  })
})

test('a truncated verification read never drops protection over an externally changed file', async t => {
  const repo = await worktree(t)
  const ctx = { cwd: repo.root }
  const tools = ['read', 'edit', 'write']
  const hooks = new Function('builtinTools', 'pi',
    `${TURN_UNDO_HOOKS}\nreturn { recordUndoBefore, recordUndoAfter, resetUndoRecording };`
  )(() => new Set(tools), { getActiveTools: () => tools })
  const write = (id: string, content: string) => ({
    toolName: 'write', toolCallId: id, input: { path: 'report.txt', content }
  })
  const first = write('first', 'original\n')
  await hooks.recordUndoBefore(first, ctx)
  await repo.write('report.txt', first.input.content)
  assert.ok(await hooks.recordUndoAfter(first))
  hooks.resetUndoRecording()

  const external = 'original\napproved\n'
  await repo.write('report.txt', external)
  // Pi caps a read at 50 KB / 2,000 lines and reports details.truncation. The
  // returned prefix proves only part of the current file, so it must not
  // acknowledge the external change and reopen whole-file writes.
  await hooks.recordUndoAfter({
    toolName: 'read',
    input: { path: 'report.txt' },
    content: [{ type: 'text', text: 'original\n' }],
    details: { truncation: { truncated: true, truncatedBy: 'bytes' } }
  })
  const stale = await hooks.recordUndoBefore(write('stale', 'rewritten'), ctx)
  assert.equal(stale?.block, true, 'a truncated read disabled the whole-file write guard')
  assert.equal(await repo.read('report.txt'), external)

  // A complete read of the current file is still what accepts the change.
  await hooks.recordUndoAfter({
    toolName: 'read',
    input: { path: 'report.txt' },
    content: [{ type: 'text', text: external }]
  })
  assert.equal(await hooks.recordUndoBefore(write('merged', 'rewritten'), ctx), undefined)
})

test('turn-undo read loop handles partial reads up to EOF', () => {
  assert.match(TURN_UNDO_HOOKS, /while\s*\(bytesRead\s*<\s*buffer\.length\)/)
  assert.match(TURN_UNDO_HOOKS, /if\s*\(chunk\.bytesRead\s*===\s*0\)\s*break/)
})

test('recentDesktopWrites merges case-variant paths on Windows and never keeps stale duplicate entries', async t => {
  const repo = await worktree(t)
  const ctx = { cwd: repo.root }
  const tools = ['read', 'edit', 'write']
  const hooks = new Function('builtinTools', 'pi',
    `${TURN_UNDO_HOOKS}\nreturn { recordUndoBefore, recordUndoAfter, resetUndoRecording };`
  )(() => new Set(tools), { getActiveTools: () => tools })

  const first = { toolName: 'write', toolCallId: 'w1', input: { path: 'Report.txt', content: 'v1\n' } }
  await hooks.recordUndoBefore(first, ctx)
  await repo.write('Report.txt', 'v1\n')
  await hooks.recordUndoAfter(first)

  const edited = {
    toolName: 'edit',
    toolCallId: 'e1',
    input: { path: process.platform === 'win32' ? 'report.txt' : 'Report.txt' },
    details: { patch: createTwoFilesPatch('report.txt', 'report.txt', 'v1\n', 'v2\n') }
  }
  await hooks.recordUndoBefore(edited, ctx)
  await repo.write('Report.txt', 'v2\n')
  await hooks.recordUndoAfter(edited)
  hooks.resetUndoRecording()

  // Rewriting with original casing must match the latest v2 snapshot, not stale v1.
  const third = { toolName: 'write', toolCallId: 'w2', input: { path: 'Report.txt', content: 'v3\n' } }
  assert.equal(await hooks.recordUndoBefore(third, ctx), undefined)
  await repo.write('Report.txt', 'v3\n')
  await hooks.recordUndoAfter(third)

  // An external edit must still block even when targeted with different casing on Windows.
  await repo.write('Report.txt', 'external\n')
  const blocked = await hooks.recordUndoBefore(
    { toolName: 'write', toolCallId: 'w3', input: { path: process.platform === 'win32' ? 'REPORT.TXT' : 'Report.txt', content: 'overwrite\n' } },
    ctx
  )
  assert.equal(blocked?.block, true)
})

test('acknowledgeDesktopRead unblocks writes for @path, file:// URL, and symlink/junction cwd spellings', async t => {
  const repo = await worktree(t)
  const linkParent = await mkdtemp(path.join(os.tmpdir(), 'pi-turn-undo-link-'))
  t.after(() => rm(linkParent, { recursive: true, force: true }))
  const linkedCwd = path.join(linkParent, 'workspace-link')
  await symlink(repo.root, linkedCwd, process.platform === 'win32' ? 'junction' : 'dir')

  const tools = ['read', 'edit', 'write']
  const hooks = new Function('builtinTools', 'pi',
    `${TURN_UNDO_HOOKS}\nreturn { recordUndoBefore, recordUndoAfter, resetUndoRecording };`
  )(() => new Set(tools), { getActiveTools: () => tools })
  const ctx = { cwd: linkedCwd }

  const seed = { toolName: 'write', toolCallId: 'seed', input: { path: 'note.txt', content: 'v1\n' } }
  await hooks.recordUndoBefore(seed, ctx)
  await repo.write('note.txt', 'v1\n')
  await hooks.recordUndoAfter(seed)
  hooks.resetUndoRecording()

  for (const [idx, readPath] of [
    ['at', '@note.txt'],
    ['junction', path.join(linkedCwd, 'note.txt')],
    ['file-url', pathToFileURL(path.join(linkedCwd, 'note.txt')).href]
  ] as const) {
    const external = `external-${idx}\n`
    await repo.write('note.txt', external)
    const refused = await hooks.recordUndoBefore(
      { toolName: 'write', toolCallId: `block-${idx}`, input: { path: 'note.txt', content: `next-${idx}\n` } },
      ctx
    )
    assert.equal(refused?.block, true, `${idx}: expected stale write to block`)

    await hooks.recordUndoAfter(
      { toolName: 'read', input: { path: readPath }, content: [{ type: 'text', text: external }] },
      ctx
    )
    const allowed = { toolName: 'write', toolCallId: `ok-${idx}`, input: { path: 'note.txt', content: `merged-${idx}\n` } }
    assert.equal(await hooks.recordUndoBefore(allowed, ctx), undefined, `${idx}: read should unblock write`)
    await repo.write('note.txt', allowed.input.content)
    await hooks.recordUndoAfter(allowed, ctx)
    hooks.resetUndoRecording()
  }
})

test('turn-undo evicts stale recentDesktopWrites on overlapping, oversized, unverified, and subagent edits and enforces guard over undo budget', async t => {
  const repo = await worktree(t)
  const ctx = { cwd: repo.root }
  const tools = ['read', 'edit', 'write']
  const hooks = new Function('builtinTools', 'pi',
    `${TURN_UNDO_HOOKS}\nreturn { recordUndoBefore, recordUndoAfter, resetUndoRecording };`
  )(() => new Set(tools), { getActiveTools: () => tools })

  const seed = async (name: string, text: string) => {
    const ev = { toolName: 'write', toolCallId: `seed-${name}-${Math.random()}`, input: { path: name, content: text } }
    await hooks.recordUndoBefore(ev, ctx)
    await repo.write(name, text)
    await hooks.recordUndoAfter(ev, ctx)
  }

  // 1. Overlapping writes evict the prior snapshot instead of leaving stale text behind.
  await seed('overlap.txt', 'v1\n')
  const a = { toolName: 'write', toolCallId: 'ov-a', input: { path: 'overlap.txt', content: 'v2a\n' } }
  const b = { toolName: 'write', toolCallId: 'ov-b', input: { path: 'overlap.txt', content: 'v2b\n' } }
  await hooks.recordUndoBefore(a, ctx)
  await hooks.recordUndoBefore(b, ctx)
  await repo.write('overlap.txt', 'v2b\n')
  await hooks.recordUndoAfter(a, ctx)
  await hooks.recordUndoAfter(b, ctx)
  assert.equal(
    await hooks.recordUndoBefore({ toolName: 'write', toolCallId: 'ov-next', input: { path: 'overlap.txt', content: 'v3\n' } }, ctx),
    undefined
  )

  // 2. Oversized (>128 KB) write evicts the prior snapshot.
  await seed('big.txt', 'small\n')
  const huge = 'x'.repeat(128 * 1024 + 16)
  const grow = { toolName: 'write', toolCallId: 'big-grow', input: { path: 'big.txt', content: huge } }
  await hooks.recordUndoBefore(grow, ctx)
  await repo.write('big.txt', huge)
  await hooks.recordUndoAfter(grow, ctx)
  await repo.write('big.txt', 'shrunk-again\n')
  assert.equal(
    await hooks.recordUndoBefore({ toolName: 'write', toolCallId: 'big-next', input: { path: 'big.txt', content: 'final\n' } }, ctx),
    undefined
  )

  // 3. Subagent write (parentToolCallId set) evicts the prior snapshot.
  await seed('sub.txt', 'parent-v1\n')
  await repo.write('sub.txt', 'subagent-v2\n')
  await hooks.recordUndoAfter({ toolName: 'edit', parentToolCallId: 'sub-1', input: { path: 'sub.txt' } }, ctx)
  assert.equal(
    await hooks.recordUndoBefore({ toolName: 'write', toolCallId: 'sub-next', input: { path: 'sub.txt', content: 'parent-v3\n' } }, ctx),
    undefined
  )

  // 4. Exhausting the 768 KB per-turn undo budget still evaluates the conflict guard.
  hooks.resetUndoRecording()
  await seed('guarded.txt', 'baseline\n')
  const chunk = 'a'.repeat(100 * 1024)
  for (let i = 0; i < 8; i += 1) {
    const filler = { toolName: 'write', toolCallId: `fill-${i}`, input: { path: `fill-${i}.txt`, content: chunk } }
    await hooks.recordUndoBefore(filler, ctx)
    await repo.write(`fill-${i}.txt`, chunk)
    await hooks.recordUndoAfter(filler, ctx)
  }
  await repo.write('guarded.txt', 'external-after-budget\n')
  const blockedAfterBudget = await hooks.recordUndoBefore(
    { toolName: 'write', toolCallId: 'after-budget', input: { path: 'guarded.txt', content: 'stale-overwrite\n' } },
    ctx
  )
  assert.equal(blockedAfterBudget?.block, true, 'conflict guard must still run once undoRecordedBytes >= undoTotalLimit')
})
