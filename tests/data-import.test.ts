import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  resetImportScanForTests,
  runImport,
  scanImportSources,
  type DataImportPaths
} from '../src/main/data-import'

type Json = Record<string, unknown>

interface Fixture {
  root: string
  paths: DataImportPaths
  project: string
  claudeFile: string
  codexFile: string
}

function jsonl(records: readonly unknown[]): string {
  return `${records.map((record) => JSON.stringify(record)).join('\n')}\n`
}

function claudeRecords(cwd: string, sessionId: string): unknown[] {
  return [
    { type: 'custom-title', customTitle: 'Refactor auth', sessionId },
    {
      type: 'user',
      uuid: 'u1',
      parentUuid: null,
      sessionId,
      cwd,
      timestamp: '2026-01-01T10:00:00.000Z',
      message: { role: 'user', content: 'Hello there' }
    },
    {
      type: 'assistant',
      uuid: 'a1',
      parentUuid: 'u1',
      sessionId,
      cwd,
      timestamp: '2026-01-01T10:00:01.000Z',
      message: {
        id: 'm1',
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        content: [
          { type: 'text', text: 'Hi!' },
          { type: 'tool_use', id: 'tool-1', name: 'bash', input: { command: 'ls' } }
        ],
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          cache_read_input_tokens: 2,
          cache_creation_input_tokens: 3
        },
        stop_reason: 'tool_use'
      }
    },
    {
      type: 'user',
      uuid: 'u2',
      parentUuid: 'a1',
      sessionId,
      cwd,
      timestamp: '2026-01-01T10:00:02.000Z',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'ok' }]
      }
    },
    {
      type: 'user',
      uuid: 'u3',
      parentUuid: 'u2',
      sessionId,
      cwd,
      timestamp: '2026-01-01T10:00:03.000Z',
      message: { role: 'user', content: 'Next question' }
    },
    {
      type: 'assistant',
      uuid: 'a2',
      parentUuid: 'u3',
      sessionId,
      cwd,
      timestamp: '2026-01-01T10:00:04.000Z',
      message: {
        id: 'm2',
        role: 'assistant',
        model: 'claude-sonnet-4-5',
        content: [{ type: 'text', text: 'Answer' }],
        usage: { input_tokens: 1, output_tokens: 2 },
        stop_reason: 'end_turn'
      }
    }
  ]
}

function codexRecords(cwd: string, sessionId: string): unknown[] {
  return [
    {
      timestamp: '2026-01-02T10:00:00.000Z',
      ordinal: 0,
      type: 'session_meta',
      payload: {
        id: sessionId,
        timestamp: '2026-01-02T10:00:00.000Z',
        cwd,
        model_provider: 'openai'
      }
    },
    {
      timestamp: '2026-01-02T10:00:00.100Z',
      ordinal: 1,
      type: 'turn_context',
      payload: { model: 'gpt-6.2-sol', cwd }
    },
    {
      timestamp: '2026-01-02T10:00:00.200Z',
      ordinal: 2,
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'developer',
        content: [{ type: 'input_text', text: 'instructions' }]
      }
    },
    {
      timestamp: '2026-01-02T10:00:00.300Z',
      ordinal: 3,
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: '<environment_context>ctx</environment_context>' }
        ]
      }
    },
    {
      timestamp: '2026-01-02T10:00:00.400Z',
      ordinal: 4,
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'Fix the build' }]
      }
    },
    {
      timestamp: '2026-01-02T10:00:00.500Z',
      ordinal: 5,
      type: 'response_item',
      payload: {
        type: 'reasoning',
        summary: [{ type: 'summary_text', text: 'Need to inspect' }]
      }
    },
    {
      timestamp: '2026-01-02T10:00:00.600Z',
      ordinal: 6,
      type: 'response_item',
      payload: { type: 'custom_tool_call', name: 'exec', input: 'ls', call_id: 'call-1' }
    },
    {
      timestamp: '2026-01-02T10:00:00.700Z',
      ordinal: 7,
      type: 'response_item',
      payload: { type: 'custom_tool_call_output', call_id: 'call-1', output: 'files' }
    },
    {
      timestamp: '2026-01-02T10:00:00.800Z',
      ordinal: 8,
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Done.' }]
      }
    },
    {
      timestamp: '2026-01-02T10:00:00.850Z',
      ordinal: 9,
      type: 'token_usage_record',
      payload: {
        usage: {
          input_tokens: 100,
          cached_input_tokens: 40,
          cache_write_input_tokens: 10,
          output_tokens: 20,
          total_tokens: 130
        }
      }
    },
    {
      timestamp: '2026-01-02T10:00:00.900Z',
      ordinal: 10,
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        item: { type: 'UserMessage', content: [{ type: 'text', text: 'Fix the build' }] }
      }
    }
  ]
}

