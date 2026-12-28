/**
 * A settle is a notification, not a wall against later events.
 *
 * These pin the reading of a live event that arrives after its run settled:
 * the work is still running, so the run reopens instead of the conversation
 * showing a finished turn while the backend keeps going.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import {
  liveRunActivityOf,
  reviveSettledRun,
  type LiveRunActivity
} from '../src/renderer/src/lib/run-revival.ts'
import { recallRunStart, rememberRunStart } from '../src/renderer/src/lib/run-clock.ts'
import { monotonicNow } from '../src/renderer/src/lib/session-timing.ts'
import type { RunState } from '../src/renderer/src/store/useAppStore.ts'

const settledRun = (patch: Partial<RunState> = {}): RunState => ({
  phase: 'idle',
  turns: 1,
  settled: true,
  outcome: 'completed',
  startedAt: 1_000,
  startedMonotonicAt: 500,
  durationMs: 2_400,
  ...patch
})

test('a live event after a settle reopens the run instead of leaving a finished turn', () => {
  const run = settledRun({ runId: 'run-1' })
  const revived = reviveSettledRun(run, 'message')
  assert.ok(revived)
  assert.equal(revived.settled, false)
  assert.equal(revived.phase, 'working')
  assert.equal(revived.outcome, undefined)
  assert.equal(revived.durationMs, undefined)
  assert.equal(revived.hadError, undefined)
  // The running turn keeps its start, so the elapsed counter describes the
  // work that was already happening before the stale settle.
  assert.equal(revived.startedAt, 1_000)
  assert.equal(revived.startedMonotonicAt, 500)
  // The input is not mutated: the store projects a new value.
  assert.equal(run.settled, true)
})

test('tool activity reopens the run as tool_running', () => {
  const tool = reviveSettledRun(settledRun(), 'tool')
  assert.equal(tool?.phase, 'tool_running')
})

test('a manual compaction leaves a settled idle run settled', () => {
  // Compaction is a reading (`run.compaction`), not work the run is doing: a
  // finished conversation that compacts its context must not reopen its last
  // turn. The store only calls `reviveSettledRun` with a non-null activity from
  // `liveRunActivityOf`, so both halves staying null is the whole guard; the
  // compaction's own start/end records are what its notice rows are drawn from.
  for (const event of [
    { type: 'compaction_start', reason: 'manual' },
    { type: 'compaction_end', reason: 'manual', aborted: false }
  ]) {
    assert.equal(liveRunActivityOf(event as never), null, JSON.stringify(event))
  }
})

test('an open run and a stop in flight are never reopened by a late record', () => {
  assert.equal(reviveSettledRun(settledRun({ settled: false }), 'message'), null)
  assert.equal(reviveSettledRun(settledRun({ phase: 'aborting' }), 'message'), null)
})

test('a stale finish with no start time keeps no clock', () => {
  // A run the store met without a start (a renderer reload reattached to a
  // run Pi kept working) must not date itself from the revival: a 20-minute
  // turn read "Working 12s" right after every reload. No start means the live
  // summary prints no figure until a new run opens one.
  const revived = reviveSettledRun(
    settledRun({ startedAt: undefined, startedMonotonicAt: undefined }),
    'message'
  )
  assert.equal(revived?.startedAt, undefined)
  assert.equal(revived?.startedMonotonicAt, undefined)
  // No run id means nothing timed this run from its beginning: the usage line
  // must not pair the turn's tokens with a window that began here.
  assert.equal(revived?.attached, true)
})

test('a run this window timed keeps its id and its clock as they were', () => {
  const revived = reviveSettledRun(settledRun({ runId: 'run-1' }), 'tool')
  assert.equal(revived?.runId, 'run-1')
  assert.equal(revived?.startedAt, 1_000)
  assert.equal(revived?.attached, undefined)
})

test('only live activity is read as proof the run goes on', () => {
  const types: Array<[Parameters<typeof liveRunActivityOf>[0], LiveRunActivity | null]> = [
    [{ type: 'message_start', message: { role: 'assistant' } } as never, 'message'],
    [{ type: 'message_start', message: { role: 'user' } } as never, null],
    [{ type: 'message_update' } as never, 'message'],
    [{ type: 'message_end', message: { role: 'assistant' } } as never, 'message'],
    [{ type: 'message_end', message: { role: 'user' } } as never, null],
    [{ type: 'tool_execution_start' } as never, 'tool'],
    [{ type: 'tool_execution_update' } as never, 'tool'],
    [{ type: 'tool_execution_end' } as never, 'tool'],
    [{ type: 'compaction_start' } as never, null],
    [{ type: 'compaction_end' } as never, null],
    [{ type: 'agent_end' } as never, null],
    [{ type: 'session_info_changed' } as never, null]
  ]
  for (const [event, expected] of types) {
    assert.equal(liveRunActivityOf(event), expected, JSON.stringify(event))
  }
})

test('the store asks the helper before it projects a live event', () => {
  const store = read('src/renderer/src/store/useAppStore.ts')
  assert.match(store, /const lateActivity = liveRunActivityOf\(event\)/)
  assert.match(store, /if \(lateActivity && get\(\)\.run\.settled\)/)
  assert.match(store, /const revived = reviveSettledRun\(state\.run, lateActivity\)/)
  assert.match(store, /withRememberedRunStart\(revived, clockKey\)/)
  assert.match(store, /revived\s*\? \{ run: withRememberedRunStart\(revived, clockKey\), isStreaming: true, notice: undefined \}/)
  assert.match(store, /if \(!hasKey && !options\?\.activeThreadHydrated && !options\?\.sideThreadHydrated\) return prev/)
  assert.match(store, /let hasKey = false\s*for \(const _key in patch\) \{\s*hasKey = true\s*break\s*\}\s*if \(!hasKey\) return/)
})

test('streaming text_delta events on an open run coalesce without per-token Zustand writes or version bumps', async () => {
  const rafQueue: Array<() => void> = []
  let onEventHandler: ((event: unknown) => void) | undefined
  const localValues = new Map<string, string>()
  const storageMock = {
    getItem: (key: string) => localValues.get(key) ?? null,
    setItem: (key: string, value: string) => {
      localValues.set(key, value)
    },
    removeItem: (key: string) => {
      localValues.delete(key)
    },
    clear: () => {
      localValues.clear()
    }
  }
  const ok = <T,>(value: T) => Promise.resolve(value)
  const g = globalThis as unknown as Record<string, unknown>
  const prevDoc = g.document
  const prevWin = g.window
  const prevStorage = g.localStorage
  const prevSessionStorage = g.sessionStorage
  const prevRaf = g.requestAnimationFrame
  const prevCancelRaf = g.cancelAnimationFrame

  g.document = {
    documentElement: {
      dataset: {},
      style: { setProperty: () => {}, removeProperty: () => {} }
    },
    addEventListener: () => {}
  }
  g.localStorage = storageMock
  g.sessionStorage = storageMock
  g.requestAnimationFrame = (cb: () => void) => {
    rafQueue.push(cb)
    return rafQueue.length
  }
  g.cancelAnimationFrame = () => {}
  g.window = {
    pi: {
      app: {
        info: () => ok({ forcedTheme: undefined, platform: 'win32' }),
        setTheme: () => ok(undefined),
        getSystemFonts: () => ok([]),
        onNotificationOpen: () => () => {}
      },
      tray: { setConversations: () => {}, onOpenConversation: () => () => {} },
      settings: {
        get: () => ok({ workspaces: [], activeWorkspaceId: null, theme: 'dark', language: 'en' }),
        patch: (patch: Record<string, unknown>) => ok(patch)
      },
      runtime: {
        start: () => ok({ ok: true }),
        stop: () => ok(undefined),
        has: () => ok(false),
        onEvent: (handler: (event: unknown) => void) => {
          onEventHandler = handler
          return () => {
            onEventHandler = undefined
          }
        },
        onStatus: () => () => {},
        onRekey: () => () => {},
        request: () => ok({}),
        respondUi: () => ok(undefined)
      },
      sessions: {
        list: () => ok([]),
        remove: () => ok(true),
        read: () => ok({ messages: [], historyTruncated: false })
      },
      workspaces: { pick: () => ok(undefined), add: () => ok({}) },
      git: { status: () => ok({ isRepo: false }) },
      fs: { search: () => ok([]) },
      sideChat: { stopForParent: () => ok(undefined) }
    },
    location: { search: '' },
    localStorage: storageMock,
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
    addEventListener: () => {},
    removeEventListener: () => {},
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout
  }

  try {
    const { useAppStore } = await import('../src/renderer/src/store/useAppStore')
    await useAppStore.getState().bootstrap()
    assert.ok(onEventHandler, 'runtime.onEvent listener should be registered by bootstrap')

    const sessionKey = 'C:/sessions/storm-test.jsonl'
    useAppStore.setState({
      activeSessionFile: sessionKey,
      draftId: undefined,
      items: [],
      isStreaming: true,
      run: {
        phase: 'working',
        turns: 1,
        settled: false,
        startedAt: 1_000,
        startedMonotonicAt: 1_000
      }
    })
    // Drain any queued frame from setup.
    while (rafQueue.length > 0) rafQueue.shift()?.()

    // A raw-event store test has to open the answer the way Pi does: the
    // reducer only appends a delta to a bubble `message_start` created, so
    // without it the coalesced frame would have nothing to write.
    onEventHandler({ type: 'message_start', sessionKey, message: { role: 'assistant' } })
    while (rafQueue.length > 0) rafQueue.shift()?.()

    const versionBefore = useAppStore.getState().threads[sessionKey]?.version ?? 0
    let notifications = 0
    const unsubscribe = useAppStore.subscribe(() => {
      notifications += 1
    })

    try {
      // An empty patch is a true no-op: zero subscriber notifications and no version bump.
      useAppStore.setState({})
      assert.equal(notifications, 0, 'empty setState({}) must not notify subscribers')
      assert.equal(
        useAppStore.getState().threads[sessionKey]?.version ?? 0,
        versionBefore,
        'empty setState({}) must not bump thread.version'
      )

      // First text_delta transitions working -> generating (1 write); subsequent
      // 20 streaming deltas while already generating must not write synchronously.
      onEventHandler({
        type: 'message_update',
        sessionKey,
        assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'start ' }
      })
      assert.equal(useAppStore.getState().run.phase, 'generating')
      // The phase transition drained this conversation's batch — the first words
      // do not wait for a frame — and that drain cancelled the frame it had just
      // queued. This test's `cancelAnimationFrame` is a no-op, so run whatever it
      // left behind before counting the frames the streaming deltas schedule.
      while (rafQueue.length > 0) rafQueue.shift()?.()
      notifications = 0
      const versionWhileGenerating = useAppStore.getState().threads[sessionKey]?.version ?? 0

      for (let i = 0; i < 20; i += 1) {
        onEventHandler({
          type: 'message_update',
          sessionKey,
          assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: `t${i} ` }
        })
      }
      assert.equal(notifications, 0, 'streaming text_delta while generating must not trigger synchronous Zustand writes')
      assert.equal(rafQueue.length, 1, 'all 21 text_delta events should coalesce into one animation frame')
      assert.equal(
        useAppStore.getState().threads[sessionKey]?.version ?? 0,
        versionWhileGenerating,
        'streaming text_delta must not bump thread.version before the rAF paint'
      )

      // Flushing the single animation frame commits all coalesced deltas in one write.
      rafQueue.shift()?.()
      assert.equal(notifications, 1, 'flushing the coalesced frame should notify subscribers once')
      const assistant = useAppStore.getState().items.find((item) => item.kind === 'assistant')
      assert.ok(assistant && assistant.kind === 'assistant')
      assert.equal(
        assistant.blocks[0]?.type === 'text' ? assistant.blocks[0].text : '',
        'start ' + Array.from({ length: 20 }, (_, i) => `t${i} `).join('')
      )

      // A late text_delta arriving after settle still revives the run immediately.
      // Events are handled through the thread's own run (`bindGet`/`bindSet`),
      // so the settle has to land on both the view's run and the thread's.
      const settledRun = {
        ...useAppStore.getState().run,
        phase: 'idle' as const,
        settled: true,
        outcome: 'completed' as const
      }
      useAppStore.setState((state) => ({
        run: settledRun,
        threads: {
          ...state.threads,
          [sessionKey]: { ...state.threads[sessionKey], run: settledRun }
        }
      }))
      notifications = 0
      onEventHandler({
        type: 'message_update',
        sessionKey,
        assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'late' }
      })
      assert.equal(useAppStore.getState().run.settled, false, 'late activity on a settled run must revive it')
      // The revive reopens the run as working, then the projected text delta
      // moves it to generating, exactly as a live delta does.
      assert.equal(useAppStore.getState().run.phase, 'generating')
      while (rafQueue.length > 0) rafQueue.shift()?.()

      // A manual compaction of a settled conversation is a reading, not work:
      // it sets `run.compaction` and leaves the finished turn finished.
      const idleRun = {
        ...useAppStore.getState().run,
        phase: 'idle' as const,
        settled: true,
        outcome: 'completed' as const
      }
      useAppStore.setState((state) => ({
        run: idleRun,
        threads: {
          ...state.threads,
          [sessionKey]: { ...state.threads[sessionKey], run: idleRun }
        }
      }))
      onEventHandler({ type: 'compaction_start', sessionKey, reason: 'manual' })
      assert.equal(useAppStore.getState().run.settled, true, 'a compaction reopened a settled run')
      assert.equal(useAppStore.getState().run.compaction?.reason, 'manual')
      onEventHandler({ type: 'compaction_end', sessionKey, reason: 'manual', aborted: false })
      assert.equal(useAppStore.getState().run.settled, true, 'the end of a compaction reopened a settled run')
      assert.equal(useAppStore.getState().run.compaction, undefined)
      while (rafQueue.length > 0) rafQueue.shift()?.()

      // A renderer reload reattaches to the run Pi kept going: the store has
      // no run id and no start of its own, so the revival must not date the
      // run from itself (a 20-minute turn read "Working 12s" after every
      // reload) and must mark it `attached` so `agent_start` cannot re-mint
      // it with a fresh clock.
      const reattached = { phase: 'idle' as const, turns: 0, settled: true }
      const putRun = (run: typeof reattached) =>
        useAppStore.setState((state) => ({
          run,
          threads: {
            ...state.threads,
            [sessionKey]: { ...state.threads[sessionKey], run }
          }
        }))
      putRun(reattached)
      onEventHandler({ type: 'message_start', sessionKey, message: { role: 'assistant' } })
      {
        const run = useAppStore.getState().run
        assert.equal(run.settled, false)
        assert.equal(run.attached, true)
        assert.equal(run.runId, undefined)
        assert.equal(run.startedAt, undefined, 'the revival must not date the run from itself')
        assert.equal(run.startedMonotonicAt, undefined)
      }
      while (rafQueue.length > 0) rafQueue.shift()?.()

      // The start the previous document wrote belongs to the run: the
      // reattach resumes its elapsed reading instead of beginning at zero.
      const sessionStart = Date.now() - 60_000
      rememberRunStart(sessionKey, sessionStart)
      putRun(reattached)
      onEventHandler({ type: 'message_start', sessionKey, message: { role: 'assistant' } })
      {
        const run = useAppStore.getState().run
        assert.equal(run.startedAt, sessionStart)
        assert.ok(
          run.startedMonotonicAt !== undefined && run.startedMonotonicAt < monotonicNow(),
          'the age is carried into the new document’s monotonic clock'
        )
        assert.equal(recallRunStart(sessionKey), sessionStart, 'the revived run keeps its start on record')
      }
      while (rafQueue.length > 0) rafQueue.shift()?.()
    } finally {
      unsubscribe()
    }
  } finally {
    g.document = prevDoc
    g.window = prevWin
    g.localStorage = prevStorage
    g.sessionStorage = prevSessionStorage
    g.requestAnimationFrame = prevRaf
    g.cancelAnimationFrame = prevCancelRaf
  }
})

function read(relative: string): string {
  return readFileSync(path.resolve(process.cwd(), relative), 'utf8')
}
