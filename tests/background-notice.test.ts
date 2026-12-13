import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  BACKGROUND_COMMAND_NOTIFY_MIN_MS,
  shellCommandLabel,
  shellEndNotice,
  shouldNotifyShellEnd
} from '../src/main/background-notice'

const base = {
  toolName: 'bash',
  durationMs: 10_000,
  runActive: true,
  notificationsEnabled: true,
  windowFocused: false
}

test('a shell command earns a notice only after ten seconds, during a live run, off focus', () => {
  assert.equal(BACKGROUND_COMMAND_NOTIFY_MIN_MS, 10_000)
  assert.equal(shouldNotifyShellEnd(base), true)
  assert.equal(shouldNotifyShellEnd({ ...base, toolName: 'powershell' }), true)
  // The threshold is inclusive and nothing shorter qualifies.
  assert.equal(shouldNotifyShellEnd({ ...base, durationMs: 9_999 }), false)
  assert.equal(shouldNotifyShellEnd({ ...base, durationMs: undefined }), false)
  // Only shell work: a ten-second read or subagent is not a command.
  assert.equal(shouldNotifyShellEnd({ ...base, toolName: 'read' }), false)
  assert.equal(shouldNotifyShellEnd({ ...base, toolName: 'subagent' }), false)
  // A settled run's own toast already says how the run ended.
  assert.equal(shouldNotifyShellEnd({ ...base, runActive: false }), false)
  assert.equal(shouldNotifyShellEnd({ ...base, notificationsEnabled: false }), false)
  assert.equal(shouldNotifyShellEnd({ ...base, windowFocused: true }), false)
})

test('the notice is about the command, never about the run', () => {
  const finished = shellEndNotice('npm   run build', false, false)
  assert.equal(finished.heading, 'Command finished')
  assert.equal(finished.body, 'Command finished · npm run build')
  assert.doesNotMatch(finished.body, /Run finished/i)

  const failed = shellEndNotice('pnpm test', true, false)
  assert.equal(failed.heading, 'Command failed')
  assert.equal(failed.body, 'Command failed · pnpm test')

  const chinese = shellEndNotice('pnpm test', false, true)
  assert.equal(chinese.heading, '命令已完成')
  assert.match(chinese.body, /命令已完成 · pnpm test/)
})

test('a long command is one bounded line in the body', () => {
  const label = shellCommandLabel(`${'x'.repeat(200)}\nsecond line`)
  assert.equal(label.length, 100)
  assert.ok(label.endsWith('…'))
  assert.doesNotMatch(label, /\n/)
})

test('the main process tracks the command from its start and rekeys it with the session', () => {
  const source = readFileSync(path.resolve(process.cwd(), 'src/main/ipc.ts'), 'utf8')
  assert.match(source, /tool_execution_start[\s\S]{0,900}?runningShellCommands\.set/)
  assert.match(source, /tool_execution_end[\s\S]{0,900}?shouldNotifyShellEnd/)
  assert.match(source, /activeRuns\.add\(sessionKey\)/)
  assert.match(source, /activeRuns\.delete\(sessionKey\)/)
  assert.match(source, /activeRuns\.delete\(payload\.from\)\) activeRuns\.add\(payload\.to\)/)
  assert.match(source, /shellCommandKey\(payload\.to, value\.toolCallId\)/)
})
