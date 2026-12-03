/**
 * Does the session index scan delay Pi's start?
 *
 * Opening a project asks for two things: the conversation index (every
 * session file on disk, so the sidebar can list them) and the warm process
 * for the new chat. The index request goes out first, so on a machine with a
 * large session library the scan starts before the warm request does — and the
 * warm request is on the critical path of the reader's first prompt.
 *
 * This runs the real app against a profile with a chosen number of sessions
 * and reads when Pi was actually asked to start.
 *
 *   node scripts/perf/session-scan.mjs
 */
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const electronPath = require('electron')

const SESSION_COUNT = Number(process.env.PI_DESKTOP_AUDIT_SESSIONS ?? 300)
const out = path.join(root, 'output', 'audit', `session-scan-${process.pid}`)
mkdirSync(out, { recursive: true })
/**
 * Every run gets its own profile.
 *
 * A profile the last app still holds cannot be removed on Windows, and the
 * next run would read the previous run's sessions instead of its own.
 */
let profile = ''
let workspace = ''
let agent = ''
let sessions = ''
let runIndex = 0

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const now = () => Date.now()
/** How many turns a synthetic conversation holds: a real one's worth. */
const SESSION_TURNS = Number(process.env.PI_DESKTOP_AUDIT_TURNS ?? 60)

/** The folder Pi keeps a project's conversations in. */
function encodedWorkspace(target) {
  return `--${target.replace(/^[\\/]+/, '').replace(/[\\/:]/g, '-')}--`
}

/**
 * Write a synthetic conversation.
 *
 * The size matters: the index reads a conversation whole, because the metadata
 * wants the message count and the branch shape, so a library of one-line
 * conversations would make the scan look far cheaper than it is. The files
 * carry a real conversation's worth of turns.
 */
function writeSession(folder, index) {
  const stamp = Date.now() - index * 60_000
  const records = [
    { type: 'session', version: 3, id: `audit-${index}`, cwd: workspace, timestamp: new Date(stamp).toISOString() }
  ]
  let parent = null
  for (let turn = 0; turn < SESSION_TURNS; turn += 1) {
    const userId = `audit-${index}-u-${turn}`
    records.push({
      type: 'message',
      id: userId,
      parentId: parent,
      timestamp: stamp + turn * 2000,
      message: { role: 'user', content: `Question ${turn}: review the module and report its exports.` }
    })
    const answerId = `audit-${index}-a-${turn}`
    records.push({
      type: 'message',
      id: answerId,
      parentId: userId,
      timestamp: stamp + turn * 2000 + 1000,
      message: { role: 'assistant', content: `Answer ${turn}: the module exports a loader and a parser.` }
    })
    parent = answerId
  }
  writeFileSync(
    path.join(folder, `audit-${String(index).padStart(5, '0')}.jsonl`),
    `${records.map((record) => JSON.stringify(record)).join('\n')}\n`,
    'utf8'
  )
}

function buildProfile(sessionsCount) {
  runIndex += 1
  profile = path.join(out, `profile-${runIndex}`)
  workspace = path.join(out, `workspace-${runIndex}`)
  agent = path.join(profile, 'home', '.pi', 'agent')
  sessions = path.join(agent, 'sessions')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(agent, { recursive: true })
  const folder = path.join(sessions, encodedWorkspace(workspace))
  mkdirSync(folder, { recursive: true })
  for (let index = 0; index < sessionsCount; index += 1) writeSession(folder, index)
}

/* ------------------------------------------------------------------- launch */

const bootMarks = []
const children = []
let launchStartedAt = 0

function watch(line) {
  const boot = line.includes('[pi-desktop:boot] ') ? line.slice(line.indexOf('[pi-desktop:boot] ') + 18) : ''
  if (!boot) return
  try {
    bootMarks.push(JSON.parse(boot))
  } catch {
    /* a truncated record is not a measurement */
  }
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = require('node:net').createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

async function run(sessionsCount) {
  buildProfile(sessionsCount)
  bootMarks.length = 0
  const port = await freePort()
  launchStartedAt = now()
  const child = spawn(electronPath, [root, `--remote-debugging-port=${port}`], {
    cwd: root,
    windowsHide: true,
    env: {
      ...process.env,
      PI_DESKTOP_USER_DATA: profile,
      PI_DESKTOP_WORKSPACE: workspace,
      PI_CODING_AGENT_DIR: agent,
      PI_CODING_AGENT_SESSION_DIR: sessions,
      PI_DESKTOP_BOOT_TRACE: '1',
      PI_DESKTOP_RPC_TRACE: '0',
      ELECTRON_RUN_AS_NODE: undefined
    }
  })
  children.push(child)
  let buffer = ''
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8')
    let index = buffer.indexOf('\n')
    while (index !== -1) {
      watch(buffer.slice(0, index))
      buffer = buffer.slice(index + 1)
      index = buffer.indexOf('\n')
    }
  })
  child.stderr.on('data', () => {})
  const deadline = Date.now() + 120_000
  let ensure = undefined
  while (Date.now() < deadline && !ensure) {
    ensure = bootMarks.find((mark) => mark.stage === 'ensure')
    if (!ensure) await sleep(20)
  }
  const result = ensure ? ensure.at - launchStartedAt : undefined
  try {
    execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  } catch {
    /* already gone */
  }
  return result
}

/* --------------------------------------------------------------------- read */

const readings = []
for (const count of [0, SESSION_COUNT]) {
  const runs = []
  for (let round = 0; round < 3; round += 1) {
    const value = await run(count)
    if (value !== undefined) runs.push(value)
  }
  runs.sort((left, right) => left - right)
  readings.push({ sessions: count, runs, medianMs: runs[Math.floor(runs.length / 2)] })
}

console.log(JSON.stringify(readings, null, 2))
for (const child of children) {
  try {
    execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
  } catch {
    /* already gone */
  }
}
await sleep(300)
try {
  rmSync(out, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
} catch {
  /* a profile the OS has not released yet is not a failed measurement */
}
