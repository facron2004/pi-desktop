/**
 * A settled turn asks GitHub only when the turn changed a pull request.
 *
 * The settle used to force three `gh pr view` processes after any turn whose
 * tools wrote to the tree — the project's branch, the conversation's folder, and
 * every page the conversation had opened. None of those change because a file
 * was written: a pull request changes on a `gh pr …` command or on a push.
 *
 * These tests drive the real store: a tool end marks the run, `agent_settled`
 * settles it, and the mocked bridge counts the reads the settle starts. The
 * counts are what the perf work holds; the milliseconds are the reading.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import type { PiEvent, RuntimeRekey, RuntimeStatus } from '@shared/types'

/* ---------------------------------------------------------------- browser */

const style = new Map<string, string>()
const localValues = new Map<string, string>()
;(globalThis as unknown as { document: unknown }).document = {
  documentElement: {
    dataset: {} as Record<string, string>,
    style: {
      setProperty: (name: string, value: string) => void style.set(name, value),
      removeProperty: (name: string) => void style.delete(name)
    }
  },
  addEventListener: () => {},
  removeEventListener: () => {}
}
;(globalThis as unknown as { requestAnimationFrame: unknown }).requestAnimationFrame = (
  callback: () => void
) => {
  callback()
  return 1
}
;(globalThis as unknown as { cancelAnimationFrame: unknown }).cancelAnimationFrame = () => {}

/* ----------------------------------------------------------------- bridge */

type Handler = (event: PiEvent) => void

let emit: Handler = () => {}

const ok = <T,>(value: T) => Promise.resolve(value)

/** The settle's reads, by kind: this is the count the test is about. */
const branchProbes: string[] = []
const folderProbes: string[][] = []
const pageProbes: string[][] = []
const treeReads: string[] = []

const bridge = {
  app: {
    info: () => ok({ forcedTheme: undefined }),
    setTheme: () => ok(undefined),
    getSystemFonts: () => ok([])
  },
  settings: { get: () => ok({ workspaces: [] }), patch: (p: unknown) => ok(p) },
  runtime: {
    start: () => ok({ ok: true }),
    onEvent: (handler: Handler) => {
      emit = handler
      return () => {}
    },
    onStatus: (_handler: (status: RuntimeStatus) => void) => () => {},
    onRekey: (_handler: (change: RuntimeRekey) => void) => () => {},
    request: (command: string) => ok(command === 'prompt' ? {} : {}),
    respondUi: () => ok(undefined)
  },
  sessions: { list: () => ok([]) },
  workspaces: { pick: () => ok(undefined), add: () => ok({}) },
  git: {
    status: (root?: string) => {
      treeReads.push(root ?? '')
      return ok({ isRepo: true, root: root ?? '', branch: 'main', files: [] })
    },
    pullRequest: (root?: string, branch?: string) => {
      branchProbes.push(`${root ?? ''}#${branch ?? ''}`)
      return ok({ status: 'none' as const })
    },
    sessionPullRequests: (cwds: string[]) => {
      folderProbes.push([...cwds])
      return ok([])
    },
    pullRequestsByUrl: (urls: string[]) => {
      pageProbes.push([...urls])
      return ok([])
    }
  },
  fs: { search: () => ok([]) }
}

;(globalThis as unknown as { window: unknown }).window = {
  pi: bridge,
  location: { search: '' },
  localStorage: {
    getItem: (key: string) => localValues.get(key) ?? null,
    setItem: (key: string, value: string) => localValues.set(key, value),
    removeItem: (key: string) => void localValues.delete(key)
  },
  matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
  addEventListener: () => {},
  removeEventListener: () => {},
  setTimeout: (handler: () => void, ms?: number) => setTimeout(handler, ms),
  clearTimeout: (handle?: ReturnType<typeof setTimeout>) => clearTimeout(handle),
  setInterval: () => 1,
  clearInterval: () => {}
}

const { useAppStore } = await import('../src/renderer/src/store/useAppStore')

await useAppStore.getState().bootstrap()

const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
/** Let every promise the settle started reach its bridge call. */
async function settleTicks(): Promise<void> {
  for (let index = 0; index < 12; index += 1) await tick()
}

/* ------------------------------------------------------------- the fixtures */

interface ToolSpec {
  toolCallId: string
  toolName: string
  args: Record<string, unknown>
  isError?: boolean
  status?: 'ok' | 'error'
}

/**
 * A conversation on screen with one finished run and one finished tool in it.
 *
 * The run is left idle-but-settling: the settle is the event under test, and the
 * tool is already in the transcript, which is what the store reads to decide
 * what the run did.
 */
function seedConversation(tool: ToolSpec, createdUrl?: string): string {
  const previous = useAppStore.getState()
  const key = previous.activeSessionFile || previous.draftId
  assert.ok(key, 'the store has no conversation on screen')
  const thread = previous.threads[key]
  assert.ok(thread, 'the store has no thread for the conversation on screen')
  const item = {
    id: `item-${tool.toolCallId}`,
    kind: 'tool' as const,
    toolCallId: tool.toolCallId,
    toolName: tool.toolName,
    args: tool.args,
    status: tool.status ?? ('ok' as const),
    result: '',
    isError: tool.isError
  }
  useAppStore.setState({
    workspace: { id: 'workspace-1', name: 'workspace', path: 'C:/project', lastOpenedAt: 0 },
    activeSessionFile: key.startsWith('draft:') ? undefined : key,
    draftId: key.startsWith('draft:') ? key : undefined,
    git: { isRepo: true, branch: 'main', root: 'C:/project' },
    workspacePath: 'C:/project',
    items: [item],
    threads: {
      ...previous.threads,
      [key]: {
        ...thread,
        items: [item],
        isStreaming: true,
        run: { phase: 'working', turns: 1, settled: false },
        status: { ...thread.status, cwd: 'C:/project' }
      }
    },
    run: { phase: 'working', turns: 1, settled: false },
    createdPullRequests: createdUrl
      ? { [key]: [{ number: 7, url: createdUrl }] }
      : previous.createdPullRequests
  })
  return key
}

