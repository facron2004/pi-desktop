import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import type { McpServerInfo } from '../src/shared/types'
import { checkMcpStatus, parseMcpStatusReport } from '../src/main/mcp'
import { translate } from '../src/renderer/src/lib/i18n'
import {
  forgetMcpServerStatus,
  mcpSignalOf,
  mcpStateLabel,
  mcpStatusForServer,
  mcpStatusOf,
  readCachedMcpStatus,
  readCachedMcpStatusError,
  rememberMcpStatus,
  rememberMcpStatusError,
  resetMcpStatusCacheForTests,
  subscribeMcpStatus,
  takeMcpStatusAutoCheck
} from '../src/renderer/src/lib/mcp-status'

type RunPiCli = typeof import('../src/main/pi/cli').runPiCli

const read = (relative: string): string => readFileSync(path.resolve(process.cwd(), relative), 'utf8')
const identity = (text: string): string => text

const reportFixture = {
  checkedAt: '2026-12-14T10:00:00.000Z',
  servers: [
    { name: 'alpha', state: 'connected' as const, enabled: true, source: 'user' as const, toolCount: 1 },
    { name: 'beta', state: 'failed' as const, enabled: true, source: 'user' as const, toolCount: 0 }
  ],
  errors: []
}

test("the MCP status parser reads Pi's report and keeps a failure as a reading", () => {
  const report = parseMcpStatusReport(
    JSON.stringify({
      servers: [
        {
          name: 'filesystem',
          enabled: true,
          state: 'connected',
          scope: 'global',
          tools: ['read_file', 'write_file'],
          resources: true
        },
        { name: 'sentry', enabled: true, state: 'needs-auth', scope: 'project', tools: [] },
        {
          name: 'jira',
          enabled: true,
          state: 'failed',
          scope: 'global',
          tools: [],
          error: 'connect failed: Authorization: Bearer sk-live-abcdefghijklmnop'
        },
        {
          name: 'shared',
          enabled: true,
          state: 'connected',
          scope: 'global',
          override: 'C:\\work\\.pi\\mcp.json',
          tools: []
        },
        { name: 'old', enabled: false, state: 'connected', scope: 'global', tools: ['stale'] },
        { name: 'odd', enabled: true, state: 'teleporting', tools: [] }
      ],
      errors: ['bad entry'],
      note: 'C:\\work\\.pi\\mcp.json is ignored because the project is not trusted.'
    })
  )

  assert.ok(report)
  assert.equal(report.servers.length, 6)

  const filesystem = report.servers.find((server) => server.name === 'filesystem')
  assert.equal(filesystem?.state, 'connected')
  assert.equal(filesystem?.source, 'user')
  assert.equal(filesystem?.toolCount, 2)
  assert.deepEqual(filesystem?.tools, ['read_file', 'write_file'])
  assert.equal(filesystem?.resources, true)

  const sentry = report.servers.find((server) => server.name === 'sentry')
  assert.equal(sentry?.source, 'project')

  const failed = report.servers.find((server) => server.name === 'jira')
  assert.equal(failed?.state, 'failed')
  // A stdio server's error can echo a credential; the report masks it.
  assert.ok(failed?.error)
  assert.ok(!failed.error.includes('sk-live-abcdefghijklmnop'))
  assert.match(failed.error, /Bearer \*\*\*/)

  const shared = report.servers.find((server) => server.name === 'shared')
  assert.equal(shared?.override, true)

  const disabled = report.servers.find((server) => server.name === 'old')
  assert.equal(disabled?.state, 'disabled')
  assert.equal(disabled?.enabled, false)

  const unknown = report.servers.find((server) => server.name === 'odd')
  assert.equal(unknown?.state, 'unknown')
  assert.equal(unknown?.source, 'unknown')

  assert.deepEqual(report.errors, ['bad entry'])
  assert.match(report.note ?? '', /ignored because the project is not trusted/)
})

test('output that is not the list report is not a report', () => {
  assert.equal(parseMcpStatusReport(''), null)
  assert.equal(parseMcpStatusReport('No MCP servers configured.'), null)
  assert.equal(parseMcpStatusReport(JSON.stringify({ errors: [] })), null)
  // Pi logs to stderr; a diagnostic in stdout is not a parsable reading.
  assert.equal(parseMcpStatusReport('Warning: something\n{"servers":[]}'), null)
})

