/**
 * What one child update costs the desktop's subagent stage.
 *
 * A subagent's task carries its child transcript in the tool result details, and
 * the live parent re-parses that payload on every child event: `task.messages` is
 * a new array of new objects even when nothing in it changed. The stage used to
 * re-project all of it (`itemsFromMessages`) and rebuild every turn
 * (`buildTurns`), so one child message re-rendered the whole child transcript —
 * an O(n²) render over a run.
 *
 * The rows are named by content (an `idBase`), so an unchanged row can be given
 * back the object it had; `buildTurns` then reuses the turns whose items are the
 * same objects, and their memoised components never render again.
 *
 * The check is a count, because a count does not move with the machine. One
 * update of a 60-turn / 240-row child transcript keeps **239 rows and 59 turns**
 * and rebuilds **1 turn**; the same sequence rebuilt **2 400** turns before.
 *
 *   node scripts/perf/subagent-projection.mjs
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const out = mkdtempSync(path.join(tmpdir(), 'subagent-projection-'))
const bundle = path.join(out, 'projection.mjs')

const esbuild = require('esbuild')
await esbuild.build({
  stdin: {
    contents: [
      'export { projectReusableItems } from "./src/renderer/src/lib/reuse-items"',
      'export { itemsFromMessages } from "./src/renderer/src/lib/thread"',
      'export { buildTurns } from "./src/renderer/src/lib/turns"'
    ].join('\n'),
    resolveDir: root,
    sourcefile: 'subagent-projection-entry.ts',
    loader: 'ts'
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: bundle,
  logLevel: 'warning',
  alias: { '@shared': path.join(root, 'src', 'shared') }
})
const { projectReusableItems, itemsFromMessages, buildTurns } = await import(
  pathToFileURL(bundle).href
)

const TURNS = 60
const UPDATES = 40
const ID_BASE = 'subagent-child-1'

/**
 * A child transcript as the stage receives it: one user prompt, a tool call with
 * its result, and the reply per turn. The last reply grows on every update, which
 * is what a streaming child does.
 */
function childMessages(grownChars) {
  const messages = []
  const base = 1_770_000_000_000
  for (let turn = 0; turn < TURNS; turn += 1) {
    const at = base + turn * 1_000
    messages.push({ role: 'user', content: `Task ${turn}`, timestamp: at })
    messages.push({
      role: 'assistant',
      content: [
        {
          type: 'toolCall',
          id: `call-${turn}`,
          name: 'read',
          args: { path: `src/file-${turn}.ts` }
        }
      ],
      timestamp: at + 1
    })
    messages.push({
      role: 'toolResult',
      toolCallId: `call-${turn}`,
      toolName: 'read',
      content: `export const value${turn} = ${turn}\n`,
      isError: false,
      timestamp: at + 2
    })
    const text =
      turn === TURNS - 1
        ? `Finished the ${turn}th task. ${'x'.repeat(grownChars)}`
        : `Finished the ${turn}th task, and the result is in the file.`
    messages.push({ role: 'assistant', content: [{ type: 'text', text }], timestamp: at + 3 })
  }
  return messages
}

const identityKept = (previous, next) => {
  let kept = 0
  const shared = Math.min(previous.length, next.length)
  for (let index = 0; index < shared; index += 1) {
    if (previous[index] === next[index]) kept += 1
  }
  return kept
}

/** How many turns a build re-made instead of reusing, by id. */
function rebuiltTurns(previous, next) {
  const byId = new Map(previous.map((turn) => [turn.id, turn]))
  let rebuilt = 0
  for (const turn of next) if (byId.get(turn.id) !== turn) rebuilt += 1
  return rebuilt
}

/** One child message on a settled transcript: what a reader's open child looks like. */
const firstItems = projectReusableItems(childMessages(0), [], ID_BASE)
const firstTurns = buildTurns(firstItems)
const grownItems = projectReusableItems(childMessages(64), firstItems, ID_BASE)
const grownTurns = buildTurns(grownItems)
const oneUpdate = {
  itemsKept: identityKept(firstItems, grownItems),
  turnsKept: identityKept(firstTurns, grownTurns),
  turnsRebuilt: rebuiltTurns(firstTurns, grownTurns)
}

/** A run of updates, both ways: what a live child costs over its life. */
function runSequence(reuse) {
  let previousItems = []
  let previousTurns = []
  let keptItems = 0
  let keptTurns = 0
  let rebuilt = 0
  const started = process.hrtime.bigint()
  for (let update = 0; update < UPDATES; update += 1) {
    const messages = childMessages(update * 64)
    const items = reuse
      ? projectReusableItems(messages, previousItems, ID_BASE)
      : itemsFromMessages(messages, { idBase: ID_BASE })
    const turns = buildTurns(items)
    keptItems += identityKept(previousItems, items)
    keptTurns += identityKept(previousTurns, turns)
    rebuilt += rebuiltTurns(previousTurns, turns)
    previousItems = items
    previousTurns = turns
  }
  const ms = Number(process.hrtime.bigint() - started) / 1e6
  return { keptItems, keptTurns, turnsRebuilt: rebuilt, ms: Number(ms.toFixed(1)) }
}

const sequence = { withoutReuse: runSequence(false), withReuse: runSequence(true) }

console.log(
  JSON.stringify(
    {
      turns: TURNS,
      items: firstItems.length,
      updates: UPDATES,
      oneUpdate,
      sequence
    },
    null,
    2
  )
)
rmSync(out, { recursive: true, force: true })
