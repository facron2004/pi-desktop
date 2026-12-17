import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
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

test('turn-undo read loop handles partial reads up to EOF', () => {
  assert.match(TURN_UNDO_HOOKS, /while\s*\(bytesRead\s*<\s*buffer\.length\)/)
  assert.match(TURN_UNDO_HOOKS, /if\s*\(chunk\.bytesRead\s*===\s*0\)\s*break/)
})
