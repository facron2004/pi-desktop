import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PROCESS_TREE_CLOSE_WAIT_MS, killProcessTree } from '../src/main/pi/cli'
import { terminateProcessTree } from '../scripts/process-tree.mjs'

/**
 * The shutdown path for build and dev commands. It must always settle: a
 * command that leaves a child running keeps the build lock held, and one that
 * waits forever leaves a half-killed tree behind.
 */

const timeout = (ms: number): Promise<never> =>
  new Promise((_, reject) => setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms).unref())

test('terminating a running child resolves once it is gone', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  await new Promise<void>((resolve) => child.once('spawn', () => resolve()))
  try {
    await Promise.race([terminateProcessTree(child, 1_000), timeout(15_000)])
    assert.ok(
      child.exitCode !== null || child.signalCode !== null || child.killed,
      'the child must not still be running'
    )
  } finally {
    try {
      child.kill('SIGKILL')
    } catch {
      /* already gone */
    }
  }
})

test('a child that never got a pid settles immediately', async () => {
  let killed = false
  await Promise.race([
    terminateProcessTree({ pid: undefined, kill: () => { killed = true } }),
    timeout(2_000)
  ])
  assert.equal(killed, true)
})

test('terminating an exited child still resolves', async () => {
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })
  await new Promise<void>((resolve) => child.once('exit', () => resolve()))
  await Promise.race([terminateProcessTree(child, 200), timeout(10_000)])
})

/** A child whose stdio never closes: a surviving descendant holds the pipes. */
class PipeHoldingChild extends EventEmitter {
  readonly pid = 0x7ffffff
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  readonly stdin = { destroyed: false, destroy(): void { this.destroyed = true } }
  readonly stdout = { destroyed: false, destroy(): void { this.destroyed = true } }
  readonly stderr = { destroyed: false, destroy(): void { this.destroyed = true } }
  kill(): boolean {
    return true
  }
}

test('the CLI close wait ends at its deadline when the pipes are held open', async () => {
  const child = new PipeHoldingChild()
  const started = Date.now()
  await new Promise<void>((resolve, reject) => {
    const guard = setTimeout(
      () => reject(new Error('killProcessTree never settled; a held pipe blocked the close wait forever')),
      PROCESS_TREE_CLOSE_WAIT_MS + 4_000
    )
    killProcessTree(child as unknown as ChildProcess, () => {
      clearTimeout(guard)
      resolve()
    })
  })
  const elapsed = Date.now() - started
  assert.ok(
    elapsed >= PROCESS_TREE_CLOSE_WAIT_MS - 250,
    `the wait must end on its own deadline, not earlier (${elapsed} ms)`
  )
  assert.equal(child.stdin.destroyed, true, 'held stdin must be dropped')
  assert.equal(child.stdout.destroyed, true, 'held stdout must be dropped')
  assert.equal(child.stderr.destroyed, true, 'held stderr must be dropped')
})

test('a child that already closed resolves through the CLI kill without waiting', async () => {
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' })
  await new Promise<void>((resolve) => child.once('exit', () => resolve()))
  const started = Date.now()
  await Promise.race([
    new Promise<void>((resolve) => {
      killProcessTree(child, () => resolve())
    }),
    timeout(3_000)
  ])
  assert.ok(Date.now() - started < 3_000, 'a closed child must not sit on the deadline')
})