test('a hostile report is bounded: tool names, tool list and error text', () => {
  const tools = Array.from({ length: 100 }, (_, index) => `tool_${index}_${'x'.repeat(200)}`)
  const error = 'y'.repeat(2_000)
  const report = parseMcpStatusReport(
    JSON.stringify({
      servers: [{ name: 'big', enabled: true, state: 'failed', scope: 'global', tools, error }],
      errors: [error]
    })
  )
  assert.ok(report)
  const big = report.servers[0]
  // The count covers every tool; only the names are capped.
  assert.equal(big.toolCount, 100)
  assert.equal(big.tools?.length, 60)
  assert.ok(big.tools?.every((tool) => tool.length <= 120))
  assert.ok(big.error && big.error.length <= 600 && big.error.endsWith('…'))
  assert.ok(report.errors[0].length <= 600)
})

test('checkMcpStatus runs the documented command and keeps an exit-1 answer', async () => {
  let seen: { args: string[]; cwd?: string; timeoutMs?: number } | null = null
  const run: RunPiCli = async (args, options) => {
    seen = { args, cwd: options?.cwd, timeoutMs: options?.timeoutMs }
    return {
      code: 1,
      stdout: JSON.stringify({
        servers: [
          { name: 'demo', enabled: true, state: 'failed', scope: 'global', tools: [], error: 'boom' }
        ],
        errors: []
      }),
      stderr: ''
    }
  }
  const report = await checkMcpStatus({ cwd: 'C:/work', timeoutMs: 42_000, run })
  assert.deepEqual(seen?.args, ['mcp', 'list', '--json'])
  assert.equal(seen?.cwd, 'C:/work')
  assert.equal(seen?.timeoutMs, 42_000)
  assert.ok(report.checkedAt)
  // Exit 1 means a server is down, not that the check failed.
  assert.equal(report.servers[0]?.state, 'failed')
  assert.equal(report.error, undefined)
})

test('a check that answers nothing becomes an error beside the last reading', async () => {
  const timedOut: RunPiCli = async () => ({
    code: null,
    stdout: '',
    stderr: 'Command timed out after 150000ms'
  })
  const report = await checkMcpStatus({ cwd: 'C:/work', run: timedOut })
  assert.deepEqual(report.servers, [])
  assert.match(report.error ?? '', /The MCP status check did not answer\. Command timed out after 150000ms/)
})

test('the status reading is kept per project for the app run and auto-checked once', () => {
  resetMcpStatusCacheForTests()
  assert.equal(readCachedMcpStatus('project-a'), null)
  assert.equal(readCachedMcpStatusError('project-a'), null)

  rememberMcpStatus('project-a', reportFixture)
  assert.equal(readCachedMcpStatus('project-a'), reportFixture)
  assert.equal(readCachedMcpStatus('project-b'), null)
  assert.equal(mcpStatusOf(reportFixture, 'beta')?.state, 'failed')
  assert.equal(mcpStatusOf(reportFixture, 'missing'), undefined)

  assert.equal(takeMcpStatusAutoCheck('project-a'), true)
  assert.equal(takeMcpStatusAutoCheck('project-a'), false)
  assert.equal(takeMcpStatusAutoCheck('project-b'), true)

  const next = forgetMcpServerStatus('project-a', 'alpha')
  assert.deepEqual(next?.servers.map((server) => server.name), ['beta'])
  assert.deepEqual(
    readCachedMcpStatus('project-a')?.servers.map((server) => server.name),
    ['beta']
  )
  assert.equal(forgetMcpServerStatus('project-b', 'alpha'), null)
})

test('a failed check keeps the last good reading and tells its subscribers', () => {
  resetMcpStatusCacheForTests()
  let notices = 0
  const unsubscribe = subscribeMcpStatus('project-a', () => {
    notices += 1
  })

  rememberMcpStatus('project-a', reportFixture)
  assert.equal(notices, 1)
  rememberMcpStatusError('project-a', 'demo: refused to start')
  assert.equal(notices, 2)
  assert.equal(readCachedMcpStatusError('project-a'), 'demo: refused to start')
  // The failure describes the check, not the servers: the reading survives.
  assert.equal(readCachedMcpStatus('project-a'), reportFixture)

  rememberMcpStatus('project-a', { ...reportFixture, checkedAt: '2026-12-14T10:05:00.000Z' })
  assert.equal(readCachedMcpStatusError('project-a'), null)
  assert.equal(notices, 3)

  unsubscribe()
  rememberMcpStatusError('project-a', 'again')
  assert.equal(notices, 3)
})

type StatusRow = Pick<McpServerInfo, 'name' | 'enabled' | 'scope' | 'overrideOnly'>

function row(name: string, extra: Partial<Omit<StatusRow, 'name'>> = {}): StatusRow {
  return { name, enabled: true, scope: 'user', ...extra }
}