async function fixture(
  t: { after: (fn: () => Promise<void>) => void },
  options: { claudeCwd?: string } = {}
): Promise<Fixture> {
  resetImportScanForTests()
  const root = await mkdtemp(path.join(tmpdir(), 'pi-import-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const project = path.join(root, 'project')
  await mkdir(project, { recursive: true })

  const claudeRoot = path.join(root, 'claude', 'projects')
  const claudeProject = path.join(claudeRoot, '--project--')
  await mkdir(claudeProject, { recursive: true })
  const claudeId = '11111111-1111-1111-1111-111111111111'
  const claudeFile = path.join(claudeProject, `${claudeId}.jsonl`)
  await writeFile(claudeFile, jsonl(claudeRecords(options.claudeCwd ?? project, claudeId)))

  const codexRoot = path.join(root, 'codex', 'sessions', '2026', '01', '02')
  await mkdir(codexRoot, { recursive: true })
  const codexId = '22222222-2222-2222-2222-222222222222'
  const codexFile = path.join(codexRoot, `rollout-2026-01-02T10-00-00-${codexId}.jsonl`)
  await writeFile(codexFile, jsonl(codexRecords(project, codexId)))

  return {
    root,
    project,
    claudeFile,
    codexFile,
    paths: {
      userData: path.join(root, 'userData'),
      sessionRoot: path.join(root, 'sessions'),
      projectlessRoot: path.join(root, 'projectless'),
      claudeRoot,
      codexRoot
    }
  }
}

async function sessionFiles(directory: string): Promise<string[]> {
  const found: string[] = []
  let entries
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch {
    return found
  }
  for (const entry of entries) {
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) found.push(...(await sessionFiles(full)))
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) found.push(full)
  }
  return found
}

async function readEntries(file: string): Promise<Json[]> {
  const text = await readFile(file, 'utf8')
  assert.equal(text.charCodeAt(0), '{'.charCodeAt(0), 'the session file must not start with a BOM')
  assert.ok(text.endsWith('\n'), 'the session file must end with a newline')
  return text
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Json)
}

function messageOf(entry: Json): Json {
  return entry.message as Json
}

test('a scan finds both stores and their titles without importing anything', async (t) => {
  const { paths } = await fixture(t)
  const scan = await scanImportSources(paths)
  assert.equal(scan.sources.length, 2)
  const claude = scan.sources.find((source) => source.id === 'claude-code')
  const codex = scan.sources.find((source) => source.id === 'codex')
  assert.equal(claude?.sessions, 1)
  assert.equal(codex?.sessions, 1)
  assert.equal(claude?.imported, 0)
  const claudeSession = scan.sessions.find((session) => session.source === 'claude-code')
  assert.equal(claudeSession?.title, 'Refactor auth')
  assert.equal(claudeSession?.imported, false)
  assert.equal(scan.sessions.length, 2)
  // The scan is a read: no Pi session file exists yet.
  assert.deepEqual(await sessionFiles(paths.sessionRoot), [])
})