/** Finish the seeded tool and settle the run, the way the runtime would. */
async function settleRun(tool: ToolSpec): Promise<void> {
  emit({
    type: 'tool_execution_end',
    toolCallId: tool.toolCallId,
    toolName: tool.toolName,
    isError: tool.isError === true
  } as PiEvent)
  await tick()
  emit({ type: 'agent_settled', aborted: false } as PiEvent)
  await settleTicks()
}

function clearProbes(): void {
  branchProbes.length = 0
  folderProbes.length = 0
  pageProbes.length = 0
  treeReads.length = 0
}

/* ------------------------------------------------------------------ tests */

test('a settled turn that only edited files asks GitHub nothing', async () => {
  clearProbes()
  const created = 'https://github.com/example/repo/pull/7'
  const tool: ToolSpec = {
    toolCallId: 'edit-1',
    toolName: 'edit',
    args: { path: 'C:/project/README.md', oldText: 'one', newText: 'two' }
  }
  seedConversation(tool, created)
  await settleRun(tool)

  assert.deepEqual(branchProbes, [], 'the settle probed the branch of a turn that changed no pull request')
  assert.deepEqual(folderProbes, [], 'the settle probed the folder of a turn that changed no pull request')
  assert.deepEqual(pageProbes, [], 'the settle re-read a created page for a turn that changed no pull request')
  // The tree read is the one the turn does own: the edit changed a file.
  assert.equal(treeReads.length, 1, 'the edit did not refresh the working tree')
})

test('a push asks for the branch, the conversation folder and the created page', async () => {
  clearProbes()
  const created = 'https://github.com/example/repo/pull/7'
  const tool: ToolSpec = {
    toolCallId: 'push-1',
    toolName: 'bash',
    args: { command: 'git add -A && git commit -m "work" && git push -u origin feature' }
  }
  seedConversation(tool, created)
  await settleRun(tool)

  assert.deepEqual(branchProbes, ['C:/project#main'], 'the push did not force the branch read')
  assert.deepEqual(folderProbes, [['C:/project']], 'the push did not force the folder read')
  assert.deepEqual(pageProbes, [[created]], 'the push did not re-read the page the conversation opened')
})

test('a merged pull request is news even though no file changed', async () => {
  clearProbes()
  const tool: ToolSpec = {
    toolCallId: 'merge-1',
    toolName: 'powershell',
    args: { command: 'gh pr merge 42 --squash --delete-branch' }
  }
  seedConversation(tool)
  await settleRun(tool)

  assert.deepEqual(branchProbes, ['C:/project#main'], 'the merge did not force the branch read')
  assert.deepEqual(folderProbes, [['C:/project']], 'the merge did not force the folder read')
})

test('a failed command is not news', async () => {
  clearProbes()
  const tool: ToolSpec = {
    toolCallId: 'push-2',
    toolName: 'bash',
    args: { command: 'git push' },
    isError: true,
    status: 'error'
  }
  seedConversation(tool)
  await settleRun(tool)

  assert.deepEqual(branchProbes, [], 'a failed push was read as a pull request change')
  assert.deepEqual(folderProbes, [], 'a failed push probed the conversation folder')
  assert.deepEqual(pageProbes, [], 'a failed push re-read the created page')
})

test('a command that merely mentions a pull request is not news', async () => {
  clearProbes()
  const tool: ToolSpec = {
    toolCallId: 'echo-1',
    toolName: 'bash',
    args: { command: 'echo "remember to run gh pr create later" >> notes.txt' }
  }
  seedConversation(tool)
  await settleRun(tool)

  assert.deepEqual(branchProbes, [], 'prose mentioning a create was read as a pull request change')
})

/**
 * A window that just asked does not ask again because it was focused.
 *
 * The launch focuses the window moments after the chip mounted and forced its
 * first read, and a forced focus read made a start run `git:pullRequest` twice
 * for the same branch — 4 and 72 ms on this machine, and 1.8 s with `gh` on a
 * signed-out one. The focus now asks within the freshness window: past it a
 * focus still asks, which is what "the pull request changed somewhere else"
 * needs. The store's own rule is held above (a settle forces only when the turn
 * changed a pull request); this holds the chip's door.
 */
test('a focused window reuses a pull request reading it just took', () => {
  const chip = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/PullRequestChip.tsx'), 'utf8')
  const start = chip.indexOf('const onFocus')
  assert.ok(start > 0, 'the focus handler is gone')
  const focusHandler = chip.slice(start, start + 600)
  assert.ok(focusHandler.includes('PULL_REQUEST_FRESH_MS'), 'the focus handler forces a read again')
  assert.ok(!focusHandler.includes('maxAgeMs: 0'), 'the focus handler forces a read again')
})
