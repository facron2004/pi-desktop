import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { MemoryStore } from '../src/main/memory/store'

/**
 * A standby claim serves the memory prompt the pre-boot rendered. The claim
 * used to re-render the whole store (0.6 ms for 300 entries, 1 ms+ with the
 * IPC overhead on top) into the first conversation's wait; `summaryFor` now
 * keeps the rendered summary per working directory, keyed by the entries
 * file's version, so a claim serves it from memory. The rules pinned here:
 *
 * - two reads with no write between them serve one render;
 * - a merge changes the entries file, so the next read re-renders and the new
 *   entry is in the prompt a later process claims;
 * - a removal invalidates the same way — the deleted entry must be gone;
 * - another instance writing the file behind this one is picked up (the
 *   version stat is the freshness check, not a wall clock);
 * - different working directories keep different summaries (a project entry
 *   belongs to that project's prompt only).
 */

function tempDir(t: TestContext, label: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `pi-memory-summary-${label}-`))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('a claim serves the rendered summary from the cache, and a write invalidates it', async (t) => {
  const root = tempDir(t, 'claim')
  const alpha = path.join(root, 'alpha')
  const beta = path.join(root, 'beta')
  const store = new MemoryStore(root)

  await store.merge([{ scope: 'global', kind: 'knowledge', text: 'The build runs in Node.' }])
  const first = store.summaryFor(alpha)
  assert.ok(first.includes('The build runs in Node.'))
  // The claim path asks again with no write between: same answer, one render.
  assert.equal(store.summaryFor(alpha), first)
  assert.equal(store.summaryFor(beta), first, 'a global entry serves every working directory')

  // A merge rewrites the entries file: the next claim must re-render.
  await store.merge([{ scope: 'global', kind: 'preference', text: 'The reader prefers the compact bubble.' }])
  const second = store.summaryFor(alpha)
  assert.notEqual(second, first)
  assert.ok(second.includes('compact bubble'), 'the new entry reaches the next claim')
  assert.equal(store.summaryFor(alpha), second, 'and the new render is itself cached')
})

test('a removal invalidates the cache, so a deleted memory is gone from the next claim', async (t) => {
  const root = tempDir(t, 'remove')
  const alpha = path.join(root, 'alpha')
  const store = new MemoryStore(root)

  await store.merge([
    { scope: 'global', kind: 'knowledge', text: 'Keep this memory for the claim.' },
    { scope: 'global', kind: 'preference', text: 'Drop this memory from the claim.' }
  ])
  const first = store.summaryFor(alpha)
  assert.ok(first.includes('Keep this memory'))
  assert.ok(first.includes('Drop this memory'))

  const entries = store.readEntries()
  const dropped = entries.find((entry) => entry.text.startsWith('Drop this'))
  assert.ok(dropped, 'the entry to remove must exist')
  await store.remove(dropped.id)

  const second = store.summaryFor(alpha)
  assert.ok(second.includes('Keep this memory'), 'the kept entry survives')
  assert.ok(!second.includes('Drop this memory'), 'the removed one is gone from the next claim')
})

test('a write from another instance is picked up by the next claim', async (t) => {
  const root = tempDir(t, 'two-instances')
  const alpha = path.join(root, 'alpha')
  const reader = new MemoryStore(root)
  const writer = new MemoryStore(root)

  await writer.merge([{ scope: 'global', kind: 'knowledge', text: 'Written by the other instance.' }])
  const first = reader.summaryFor(alpha)
  assert.ok(first.includes('Written by the other instance.'))

  // The writer writes again; the reader's cached version no longer matches the
  // file, so its next claim renders the newer entries.
  await writer.merge([{ scope: 'global', kind: 'knowledge', text: 'Written later, behind the reader.' }])
  const second = reader.summaryFor(alpha)
  assert.ok(second.includes('Written later'), 'the reader picks the newer file up')
})

test('a project entry appears only in that project prompt', async (t) => {
  const root = tempDir(t, 'per-cwd')
  const alpha = path.join(root, 'alpha')
  const beta = path.join(root, 'beta')
  const store = new MemoryStore(root)

  await store.merge([
    { scope: 'global', kind: 'knowledge', text: 'A global memory serves both projects.' },
    { scope: 'project', kind: 'knowledge', text: 'An alpha-only memory.', projectPath: alpha, projectName: 'alpha' }
  ])

  const alphaPrompt = store.summaryFor(alpha)
  const betaPrompt = store.summaryFor(beta)
  assert.ok(alphaPrompt.includes('alpha-only memory'), 'the owning project sees its entry')
  assert.ok(!betaPrompt.includes('alpha-only memory'), 'another project does not')
  assert.ok(alphaPrompt.includes('serves both projects'))
  assert.ok(betaPrompt.includes('serves both projects'))
})

test('an external edit to the entries file is seen by the next claim', async (t) => {
  const root = tempDir(t, 'external-write')
  const alpha = path.join(root, 'alpha')
  const store = new MemoryStore(root)

  await store.merge([{ scope: 'global', kind: 'knowledge', text: 'The original entry.' }])
  const first = store.summaryFor(alpha)
  assert.ok(first.includes('The original entry.'))

  // A hand edit (or another app process) rewrites the file with a different
  // version; the cache must not keep serving the pre-edit render.
  const entriesFile = store.entriesFile
  writeFileSync(
    entriesFile,
    JSON.stringify({
      version: 1,
      updatedAt: Date.now(),
      entries: [
        {
          id: 'hand-1',
          text: 'A hand-written entry.',
          kind: 'knowledge',
          scope: 'global',
          createdAt: 1,
          updatedAt: 1
        }
      ]
    }),
    'utf8'
  )

  const second = store.summaryFor(alpha)
  assert.ok(second.includes('hand-written entry'), 'the externally written entry is served')
  assert.ok(!second.includes('The original entry.'), 'the pre-edit render is not served again')
})