test('Claude Code imports the active branch as a linear Pi session', async (t) => {
  const { paths, project } = await fixture(t)
  await scanImportSources(paths)
  const result = await runImport({ source: 'claude-code' }, paths)
  assert.equal(result.imported, 1)
  assert.equal(result.failed.length, 0)
  assert.equal(result.files.length, 1)

  const entries = await readEntries(result.files[0])
  const header = entries[0]
  assert.equal(header.type, 'session')
  assert.equal(header.version, 3)
  assert.equal(header.cwd, project)
  assert.equal(typeof header.id, 'string')

  const messages = entries.filter((entry) => entry.type === 'message')
  assert.equal(messages.length, 4)
  assert.equal(messageOf(messages[0]).role, 'user')
  assert.equal(messageOf(messages[0]).content, 'Hello there')
  assert.equal(messageOf(messages[1]).role, 'assistant')
  assert.deepEqual(messageOf(messages[1]).content, [{ type: 'text', text: 'Hi!' }])
  const usage = messageOf(messages[1]).usage as Json
  assert.equal(usage.input, 10)
  assert.equal(usage.output, 5)
  assert.equal(usage.cacheRead, 2)
  assert.equal(usage.cacheWrite, 3)
  assert.equal(usage.totalTokens, 20)
  assert.deepEqual(usage.cost, {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0
  })
  assert.equal(messageOf(messages[1]).stopReason, 'stop')
  assert.equal(messageOf(messages[2]).content, 'Next question')
  assert.equal((messageOf(messages[3]).content as Json[])[0].text, 'Answer')

  const info = entries.find((entry) => entry.type === 'session_info')
  assert.equal(info?.name, 'Refactor auth')
  const marker = entries.find((entry) => entry.type === 'custom')
  assert.equal(marker?.customType, 'pi-desktop-import')
  const markerData = marker?.data as Json
  assert.equal(markerData.source, 'claude-code')
  assert.equal(typeof markerData.sourceId, 'string')
  assert.equal(markerData.truncated, false)

  // One linear parent chain, and every entry id is an 8-char hex id Pi accepts.
  const used = new Set<string>()
  let parent: string | null = null
  for (const entry of entries.slice(1)) {
    const id = entry.id as string
    assert.match(id, /^[0-9a-f]{8}$/)
    assert.equal(used.has(id), false)
    used.add(id)
    assert.equal(entry.parentId, parent)
    parent = id
  }
})

test('importing the same source twice is a skip, not a second conversation', async (t) => {
  const { paths } = await fixture(t)
  await scanImportSources(paths)
  await runImport({ source: 'claude-code' }, paths)
  const files = await sessionFiles(paths.sessionRoot)
  assert.equal(files.length, 1)

  const rescan = await scanImportSources(paths)
  assert.equal(rescan.sources.find((source) => source.id === 'claude-code')?.imported, 1)
  assert.equal(
    rescan.sessions.find((session) => session.source === 'claude-code')?.imported,
    true
  )
  const second = await runImport({ source: 'claude-code' }, paths)
  assert.equal(second.imported, 0)
  assert.equal(second.skipped, 1)
  assert.equal((await sessionFiles(paths.sessionRoot)).length, 1)
})

test('Codex imports prompts, visible reasoning and assistant text without tool traffic', async (t) => {
  const { paths } = await fixture(t)
  await scanImportSources(paths)
  const result = await runImport({ source: 'codex' }, paths)
  assert.equal(result.imported, 1)
  const entries = await readEntries(result.files[0])
  const messages = entries.filter((entry) => entry.type === 'message')
  assert.equal(messages.length, 2)
  assert.equal(messageOf(messages[0]).role, 'user')
  assert.equal(messageOf(messages[0]).content, 'Fix the build')
  assert.equal(messageOf(messages[1]).role, 'assistant')
  const content = messageOf(messages[1]).content as Json[]
  assert.deepEqual(content, [
    { type: 'thinking', thinking: 'Need to inspect' },
    { type: 'text', text: 'Done.' }
  ])
  const usage = messageOf(messages[1]).usage as Json
  assert.equal(usage.input, 50)
  assert.equal(usage.cacheRead, 40)
  assert.equal(usage.cacheWrite, 10)
  assert.equal(usage.output, 20)
  assert.equal(usage.totalTokens, 130)
  const info = entries.find((entry) => entry.type === 'session_info')
  assert.equal(info?.name, 'Fix the build')
})