test('a status belongs only to the server the row describes', () => {
  const report = {
    checkedAt: '2026-12-14T10:00:00.000Z',
    servers: [
      { name: 'user', state: 'connected' as const, enabled: true, source: 'user' as const, toolCount: 1 },
      { name: 'project', state: 'connected' as const, enabled: true, source: 'project' as const, toolCount: 2 },
      { name: 'both', state: 'failed' as const, enabled: true, source: 'project' as const, toolCount: 0 },
      {
        name: 'override',
        state: 'connected' as const,
        enabled: false,
        source: 'user' as const,
        override: true,
        toolCount: 0
      },
      { name: 'global-only', state: 'connected' as const, enabled: true, source: 'user' as const, toolCount: 3 }
    ],
    errors: []
  }

  assert.equal(mcpStatusForServer(report, row('user'))?.state, 'connected')
  // A user-level row does not take a project entry's word.
  assert.equal(mcpStatusForServer(report, row('project')), undefined)
  assert.equal(mcpStatusForServer(report, row('project', { scope: 'project' }))?.state, 'connected')
  assert.equal(mcpStatusForServer(report, row('both', { scope: 'both' }))?.state, 'failed')
  // Override-only: the global entry is the server, and the override mark is
  // what proves Pi read the project file.
  assert.equal(mcpStatusForServer(report, row('both', { scope: 'both', overrideOnly: true })), undefined)
  assert.equal(
    mcpStatusForServer(report, row('override', { scope: 'both', overrideOnly: true, enabled: false }))
      ?.state,
    'connected'
  )
  assert.equal(
    mcpStatusForServer(report, row('global-only', { scope: 'both', overrideOnly: true })),
    undefined
  )
  // The switch moved after the check: that reading is about another config.
  assert.equal(mcpStatusForServer(report, row('user', { enabled: false })), undefined)
})

test('a state word and a traffic light are one vocabulary', () => {
  assert.equal(mcpStateLabel('connected', identity), 'Connected')
  assert.equal(mcpStateLabel('needs-auth', identity), 'Needs sign-in')
  assert.equal(mcpStateLabel('failed', identity), 'Failed')
  assert.equal(mcpStateLabel('unknown', identity), 'Unknown')
  // Green is up, red failed, amber needs the reader, grey nothing to connect.
  assert.equal(mcpSignalOf('connected'), 'ok')
  assert.equal(mcpSignalOf('failed'), 'error')
  assert.equal(mcpSignalOf('needs-auth'), 'warn')
  assert.equal(mcpSignalOf('disconnected'), 'warn')
  assert.equal(mcpSignalOf('connecting'), 'running')
  assert.equal(mcpSignalOf('disabled'), 'aborted')
  assert.equal(mcpSignalOf('unknown'), 'aborted')
})

test('the status vocabulary has a Chinese reading', () => {
  const states = [
    'connected',
    'connecting',
    'needs-auth',
    'failed',
    'disconnected',
    'closed',
    'disabled',
    'unknown'
  ] as const
  for (const state of states) {
    const label = mcpStateLabel(state, identity)
    assert.notEqual(translate(label, 'zh-CN'), label, `${label} has no Chinese reading`)
  }
  assert.notEqual(translate('{count} tool', 'zh-CN'), '{count} tool')
  assert.equal(
    translate('The MCP status check did not answer. Command timed out after 150000ms', 'zh-CN'),
    'MCP 状态检查没有返回结果。命令在 150000 毫秒后超时'
  )
})

test('the settings page checks status through the typed bridge', () => {
  const manager = read('src/renderer/src/components/ResourceManager.tsx')
  assert.match(manager, /window\.pi\?\.mcp\?\.checkStatus/)
  assert.match(manager, /Check status/)
  assert.match(manager, /mcpStateLabel\(/)
  assert.match(manager, /mcpSignalOf\(/)
  assert.match(manager, /StatusSignal/)
  assert.match(manager, /mcpStatusForServer\(statusReport, server\)/)
  assert.match(manager, /takeMcpStatusAutoCheck\(statusProjectKey\)/)
  assert.match(manager, /subscribeMcpStatus\(statusProjectKey/)

  const ipc = read('src/main/ipc.ts')
  assert.match(ipc, /ipcMain\.handle\('mcp:checkStatus', \(\) => \{/)
  assert.match(ipc, /checkMcpStatus\(\{/)
  assert.match(ipc, /trusted \? root : projectlessRoot\(\)/)

  const preload = read('src/preload/index.ts')
  assert.match(preload, /checkStatus: \(\): Promise<McpStatusReport> => ipcRenderer\.invoke\('mcp:checkStatus'\)/)

  const types = read('src/shared/types.ts')
  assert.match(types, /checkStatus\(\): Promise<McpStatusReport>/)
})