test('an image prompt survives when the image itself is too large to carry', async (t) => {
  const { paths, project, codexFile } = await fixture(t)
  const image = 'A'.repeat(2_200_000)
  const sessionId = '33333333-3333-3333-3333-333333333333'
  await writeFile(
    codexFile,
    jsonl([
      {
        timestamp: '2026-01-02T11:00:00.000Z',
        ordinal: 0,
        type: 'session_meta',
        payload: {
          id: sessionId,
          timestamp: '2026-01-02T11:00:00.000Z',
          cwd: project,
          model_provider: 'openai'
        }
      },
      {
        timestamp: '2026-01-02T11:00:00.200Z',
        ordinal: 1,
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: 'Fix the build\n\nsee attached\n\n<image path="shot.png">' },
            { type: 'input_image', image_url: `data:image/png;base64,${image}` }
          ]
        }
      },
      {
        timestamp: '2026-01-02T11:00:00.300Z',
        ordinal: 2,
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Done.' }]
        }
      },
      {
        timestamp: '2026-01-02T11:00:00.400Z',
        ordinal: 3,
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          item: { type: 'UserMessage', content: [{ type: 'text', text: 'Fix the build' }] }
        }
      }
    ])
  )
  resetImportScanForTests()
  await scanImportSources(paths)
  const result = await runImport({ source: 'codex' }, paths)
  assert.equal(result.imported, 1)
  assert.equal(result.truncated, 1)
  const entries = await readEntries(result.files[0])
  const user = entries.find((entry) => entry.type === 'message' && messageOf(entry).role === 'user')
  assert.ok(user)
  const content = messageOf(user).content
  assert.equal(typeof content, 'string')
  assert.ok((content as string).includes('Fix the build'))
  assert.equal((content as string).includes('<image'), false)
})

test('a source folder that no longer exists makes the import land in the projectless folder', async (t) => {
  const missing = path.join(tmpdir(), `pi-import-missing-${process.pid}-${Date.now()}`)
  const { paths } = await fixture(t, { claudeCwd: missing })
  await scanImportSources(paths)
  const result = await runImport({ source: 'claude-code' }, paths)
  assert.equal(result.imported, 1)
  const entries = await readEntries(result.files[0])
  assert.equal(entries[0].cwd, path.resolve(paths.projectlessRoot))
})

test('a UNC share or a stream-shaped cwd is not trusted to the filesystem', async (t) => {
  // Both shapes are refused before `isDirectory` could stat across a share or
  // reach a device; the session lands in the projectless folder like any other
  // folder this machine does not have.
  const unc = '\\\\host\\share\\project'
  const stream = 'C:\\work:stream'
  const { paths } = await fixture(t, { claudeCwd: unc })
  const streamId = '44444444-4444-4444-4444-444444444444'
  await writeFile(
    path.join(paths.claudeRoot as string, '--project--', `${streamId}.jsonl`),
    jsonl(claudeRecords(stream, streamId))
  )
  await scanImportSources(paths)
  const result = await runImport({ source: 'claude-code' }, paths)
  assert.equal(result.imported, 2)
  assert.equal(result.failed.length, 0)
  for (const file of result.files) {
    const entries = await readEntries(file)
    assert.equal(entries[0].cwd, path.resolve(paths.projectlessRoot))
  }
})

test('a failed session carries its title, so the receipt can name it', async (t) => {
  const { paths } = await fixture(t)
  // Metadata with no visible conversation: the scan lists it, the converter
  // has nothing to write, and the failure remembers which session it was.
  await writeFile(
    path.join(paths.claudeRoot as string, '--project--', 'empty-session.jsonl'),
    jsonl([{ type: 'custom-title', customTitle: 'Empty session', sessionId: 'empty-session' }])
  )
  await scanImportSources(paths)
  const result = await runImport({ source: 'claude-code', sessionIds: ['empty-session'] }, paths)
  assert.equal(result.imported, 0)
  assert.equal(result.failed.length, 1)
  assert.equal(result.failed[0].reason, 'no-conversation')
  assert.equal(result.failed[0].title, 'Empty session')
  assert.equal((await sessionFiles(paths.sessionRoot)).length, 0)
})

test('a scanned id can be imported alone, and an unknown id fails without writing', async (t) => {
  const { paths } = await fixture(t)
  const scan = await scanImportSources(paths)
  const session = scan.sessions.find((candidate) => candidate.source === 'claude-code')
  assert.ok(session)
  const result = await runImport(
    { source: 'claude-code', sessionIds: [session.id, 'missing-id'] },
    paths
  )
  assert.equal(result.imported, 1)
  assert.equal(result.failed.length, 1)
  assert.equal(result.failed[0].id, 'missing-id')
  assert.equal(result.failed[0].reason, 'unreadable')
  assert.equal((await sessionFiles(paths.sessionRoot)).length, 1)
})
