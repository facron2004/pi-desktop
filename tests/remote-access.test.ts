import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { appendFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { hostname as osHostname, tmpdir } from 'node:os'
import { Readable } from 'node:stream'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'
import {
  awaitRemoteDeviceAuthorization,
  configureRemoteHttpServer,
  DIALOG_EXPIRY_GRACE_MS,
  hasRemoteEventStreamCapacity,
  isPrivateClient,
  isRemoteThinkingLevel,
  isTailscaleAddress,
  MAX_PAIR_ATTEMPT_SOURCES,
  MAX_REMOTE_EVENT_STREAMS,
  MAX_REMOTE_MESSAGE_BODY_BYTES,
  MAX_REMOTE_STREAM_BUFFER_BYTES,
  normalizePublicOrigin,
  readRemoteMessageImages,
  recordPairAttempt,
  RemoteAccessService,
  safeRemoteValue,
  sanitizeRemoteModelOption,
  splitRemoteModelSpec,
  type RemoteModelCandidate
} from '../src/main/remote-access'
import { encodeWorkspaceDir, getSessionListStats, listSessions } from '../src/main/sessions'
import { MAX_REMOTE_MESSAGE_CHARS, MAX_REMOTE_SESSION_NAME_CHARS } from '../src/shared/types'

function attachOpenTestStream(
  service: RemoteAccessService,
  device: { id: string; name: string; pairedAt: number; tokenHash: string },
  workspace: { id: string; path: string }
) {
  const file = path.join(workspace.path, 'session.jsonl')
  const fileKey = process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file)
  let ended = 0
  const writes: string[] = []
  const heartbeat = setInterval(() => {}, 60_000)
  const internals = service as unknown as {
    server: object | null
    sessionRefs: Map<string, { workspaceId: string; sessionId: string; cwd: string; file: string }>
    streams: Set<{
      deviceId: string
      workspaceId: string
      sessionId: string
      fileKey: string
      response: { write: (data: string) => boolean; end: () => void }
      heartbeat: ReturnType<typeof setInterval>
    }>
    onRuntimeEvent: (payload: { ownerId: string; event: never }) => void
  }
  internals.server = {}
  internals.sessionRefs.set(fileKey, {
    workspaceId: workspace.id, sessionId: 'session-1', cwd: workspace.path, file
  })
  internals.streams.add({
    deviceId: device.id,
    workspaceId: workspace.id,
    sessionId: 'session-1',
    fileKey,
    response: { write: (data) => { writes.push(data); return true }, end: () => { ended += 1 } },
    heartbeat
  })
  return {
    writes,
    get ended() { return ended },
    get size() { return internals.streams.size },
    emit() { internals.onRuntimeEvent({ ownerId: file, event: { type: 'agent_start' } as never }) },
    async dispose() {
      clearInterval(heartbeat)
      internals.server = null
      await service.dispose()
    }
  }
}

test('remote access accepts loopback clients consistently with its localhost Host routes', () => {
  assert.equal(isPrivateClient('127.0.0.1'), true)
  assert.equal(isPrivateClient('127.42.0.9'), true)
  assert.equal(isPrivateClient('::1'), true)
  assert.equal(isPrivateClient('192.168.1.20'), true)
  assert.equal(isPrivateClient('8.8.8.8'), false)
})

test('remote authorization is checked again after an asynchronous action completes', async () => {
  let authorized = true
  let finish!: (value: string) => void
  const result = new Promise<string>((resolve) => {
    finish = resolve
  })
  const action = awaitRemoteDeviceAuthorization(() => authorized, () => result)

  authorized = false
  finish('private session data')

  await assert.rejects(action, /no longer paired/)
})

test('a revoked remote device cannot start a new asynchronous action', async () => {
  let called = false
  await assert.rejects(
    awaitRemoteDeviceAuthorization(() => false, async () => {
      called = true
      return 'private session data'
    }),
    /no longer paired/
  )
  assert.equal(called, false)
})

test('remote workspace metadata is not returned if another process revokes the device during listing', async () => {
  const userData = mkdtempSync(path.join(tmpdir(), 'pi-remote-workspace-list-revoke-'))
  const stateFile = path.join(userData, 'remote-access.json')
  const accessToken = 'a'.repeat(32)
  const device = {
    id: 'phone-1',
    name: 'Phone',
    pairedAt: 1,
    tokenHash: createHash('sha256').update(accessToken).digest('hex')
  }
  writeFileSync(stateFile, JSON.stringify({ enabled: true, devices: [device] }))
  let revoked = false
  const service = new RemoteAccessService({
    userData,
    uiDirectory: userData,
    settings: {
      get: () => {
        if (!revoked) {
          revoked = true
          writeFileSync(stateFile, JSON.stringify({ enabled: true, devices: [] }))
        }
        return { workspaces: [{ id: 'workspace-1', name: 'Private project' }] }
      }
    } as never,
    supervisor: new EventEmitter() as never,
    customInstructions: () => undefined
  })
  const internals = service as unknown as {
    server: object | null
    handleRequest: (request: unknown, response: unknown) => Promise<void>
  }
  internals.server = {}
  const response = {
    headersSent: false,
    setHeader: () => {},
    writeHead: () => { response.headersSent = true },
    end: () => {}
  }
  const request = {
    method: 'GET',
    url: '/api/workspaces',
    headers: { host: '127.0.0.1', authorization: `Bearer ${accessToken}` },
    socket: { remoteAddress: '127.0.0.1' }
  }

  try {
    await assert.rejects(internals.handleRequest(request, response), /no longer paired/)
    assert.equal(response.headersSent, false)
  } finally {
    internals.server = null
    await service.dispose()
    rmSync(userData, { recursive: true, force: true })
  }
})

test('a remote session action is rejected if its workspace is removed while awaiting', async (t) => {
  const userData = mkdtempSync(path.join(tmpdir(), 'pi-remote-workspace-revoke-'))
  const device = { id: 'phone-1', name: 'Phone', pairedAt: 1, tokenHash: 'a'.repeat(64) }
  writeFileSync(path.join(userData, 'remote-access.json'), JSON.stringify({ enabled: true, devices: [device] }))
  const settings = { workspaces: [{ id: 'workspace-1', path: 'C:/workspace' }] }
  const service = new RemoteAccessService({
    userData,
    uiDirectory: userData,
    settings: { get: () => settings } as never,
    supervisor: new EventEmitter() as never,
    customInstructions: () => undefined
  })
  const internals = service as unknown as {
    server: object | null
    awaitSessionAction: <T>(
      deviceId: string,
      ref: { workspaceId: string; sessionId: string; cwd: string; file: string },
      action: () => Promise<T>
    ) => Promise<T>
  }
  internals.server = {}
  t.after(async () => {
    internals.server = null
    await service.dispose()
    rmSync(userData, { recursive: true, force: true })
  })

  let finish!: (value: string) => void
  const action = internals.awaitSessionAction('phone-1', {
    workspaceId: 'workspace-1',
    sessionId: 'session-1',
    cwd: 'C:/workspace',
    file: 'C:/workspace/session.jsonl'
  }, () => new Promise<string>((resolve) => { finish = resolve }))

  settings.workspaces = []
  finish('private session data')
  await assert.rejects(action, /project is no longer registered/)
})

test('a remote prompt queued in Pi is reauthorized immediately before dispatch', async (t) => {
  const userData = mkdtempSync(path.join(tmpdir(), 'pi-remote-queued-send-'))
  const stateFile = path.join(userData, 'remote-access.json')
  const device = { id: 'phone-1', name: 'Phone', pairedAt: 1, tokenHash: 'a'.repeat(64) }
  writeFileSync(stateFile, JSON.stringify({ enabled: true, devices: [device] }))

  const supervisor = new EventEmitter()
  let promptStarted!: () => void
  const promptRequest = new Promise<void>((resolve) => { promptStarted = resolve })
  let beforeDispatch!: () => void
  let rejectPrompt!: (error: Error) => void
  const remoteSupervisor = supervisor as unknown as {
    ensure: () => Promise<{ ok: boolean }>
    request: (...args: unknown[]) => Promise<void>
  }
  remoteSupervisor.ensure = async () => ({ ok: true })
  remoteSupervisor.request = (...args) => {
    beforeDispatch = args[5] as () => void
    promptStarted()
    return new Promise<void>((_resolve, reject) => { rejectPrompt = reject })
  }

  const service = new RemoteAccessService({
    userData,
    uiDirectory: userData,
    settings: { get: () => ({ workspaces: [{ id: 'workspace', path: 'C:/workspace' }] }) } as never,
    supervisor: supervisor as never,
    customInstructions: () => undefined
  })
  const internals = service as unknown as {
    server: object | null
    enabled: boolean
    devices: typeof device[]
    resolveSession: (workspaceId: string, sessionId: string) => Promise<{
      workspaceId: string
      sessionId: string
      cwd: string
      file: string
    }>
    sendMessage: (request: unknown, response: unknown, deviceId: string) => Promise<void>
  }
  internals.server = {}
  internals.enabled = true
  internals.devices = [device]
  internals.resolveSession = async (workspaceId, sessionId) => ({
    workspaceId,
    sessionId,
    cwd: 'C:/workspace',
    file: 'C:/workspace/session.jsonl'
  })
  t.after(async () => {
    internals.server = null
    await service.dispose()
    rmSync(userData, { recursive: true, force: true })
  })

  let responded = false
  const request = Object.assign(
    Readable.from([JSON.stringify({ workspaceId: 'workspace', sessionId: 'session', message: 'run this' })]),
    { headers: {} }
  )
  const response = { writeHead: () => response, end: () => { responded = true } }
  const sending = internals.sendMessage(request, response, device.id)
  await promptRequest

  writeFileSync(stateFile, JSON.stringify({ enabled: true, devices: [] }))
  assert.equal(typeof beforeDispatch, 'function')
  let authorizationError: Error | undefined
  try {
    beforeDispatch()
  } catch (error) {
    authorizationError = error as Error
  }
  assert.match(authorizationError?.message ?? '', /no longer paired/)
  rejectPrompt(authorizationError ?? new Error('authorization check did not reject'))

  await assert.rejects(sending, /no longer paired/)
  assert.equal(responded, false)
})

test('a device revoked in one process is rejected and disconnected in another', async () => {
  const userData = mkdtempSync(path.join(tmpdir(), 'pi-remote-cross-process-revoke-'))
  const stateFile = path.join(userData, 'remote-access.json')
  const device = { id: 'phone-1', name: 'Phone', pairedAt: 1, tokenHash: 'a'.repeat(64) }
  writeFileSync(stateFile, JSON.stringify({ enabled: true, devices: [device] }))
  const makeService = () => new RemoteAccessService({
    userData,
    uiDirectory: userData,
    settings: { get: () => ({ workspaces: [] }) } as never,
    supervisor: new EventEmitter() as never,
    customInstructions: () => undefined
  })
  const first = makeService()
  const second = makeService()
  type ServiceInternals = {
    enabled: boolean
    server: object | null
    devices: typeof device[]
    streams: Set<{
      deviceId: string
      heartbeat: ReturnType<typeof setInterval>
      response: { end: () => void }
    }>
    isDeviceAuthorized: (id: string) => boolean
    persistState: (update: (current: { enabled: boolean; devices: typeof device[] }) => {
      enabled: boolean
      devices: typeof device[]
    }) => Promise<boolean>
  }
  const firstInternals = first as unknown as ServiceInternals
  const secondInternals = second as unknown as ServiceInternals
  const fakeServer = {
    close: (callback: () => void) => callback(),
    closeAllConnections: () => {}
  }
  firstInternals.enabled = true
  firstInternals.server = fakeServer
  firstInternals.devices = [device]
  secondInternals.enabled = true
  secondInternals.server = fakeServer
  secondInternals.devices = [device]
  let ended = 0
  const heartbeat = setInterval(() => {}, 60_000)
  secondInternals.streams.add({
    deviceId: device.id,
    heartbeat,
    response: { end: () => { ended += 1 } }
  })

  try {
    await first.revokeDevice(device.id)
    assert.equal(secondInternals.isDeviceAuthorized(device.id), false)
    assert.equal(ended, 1)
    assert.deepEqual(secondInternals.devices, [])
    await first.setEnabled(false)
    assert.equal(secondInternals.isDeviceAuthorized(device.id), false)
    assert.equal(secondInternals.enabled, false)
    assert.equal(secondInternals.server, null)
    assert.equal(
      await secondInternals.persistState((current) => ({ ...current })),
      true,
      'a fresh state update preserves the revoked device removal'
    )
    assert.deepEqual(JSON.parse(readFileSync(stateFile, 'utf8')).devices, [])
  } finally {
    clearInterval(heartbeat)
    firstInternals.server = null
    secondInternals.server = null
    await Promise.all([first.dispose(), second.dispose()])
    rmSync(userData, { recursive: true, force: true })
  }
})

test('a device revoked in another process receives no later events on its open stream', async () => {
  const userData = mkdtempSync(path.join(tmpdir(), 'pi-remote-stream-revoke-'))
  const stateFile = path.join(userData, 'remote-access.json')
  const device = { id: 'phone-1', name: 'Phone', pairedAt: 1, tokenHash: 'a'.repeat(64) }
  writeFileSync(stateFile, JSON.stringify({ enabled: true, devices: [device] }))
  const workspacePath = path.join(userData, 'workspace')
  const workspace = { id: 'workspace-1', path: workspacePath }
  const settings = { workspaces: [workspace] }
  const service = new RemoteAccessService({
    userData,
    uiDirectory: userData,
    settings: { get: () => settings } as never,
    supervisor: new EventEmitter() as never,
    customInstructions: () => undefined
  })
  const stream = attachOpenTestStream(service, device, workspace)

  try {
    writeFileSync(stateFile, JSON.stringify({ enabled: true, devices: [] }))
    stream.emit()
    assert.equal(stream.ended, 1)
    assert.deepEqual(stream.writes, [])
    assert.equal(stream.size, 0)
  } finally {
    await stream.dispose()
    rmSync(userData, { recursive: true, force: true })
  }
})

test('an open event stream closes when its workspace is removed', async () => {
  const userData = mkdtempSync(path.join(tmpdir(), 'pi-remote-stream-workspace-'))
  const stateFile = path.join(userData, 'remote-access.json')
  const device = { id: 'phone-1', name: 'Phone', pairedAt: 1, tokenHash: 'a'.repeat(64) }
  writeFileSync(stateFile, JSON.stringify({ enabled: true, devices: [device] }))
  const workspacePath = path.join(userData, 'workspace')
  const workspace = { id: 'workspace-1', path: workspacePath }
  const settings = { workspaces: [workspace] }
  const service = new RemoteAccessService({
    userData,
    uiDirectory: userData,
    settings: { get: () => settings } as never,
    supervisor: new EventEmitter() as never,
    customInstructions: () => undefined
  })
  const stream = attachOpenTestStream(service, device, workspace)

  try {
    settings.workspaces = []
    stream.emit()
    assert.equal(stream.ended, 1)
    assert.deepEqual(stream.writes, [])
    assert.equal(stream.size, 0)
  } finally {
    await stream.dispose()
    rmSync(userData, { recursive: true, force: true })
  }
})

test('remote session references are retained only while event streams are open', async () => {
  const userData = mkdtempSync(path.join(tmpdir(), 'pi-remote-session-refs-'))
  const sessionRoot = path.join(userData, 'sessions')
  const workspacePath = path.join(userData, 'workspace')
  const priorSessionRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  process.env.PI_CODING_AGENT_SESSION_DIR = sessionRoot

  try {
    mkdirSync(workspacePath, { recursive: true })
    const workspaceSessions = path.join(sessionRoot, encodeWorkspaceDir(workspacePath))
    mkdirSync(workspaceSessions, { recursive: true })
    const sessionIds = Array.from({ length: 32 }, (_, index) => `session-${index}`)
    for (const [index, id] of sessionIds.entries()) {
      writeFileSync(path.join(workspaceSessions, `${id}.jsonl`), JSON.stringify({
        type: 'session',
        version: 3,
        id,
        cwd: workspacePath,
        timestamp: new Date(1_700_000_000_000 + index * 1000).toISOString()
      }) + '\n')
    }

    const accessToken = 'a'.repeat(32)
    const device = {
      id: 'phone-1',
      name: 'Phone',
      pairedAt: 1,
      tokenHash: createHash('sha256').update(accessToken).digest('hex')
    }
    writeFileSync(path.join(userData, 'remote-access.json'), JSON.stringify({ enabled: true, devices: [device] }))
    const service = new RemoteAccessService({
      userData,
      uiDirectory: userData,
      settings: { get: () => ({ workspaces: [{ id: 'workspace-1', path: workspacePath }] }) } as never,
      supervisor: Object.assign(new EventEmitter(), { sessionInfo: () => undefined }) as never,
      customInstructions: () => undefined
    })
    type SessionRef = { workspaceId: string; sessionId: string; cwd: string; file: string }
    type EventStream = { fileKey: string; heartbeat: ReturnType<typeof setInterval> }
    const internals = service as unknown as {
      server: object | null
      sessionRefs: Map<string, SessionRef>
      streams: Set<EventStream>
      handleRequest: (request: unknown, response: unknown) => Promise<void>
      resolveSession: (workspaceId: string, sessionId: string) => Promise<SessionRef>
      openEventStream: (deviceId: string, ref: SessionRef, response: unknown) => void
      closeStream: (stream: EventStream) => void
    }
    internals.server = {}

    let statusCode = 0
    let body = ''
    const response = {
      headersSent: false,
      setHeader: () => {},
      writeHead: (status: number) => {
        statusCode = status
        response.headersSent = true
      },
      end: (value?: string) => { body = value ?? '' }
    }
    const request = {
      method: 'GET',
      url: '/api/workspaces/workspace-1/sessions',
      headers: { host: '127.0.0.1', authorization: `Bearer ${accessToken}` },
      socket: { remoteAddress: '127.0.0.1' }
    }

    try {
      await internals.handleRequest(request, response)
      assert.equal(statusCode, 200)
      assert.equal(JSON.parse(body).sessions.length, sessionIds.length)
      assert.equal(internals.sessionRefs.size, 0)

      for (const id of sessionIds) await internals.resolveSession('workspace-1', id)
      assert.equal(internals.sessionRefs.size, 0)

      const ref = await internals.resolveSession('workspace-1', sessionIds[0])
      let ended = 0
      const makeStreamResponse = () => Object.assign(new EventEmitter(), {
        writeHead: () => {},
        write: () => true,
        end: () => { ended += 1 }
      })
      internals.openEventStream(device.id, ref, makeStreamResponse())
      internals.openEventStream(device.id, ref, makeStreamResponse())
      assert.equal(internals.streams.size, 2)
      assert.equal(internals.sessionRefs.size, 1)

      const streams = [...internals.streams]
      internals.closeStream(streams[0])
      assert.equal(internals.sessionRefs.size, 1)
      internals.closeStream(streams[1])
      assert.equal(internals.sessionRefs.size, 0)
      assert.equal(ended, 2)
    } finally {
      internals.server = null
      await service.dispose()
    }
  } finally {
    if (priorSessionRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = priorSessionRoot
    rmSync(userData, { recursive: true, force: true })
  }
})

test('remote session snapshot restores whether a desktop approval is still pending', async () => {
  const userData = mkdtempSync(path.join(tmpdir(), 'pi-remote-waiting-snapshot-'))
  const sessionRoot = path.join(userData, 'sessions')
  const workspacePath = path.join(userData, 'workspace')
  const priorSessionRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  process.env.PI_CODING_AGENT_SESSION_DIR = sessionRoot

  try {
    mkdirSync(workspacePath, { recursive: true })
    const workspaceSessions = path.join(sessionRoot, encodeWorkspaceDir(workspacePath))
    mkdirSync(workspaceSessions, { recursive: true })
    const sessionId = 'waiting-session'
    writeFileSync(path.join(workspaceSessions, `${sessionId}.jsonl`), JSON.stringify({
      type: 'session',
      version: 3,
      id: sessionId,
      cwd: workspacePath,
      timestamp: new Date(1_700_000_000_000).toISOString()
    }) + '\n')

    const accessToken = 'a'.repeat(32)
    const device = {
      id: 'phone-1',
      name: 'Phone',
      pairedAt: 1,
      tokenHash: createHash('sha256').update(accessToken).digest('hex')
    }
    writeFileSync(path.join(userData, 'remote-access.json'), JSON.stringify({ enabled: true, devices: [device] }))
    const sessionState = { running: false, waitingForInput: false }
    const supervisor = Object.assign(new EventEmitter(), {
      sessionInfo: () => ({ cwd: workspacePath, externalContext: false, ...sessionState })
    })
    const service = new RemoteAccessService({
      userData,
      uiDirectory: userData,
      settings: { get: () => ({ workspaces: [{ id: 'workspace-1', path: workspacePath }] }) } as never,
      supervisor: supervisor as never,
      customInstructions: () => undefined
    })
    const internals = service as unknown as {
      server: object | null
      handleRequest: (request: unknown, response: unknown) => Promise<void>
    }
    internals.server = {}

    const snapshot = async () => {
      let body = ''
      const response = {
        headersSent: false,
        setHeader: () => {},
        writeHead: () => { response.headersSent = true },
        end: (value?: string) => { body = value ?? '' }
      }
      await internals.handleRequest({
        method: 'GET',
        url: `/api/session?workspaceId=workspace-1&sessionId=${sessionId}`,
        headers: { host: '127.0.0.1', authorization: `Bearer ${accessToken}` },
        socket: { remoteAddress: '127.0.0.1' }
      }, response)
      return JSON.parse(body) as { waitingForDesktop: boolean; pendingDialog: unknown }
    }

    try {
      assert.equal((await snapshot()).waitingForDesktop, false)
      // A supervisor-reported waiting state is only the prompt to forward the
      // dialog; the phone's snapshot answers from the forwarded dialog map.
      const internals = service as unknown as {
        pendingDialogs: Map<string, unknown[]>
        onRuntimeEvent: (payload: { ownerId: string; event: Record<string, unknown> }) => void
        streams: Set<{ fileKey: string; response: { write: (data: string) => boolean; end: () => void }; heartbeat: ReturnType<typeof setInterval>; deviceId: string; workspaceId: string; sessionId: string }>
        sessionRefs: Map<string, { workspaceId: string; sessionId: string; cwd: string; file: string }>
      }
      const file = path.join(workspaceSessions, `${sessionId}.jsonl`)
      const fileKey = process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file)
      internals.sessionRefs.set(fileKey, { workspaceId: 'workspace-1', sessionId, cwd: workspacePath, file })
      const heartbeat = setInterval(() => {}, 60_000)
      const writes: string[] = []
      internals.streams.add({
        deviceId: device.id,
        workspaceId: 'workspace-1',
        sessionId,
        fileKey,
        response: { write: (data) => { writes.push(data); return true }, end: () => {} },
        heartbeat
      })
      try {
        internals.onRuntimeEvent({ ownerId: file, event: { type: 'extension_ui_request', id: 'dlg-1', method: 'select', title: 'Pick one', options: ['a', 'b'], approval: { danger: 'secret' }, sessionKey: file, ownerId: file } })
        const forwarded = JSON.parse(writes[0]!.split('data: ')[1])
        assert.equal(forwarded.type, 'remote_dialog_request')
        assert.equal(forwarded.id, 'dlg-1')
        assert.equal(forwarded.options[1], 'b')
        assert.equal(forwarded.approval, undefined, 'the approval payload never leaves the main process')
        assert.equal(forwarded.sessionKey, undefined)
        const afterDialog = await snapshot()
        assert.equal(afterDialog.waitingForDesktop, true)
        assert.equal((afterDialog.pendingDialog as { id: string }).id, 'dlg-1')
        internals.onRuntimeEvent({ ownerId: file, event: { type: 'agent_settled', aborted: false } as unknown as Record<string, unknown> })
        assert.equal(internals.pendingDialogs.size, 0, 'a settled run clears its forwarded dialog')
        assert.equal((await snapshot()).waitingForDesktop, false)
      } finally {
        clearInterval(heartbeat)
      }
    } finally {
      internals.server = null
      await service.dispose()
    }
  } finally {
    if (priorSessionRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = priorSessionRoot
    rmSync(userData, { recursive: true, force: true })
  }
})

test('remote access serializes concurrent enable and disable transitions', async () => {
  const userData = mkdtempSync(path.join(tmpdir(), 'pi-remote-lifecycle-'))
  const service = new RemoteAccessService({
    userData,
    uiDirectory: userData,
    settings: { get: () => ({ workspaces: [] }) } as never,
    supervisor: new EventEmitter() as never,
    customInstructions: () => undefined
  })
  const internals = service as unknown as {
    startServer: () => Promise<void>
    stopServer: () => Promise<void>
    enabled: boolean
    server: object | null
    port: number | undefined
  }
  let releaseStart!: () => void
  const startGate = new Promise<void>((resolve) => { releaseStart = resolve })
  let starts = 0
  let stops = 0
  internals.startServer = async () => {
    starts += 1
    await startGate
    internals.server = {}
    internals.port = 1234
    internals.enabled = true
  }
  internals.stopServer = async () => {
    stops += 1
    internals.server = null
    internals.port = undefined
  }

  try {
    const firstEnable = service.setEnabled(true)
    const secondEnable = service.setEnabled(true)
    const disable = service.setEnabled(false)
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.equal(starts, 1, 'a second enable waits for the first startup')
    assert.equal(stops, 0, 'disable waits for the pending startup before stopping it')

    releaseStart()
    const [first, second, final] = await Promise.all([firstEnable, secondEnable, disable])
    assert.equal(first.enabled, true, JSON.stringify(first))
    assert.equal(second.enabled, true, JSON.stringify(second))
    assert.equal(final.enabled, false)
    assert.equal(starts, 1)
    assert.equal(stops, 1)
    assert.equal(internals.server, null)
  } finally {
    releaseStart()
    await service.dispose().catch(() => {})
    rmSync(userData, { recursive: true, force: true })
  }
})

test('startup does not re-enable remote access disabled by another process', async () => {
  const userData = mkdtempSync(path.join(tmpdir(), 'pi-remote-startup-disable-'))
  const stateFile = path.join(userData, 'remote-access.json')
  writeFileSync(stateFile, JSON.stringify({ enabled: true, devices: [] }))
  const makeService = () => new RemoteAccessService({
    userData,
    uiDirectory: userData,
    settings: { get: () => ({ workspaces: [] }) } as never,
    supervisor: new EventEmitter() as never,
    customInstructions: () => undefined
  })
  const starting = makeService()
  const other = makeService()
  const internals = starting as unknown as {
    enabled: boolean
    server: object | null
    port: number | undefined
    startServer: () => Promise<void>
    stopServer: () => Promise<void>
  }
  let notifyStart!: () => void
  const startStarted = new Promise<void>((resolve) => { notifyStart = resolve })
  let releaseStart!: () => void
  const allowStart = new Promise<void>((resolve) => { releaseStart = resolve })
  let stops = 0
  internals.startServer = async () => {
    notifyStart()
    await allowStart
    internals.enabled = true
    internals.server = {}
    internals.port = 1234
  }
  internals.stopServer = async () => {
    stops += 1
    internals.server = null
    internals.port = undefined
  }

  try {
    const initializing = starting.initialize()
    await startStarted
    const disabled = await other.setEnabled(false)
    assert.equal(disabled.enabled, false)
    assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).enabled, false)

    releaseStart()
    const status = await initializing
    assert.equal(status.enabled, false)
    assert.equal(stops, 1)
    assert.equal(internals.server, null)
    assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).enabled, false)
  } finally {
    releaseStart()
    await Promise.all([starting.dispose().catch(() => {}), other.dispose().catch(() => {})])
    rmSync(userData, { recursive: true, force: true })
  }
})

test('startup persistence failure closes the listener it already started', async () => {
  const userData = mkdtempSync(path.join(tmpdir(), 'pi-remote-startup-'))
  writeFileSync(path.join(userData, 'remote-access.json'), JSON.stringify({ enabled: true, devices: [] }))
  const service = new RemoteAccessService({
    userData,
    uiDirectory: userData,
    settings: { get: () => ({ workspaces: [] }) } as never,
    supervisor: new EventEmitter() as never,
    customInstructions: () => undefined
  })
  const internals = service as unknown as {
    enabled: boolean
    server: object | null
    port: number | undefined
    startServer: () => Promise<void>
    stopServer: () => Promise<void>
    writeState: () => void
  }
  let stops = 0
  internals.startServer = async () => {
    internals.enabled = true
    internals.server = {}
    internals.port = 1234
  }
  internals.stopServer = async () => {
    stops += 1
    internals.server = null
    internals.port = undefined
  }
  internals.writeState = () => { throw new Error('disk full') }

  try {
    const status = await service.initialize()
    assert.equal(status.enabled, false)
    assert.match(status.error ?? '', /settings could not be saved/)
    assert.equal(stops, 1)
    assert.equal(internals.server, null)
    assert.equal(internals.enabled, false)
    assert.deepEqual(JSON.parse(readFileSync(path.join(userData, 'remote-access.json'), 'utf8')), {
      enabled: false,
      devices: []
    })
  } finally {
    await service.dispose().catch(() => {})
    rmSync(userData, { recursive: true, force: true })
  }
})

test('remote shutdown force-closes connections before waiting for the server to drain', async () => {
  const userData = mkdtempSync(path.join(tmpdir(), 'pi-remote-close-'))
  const service = new RemoteAccessService({
    userData,
    uiDirectory: userData,
    settings: { get: () => ({ workspaces: [] }) } as never,
    supervisor: new EventEmitter() as never,
    customInstructions: () => undefined
  })
  const internals = service as unknown as {
    stopServer: () => Promise<void>
    server: object | null
    port: number | undefined
  }
  let closeListener!: (error?: Error) => void
  let stoppedAccepting = false
  let closedConnections = false
  internals.server = {
    close: (callback: (error?: Error) => void) => {
      stoppedAccepting = true
      closeListener = callback
    },
    closeAllConnections: () => {
      closedConnections = true
      closeListener()
    }
  }
  internals.port = 1234

  try {
    await internals.stopServer()
    assert.equal(stoppedAccepting, true)
    assert.equal(closedConnections, true)
    assert.equal(internals.server, null)
  } finally {
    await service.dispose().catch(() => {})
    rmSync(userData, { recursive: true, force: true })
  }
})

test('remote disable stays disabled across restart when saving settings fails', async () => {
  const userData = mkdtempSync(path.join(tmpdir(), 'pi-remote-disable-'))
  writeFileSync(path.join(userData, 'remote-access.json'), JSON.stringify({
    enabled: true,
    devices: [{ id: 'phone-1', name: 'Phone', pairedAt: 1, tokenHash: 'a'.repeat(64) }]
  }))
  const service = new RemoteAccessService({
    userData,
    uiDirectory: userData,
    settings: { get: () => ({ workspaces: [] }) } as never,
    supervisor: new EventEmitter() as never,
    customInstructions: () => undefined
  })
  const internals = service as unknown as {
    writeState: () => void
    stopServer: () => Promise<void>
    enabled: boolean
    server: object | null
    port: number | undefined
    devices: { id: string; name: string; pairedAt: number; tokenHash: string }[]
  }
  let stops = 0
  internals.enabled = true
  internals.server = {}
  internals.port = 1234
  internals.devices = [{ id: 'phone-1', name: 'Phone', pairedAt: 1, tokenHash: 'a'.repeat(64) }]
  internals.stopServer = async () => {
    stops += 1
    internals.server = null
    internals.port = undefined
  }
  internals.writeState = () => { throw new Error('disk full') }

  try {
    const status = await service.setEnabled(false)
    assert.equal(status.enabled, false)
    assert.match(status.error ?? '', /settings could not be saved/)
    assert.equal(stops, 1)
    assert.equal(internals.server, null)
    assert.equal(internals.enabled, false)
    assert.deepEqual(JSON.parse(readFileSync(path.join(userData, 'remote-access.json'), 'utf8')), {
      enabled: false,
      devices: []
    })

    const restarted = new RemoteAccessService({
      userData,
      uiDirectory: userData,
      settings: { get: () => ({ workspaces: [] }) } as never,
      supervisor: new EventEmitter() as never,
      customInstructions: () => undefined
    })
    assert.equal((await restarted.initialize()).enabled, false)
    await restarted.dispose()
  } finally {
    await service.dispose().catch(() => {})
    rmSync(userData, { recursive: true, force: true })
  }
})

test('failed device revocation still closes its live event streams', async () => {
  const userData = mkdtempSync(path.join(tmpdir(), 'pi-remote-revoke-'))
  const stateFile = path.join(userData, 'remote-access.json')
  writeFileSync(stateFile, JSON.stringify({
    enabled: true,
    devices: [{ id: 'phone-1', name: 'Phone', pairedAt: 1, tokenHash: 'a'.repeat(64) }]
  }))
  const service = new RemoteAccessService({
    userData,
    uiDirectory: userData,
    settings: { get: () => ({ workspaces: [] }) } as never,
    supervisor: new EventEmitter() as never,
    customInstructions: () => undefined
  })
  const internals = service as unknown as {
    devices: { id: string; name: string; pairedAt: number; tokenHash: string }[]
    enabled: boolean
    server: object | null
    port: number | undefined
    streams: Set<{
      deviceId: string
      heartbeat: ReturnType<typeof setInterval>
      response: { end: () => void }
    }>
    writeState: () => void
  }
  internals.devices = [{ id: 'phone-1', name: 'Phone', pairedAt: Date.now(), tokenHash: 'a'.repeat(64) }]
  internals.enabled = true
  internals.server = {
    close: (callback: () => void) => callback(),
    closeAllConnections: () => {}
  }
  internals.port = 1234
  let ended = 0
  const heartbeat = setInterval(() => {}, 60_000)
  internals.streams.add({
    deviceId: 'phone-1',
    heartbeat,
    response: { end: () => { ended += 1 } }
  })
  internals.writeState = () => { throw new Error('disk full') }

  try {
    const status = await service.revokeDevice('phone-1')
    assert.equal(status.enabled, false)
    assert.match(status.error ?? '', /settings could not be saved/)
    assert.equal(ended, 1)
    assert.equal(internals.streams.size, 0)
    assert.equal(internals.devices.length, 0)
    assert.equal(internals.server, null)
    assert.deepEqual(JSON.parse(readFileSync(stateFile, 'utf8')), { enabled: false, devices: [] })

    const restarted = new RemoteAccessService({
      userData,
      uiDirectory: userData,
      settings: { get: () => ({ workspaces: [] }) } as never,
      supervisor: new EventEmitter() as never,
      customInstructions: () => undefined
    })
    const restartedStatus = await restarted.initialize()
    assert.equal(restartedStatus.enabled, false)
    assert.deepEqual(restartedStatus.devices, [])
    await restarted.dispose()
  } finally {
    await service.dispose().catch(() => {})
    rmSync(userData, { recursive: true, force: true })
  }
})

test('the remote request byte limit can carry the maximum prompt including JSON escaping', () => {
  const message = '\u0000'.repeat(MAX_REMOTE_MESSAGE_CHARS)
  const body = JSON.stringify({ workspaceId: 'workspace', sessionId: 'session', message })
  assert.equal(message.length, MAX_REMOTE_MESSAGE_CHARS)
  assert.ok(Buffer.byteLength(body) <= MAX_REMOTE_MESSAGE_BODY_BYTES)
})

test('remote event streams have a fixed upper bound', () => {
  assert.equal(hasRemoteEventStreamCapacity(MAX_REMOTE_EVENT_STREAMS - 1), true)
  assert.equal(hasRemoteEventStreamCapacity(MAX_REMOTE_EVENT_STREAMS), false)
})

test('remote HTTP listener bounds open connections and slow request intake', () => {
  const server = createServer()
  configureRemoteHttpServer(server)
  assert.equal(server.maxConnections, 64)
  assert.equal(server.headersTimeout, 15_000)
  assert.equal(server.requestTimeout, 120_000)
})

test('pairing attempts expire and remain bounded across changing source addresses', () => {
  const attempts = new Map<string, { count: number; resetsAt: number }>()
  for (let index = 0; index < 8; index += 1) {
    assert.equal(recordPairAttempt(attempts, '192.168.1.5', index), true)
  }
  assert.equal(recordPairAttempt(attempts, '192.168.1.5', 9), false)

  for (let index = 0; index < MAX_PAIR_ATTEMPT_SOURCES * 2; index += 1) {
    assert.equal(recordPairAttempt(attempts, `source-${index}`, 10), true)
  }
  assert.equal(attempts.size, MAX_PAIR_ATTEMPT_SOURCES)

  assert.equal(recordPairAttempt(attempts, '192.168.1.5', 61_000), true)
  assert.equal(attempts.size, 1, 'expired source buckets are discarded when the next request arrives')
})

test('a pairing code can authorize only one concurrent device', async (t) => {
  const userData = mkdtempSync(path.join(tmpdir(), 'pi-remote-pair-race-'))
  const stateFile = path.join(userData, 'remote-access.json')
  writeFileSync(stateFile, JSON.stringify({ enabled: true, devices: [] }))
  const service = new RemoteAccessService({
    userData,
    uiDirectory: userData,
    settings: { get: () => ({ workspaces: [] }) } as never,
    supervisor: new EventEmitter() as never,
    customInstructions: () => undefined
  })
  const internals = service as unknown as {
    enabled: boolean
    server: object | null
    pairing: { secret: string; expiresAt: number } | undefined
    persistState: (update: (current: { enabled: boolean; devices: { id: string }[] }) => {
      enabled: boolean
      devices: { id: string }[]
    }) => Promise<boolean>
    pairDevice: (request: unknown, response: unknown) => Promise<void>
  }
  internals.enabled = true
  internals.server = {}
  internals.pairing = { secret: 'one-time-code', expiresAt: Date.now() + 60_000 }
  const persistState = internals.persistState.bind(service)
  let beginPersist!: () => void
  let finishPersist!: () => void
  const persistStarted = new Promise<void>((resolve) => { beginPersist = resolve })
  const persistGate = new Promise<void>((resolve) => { finishPersist = resolve })
  let persistCalls = 0
  internals.persistState = async (update) => {
    persistCalls += 1
    if (persistCalls === 1) {
      beginPersist()
      await persistGate
    }
    return persistState(update)
  }
  t.after(async () => {
    internals.server = null
    await service.dispose().catch(() => {})
    rmSync(userData, { recursive: true, force: true })
  })

  const request = (deviceName: string) => Object.assign(
    Readable.from([JSON.stringify({ secret: 'one-time-code', deviceName })]),
    { headers: {}, socket: { remoteAddress: '192.168.1.10' } }
  )
  const response = () => ({
    statusCode: undefined as number | undefined,
    body: undefined as string | undefined,
    writeHead(status: number) { this.statusCode = status; return this },
    end(body?: string) { this.body = body }
  })
  const firstResponse = response()
  const firstPairing = internals.pairDevice(request('First phone'), firstResponse)
  await persistStarted

  const secondResponse = response()
  try {
    await assert.rejects(
      internals.pairDevice(request('Second phone'), secondResponse),
      /expired or was already used/
    )
  } finally {
    finishPersist()
  }
  await firstPairing

  assert.equal(firstResponse.statusCode, 200)
  assert.equal(secondResponse.body, undefined)
  assert.equal(persistCalls, 1)
  assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).devices.length, 1)
})

test('safeRemoteValue omits deep payloads instead of bypassing mobile redaction and limits', () => {
  let value: unknown = {
    cwd: 'C:/private/project',
    sessionFile: 'C:/private/sessions/chat.jsonl',
    type: 'image',
    data: 'A'.repeat(1_000_000)
  }
  for (let depth = 0; depth < 14; depth += 1) value = { nested: value }

  const serialized = JSON.stringify(safeRemoteValue(value))
  assert.equal(serialized.includes('C:/private'), false)
  assert.equal(serialized.includes('A'.repeat(100)), false)
  assert.ok(serialized.length < 250)
})

test('safeRemoteValue bounds wide nested payloads across the whole value', () => {
  const longText = 'x'.repeat(16_000)
  const nestedText = Array.from({ length: 100 }, () =>
    Array.from({ length: 100 }, () => longText)
  )
  const textResult = JSON.stringify(safeRemoteValue(nestedText))
  assert.ok(textResult.length < 500_000)
  assert.ok(textResult.includes('[Content omitted on mobile]'))

  const nestedNumbers = Array.from({ length: 100 }, () =>
    Array.from({ length: 100 }, (_, index) => index)
  )
  assert.ok(JSON.stringify(safeRemoteValue(nestedNumbers)).length < 20_000)
})

test('safeRemoteValue still redacts and replaces shallow sensitive values', () => {
  assert.deepEqual(
    safeRemoteValue({
      cwd: 'C:/private/project',
      sessionFile: 'C:/private/sessions/chat.jsonl',
      content: [{ type: 'image', data: 'image bytes' }],
      // The phone renders `args` and `result`; a tool result's details are
      // undo evidence and child transcripts, so they never reach it at all.
      details: { image: { data: 'A'.repeat(20_000), mimeType: 'image/png' } },
      toolCall: {
        arguments: {
          path: 'C:/private/project/src/app.ts',
          filePath: 'C:/private/project/src/app.ts',
          absolutePath: 'C:/private/project/src/app.ts'
        }
      }
    }),
    {
      content: [{ type: 'text', text: '[Image omitted on mobile]' }],
      toolCall: { arguments: {} }
    }
  )
})

test('safeRemoteValue strips hidden reasoning from snapshots and live deltas', () => {
  const snapshot = safeRemoteValue({
    role: 'assistant',
    content: [
      { type: 'thinking', thinking: 'private reasoning', thinkingSignature: 'private signature' },
      { type: 'text', text: 'visible answer' }
    ]
  }) as { content: Array<Record<string, unknown>> }
  const delta = safeRemoteValue({
    type: 'message_update',
    assistantMessageEvent: {
      type: 'thinking_delta',
      contentIndex: 0,
      delta: 'private streamed reasoning'
    }
  }) as { assistantMessageEvent: Record<string, unknown> }
  const end = safeRemoteValue({
    type: 'thinking_end',
    content: 'private completed reasoning'
  }) as Record<string, unknown>

  const serialized = JSON.stringify({ snapshot, delta, end })
  assert.equal(serialized.includes('private reasoning'), false)
  assert.equal(serialized.includes('private signature'), false)
  assert.equal(serialized.includes('private streamed reasoning'), false)
  assert.equal(serialized.includes('private completed reasoning'), false)
  assert.equal(snapshot.content[0]?.type, 'thinking')
  assert.equal(snapshot.content[1]?.text, 'visible answer')
  assert.equal(delta.assistantMessageEvent.contentIndex, 0)
})

test('remote SSE streams coalesce token deltas and flush before structural events', async () => {
  const userData = mkdtempSync(path.join(tmpdir(), 'pi-remote-sse-coalesce-'))
  const stateFile = path.join(userData, 'remote-access.json')
  const device = { id: 'phone-1', name: 'Phone', pairedAt: 1, tokenHash: 'a'.repeat(64) }
  writeFileSync(stateFile, JSON.stringify({ enabled: true, devices: [device] }))
  const workspace = { id: 'workspace-1', path: path.join(userData, 'workspace') }
  const service = new RemoteAccessService({
    userData,
    uiDirectory: userData,
    settings: { get: () => ({ workspaces: [workspace] }) } as never,
    supervisor: new EventEmitter() as never,
    customInstructions: () => undefined
  })
  const stream = attachOpenTestStream(service, device, workspace)
  const internals = service as unknown as {
    enabled: boolean
    onRuntimeEvent: (payload: { ownerId: string; event: unknown }) => void
  }
  internals.enabled = true
  const file = path.join(workspace.path, 'session.jsonl')

  try {
    const token1 = { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Hello ' } }
    const token2 = { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'world' } }
    internals.onRuntimeEvent({ ownerId: file, event: token1 })
    internals.onRuntimeEvent({ ownerId: file, event: token2 })
    assert.equal(stream.writes.length, 0, 'token deltas batch until flush window or structural event')
    assert.equal(token1.assistantMessageEvent.delta, 'Hello ', 'input token object is never mutated')

    internals.onRuntimeEvent({ ownerId: file, event: { type: 'agent_settled', aborted: false } })
    assert.equal(stream.writes.length, 2, 'coalesced token batch flushes ahead of structural settle')
    assert.ok(stream.writes[0].includes('Hello world'))
    assert.ok(stream.writes[1].includes('agent_settled'))
  } finally {
    await stream.dispose()
    rmSync(userData, { recursive: true, force: true })
  }
})

test('a select keeps the extension\'s own option strings, and a dialog the phone cannot show stays on the desktop', async t => {
  const userData = mkdtempSync(path.join(tmpdir(), 'pi-remote-dialog-options-'))
  const lookup = t.mock.fn(() => undefined)
  const workspacePath = path.join(userData, 'workspace')
  mkdirSync(workspacePath, { recursive: true })
  const device = { id: 'phone-1', name: 'Phone', pairedAt: 1, tokenHash: 'a'.repeat(64) }
  writeFileSync(path.join(userData, 'remote-access.json'), JSON.stringify({ enabled: true, devices: [device] }))
  const service = new RemoteAccessService({
    userData,
    uiDirectory: userData,
    settings: { get: () => ({ workspaces: [{ id: 'workspace-1', path: workspacePath }] }) } as never,
    supervisor: Object.assign(new EventEmitter(), { sessionInfo: lookup }) as never,
    customInstructions: () => undefined
  })
  const internals = service as unknown as {
    server: object | null
    pendingDialogs: Map<string, { id: string; options?: string[]; timeout?: number }[]>
    onRuntimeEvent: (payload: { ownerId: string; event: Record<string, unknown> }) => void
  }
  internals.server = {}
  t.after(async () => {
    internals.server = null
    await service.dispose()
    rmSync(userData, { recursive: true, force: true })
  })
  const file = path.join(workspacePath, 'session.jsonl')
  const emit = (event: Record<string, unknown>) => internals.onRuntimeEvent({ ownerId: file, event })

  for (let i = 0; i < 1000; i++) emit({ type: 'tool_execution_update' })
  assert.equal(lookup.mock.callCount(), 0)
  // A select is answered by echoing the string the reader tapped, so trimming
  // the option produced an answer Pi never offered.
  const long = 'o'.repeat(250)
  emit({ type: 'extension_ui_request', id: 'dlg-long', method: 'select', title: 'Pick one', options: ['short', long] })
  const forwarded = internals.pendingDialogs.get(pathKeyOf(file))?.[0]
  assert.ok(forwarded, 'the dialog was not forwarded')
  assert.equal(forwarded.options?.[1], long, 'the option text was rewritten before the phone saw it')

  // Pi answers a dialog itself when its timeout expires; the reader's card must
  // know that deadline.
  emit({ type: 'extension_ui_request', id: 'dlg-timeout', method: 'confirm', title: 'Continue?', timeout: 5_000 })
  // Parallel tool calls each await their own approval: the second question is
  // queued behind the first, not put in its place.
  const queued = internals.pendingDialogs.get(pathKeyOf(file)) ?? []
  assert.deepEqual(queued.map((dialog) => dialog.id), ['dlg-long', 'dlg-timeout'])
  assert.equal(queued.find((dialog) => dialog.id === 'dlg-timeout')?.timeout, 5_000)

  // A list the card cannot hold is not silently cut down: the desktop answers it.
  internals.pendingDialogs.clear()
  emit({ type: 'extension_ui_request', id: 'dlg-many', method: 'select', title: 'Pick one', options: Array.from({ length: 13 }, (_, index) => `option-${index}`) })
  assert.equal(internals.pendingDialogs.has(pathKeyOf(file)), false, 'an oversized dialog was cut down and forwarded')

  // A tool approval carries what it would run — the tool and its command — in
  // a sentence built here. The approval payload and the working directory stay
  // in the main process; without the sentence the card was a blind "approve?".
  emit({
    type: 'extension_ui_request',
    id: 'dlg-approval',
    method: 'confirm',
    title: 'Approve tool operation?',
    message: 'Pi is waiting for your approval before running this tool.',
    approval: { toolName: 'bash', input: { command: 'rm -rf build' }, cwd: 'C:/secret' }
  })
  const approval = internals.pendingDialogs.get(pathKeyOf(file))?.[0] as
    | { id?: string; summary?: string; approval?: unknown; cwd?: unknown }
    | undefined
  assert.equal(approval?.id, 'dlg-approval')
  assert.match(approval?.summary ?? '', /bash: rm -rf build/)
  assert.equal(approval?.approval, undefined, 'the approval payload never leaves main')
  assert.equal(approval?.cwd, undefined, 'the working directory never leaves main')

  // Plan Mode's review is the whole plan in one confirm. A phone that cannot
  // show all of it must not be able to approve the head of it.
  internals.pendingDialogs.clear()
  emit({ type: 'extension_ui_request', id: 'dlg-plan', method: 'confirm', title: 'Plan review', message: 'p'.repeat(3_000) })
  assert.equal(internals.pendingDialogs.has(pathKeyOf(file)), false, 'an over-long dialog is left to the desktop')
})

test('an answer for a dialog Pi already settled is a conflict, not a success', async t => {
  const userData = mkdtempSync(path.join(tmpdir(), 'pi-remote-dialog-settled-'))
  const sessionRoot = path.join(userData, 'sessions')
  const workspacePath = path.join(userData, 'workspace')
  const priorSessionRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  process.env.PI_CODING_AGENT_SESSION_DIR = sessionRoot
  t.after(() => {
    if (priorSessionRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = priorSessionRoot
    rmSync(userData, { recursive: true, force: true })
  })

  mkdirSync(path.join(sessionRoot, encodeWorkspaceDir(workspacePath)), { recursive: true })
  mkdirSync(workspacePath, { recursive: true })
  const sessionId = 'settled-session'
  const file = path.join(sessionRoot, encodeWorkspaceDir(workspacePath), `${sessionId}.jsonl`)
  writeFileSync(file, JSON.stringify({
    type: 'session',
    version: 3,
    id: sessionId,
    cwd: workspacePath,
    timestamp: new Date(1_700_000_000_000).toISOString()
  }) + '\n')

  const device = { id: 'phone-1', name: 'Phone', pairedAt: 1, tokenHash: 'a'.repeat(64) }
  writeFileSync(path.join(userData, 'remote-access.json'), JSON.stringify({ enabled: true, devices: [device] }))
  const supervisor = Object.assign(new EventEmitter(), {
    sessionInfo: () => ({ cwd: workspacePath, externalContext: false, running: false, waitingForInput: false }),
    respondUi: () => false
  })
  const service = new RemoteAccessService({
    userData,
    uiDirectory: userData,
    settings: { get: () => ({ workspaces: [{ id: 'workspace-1', path: workspacePath }] }) } as never,
    supervisor: supervisor as never,
    customInstructions: () => undefined
  })
  const internals = service as unknown as {
    server: object | null
    pendingDialogs: Map<string, unknown[]>
    onRuntimeEvent: (payload: { ownerId: string; event: Record<string, unknown> }) => void
    answerDialog: (request: unknown, response: unknown, deviceId: string) => Promise<void>
  }
  internals.server = {}
  t.after(async () => {
    internals.server = null
    await service.dispose()
  })

  internals.onRuntimeEvent({ ownerId: file, event: { type: 'extension_ui_request', id: 'dlg-1', method: 'confirm', title: 'Run it?' } })
  assert.equal(internals.pendingDialogs.size, 1, 'the dialog was not forwarded')

  const request = Object.assign(Readable.from([JSON.stringify({
    workspaceId: 'workspace-1',
    sessionId,
    id: 'dlg-1',
    response: { confirmed: true }
  })]), { headers: {} })
  const response = { writeHead: () => response, end: () => undefined }
  await assert.rejects(
    internals.answerDialog(request, response, device.id),
    (error: unknown) => (error as { status?: number }).status === 409 && /no longer open/.test(String((error as Error).message))
  )
})

/** The service keys pending dialogs the way the running process does. */
function pathKeyOf(file: string): string {
  const resolved = path.resolve(file)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

test('offline startup keeps remote-access.json enabled=true so future online launches resume', async () => {
  const userData = mkdtempSync(path.join(tmpdir(), 'pi-remote-offline-'))
  const stateFile = path.join(userData, 'remote-access.json')
  writeFileSync(stateFile, JSON.stringify({ enabled: true, devices: [] }))
  const service = new RemoteAccessService({
    userData,
    uiDirectory: userData,
    settings: { get: () => ({ workspaces: [] }) } as never,
    supervisor: new EventEmitter() as never,
    customInstructions: () => undefined
  })
  const internals = service as unknown as {
    startServer: () => Promise<void>
    stopServer: () => Promise<void>
  }
  internals.startServer = async () => {
    throw new Error('No private IPv4 network address is available.')
  }

  try {
    const status = await service.initialize()
    assert.equal(status.enabled, false)
    assert.equal(status.error, 'No private IPv4 network address is available.')
    assert.deepEqual(JSON.parse(readFileSync(stateFile, 'utf8')), {
      enabled: true,
      devices: []
    }, 'transient offline launch failure must not overwrite enabled=true on disk')
  } finally {
    await service.dispose().catch(() => {})
    rmSync(userData, { recursive: true, force: true })
  }
})

/* ------------------------------------------------------------------ *
 * The phone shell and the endpoints the mobile app added
 *
 * These drive `handleRequest` against fake request/response objects, the
 * way the rest of this suite does: no TCP port is opened, so a test can
 * assert on the status, the headers and the body of one request.
 * ------------------------------------------------------------------ */

interface RemoteTestResponse {
  status: number
  headers: Record<string, string>
  body: string
  /** The bytes `end` was given, before they were read as text. */
  bytes: Buffer
  /** What Node's own `ServerResponse` carries: the request this answer belongs to. */
  req?: unknown
  headersSent: boolean
}

interface RemoteTestRequest {
  url: string
  method?: string
  token?: string
  body?: unknown
  origin?: string
  headers?: Record<string, string>
}

function remoteTestResponse(): RemoteTestResponse {
  const response: RemoteTestResponse = {
    status: 0,
    headers: {},
    body: '',
    bytes: Buffer.alloc(0),
    headersSent: false
  }
  return Object.assign(response, {
    setHeader: (name: string, value: string) => {
      response.headers[name.toLowerCase()] = value
    },
    writeHead: (status: number, headers?: Record<string, string>) => {
      response.status = status
      response.headersSent = true
      for (const [name, value] of Object.entries(headers ?? {})) {
        response.headers[name.toLowerCase()] = value
      }
      return response
    },
    end: (value?: string | Buffer) => {
      // Kept as bytes: a compressed answer is not text, and a test that reads
      // it as one cannot tell what was sent from what the codec made of it.
      response.bytes = value === undefined
        ? Buffer.alloc(0)
        : Buffer.isBuffer(value)
          ? value
          : Buffer.from(String(value), 'utf8')
      response.body = value === undefined ? '' : String(value)
    }
  })
}

function remoteTestRequest(init: RemoteTestRequest) {
  const headers: Record<string, string> = { host: '127.0.0.1' }
  if (init.token) headers.authorization = `Bearer ${init.token}`
  if (init.origin) headers.origin = init.origin
  if (init.body !== undefined) headers['content-type'] = 'application/json'
  for (const [name, value] of Object.entries(init.headers ?? {})) headers[name.toLowerCase()] = value
  const payload = init.body === undefined ? undefined : JSON.stringify(init.body)
  return Object.assign(Readable.from(payload === undefined ? [] : [payload]), {
    method: init.method ?? 'GET',
    url: init.url,
    headers,
    socket: { remoteAddress: '127.0.0.1' }
  })
}

function writeRemoteSessionFile(
  sessionRoot: string,
  workspacePath: string,
  sessionId: string,
  timestamp = 1_700_000_000_000
): string {
  const dir = path.join(sessionRoot, encodeWorkspaceDir(workspacePath))
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `${sessionId}.jsonl`)
  writeFileSync(file, JSON.stringify({
    type: 'session',
    version: 3,
    id: sessionId,
    cwd: workspacePath,
    timestamp: new Date(timestamp).toISOString()
  }) + '\n')
  return file
}

interface RemoteHarnessOptions {
  workspaces?: { id: string; path: string }[]
  version?: string
  machineName?: () => string
  listModels?: () =>
    | Promise<readonly (RemoteModelCandidate | Record<string, unknown>)[]>
    | readonly (RemoteModelCandidate | Record<string, unknown>)[]
  defaultModel?: string
  defaultProvider?: string
  defaultThinkingLevel?: string
  supervisor?: EventEmitter & Record<string, unknown>
  devices?: { id: string; name: string; pairedAt: number; token: string }[]
  /** Network settings persisted before the service reads its state. */
  network?: { port?: number; publicUrl?: string; tunnel?: boolean }
}

/**
 * A service wired to fakes, with a UI directory and a session root of its own.
 * The settings object is returned so a test can register a workspace once the
 * folders it needs exist — the service reads it on every request.
 */
function remoteHarness(
  t: { after: (fn: () => Promise<void> | void) => void },
  options: RemoteHarnessOptions = {}
) {
  const userData = mkdtempSync(path.join(tmpdir(), 'pi-remote-api-'))
  const uiDirectory = path.join(userData, 'ui')
  const sessionRoot = path.join(userData, 'sessions')
  mkdirSync(uiDirectory, { recursive: true })
  mkdirSync(sessionRoot, { recursive: true })
  const priorSessionRoot = process.env.PI_CODING_AGENT_SESSION_DIR
  process.env.PI_CODING_AGENT_SESSION_DIR = sessionRoot

  const devices = options.devices ?? [{ id: 'phone-1', name: 'Phone', pairedAt: 1, token: 'a'.repeat(32) }]
  const stored = devices.map((device) => ({
    id: device.id,
    name: device.name,
    pairedAt: device.pairedAt,
    tokenHash: createHash('sha256').update(device.token).digest('hex')
  }))
  writeFileSync(
    path.join(userData, 'remote-access.json'),
    JSON.stringify({ enabled: true, devices: stored, ...(options.network ?? {}) })
  )

  const settings: {
    workspaces: { id: string; path: string }[]
    model?: string
    provider?: string
    thinkingLevel?: string
  } = {
    workspaces: options.workspaces ?? [],
    ...(options.defaultModel !== undefined ? { model: options.defaultModel } : {}),
    ...(options.defaultProvider !== undefined ? { provider: options.defaultProvider } : {}),
    ...(options.defaultThinkingLevel !== undefined ? { thinkingLevel: options.defaultThinkingLevel } : {})
  }
  const supervisor = options.supervisor ?? Object.assign(new EventEmitter(), { sessionInfo: () => undefined })
  const service = new RemoteAccessService({
    userData,
    uiDirectory,
    version: options.version,
    machineName: options.machineName,
    listModels: options.listModels,
    settings: { get: () => settings } as never,
    supervisor: supervisor as never,
    customInstructions: () => undefined
  })
  const internals = service as unknown as {
    server: object | null
    enabled: boolean
    devices: typeof stored
    pendingDialogs: Map<string, unknown[]>
    handleRequest: (request: unknown, response: unknown) => Promise<void>
    serveUi: (pathname: string, response: unknown) => Promise<boolean>
    renameOnDisk: (
      ref: { workspaceId: string; sessionId: string; cwd: string; file: string },
      name: string
    ) => Promise<boolean>
  }
  internals.server = {}
  internals.enabled = true
  internals.devices = stored

  const request = async (init: RemoteTestRequest): Promise<RemoteTestResponse> => {
    const incoming = remoteTestRequest(init)
    const response = remoteTestResponse()
    response.req = incoming
    try {
      await internals.handleRequest(incoming, response)
    } catch (error) {
      const status = (error as { status?: number }).status
      const extra = (error as { extra?: Record<string, unknown> }).extra
      response.status = typeof status === 'number' ? status : 500
      if (!response.body) {
        response.body = extra
          ? JSON.stringify({ error: (error as Error).message, ...extra })
          : (error as Error).message
      }
    }
    return response
  }

  t.after(async () => {
    internals.server = null
    await service.dispose()
    if (priorSessionRoot === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR
    else process.env.PI_CODING_AGENT_SESSION_DIR = priorSessionRoot
    rmSync(userData, { recursive: true, force: true })
  })

  return {
    service,
    internals,
    settings,
    supervisor,
    token: devices[0]!.token,
    userData,
    uiDirectory,
    sessionRoot,
    request,
    serveUi: (pathname: string) => internals.serveUi(pathname, remoteTestResponse())
  }
}

test('a mutation from another origin is refused even with a valid token', async (t) => {
  const h = remoteHarness(t)
  const answer = await h.request({
    method: 'POST',
    url: '/api/stop',
    token: h.token,
    origin: 'https://evil.example',
    body: { workspaceId: 'workspace-1', sessionId: 'session-1' }
  })
  // The Host allowlist already refuses a rebinding host; this is the second
  // door: a page served from another origin cannot drive this API even when it
  // somehow holds the bearer token.
  assert.equal(answer.status, 403)
  assert.match(answer.body, /same-origin/i)
})

test('a settings write that fails during configure takes the listener and tunnel down with it', async (t) => {
  const h = remoteHarness(t)
  const internals = h.service as unknown as {
    server: { close: (callback: () => void) => void; closeAllConnections: () => void } | null
    enabled: boolean
    persistState: (update: unknown) => Promise<boolean>
    cloudflareTunnel: { stop: () => Promise<void>; status: () => { state: string } }
  }
  const closed: string[] = []
  let tunnelStops = 0
  internals.server = {
    close: (callback) => {
      closed.push('close')
      callback()
    },
    closeAllConnections: () => closed.push('destroy')
  }
  internals.enabled = true
  const realPersist = internals.persistState
  const realTunnel = internals.cloudflareTunnel
  internals.persistState = async () => false
  internals.cloudflareTunnel = {
    stop: async () => {
      tunnelStops += 1
    },
    status: () => ({ state: 'off' })
  }
  t.after(() => {
    internals.persistState = realPersist
    internals.cloudflareTunnel = realTunnel
    internals.server = null
  })

  const status = await h.service.configure({ tunnel: false })
  // The page must not say "off" while a bound listener (and a public tunnel)
  // keeps answering: every request would be a 503, and a later state sync
  // could flip the switch back on with the old device list.
  assert.equal(status.enabled, false)
  assert.equal(internals.server, null)
  assert.ok(closed.includes('close'), 'the listener was not closed')
  assert.equal(tunnelStops, 1, 'the tunnel was not stopped')
  assert.equal(status.tunnel.state, 'off')
})

test('the phone shell serves the PWA files with the MIME and cache rules the contract names', async (t) => {
  const h = remoteHarness(t)
  const files: Record<string, string> = {
    'index.html': '<!doctype html><title>Pi Desktop</title>',
    'manifest.webmanifest': '{"name":"Pi Desktop","short_name":"Pi"}',
    'sw.js': 'self.addEventListener("install", () => {})',
    'boot.css': 'html { background: #16181d }',
    'favicon.svg': '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
    'apple-touch-icon.png': 'apple-touch-icon bytes',
    'icons/icon-192.png': 'icon bytes',
    'assets/x-abc.css': 'body { color: red }'
  }
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(h.uiDirectory, name)), { recursive: true })
    writeFileSync(path.join(h.uiDirectory, name), content)
  }

  const expectations: [string, string, string, string][] = [
    ['/', 'index.html', 'text/html; charset=utf-8', 'no-store'],
    ['/index.html', 'index.html', 'text/html; charset=utf-8', 'no-store'],
    ['/manifest.webmanifest', 'manifest.webmanifest', 'application/manifest+json; charset=utf-8', 'no-store'],
    ['/sw.js', 'sw.js', 'text/javascript; charset=utf-8', 'no-store'],
    // The first-frame stylesheet is the shell's identity, not an icon: a day
    // of caching would paint the previous palette before any script ran.
    ['/boot.css', 'boot.css', 'text/css; charset=utf-8', 'no-store'],
    ['/favicon.svg', 'favicon.svg', 'image/svg+xml', 'public, max-age=86400'],
    ['/icons/icon-192.png', 'icons/icon-192.png', 'image/png', 'public, max-age=86400'],
    ['/apple-touch-icon.png', 'apple-touch-icon.png', 'image/png', 'public, max-age=86400'],
    ['/assets/x-abc.css', 'assets/x-abc.css', 'text/css; charset=utf-8', 'public, max-age=31536000, immutable']
  ]
  for (const [url, name, type, cache] of expectations) {
    const answer = await h.request({ url })
    assert.equal(answer.status, 200, `${url} was not served`)
    assert.equal(answer.headers['content-type'], type, `${url} content type`)
    assert.equal(answer.headers['cache-control'], cache, `${url} cache control`)
    assert.equal(answer.body, files[name], `${url} body`)
  }

  // The worker and the manifest are only allowed to load because these two
  // directives name them; a browser refuses both under `default-src` alone.
  const shell = await h.request({ url: '/' })
  assert.equal(
    shell.headers['content-security-policy'],
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
  )
  assert.equal(shell.headers['x-content-type-options'], 'nosniff')
})

test('the phone shell refuses every path the contract does not name', async (t) => {
  const h = remoteHarness(t)
  mkdirSync(path.join(h.uiDirectory, 'icons'), { recursive: true })
  writeFileSync(path.join(h.uiDirectory, 'index.html'), '<!doctype html>')
  writeFileSync(path.join(h.uiDirectory, 'sw.js'), 'self')
  writeFileSync(path.join(h.uiDirectory, 'icons', 'icon-192.png'), 'icon bytes')
  // A file that exists in the build output but is not part of the shell: the
  // allowlist is what keeps `uiDirectory` from being browsable.
  writeFileSync(path.join(h.uiDirectory, 'extra.txt'), 'not part of the app')

  // `new URL()` resolves `../` before `serveUi` sees a pathname, so the raw
  // shapes are pinned on the method itself; the encoded ones go through the
  // whole request and must land on 404 instead of a file read.
  for (const pathname of [
    '/../index.html',
    '/sw.js/../index.html',
    '/icons/../index.html',
    '/assets/../index.html',
    '/icons/sub/dir.png',
    '/assets/..',
    '/manifest.webmanifest.bak',
    ''
  ]) {
    assert.equal(await h.serveUi(pathname), false, `${pathname} was served`)
  }

  for (const url of [
    '/icons/sub/dir.png',
    '/assets/..%2F..%2Fpackage.json',
    '/assets/',
    '/extra.txt',
    '/package.json',
    '/unknown.txt'
  ]) {
    const answer = await h.request({ url, token: h.token })
    assert.equal(answer.status, 404, `${url} answered ${answer.status}`)
  }
})

test('GET /api/status answers the calling device and the app version, never the pairing secret', async (t) => {
  const h = remoteHarness(t, {
    version: '0.11.29',
    devices: [
      { id: 'phone-1', name: 'Phone', pairedAt: 1, token: 'a'.repeat(32) },
      { id: 'phone-2', name: 'Tablet', pairedAt: 2, token: 'b'.repeat(32) }
    ]
  })

  const anonymous = await h.request({ url: '/api/status' })
  assert.equal(anonymous.status, 401)

  const answer = await h.request({ url: '/api/status', token: 'b'.repeat(32) })
  assert.equal(answer.status, 200)
  const info = JSON.parse(answer.body) as Record<string, unknown>
  assert.equal(info.name, 'Pi Desktop')
  assert.equal(info.version, '0.11.29')
  assert.deepEqual(info.device, { id: 'phone-2', name: 'Tablet', pairedAt: 2 })
  assert.equal(info.pairedDevices, 2)
  assert.deepEqual(info.capabilities, { activity: true, rename: true })
  // The key list is the whole contract: `status()` carries the pairing URL.
  assert.deepEqual(
    Object.keys(info).sort(),
    ['capabilities', 'device', 'machineName', 'name', 'network', 'pairedDevices', 'version']
  )
  assert.equal(answer.body.includes('pairingUrl'), false)

  // A harness that omits the option still constructs, and says so plainly.
  const unnamed = remoteHarness(t)
  const fallback = await unnamed.request({ url: '/api/status', token: unnamed.token })
  assert.equal(JSON.parse(fallback.body).version, 'unknown')
})

test('GET /api/activity lists what is moving and keeps a broken project from failing the poll', async (t) => {
  const runningFiles = new Set<string>()
  const supervisor = Object.assign(new EventEmitter(), {
    sessionInfo: (file: string) => (
      runningFiles.has(pathKeyOf(file))
        ? { cwd: '', externalContext: false, running: true, waitingForInput: false }
        : undefined
    )
  })
  const h = remoteHarness(t, { supervisor })
  const busyPath = path.join(h.userData, 'busy-project')
  const waitingPath = path.join(h.userData, 'waiting-project')
  const missingPath = path.join(h.userData, 'missing-project')
  mkdirSync(busyPath, { recursive: true })
  mkdirSync(waitingPath, { recursive: true })
  h.settings.workspaces = [
    { id: 'busy', path: busyPath },
    { id: 'waiting', path: waitingPath },
    { id: 'missing', path: missingPath }
  ]

  const runningFile = writeRemoteSessionFile(h.sessionRoot, busyPath, 'busy-run')
  writeRemoteSessionFile(h.sessionRoot, busyPath, 'busy-quiet')
  const waitingFile = writeRemoteSessionFile(h.sessionRoot, waitingPath, 'waiting-run')
  runningFiles.add(pathKeyOf(runningFile))
  h.internals.pendingDialogs.set(pathKeyOf(waitingFile), [{ type: 'remote_dialog_request', id: 'dlg-1' }])

  const anonymous = await h.request({ url: '/api/activity' })
  assert.equal(anonymous.status, 401)

  const answer = await h.request({ url: '/api/activity', token: h.token })
  assert.equal(answer.status, 200)
  const activity = JSON.parse(answer.body) as {
    checkedAt: number
    runs: { workspaceId: string; sessionId: string; isRunning: boolean; waitingForDesktop: boolean; updatedAt: number }[]
    workspaces: { id: string; sessions: number; running: number; updatedAt: number | null }[]
  }
  assert.equal(typeof activity.checkedAt, 'number')
  assert.deepEqual(activity.runs.map((run) => run.sessionId).sort(), ['busy-run', 'waiting-run'])
  assert.equal(activity.runs.some((run) => run.sessionId === 'busy-quiet'), false, 'an idle conversation is not a run')

  const runningRun = activity.runs.find((run) => run.sessionId === 'busy-run')
  assert.equal(runningRun?.workspaceId, 'busy')
  assert.equal(runningRun?.isRunning, true)
  assert.equal(runningRun?.waitingForDesktop, false)
  const waitingRun = activity.runs.find((run) => run.sessionId === 'waiting-run')
  assert.equal(waitingRun?.workspaceId, 'waiting')
  assert.equal(waitingRun?.isRunning, false)
  assert.equal(waitingRun?.waitingForDesktop, true)
  for (const run of activity.runs) assert.equal(typeof run.updatedAt, 'number')

  const byId = new Map(activity.workspaces.map((workspace) => [workspace.id, workspace]))
  assert.equal(byId.get('busy')?.sessions, 2)
  assert.equal(byId.get('busy')?.running, 1)
  assert.equal(typeof byId.get('busy')?.updatedAt, 'number')
  assert.equal(byId.get('waiting')?.sessions, 1)
  assert.equal(byId.get('waiting')?.running, 0)
  // A folder that cannot be read is reported empty, not left out and not fatal.
  assert.equal(byId.get('missing')?.sessions, 0)
  assert.equal(byId.get('missing')?.running, 0)
  assert.equal(byId.get('missing')?.updatedAt, null)
})

test('an unchanged activity poll answers 304 and lists no project', async (t) => {
  const runningFiles = new Set<string>()
  const supervisor = Object.assign(new EventEmitter(), {
    runningKeys: () => [...runningFiles],
    sessionInfo: (file: string) => (
      runningFiles.has(pathKeyOf(file))
        ? { cwd: '', externalContext: false, running: true, waitingForInput: false }
        : undefined
    )
  })
  const h = remoteHarness(t, { supervisor })
  const busyPath = path.join(h.userData, 'etag-busy')
  const quietPath = path.join(h.userData, 'etag-quiet')
  mkdirSync(busyPath, { recursive: true })
  mkdirSync(quietPath, { recursive: true })
  h.settings.workspaces = [
    { id: 'etag-busy', path: busyPath },
    { id: 'etag-quiet', path: quietPath }
  ]
  const runningFile = writeRemoteSessionFile(h.sessionRoot, busyPath, 'etag-run')
  writeRemoteSessionFile(h.sessionRoot, quietPath, 'etag-idle')
  runningFiles.add(pathKeyOf(runningFile))

  const first = await h.request({ url: '/api/activity', token: h.token })
  assert.equal(first.status, 200)
  const etag = first.headers.etag
  assert.equal(typeof etag, 'string')
  assert.ok(etag.length > 2, 'the answer carries a tag')

  // The poll the phone makes eight seconds later, holding that answer: no body,
  // and — this is the point — no project listed to find out.
  const before = getSessionListStats()
  const unchanged = await h.request({
    url: '/api/activity',
    token: h.token,
    headers: { 'if-none-match': etag }
  })
  const after = getSessionListStats()
  assert.equal(unchanged.status, 304)
  assert.equal(unchanged.body, '')
  assert.equal(unchanged.headers.etag, etag)
  assert.equal(after.metaChecks - before.metaChecks, 0, 'an unchanged poll read conversations')

  // A conversation appears. The answer is kept for ten seconds, so a change on
  // disk that no listing has looked at is reported by the poll after that answer
  // expires; a run starting or stopping moves the signal at once, which is the
  // question the phone's home screen asks. The expiry is what is simulated here.
  writeRemoteSessionFile(h.sessionRoot, quietPath, 'etag-new')
  ;(h.service as unknown as { activityCache: unknown }).activityCache = null
  const changed = await h.request({
    url: '/api/activity',
    token: h.token,
    headers: { 'if-none-match': etag }
  })
  assert.equal(changed.status, 200)
  assert.notEqual(changed.headers.etag, etag)
  const body = JSON.parse(changed.body) as { workspaces: { id: string; sessions: number }[] }
  assert.equal(body.workspaces.find((workspace) => workspace.id === 'etag-quiet')?.sessions, 2)
})

test('GET /api/home answers the projects, their conversations and the runs in one body', async (t) => {
  const runningFiles = new Set<string>()
  const supervisor = Object.assign(new EventEmitter(), {
    runningKeys: () => [...runningFiles],
    sessionInfo: (file: string) => (
      runningFiles.has(pathKeyOf(file))
        ? { cwd: '', externalContext: false, running: true, waitingForInput: false }
        : undefined
    )
  })
  const h = remoteHarness(t, { supervisor })
  const busyPath = path.join(h.userData, 'home-busy')
  const quietPath = path.join(h.userData, 'home-quiet')
  const brokenPath = path.join(h.userData, 'home-missing')
  mkdirSync(busyPath, { recursive: true })
  mkdirSync(quietPath, { recursive: true })
  h.settings.workspaces = [
    { id: 'home-busy', path: busyPath, name: 'Busy' },
    { id: 'home-quiet', path: quietPath, name: 'Quiet' },
    { id: 'home-missing', path: brokenPath, name: 'Gone' }
  ]
  const runningFile = writeRemoteSessionFile(h.sessionRoot, busyPath, 'home-run')
  writeRemoteSessionFile(h.sessionRoot, busyPath, 'home-idle')
  writeRemoteSessionFile(h.sessionRoot, quietPath, 'home-quiet-one')
  runningFiles.add(pathKeyOf(runningFile))

  const answer = await h.request({ url: '/api/home', token: h.token })
  assert.equal(answer.status, 200)
  const home = JSON.parse(answer.body) as {
    workspaces: { id: string; name?: string }[]
    sessions: Record<string, { id: string; isRunning: boolean; preview: string }[]>
    activity: {
      runs: { sessionId: string; isRunning: boolean }[]
      workspaces: { id: string; sessions: number; running: number }[]
    }
  }
  assert.deepEqual(home.workspaces.map((workspace) => workspace.id), ['home-busy', 'home-quiet', 'home-missing'])
  assert.deepEqual(home.sessions['home-busy']?.map((session) => session.id).sort(), ['home-idle', 'home-run'])
  assert.deepEqual(home.sessions['home-quiet']?.map((session) => session.id), ['home-quiet-one'])
  // A project whose folder cannot be read answers empty instead of failing the
  // home screen — the same rule the activity poll keeps.
  assert.deepEqual(home.sessions['home-missing'], [])
  assert.deepEqual(home.activity.runs.map((run) => run.sessionId), ['home-run'])
  const counts = new Map(home.activity.workspaces.map((workspace) => [workspace.id, workspace]))
  assert.equal(counts.get('home-busy')?.sessions, 2)
  assert.equal(counts.get('home-busy')?.running, 1)
  assert.equal(counts.get('home-missing')?.sessions, 0)

  // The same conversations the per-project route answers, projected the same way.
  const perProject = await h.request({ url: '/api/workspaces/home-busy/sessions', token: h.token })
  assert.equal(perProject.status, 200)
  const listed = (JSON.parse(perProject.body) as { sessions: { id: string }[] }).sessions.map((session) => session.id).sort()
  assert.deepEqual(home.sessions['home-busy']?.map((session) => session.id).sort(), listed)
})

/**
 * The home screen's wait is one listing, not one per project.
 *
 * `/api/home` and `/api/activity` answer every registered project at once, and
 * they used to list one project at a time — each call repeating the sessions
 * root's own stat/realpath/readdir and the folder resolution — so a 24-project
 * home screen paid that fixed cost 24 times. They ask one listing for every
 * project now; the rows are the same and each project's folder is still
 * enumerated.
 */
test('the home and activity answers list every project once', async (t) => {
  const h = remoteHarness(t)
  const paths: string[] = []
  for (let index = 0; index < 3; index += 1) {
    const dir = path.join(h.userData, `home-order-${index}`)
    mkdirSync(dir, { recursive: true })
    writeRemoteSessionFile(h.sessionRoot, dir, `home-order-${index}-a`)
    writeRemoteSessionFile(h.sessionRoot, dir, `home-order-${index}-b`)
    paths.push(dir)
  }
  h.settings.workspaces = paths.map((dir, index) => ({ id: `home-order-${index}`, path: dir }))
  // The kept listing a launch and every settled turn build.
  assert.equal((await listSessions()).length, 6)

  const beforeHome = getSessionListStats().scans
  const home = await h.request({ url: '/api/home', token: h.token })
  assert.equal(home.status, 200)
  assert.equal(getSessionListStats().scans - beforeHome, 1, 'the home screen listed a project at a time')

  const beforeActivity = getSessionListStats().scans
  const activity = await h.request({ url: '/api/activity', token: h.token })
  assert.equal(activity.status, 200)
  assert.equal(getSessionListStats().scans - beforeActivity, 1, 'the activity poll listed a project at a time')

  // Every project's conversations are still in the answer.
  const body = JSON.parse(home.body) as { sessions: Record<string, { id: string }[]> }
  for (let index = 0; index < 3; index += 1) {
    assert.deepEqual(
      body.sessions[`home-order-${index}`]?.map((session) => session.id).sort(),
      [`home-order-${index}-a`, `home-order-${index}-b`]
    )
  }
})

/**
 * The phone's read routes answer from the kept listing.
 *
 * `/api/home`, the project page, `/api/activity` and every `resolveSession` are
 * project-scoped listings and they run after every settled turn and every
 * reconnect, so each one used to stat every conversation in the project. The
 * desktop already keeps a listing (a launch and every settled turn fill it), so
 * the routes now ask for it within the same 60 s bound; the folder enumeration
 * still runs, which is how a conversation another process added is found, and
 * the file itself is still read from disk where the route needs its content.
 */
test('phone project routes answer from the kept listing instead of walking it', async (t) => {
  const h = remoteHarness(t)
  const workspacePath = path.join(h.userData, 'reuse-workspace')
  mkdirSync(workspacePath, { recursive: true })
  h.settings.workspaces = [{ id: 'reuse-one', path: workspacePath }]
  for (const id of ['one', 'two', 'three']) writeRemoteSessionFile(h.sessionRoot, workspacePath, id)

  // What the desktop does: a global listing, which is the one the kept rows
  // are built from. (A launch and every settled turn run it.)
  assert.equal((await listSessions()).length, 3)

  const before = getSessionListStats()
  const project = await h.request({ url: '/api/workspaces/reuse-one/sessions', token: h.token })
  const home = await h.request({ url: '/api/home', token: h.token })
  const activity = await h.request({ url: '/api/activity', token: h.token })
  const session = await h.request({
    url: '/api/session?workspaceId=reuse-one&sessionId=two',
    token: h.token
  })
  const after = getSessionListStats()
  assert.equal(project.status, 200)
  assert.equal(home.status, 200)
  assert.equal(activity.status, 200)
  assert.equal(session.status, 200)
  assert.equal(after.metaChecks - before.metaChecks, 0, 'the phone routes walked the project')

  // The enumeration still runs: a conversation another process added is listed,
  // and reading it is the only read the listing pays.
  writeRemoteSessionFile(h.sessionRoot, workspacePath, 'four')
  const freshBefore = getSessionListStats()
  const refreshed = await h.request({ url: '/api/workspaces/reuse-one/sessions', token: h.token })
  assert.equal(getSessionListStats().metaChecks - freshBefore.metaChecks, 1)
  const ids = (JSON.parse(refreshed.body) as { sessions: { id: string }[] }).sessions
    .map((row) => row.id)
    .sort()
  assert.deepEqual(ids, ['four', 'one', 'three', 'two'])
})

/**
 * The phone's big answers travel compressed.
 *
 * A project listing and the home answer are JSON built from rows that share
 * every key — a 120-conversation project is 27 KB and the home screen at its
 * caps is a third of a megabyte — and they went out as plain text to a phone
 * whose link may be cellular. The answer is gzip'd when the request says it can
 * decode one, and nothing else about it moves: a request that asked for
 * identity still gets the same JSON, a refusal (`gzip;q=0`) is honoured, an
 * answer under the threshold is never wrapped in a codec that costs more than
 * it saves, and a compressed answer decodes to the bytes the plain one carried.
 */
test("the phone's large answers travel compressed, decode to the plain answer, and never touch a small one", async (t) => {
  const h = remoteHarness(t)
  const workspacePath = path.join(h.userData, 'wire-workspace')
  mkdirSync(workspacePath, { recursive: true })
  h.settings.workspaces = [{ id: 'wire-one', path: workspacePath }]
  for (let index = 0; index < 40; index += 1) {
    writeRemoteSessionFile(h.sessionRoot, workspacePath, `wire-${index}`)
  }
  const decode = (response: RemoteTestResponse): string =>
    response.headers['content-encoding'] === 'gzip'
      ? gunzipSync(response.bytes).toString('utf8')
      : response.body

  // The project listing is the answer a phone asks for after every settle.
  const plain = await h.request({ url: '/api/workspaces/wire-one/sessions', token: h.token })
  const compressed = await h.request({
    url: '/api/workspaces/wire-one/sessions',
    token: h.token,
    headers: { 'accept-encoding': 'gzip, deflate, br' }
  })
  assert.equal(plain.status, 200)
  assert.equal(plain.headers['content-encoding'], undefined)
  assert.equal(compressed.status, 200)
  assert.equal(compressed.headers['content-encoding'], 'gzip')
  assert.equal(compressed.headers.vary, 'Accept-Encoding')
  assert.equal(Number(compressed.headers['content-length']), compressed.bytes.byteLength)
  assert.equal(decode(compressed), plain.body)
  assert.ok(
    compressed.bytes.byteLength * 4 < plain.bytes.byteLength,
    `the listing went from ${plain.bytes.byteLength} to ${compressed.bytes.byteLength} bytes`
  )

  // The home answer carries the moment it was read (`activity.checkedAt`), so
  // every other field is what has to match.
  const withoutReadMoment = (body: string): string => {
    const parsed = JSON.parse(body) as { activity?: { checkedAt?: number } }
    if (parsed.activity) delete parsed.activity.checkedAt
    return JSON.stringify(parsed)
  }
  const homePlain = await h.request({ url: '/api/home', token: h.token })
  const homeGzipped = await h.request({
    url: '/api/home',
    token: h.token,
    headers: { 'accept-encoding': 'gzip' }
  })
  assert.equal(homeGzipped.headers['content-encoding'], 'gzip')
  assert.equal(withoutReadMoment(decode(homeGzipped)), withoutReadMoment(homePlain.body))

  // A client that refuses the codec is answered in identity, and one that asks
  // for a body too small to be worth the framing is not wrapped at all.
  const refused = await h.request({
    url: '/api/home',
    token: h.token,
    headers: { 'accept-encoding': 'gzip;q=0, identity' }
  })
  assert.equal(refused.headers['content-encoding'], undefined)
  const small = await h.request({
    url: '/api/workspaces',
    token: h.token,
    headers: { 'accept-encoding': 'gzip' }
  })
  assert.equal(small.status, 200)
  assert.equal(small.headers['content-encoding'], undefined)
})

/**
 * Undo evidence is not phone content.
 *
 * A turn's tool result can carry `details.desktopUndo` — the file's whole
 * before/after text — a patch body and a subagent's child transcripts. The
 * snapshot sanitizes newest-first under one 64K/2,000-node budget, so one
 * such record used to spend it before the older messages were read: a window
 * that fit the phone's hundred-message limit arrived shortened and was
 * reported `truncated`. The phone renders `args` and `result`, so those
 * fields are skipped outright and the window survives whole.
 */
test('a phone snapshot keeps its message window when a tool result carries undo evidence', async (t) => {
  const h = remoteHarness(t)
  const workspacePath = path.join(h.userData, 'budget-workspace')
  mkdirSync(workspacePath, { recursive: true })
  h.settings.workspaces = [{ id: 'budget-one', path: workspacePath }]
  const sessionId = 'budget-session'
  const file = writeRemoteSessionFile(h.sessionRoot, workspacePath, sessionId)

  const entries: string[] = []
  let parentId: string | undefined
  let timestamp = 1_700_000_000_000
  for (let index = 0; index < 99; index += 1) {
    const id = `entry-${index}`
    entries.push(JSON.stringify({
      type: 'message',
      id,
      ...(parentId ? { parentId } : {}),
      timestamp: new Date(timestamp).toISOString(),
      message: {
        role: index % 2 === 0 ? 'user' : 'assistant',
        content: [{ type: 'text', text: `message ${index}` }],
        timestamp
      }
    }))
    parentId = id
    timestamp += 1
  }
  // The newest record is the heavy one: sanitizing newest-first would spend
  // the whole budget on it before reaching any older message.
  entries.push(JSON.stringify({
    type: 'message',
    id: 'entry-undo',
    parentId,
    timestamp: new Date(timestamp).toISOString(),
    message: {
      role: 'toolResult',
      toolCallId: 'call-undo',
      toolName: 'edit',
      content: [{ type: 'text', text: 'edited src/app.ts' }],
      isError: false,
      timestamp,
      details: {
        desktopUndo: {
          path: path.join(workspacePath, 'src', 'app.ts'),
          before: 'B'.repeat(128 * 1024),
          after: 'A'.repeat(128 * 1024)
        },
        patch: 'P'.repeat(128 * 1024),
        results: [{
          messages: [
            { role: 'assistant', content: [{ type: 'text', text: 'C'.repeat(32 * 1024) }] },
            { role: 'assistant', content: [{ type: 'text', text: 'D'.repeat(32 * 1024) }] }
          ]
        }]
      }
    }
  }))
  appendFileSync(file, `${entries.join('\n')}\n`)
  // The desktop's own listing is what the phone route answers from.
  assert.equal((await listSessions()).length, 1)

  const answer = await h.request({
    url: `/api/session?workspaceId=budget-one&sessionId=${sessionId}`,
    token: h.token
  })
  assert.equal(answer.status, 200, answer.body)
  const snapshot = JSON.parse(answer.body) as {
    messages: Record<string, unknown>[]
    truncated: boolean
  }
  assert.equal(snapshot.messages.length, 100, 'the undo evidence shortened the message window')
  assert.equal(snapshot.truncated, false, 'the history fit; only the details were heavy')
  assert.equal(answer.body.includes('desktopUndo'), false)
  assert.equal(answer.body.includes('B'.repeat(64)), false)
  for (const message of snapshot.messages) {
    assert.equal('details' in message, false, 'a message kept its tool result details')
  }
})

test('POST /api/session/name renames through the verified session file', async (t) => {
  interface RenameCall {
    file: string
    name: string
    handle?: { stat: () => Promise<unknown> }
  }
  const renames: RenameCall[] = []
  const supervisor = Object.assign(new EventEmitter(), {
    sessionInfo: () => undefined,
    rename: async (file: string, name: string, handle?: RenameCall['handle']) => {
      renames.push({ file, name, handle })
      return true
    }
  })
  const h = remoteHarness(t, { supervisor })
  const workspacePath = path.join(h.userData, 'workspace')
  mkdirSync(workspacePath, { recursive: true })
  h.settings.workspaces = [{ id: 'workspace-1', path: workspacePath }]
  const sessionId = 'session-1'
  const sessionFile = writeRemoteSessionFile(h.sessionRoot, workspacePath, sessionId)
  const post = (body: unknown) => h.request({
    method: 'POST',
    url: '/api/session/name',
    token: h.token,
    origin: 'http://127.0.0.1',
    body
  })

  const anonymous = await h.request({
    method: 'POST',
    url: '/api/session/name',
    origin: 'http://127.0.0.1',
    body: { workspaceId: 'workspace-1', sessionId, name: 'Renamed' }
  })
  assert.equal(anonymous.status, 401)

  const empty = await post({ workspaceId: 'workspace-1', sessionId, name: '   ' })
  assert.equal(empty.status, 400)
  assert.match(empty.body, /Enter a name for this conversation/)

  const tooLong = await post({
    workspaceId: 'workspace-1',
    sessionId,
    name: 'n'.repeat(MAX_REMOTE_SESSION_NAME_CHARS + 1)
  })
  assert.equal(tooLong.status, 400)
  assert.match(tooLong.body, /That name is too long/)

  const unknown = await post({ workspaceId: 'workspace-1', sessionId: 'nope', name: 'Renamed' })
  assert.equal(unknown.status, 404)

  const answer = await post({ workspaceId: 'workspace-1', sessionId, name: '  Refactor the parser  ' })
  assert.equal(answer.status, 200, answer.body)
  assert.deepEqual(JSON.parse(answer.body), { ok: true, name: 'Refactor the parser' })
  assert.equal(renames.length, 1)
  assert.equal(pathKeyOf(renames[0]!.file), pathKeyOf(sessionFile), 'the verified file was renamed')
  assert.equal(renames[0]!.name, 'Refactor the parser')
  assert.ok(renames[0]!.handle, 'the rename consumed the verified writable handle')
  // The handle is closed in `finally`, so the phone never leaves a descriptor open.
  await assert.rejects(renames[0]!.handle!.stat())

  // A supervisor that cannot rename is a 503, not a silent success.
  ;(h.supervisor as unknown as { rename: () => Promise<boolean> }).rename = async () => false
  const refused = await post({ workspaceId: 'workspace-1', sessionId, name: 'Nope' })
  assert.equal(refused.status, 503)
  assert.match(refused.body, /could not rename this conversation/)
})

test('a rename for a conversation Pi has not written falls back to its hot runtime', async (t) => {
  const calls: { file: string; name: string; handle: unknown; hotOnly: unknown }[] = []
  const supervisor = Object.assign(new EventEmitter(), {
    sessionInfo: () => undefined,
    rename: async (
      file: string,
      name: string,
      handle: unknown,
      _onlyIfUnnamed: boolean,
      options?: { hotOnly?: boolean }
    ) => {
      calls.push({ file, name, handle, hotOnly: options?.hotOnly })
      return true
    }
  })
  const h = remoteHarness(t, { supervisor })
  const file = path.join(h.sessionRoot, 'draft-session.jsonl')

  assert.equal(await h.internals.renameOnDisk({
    workspaceId: 'workspace-1',
    sessionId: 'draft-session',
    cwd: path.join(h.userData, 'workspace'),
    file
  }, 'Named later'), true)
  assert.equal(calls.length, 1)
  assert.equal(pathKeyOf(calls[0]!.file), pathKeyOf(file))
  assert.equal(calls[0]!.name, 'Named later')
  assert.equal(calls[0]!.handle, undefined)
  assert.equal(calls[0]!.hotOnly, true)
})

test('isPrivateClient enforces valid IPv6 ULA 4-hex-digit prefixes', () => {
  assert.equal(isPrivateClient('fc00::1'), true)
  assert.equal(isPrivateClient('fd12:3456::1'), true)
  assert.equal(isPrivateClient('FD12::1'), true)
  assert.equal(isPrivateClient('fe80::1'), true)
  assert.equal(isPrivateClient('FE80::1%eth0'), true)
  assert.equal(isPrivateClient('::FFFF:192.168.1.5'), true)
  // Shortened prefixes represent 0fc1::/0fd0::/00fc::, NOT fc00::/7 ULA.
  assert.equal(isPrivateClient('fc1::1'), false)
  assert.equal(isPrivateClient('fd0::1'), false)
  assert.equal(isPrivateClient('fc::1'), false)
  assert.equal(isPrivateClient('fd_evil'), false)
  assert.equal(isPrivateClient('2001:db8::1'), false)
})

test('GET /api/workspaces/:id/sessions returns 400 on malformed percent-encoding', async (t) => {
  const h = remoteHarness(t)
  const response = await h.request({
    url: '/api/workspaces/%E0%A4%A/sessions',
    token: h.token
  })
  assert.equal(response.status, 400)
  assert.match(response.body, /Invalid workspace id/)
})

test('SSE writeStream closes a wedged stream once buffered bytes exceed the cap', (t) => {
  const h = remoteHarness(t)
  const workspacePath = path.join(h.userData, 'workspace')
  const file = path.join(workspacePath, 'wedged.jsonl')
  const fileKey = pathKeyOf(file)
  let ended = 0
  let destroyed = 0
  const writes: string[] = []
  const heartbeat = setInterval(() => {}, 60_000)
  t.after(() => clearInterval(heartbeat))

  const response = {
    writableEnded: false,
    destroyed: false,
    writableLength: MAX_REMOTE_STREAM_BUFFER_BYTES - 10,
    write: (chunk: string) => {
      writes.push(chunk)
      response.writableLength += Buffer.byteLength(chunk, 'utf8')
      return false
    },
    end: () => {
      ended += 1
      response.writableEnded = true
    },
    destroy: () => {
      destroyed += 1
      response.destroyed = true
    }
  }
  const stream = {
    deviceId: 'dev-1',
    workspaceId: 'workspace-1',
    sessionId: 'session-1',
    fileKey,
    response,
    heartbeat
  }
  const internals = h.service as unknown as {
    streams: Set<typeof stream>
    sessionRefs: Map<string, { workspaceId: string; sessionId: string; cwd: string; file: string }>
    writeStream: (target: typeof stream, chunk: string) => void
  }
  internals.streams.add(stream)
  internals.sessionRefs.set(fileKey, { workspaceId: 'workspace-1', sessionId: 'session-1', cwd: workspacePath, file })

  internals.writeStream(stream, 'event: pi\ndata: {"type":"text_delta","delta":"too-large-for-remaining-budget"}\n\n')
  assert.equal(writes.length, 0, 'frame that would exceed the buffer cap is not queued')
  assert.equal(ended, 1)
  assert.equal(destroyed, 1)
  assert.equal(internals.streams.size, 0)
})

test('activitySignature reflects active streaming turns and pending dialog ids', async (t) => {
  let isStreaming = false
  const liveFile = path.join(tmpdir(), 'sig-live.jsonl')
  const liveKey = pathKeyOf(liveFile)
  const supervisor = Object.assign(new EventEmitter(), {
    runningKeys: () => [liveKey],
    sessionInfo: (file: string) => (
      pathKeyOf(file) === liveKey
        ? { cwd: '', externalContext: false, running: isStreaming, waitingForInput: false }
        : undefined
    )
  })
  const h = remoteHarness(t, { supervisor })
  const internals = h.service as unknown as {
    activitySignature: () => string
    onRuntimeEvent: (payload: { ownerId: string; event: Record<string, unknown> }) => void
  }

  const idleSig = internals.activitySignature()
  // Same live runtime starts streaming: runningKeys() did not change, but signature must.
  isStreaming = true
  const runningSig = internals.activitySignature()
  assert.notEqual(runningSig, idleSig)

  // Swapping one pending dialog for another keeps pendingDialogs.size === 1,
  // yet the signature must change so clients see the new dialog immediately.
  internals.onRuntimeEvent({
    ownerId: liveFile,
    event: { type: 'extension_ui_request', id: 'dlg-1', method: 'confirm', title: 'First?' }
  })
  const dialogOneSig = internals.activitySignature()
  assert.notEqual(dialogOneSig, runningSig)

  internals.onRuntimeEvent({
    ownerId: liveFile,
    event: { type: 'extension_ui_request', id: 'dlg-2', method: 'confirm', title: 'Second?' }
  })
  const dialogTwoSig = internals.activitySignature()
  assert.notEqual(dialogTwoSig, dialogOneSig)
})

test('timed-out pending dialogs expire after deadline plus grace without sending respondUi', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const responses: unknown[] = []
  const supervisor = Object.assign(new EventEmitter(), {
    sessionInfo: () => undefined,
    respondUi: (...args: unknown[]) => {
      responses.push(args)
      return true
    }
  })
  const h = remoteHarness(t, { supervisor })
  const workspacePath = path.join(h.userData, 'workspace')
  mkdirSync(workspacePath, { recursive: true })
  h.settings.workspaces = [{ id: 'workspace-1', path: workspacePath }]
  const file = path.join(workspacePath, 'timeout-dialog.jsonl')
  const fileKey = pathKeyOf(file)
  const writes: string[] = []
  const heartbeat = setInterval(() => {}, 60_000)
  t.after(() => clearInterval(heartbeat))
  const internals = h.service as unknown as {
    streams: Set<{
      deviceId: string
      workspaceId: string
      sessionId: string
      fileKey: string
      response: { write: (data: string) => boolean; end: () => void }
      heartbeat: ReturnType<typeof setInterval>
    }>
    sessionRefs: Map<string, { workspaceId: string; sessionId: string; cwd: string; file: string }>
    pendingDialogs: Map<string, { id: string; timeout?: number }[]>
    onRuntimeEvent: (payload: { ownerId: string; event: Record<string, unknown> }) => void
  }
  internals.streams.add({
    deviceId: 'phone-1',
    workspaceId: 'workspace-1',
    sessionId: 'session-1',
    fileKey,
    response: {
      write: (chunk: string) => { writes.push(chunk); return true },
      end: () => {}
    },
    heartbeat
  })
  internals.sessionRefs.set(fileKey, { workspaceId: 'workspace-1', sessionId: 'session-1', cwd: workspacePath, file })

  internals.onRuntimeEvent({
    ownerId: file,
    event: { type: 'extension_ui_request', id: 'dlg-exp', method: 'confirm', title: 'Auto-expire?', timeout: 2_000 }
  })
  assert.equal(internals.pendingDialogs.get(fileKey)?.[0]?.id, 'dlg-exp')

  // Before deadline + grace, the dialog stays open.
  t.mock.timers.tick(2_000 + DIALOG_EXPIRY_GRACE_MS - 1)
  assert.equal(internals.pendingDialogs.get(fileKey)?.[0]?.id, 'dlg-exp')

  // After deadline + grace, it is pruned and phones are notified, with zero respondUi calls.
  t.mock.timers.tick(1)
  assert.equal(internals.pendingDialogs.has(fileKey), false)
  assert.equal(responses.length, 0, 'pruning a timed-out dialog must never send a late respondUi')
  assert.ok(
    writes.some((frame) => frame.includes('"remote_dialog_closed"') && frame.includes('"dlg-exp"')),
    'connected phones receive remote_dialog_closed when the dialog expires'
  )
})

/* ------------------------------------------------------------------ *
 * Beyond the LAN
 * ------------------------------------------------------------------ */

test('a Tailscale address is a private client, and only inside 100.64/10', () => {
  assert.equal(isTailscaleAddress('100.64.0.1'), true)
  assert.equal(isTailscaleAddress('100.127.255.254'), true)
  assert.equal(isTailscaleAddress('100.63.255.255'), false)
  assert.equal(isTailscaleAddress('100.128.0.1'), false)
  assert.equal(isTailscaleAddress('8.8.8.8'), false)
  assert.equal(isPrivateClient('100.101.2.3'), true)
  assert.equal(isPrivateClient('100.63.255.255'), false)
  assert.equal(isPrivateClient('203.0.113.9'), false)
})

test('a public origin must be https unless it is on the reader’s own network', () => {
  assert.equal(normalizePublicOrigin('https://pi.example.com/'), 'https://pi.example.com')
  assert.equal(normalizePublicOrigin('https://pi.example.com:8443'), 'https://pi.example.com:8443')
  assert.equal(normalizePublicOrigin('http://192.168.1.20:8080'), 'http://192.168.1.20:8080')
  assert.equal(normalizePublicOrigin('http://100.64.0.2'), 'http://100.64.0.2')
  assert.throws(() => normalizePublicOrigin('http://pi.example.com'), /https/)
  assert.throws(() => normalizePublicOrigin('https://pi.example.com/app'), /only the address/)
  assert.throws(() => normalizePublicOrigin('ftp://pi.example.com'), /start with https/)
  assert.throws(() => normalizePublicOrigin('https://user:key@pi.example.com'), /username or password/)
})

test('the one foreign host the server answers to is the configured public origin', async (t) => {
  const h = remoteHarness(t, { network: { publicUrl: 'https://pi.example.com' } })
  const ok = await h.request({
    url: '/api/status',
    token: h.token,
    headers: { host: 'pi.example.com' }
  })
  assert.equal(ok.status, 200)
  assert.equal(ok.headers['strict-transport-security'], 'max-age=31536000')
  assert.equal((JSON.parse(ok.body) as { network?: string }).network, 'tunnel')

  const foreign = await h.request({
    url: '/api/status',
    token: h.token,
    headers: { host: 'evil.example' }
  })
  assert.equal(foreign.status, 421)

  // A public origin saved as plain HTTP is dropped when the state is read.
  const degraded = remoteHarness(t, { network: { publicUrl: 'http://pi.example.com' } })
  const dropped = await degraded.request({
    url: '/api/status',
    token: degraded.token,
    headers: { host: 'pi.example.com' }
  })
  assert.equal(dropped.status, 421)
})

test('a forwarded client address is trusted only as a valid IP on a public host', async (t) => {
  const h = remoteHarness(t, { network: { publicUrl: 'https://pi.example.com' } })
  // The service learns its network settings when it reads its state, which a
  // real request does before it asks for a client address.
  h.service.status()
  const internals = h.service as unknown as {
    clientAddress: (request: unknown) => string
  }
  const socket = { remoteAddress: '127.0.0.1' }
  assert.equal(
    internals.clientAddress({ socket, headers: { host: 'pi.example.com', 'cf-connecting-ip': '203.0.113.9' } }),
    '203.0.113.9'
  )
  assert.equal(
    internals.clientAddress({ socket, headers: { host: 'pi.example.com', 'x-forwarded-for': 'not an ip' } }),
    '127.0.0.1'
  )
  assert.equal(
    internals.clientAddress({ socket, headers: { host: '192.168.1.5', 'x-forwarded-for': '203.0.113.9' } }),
    '127.0.0.1'
  )
  assert.equal(
    internals.clientAddress({ socket: { remoteAddress: '203.0.113.9' }, headers: { host: 'pi.example.com' } }),
    '203.0.113.9'
  )
})

test('the pairing limiter holds a global ceiling as well as a per-source one', () => {
  const attempts = new Map<string, { count: number; resetsAt: number }>()
  assert.equal(recordPairAttempt(attempts, 'global', 1_000, 2), true)
  assert.equal(recordPairAttempt(attempts, 'global', 1_001, 2), true)
  assert.equal(recordPairAttempt(attempts, 'global', 1_002, 2), false)
})

test('a phone can attach a picture, and only a real picture', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64')
  const images = readRemoteMessageImages([{ mimeType: 'image/png', data: png }])
  assert.equal(images.length, 1)
  assert.equal(images[0]!.type, 'image')
  assert.equal(images[0]!.mimeType, 'image/png')
  assert.equal(images[0]!.data, png)
  assert.equal(
    readRemoteMessageImages([{ mimeType: 'image/png', data: `data:image/png;base64,${png}` }]).length,
    1,
    'a data URL prefix is accepted'
  )

  assert.throws(
    () => readRemoteMessageImages([{ mimeType: 'text/plain', data: png }]),
    /Only PNG, JPEG, WebP and GIF/
  )
  assert.throws(
    () => readRemoteMessageImages([{ mimeType: 'image/png', data: Buffer.from('hello').toString('base64') }]),
    /not valid image data/
  )
  assert.throws(
    () => readRemoteMessageImages([{ mimeType: 'image/gif', data: png }]),
    /not valid image data/,
    'the declared type must match the bytes'
  )
  assert.throws(
    () => readRemoteMessageImages(Array.from({ length: 5 }, () => ({ mimeType: 'image/png', data: png }))),
    /at most 4 images/i
  )
  assert.throws(() => readRemoteMessageImages({}), /must be a list/)
})

/* ------------------------------------------------------------------ *
 * Machine name, model catalog, and per-session model / thinking control
 * ------------------------------------------------------------------ */

test('model spec and thinking level validation enforces the closed allowlist and blocks unsafe input', () => {
  assert.deepEqual(splitRemoteModelSpec('anthropic/claude-sonnet-4'), {
    provider: 'anthropic',
    modelId: 'claude-sonnet-4',
    key: 'anthropic/claude-sonnet-4'
  })
  assert.deepEqual(splitRemoteModelSpec('openrouter/anthropic/claude-3.5-sonnet:beta'), {
    provider: 'openrouter',
    modelId: 'anthropic/claude-3.5-sonnet:beta',
    key: 'openrouter/anthropic/claude-3.5-sonnet:beta'
  })
  for (const invalid of [
    '',
    'claude-sonnet-4',
    '/claude-sonnet-4',
    'anthropic/',
    '-evil/model',
    'anthropic/--flag',
    'anthropic/../../etc/passwd',
    'anthropic/model\n--approve',
    'anthropic/model with space',
    'constructor/model',
    `anthropic/${'a'.repeat(250)}`,
    null,
    123
  ]) {
    assert.equal(splitRemoteModelSpec(invalid), null, `expected rejection for ${JSON.stringify(invalid)}`)
  }

  for (const valid of ['off', 'minimal', 'low', 'medium', 'high', 'xhigh']) {
    assert.equal(isRemoteThinkingLevel(valid), true)
  }
  for (const invalid of ['default', 'max', 'HIGH', 'ultra', '', null, undefined, 42]) {
    assert.equal(isRemoteThinkingLevel(invalid), false, `expected rejection for ${JSON.stringify(invalid)}`)
  }

  const sanitized = sanitizeRemoteModelOption({
    provider: 'openai',
    id: 'gpt-5',
    name: 'GPT-5\nPro',
    reasoning: true,
    thinkingLevels: ['off', 'low', 'medium', 'high', 'xhigh', 'max', 'bogus', 'high'],
    apiKey: 'sk-live-secret-123',
    baseUrl: 'https://internal.corp/v1',
    headers: { Authorization: 'Bearer secret-token' },
    cost: { input: 99 }
  })
  assert.deepEqual(sanitized, {
    provider: 'openai',
    id: 'gpt-5',
    key: 'openai/gpt-5',
    name: 'GPT-5 Pro',
    reasoning: true,
    thinkingLevels: ['off', 'low', 'medium', 'high', 'xhigh']
  })
  assert.deepEqual(Object.keys(sanitized!).sort(), [
    'id',
    'key',
    'name',
    'provider',
    'reasoning',
    'thinkingLevels'
  ])
})

test('GET /api/status reports machineName from os.hostname() and strips control characters', async (t) => {
  const defaultHarness = remoteHarness(t, { version: '1.2.3' })
  const res = await defaultHarness.request({ url: '/api/status', token: defaultHarness.token })
  assert.equal(res.status, 200)
  const payload = JSON.parse(res.body) as { machineName?: string }
  const expectedHost = osHostname().replace(/[\r\n\u0000-\u001f\u007f]/g, ' ').trim()
  assert.equal(payload.machineName, expectedHost || undefined)

  const customHarness = remoteHarness(t, { machineName: () => '  Feng-Laptop\r\n  ' })
  const custom = await customHarness.request({ url: '/api/status', token: customHarness.token })
  assert.equal(custom.status, 200)
  assert.equal((JSON.parse(custom.body) as { machineName?: string }).machineName, 'Feng-Laptop')
})

test('GET /api/models requires auth, strips secrets, deduplicates, and reports desktop defaults', async (t) => {
  const h = remoteHarness(t, {
    defaultProvider: 'anthropic',
    defaultModel: 'claude-sonnet-4',
    defaultThinkingLevel: 'high',
    listModels: async () => [
      {
        provider: 'anthropic',
        id: 'claude-sonnet-4',
        name: 'Claude Sonnet 4',
        reasoning: true,
        thinkingLevels: ['off', 'minimal', 'low', 'medium', 'high', 'max'],
        apiKey: 'sk-ant-super-secret',
        baseUrl: 'https://private-proxy.internal/anthropic',
        headers: { 'x-api-key': 'top-secret-header' }
      },
      // Duplicate key should be ignored.
      {
        provider: 'anthropic',
        id: 'claude-sonnet-4',
        name: 'Duplicate',
        reasoning: false
      },
      {
        provider: 'deepseek',
        id: 'deepseek-chat',
        name: 'DeepSeek V3',
        reasoning: false,
        apiKey: 'sk-ds-secret',
        baseUrl: 'https://secret.deepseek.local'
      }
    ]
  })

  const unauth = await h.request({ url: '/api/models' })
  assert.equal(unauth.status, 401)

  const res = await h.request({ url: '/api/models', token: h.token })
  assert.equal(res.status, 200, res.body)
  assert.equal(res.body.includes('sk-ant-super-secret'), false)
  assert.equal(res.body.includes('sk-ds-secret'), false)
  assert.equal(res.body.includes('private-proxy.internal'), false)
  assert.equal(res.body.includes('top-secret-header'), false)
  assert.equal(res.body.includes('apiKey'), false)
  assert.equal(res.body.includes('baseUrl'), false)
  assert.equal(res.body.includes('headers'), false)

  const parsed = JSON.parse(res.body) as {
    models: Array<{
      provider: string
      id: string
      key: string
      name: string
      reasoning: boolean
      thinkingLevels: string[]
    }>
    defaultModel: string | null
    defaultThinkingLevel: string
  }
  assert.equal(parsed.defaultModel, 'anthropic/claude-sonnet-4')
  assert.equal(parsed.defaultThinkingLevel, 'high')
  assert.deepEqual(parsed.models, [
    {
      provider: 'anthropic',
      id: 'claude-sonnet-4',
      key: 'anthropic/claude-sonnet-4',
      name: 'Claude Sonnet 4',
      reasoning: true,
      thinkingLevels: ['off', 'minimal', 'low', 'medium', 'high']
    },
    {
      provider: 'deepseek',
      id: 'deepseek-chat',
      key: 'deepseek/deepseek-chat',
      name: 'DeepSeek V3',
      reasoning: false,
      thinkingLevels: ['off']
    }
  ])

  // Revoking the device while listModels is awaiting must block the response.
  let markStarted!: () => void
  const listStarted = new Promise<void>((resolve) => { markStarted = resolve })
  let releaseList!: () => void
  const blocking = remoteHarness(t, {
    listModels: () =>
      new Promise((resolve) => {
        releaseList = () => resolve([{ provider: 'openai', id: 'gpt-5', name: 'GPT-5', reasoning: true }])
        markStarted()
      })
  })
  const pending = blocking.request({ url: '/api/models', token: blocking.token })
  await listStarted
  writeFileSync(path.join(blocking.userData, 'remote-access.json'), JSON.stringify({ enabled: true, devices: [] }))
  releaseList()
  const revokedRes = await pending
  assert.equal(revokedRes.status, 401)
  assert.equal(revokedRes.body.includes('gpt-5'), false)
})

test('POST /api/session/model applies live to running runtimes and persists for cold sessions until next message', async (t) => {
  const calls: Array<{ command: string; payload: Record<string, unknown> }> = []
  const ensures: Array<Record<string, unknown>> = []
  let isLive = false
  let liveState: Record<string, unknown> = {
    model: { provider: 'anthropic', id: 'claude-sonnet-4' },
    thinkingLevel: 'medium'
  }
  const supervisor = Object.assign(new EventEmitter(), {
    sessionInfo: () => undefined,
    has: () => isLive,
    ensure: async (options: Record<string, unknown>) => {
      ensures.push(options)
      isLive = true
      return { ok: true }
    },
    request: async (_key: string, command: string, payload: Record<string, unknown> = {}) => {
      calls.push({ command, payload })
      if (command === 'get_state') return liveState
      if (command === 'set_model') {
        liveState = { ...liveState, model: { provider: payload.provider, id: payload.modelId } }
      }
      if (command === 'set_thinking_level') {
        liveState = { ...liveState, thinkingLevel: payload.level }
      }
      return { ok: true }
    }
  })

  const h = remoteHarness(t, {
    supervisor,
    defaultModel: 'anthropic/claude-sonnet-4',
    defaultThinkingLevel: 'medium'
  })
  const workspacePath = path.join(h.userData, 'model-workspace')
  mkdirSync(workspacePath, { recursive: true })
  h.settings.workspaces = [{ id: 'ws-1', path: workspacePath }]
  const sessionId = 'session-model-1'
  writeRemoteSessionFile(h.sessionRoot, workspacePath, sessionId)

  const postModel = (body: unknown) => h.request({
    method: 'POST',
    url: '/api/session/model',
    token: h.token,
    origin: 'http://127.0.0.1',
    body
  })

  // Auth, same-origin, and input validation checks.
  assert.equal((await h.request({
    method: 'POST',
    url: '/api/session/model',
    origin: 'http://127.0.0.1',
    body: { workspaceId: 'ws-1', sessionId, model: 'openai/gpt-5' }
  })).status, 401)
  assert.equal((await h.request({
    method: 'POST',
    url: '/api/session/model',
    token: h.token,
    origin: 'https://evil.example',
    body: { workspaceId: 'ws-1', sessionId, model: 'openai/gpt-5' }
  })).status, 403)
  assert.equal((await postModel({ workspaceId: 'ws-1', sessionId })).status, 400)
  assert.equal((await postModel({ workspaceId: 'ws-1', sessionId, model: 'no-slash' })).status, 400)
  assert.equal((await postModel({ workspaceId: 'ws-1', sessionId, model: 'openai/--bad' })).status, 400)
  assert.equal((await postModel({ workspaceId: 'ws-1', sessionId, thinkingLevel: 'max' })).status, 400)
  assert.equal((await postModel({ workspaceId: 'ws-1', sessionId, thinkingLevel: 'default' })).status, 400)

  // Cold session: stores override without spawning Pi, and GET /api/session reports it.
  const coldUpdate = await postModel({
    workspaceId: 'ws-1',
    sessionId,
    model: 'openai/gpt-5',
    thinkingLevel: 'xhigh'
  })
  assert.equal(coldUpdate.status, 200, coldUpdate.body)
  assert.deepEqual(JSON.parse(coldUpdate.body), {
    ok: true,
    model: 'openai/gpt-5',
    thinkingLevel: 'xhigh'
  })
  assert.equal(ensures.length, 0, 'updating a cold session must not boot Pi')
  assert.equal(calls.length, 0)

  const coldSnapshot = await h.request({
    url: `/api/session?workspaceId=ws-1&sessionId=${sessionId}`,
    token: h.token
  })
  assert.equal(coldSnapshot.status, 200)
  const coldData = JSON.parse(coldSnapshot.body) as { model?: string | null; thinkingLevel?: string | null }
  assert.equal(coldData.model, 'openai/gpt-5')
  assert.equal(coldData.thinkingLevel, 'xhigh')

  // Next POST /api/message applies the stored cold override before sending the prompt.
  const msgRes = await h.request({
    method: 'POST',
    url: '/api/message',
    token: h.token,
    origin: 'http://127.0.0.1',
    body: { workspaceId: 'ws-1', sessionId, message: 'Hello with override' }
  })
  assert.equal(msgRes.status, 200, msgRes.body)
  assert.equal(ensures.length, 1)
  assert.equal(ensures[0]!.model, 'openai/gpt-5')
  assert.equal(ensures[0]!.thinkingLevel, 'xhigh')
  assert.deepEqual(calls.map((entry) => entry.command), [
    'get_state',
    'set_model',
    'set_thinking_level',
    'prompt'
  ])
  assert.deepEqual(calls[1]!.payload, { provider: 'openai', modelId: 'gpt-5' })
  assert.deepEqual(calls[2]!.payload, { level: 'xhigh' })

  // Live session: POST /api/session/model sends set_model and set_thinking_level immediately.
  calls.length = 0
  const liveUpdate = await postModel({
    workspaceId: 'ws-1',
    sessionId,
    model: 'anthropic/claude-opus-4',
    thinkingLevel: 'low'
  })
  assert.equal(liveUpdate.status, 200, liveUpdate.body)
  assert.deepEqual(JSON.parse(liveUpdate.body), {
    ok: true,
    model: 'anthropic/claude-opus-4',
    thinkingLevel: 'low'
  })
  assert.deepEqual(calls.slice(0, 2), [
    { command: 'set_model', payload: { provider: 'anthropic', modelId: 'claude-opus-4' } },
    { command: 'set_thinking_level', payload: { level: 'low' } }
  ])

  const liveSnapshot = await h.request({
    url: `/api/session?workspaceId=ws-1&sessionId=${sessionId}`,
    token: h.token
  })
  assert.equal(liveSnapshot.status, 200)
  const liveData = JSON.parse(liveSnapshot.body) as { model?: string | null; thinkingLevel?: string | null }
  assert.equal(liveData.model, 'anthropic/claude-opus-4')
  assert.equal(liveData.thinkingLevel, 'low')
})

test('POST /api/message validates and applies model and thinkingLevel for new and existing chats', async (t) => {
  const ensures: Array<Record<string, unknown>> = []
  const requests: Array<{ key: string; command: string; payload: Record<string, unknown> }> = []
  let createdFile = ''
  const supervisor = Object.assign(new EventEmitter(), {
    sessionInfo: () => undefined,
    has: () => true,
    ensure: async (options: Record<string, unknown>) => {
      ensures.push(options)
      return { ok: true }
    },
    request: async (key: string, command: string, payload: Record<string, unknown> = {}) => {
      requests.push({ key, command, payload })
      if (command === 'prompt' && key.startsWith('draft:') && createdFile) {
        queueMicrotask(() => supervisor.emit('rekey', { from: key, to: createdFile }))
      }
      if (command === 'get_state') {
        return { model: { provider: 'anthropic', id: 'claude-sonnet-4' }, thinkingLevel: 'medium' }
      }
      return { ok: true }
    }
  })

  const h = remoteHarness(t, { supervisor })
  const workspacePath = path.join(h.userData, 'msg-model-ws')
  mkdirSync(workspacePath, { recursive: true })
  h.settings.workspaces = [{ id: 'ws-msg', path: workspacePath }]
  const existingId = 'existing-chat'
  writeRemoteSessionFile(h.sessionRoot, workspacePath, existingId)
  createdFile = writeRemoteSessionFile(h.sessionRoot, workspacePath, 'fresh-chat')

  const postMsg = (body: unknown) => h.request({
    method: 'POST',
    url: '/api/message',
    token: h.token,
    origin: 'http://127.0.0.1',
    body
  })

  // Reject invalid model & thinkingLevel before touching the supervisor.
  assert.equal((await postMsg({
    workspaceId: 'ws-msg',
    sessionId: existingId,
    message: 'hi',
    model: 'bad-format'
  })).status, 400)
  assert.equal((await postMsg({
    workspaceId: 'ws-msg',
    sessionId: existingId,
    message: 'hi',
    model: 'openai/gpt-5\u0000'
  })).status, 400)
  assert.equal((await postMsg({
    workspaceId: 'ws-msg',
    sessionId: existingId,
    message: 'hi',
    thinkingLevel: 'default'
  })).status, 400)
  assert.equal((await postMsg({
    workspaceId: 'ws-msg',
    message: 'hi',
    thinkingLevel: 'impossible'
  })).status, 400)
  assert.equal(ensures.length, 0)
  assert.equal(requests.length, 0)

  // New chat forwards model & thinkingLevel to supervisor.ensure spawn options.
  const startRes = await postMsg({
    workspaceId: 'ws-msg',
    message: 'Start fresh',
    model: 'openai/gpt-5',
    thinkingLevel: 'high'
  })
  assert.equal(startRes.status, 200, startRes.body)
  assert.equal((JSON.parse(startRes.body) as { sessionId?: string }).sessionId, 'fresh-chat')
  assert.equal(ensures.length, 1)
  assert.equal(ensures[0]!.model, 'openai/gpt-5')
  assert.equal(ensures[0]!.thinkingLevel, 'high')

  // Existing chat switches model/thinking when different from live state...
  requests.length = 0
  const switchRes = await postMsg({
    workspaceId: 'ws-msg',
    sessionId: existingId,
    message: 'Use opus',
    model: 'anthropic/claude-opus-4',
    thinkingLevel: 'xhigh'
  })
  assert.equal(switchRes.status, 200, switchRes.body)
  assert.deepEqual(requests.map((entry) => entry.command), [
    'get_state',
    'set_model',
    'set_thinking_level',
    'prompt'
  ])
  assert.deepEqual(requests[1]!.payload, { provider: 'anthropic', modelId: 'claude-opus-4' })
  assert.deepEqual(requests[2]!.payload, { level: 'xhigh' })

  // ...and skips redundant set_model / set_thinking_level when live state already matches.
  requests.length = 0
  const sameRes = await postMsg({
    workspaceId: 'ws-msg',
    sessionId: existingId,
    message: 'Keep sonnet',
    model: 'anthropic/claude-sonnet-4',
    thinkingLevel: 'medium'
  })
  assert.equal(sameRes.status, 200, sameRes.body)
  assert.deepEqual(requests.map((entry) => entry.command), ['get_state', 'prompt'])
})

test('POST /api/session/model and POST /api/message reject models absent from the /api/models catalog', async (t) => {
  const ensures: Array<Record<string, unknown>> = []
  const requests: Array<{ command: string; payload: Record<string, unknown> }> = []
  const supervisor = Object.assign(new EventEmitter(), {
    sessionInfo: () => undefined,
    has: () => true,
    ensure: async (options: Record<string, unknown>) => {
      ensures.push(options)
      return { ok: true }
    },
    request: async (_key: string, command: string, payload: Record<string, unknown> = {}) => {
      requests.push({ command, payload })
      if (command === 'get_state') {
        return { model: { provider: 'anthropic', id: 'claude-sonnet-4' }, thinkingLevel: 'medium' }
      }
      return { ok: true }
    }
  })

  const h = remoteHarness(t, {
    supervisor,
    listModels: async () => [
      { provider: 'anthropic', id: 'claude-sonnet-4', name: 'Claude Sonnet 4', reasoning: true },
      { provider: 'openai', id: 'gpt-5', name: 'GPT-5', reasoning: true }
    ]
  })
  const workspacePath = path.join(h.userData, 'catalog-ws')
  mkdirSync(workspacePath, { recursive: true })
  h.settings.workspaces = [{ id: 'ws-cat', path: workspacePath }]
  const sessionId = 'cat-session'
  writeRemoteSessionFile(h.sessionRoot, workspacePath, sessionId)

  // Unknown/disabled model is rejected with 400 on POST /api/session/model.
  const badModelRes = await h.request({
    method: 'POST',
    url: '/api/session/model',
    token: h.token,
    origin: 'http://127.0.0.1',
    body: { workspaceId: 'ws-cat', sessionId, model: 'openai/retired-model' }
  })
  assert.equal(badModelRes.status, 400)
  assert.match(badModelRes.body, /not available/)

  // Unknown/disabled model is rejected with 400 on POST /api/message (new and existing).
  const badNewMsg = await h.request({
    method: 'POST',
    url: '/api/message',
    token: h.token,
    origin: 'http://127.0.0.1',
    body: { workspaceId: 'ws-cat', message: 'hello', model: 'openai/retired-model' }
  })
  assert.equal(badNewMsg.status, 400)
  const badExistingMsg = await h.request({
    method: 'POST',
    url: '/api/message',
    token: h.token,
    origin: 'http://127.0.0.1',
    body: { workspaceId: 'ws-cat', sessionId, message: 'hello', model: 'openai/retired-model' }
  })
  assert.equal(badExistingMsg.status, 400)
  assert.equal(ensures.length, 0)
  assert.equal(requests.length, 0)

  // Catalog model is accepted.
  const okRes = await h.request({
    method: 'POST',
    url: '/api/session/model',
    token: h.token,
    origin: 'http://127.0.0.1',
    body: { workspaceId: 'ws-cat', sessionId, model: 'openai/gpt-5' }
  })
  assert.equal(okRes.status, 200, okRes.body)
})

test('POST /api/session/model returns verified get_state on success and actual state on partial failure', async (t) => {
  let liveState: Record<string, unknown> = {
    model: { provider: 'anthropic', id: 'claude-sonnet-4' },
    thinkingLevel: 'medium'
  }
  let failThinking = false
  const supervisor = Object.assign(new EventEmitter(), {
    sessionInfo: () => undefined,
    has: () => true,
    ensure: async () => ({ ok: true }),
    request: async (_key: string, command: string, payload: Record<string, unknown> = {}) => {
      if (command === 'get_state') return liveState
      if (command === 'set_model') {
        liveState = { ...liveState, model: { provider: payload.provider, id: payload.modelId } }
        return { ok: true }
      }
      if (command === 'set_thinking_level') {
        if (failThinking) throw new Error('Thinking level unsupported for this model')
        // Simulate Pi clamping xhigh -> high.
        liveState = { ...liveState, thinkingLevel: payload.level === 'xhigh' ? 'high' : payload.level }
        return { ok: true }
      }
      return { ok: true }
    }
  })

  const h = remoteHarness(t, { supervisor })
  const workspacePath = path.join(h.userData, 'state-verify-ws')
  mkdirSync(workspacePath, { recursive: true })
  h.settings.workspaces = [{ id: 'ws-sv', path: workspacePath }]
  const sessionId = 'sv-session'
  writeRemoteSessionFile(h.sessionRoot, workspacePath, sessionId)

  // Success path: response reflects Pi's actual get_state (clamped 'high'), not the requested 'xhigh'.
  const clamped = await h.request({
    method: 'POST',
    url: '/api/session/model',
    token: h.token,
    origin: 'http://127.0.0.1',
    body: { workspaceId: 'ws-sv', sessionId, model: 'openai/gpt-5', thinkingLevel: 'xhigh' }
  })
  assert.equal(clamped.status, 200, clamped.body)
  assert.deepEqual(JSON.parse(clamped.body), {
    ok: true,
    model: 'openai/gpt-5',
    thinkingLevel: 'high'
  })

  // Partial failure: set_model succeeds, set_thinking_level fails -> error includes actual live state.
  failThinking = true
  const partial = await h.request({
    method: 'POST',
    url: '/api/session/model',
    token: h.token,
    origin: 'http://127.0.0.1',
    body: { workspaceId: 'ws-sv', sessionId, model: 'anthropic/claude-opus-4', thinkingLevel: 'low' }
  })
  assert.equal(partial.status, 503)
  const partialData = JSON.parse(partial.body) as { error?: string; model?: string; thinkingLevel?: string }
  assert.match(partialData.error ?? '', /unsupported/i)
  assert.equal(partialData.model, 'anthropic/claude-opus-4')
  assert.equal(partialData.thinkingLevel, 'high')
})

test('cold-session model overrides expire on newer desktop model_change and unparseable ref.model returns null', async (t) => {
  const supervisor = Object.assign(new EventEmitter(), {
    sessionInfo: () => undefined,
    has: () => false,
    ensure: async () => ({ ok: true }),
    request: async () => ({ ok: true })
  })

  const h = remoteHarness(t, { supervisor })
  const workspacePath = path.join(h.userData, 'override-expiry-ws')
  mkdirSync(workspacePath, { recursive: true })
  h.settings.workspaces = [{ id: 'ws-oe', path: workspacePath }]
  const sessionId = 'oe-session'
  const file = writeRemoteSessionFile(h.sessionRoot, workspacePath, sessionId)

  // Set a cold-session override from the phone.
  const setRes = await h.request({
    method: 'POST',
    url: '/api/session/model',
    token: h.token,
    origin: 'http://127.0.0.1',
    body: { workspaceId: 'ws-oe', sessionId, model: 'openai/gpt-5', thinkingLevel: 'high' }
  })
  assert.equal(setRes.status, 200, setRes.body)

  // Simulate desktop updating the session file with a newer model_change after the override.
  const futureIso = new Date(Date.now() + 5_000).toISOString()
  writeFileSync(
    file,
    [
      JSON.stringify({ type: 'session', version: 3, id: sessionId, timestamp: '2026-04-12T00:00:00.000Z', cwd: workspacePath }),
      JSON.stringify({ type: 'model_change', id: 'm1', parentId: null, timestamp: futureIso, provider: 'anthropic', modelId: 'claude-opus-4' })
    ].join('\n') + '\n',
    'utf8'
  )

  const snap = await h.request({
    url: `/api/session?workspaceId=ws-oe&sessionId=${sessionId}`,
    token: h.token
  })
  assert.equal(snap.status, 200, snap.body)
  const snapData = JSON.parse(snap.body) as { model?: string | null; thinkingLevel?: string | null }
  assert.equal(snapData.model, 'anthropic/claude-opus-4')

  // Unparseable ref.model (without provider/id format and no matching defaultModel) returns null.
  const badId = 'oe-bad-model'
  const badFile = writeRemoteSessionFile(h.sessionRoot, workspacePath, badId)
  writeFileSync(
    badFile,
    [
      JSON.stringify({ type: 'session', version: 3, id: badId, timestamp: '2026-04-12T00:00:00.000Z', cwd: workspacePath }),
      JSON.stringify({ type: 'model_change', id: 'm1', parentId: null, timestamp: futureIso, modelId: 'unparseable-raw-model' })
    ].join('\n') + '\n',
    'utf8'
  )
  const badSnap = await h.request({
    url: `/api/session?workspaceId=ws-oe&sessionId=${badId}`,
    token: h.token
  })
  assert.equal(badSnap.status, 200, badSnap.body)
  const badData = JSON.parse(badSnap.body) as { model?: string | null }
  assert.equal(badData.model, null)
})

test('desktop supervisor model-change pushes remote_session_model over live SSE stream', async (t) => {
  const liveState: Record<string, unknown> = {
    model: { provider: 'anthropic', id: 'claude-opus-4' },
    thinkingLevel: 'high'
  }
  const supervisor = Object.assign(new EventEmitter(), {
    sessionInfo: () => undefined,
    has: () => true,
    ensure: async () => ({ ok: true }),
    request: async (_key: string, command: string) => {
      if (command === 'get_state') return liveState
      return { ok: true }
    }
  })

  const h = remoteHarness(t, { supervisor })
  const workspacePath = path.join(h.userData, 'sse-model-ws')
  mkdirSync(workspacePath, { recursive: true })
  h.settings.workspaces = [{ id: 'ws-sse', path: workspacePath }]
  const sessionId = 'sse-model-session'
  const file = writeRemoteSessionFile(h.sessionRoot, workspacePath, sessionId)

  const chunks: string[] = []
  const streamRes = Object.assign(new EventEmitter(), {
    status: 0,
    headers: {} as Record<string, string>,
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    writableLength: 0,
    setHeader(name: string, value: string) {
      this.headers[name.toLowerCase()] = value
    },
    writeHead(status: number, headers: Record<string, string> = {}) {
      this.status = status
      this.headers = headers
      this.headersSent = true
    },
    write(chunk: string) {
      chunks.push(String(chunk))
      return true
    },
    end(chunk?: string) {
      if (chunk) chunks.push(String(chunk))
      this.writableEnded = true
      this.emit('close')
    },
    destroy() {
      this.destroyed = true
      this.emit('close')
    }
  })
  await h.internals.handleRequest(
    remoteTestRequest({
      url: `/api/events?workspaceId=ws-sse&sessionId=${sessionId}`,
      token: h.token
    }),
    streamRes as unknown as RemoteTestResponse
  )
  assert.equal(streamRes.status, 200)

  // Invoke the supervisor model-change handler as startServer wires it on desktop set_model/set_thinking_level.
  const internals = h.service as unknown as { onRuntimeModelChange: (payload: { ownerId: string }) => void }
  internals.onRuntimeModelChange({ ownerId: file })
  await new Promise((resolve) => setTimeout(resolve, 25))
  const joined = chunks.join('')
  assert.match(joined, /"type":"remote_session_model"/)
  assert.match(joined, /"model":"anthropic\/claude-opus-4"/)
  assert.match(joined, /"thinkingLevel":"high"/)
  streamRes.destroy()
})

test('SSE streams enable TCP keep-alive, reap backpressured peers despite heartbeats, force-destroy on timeout, and clean listeners', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const h = remoteHarness(t)
  const workspacePath = path.join(h.userData, 'sse-reap-ws')
  mkdirSync(workspacePath, { recursive: true })
  h.settings.workspaces = [{ id: 'ws-reap', path: workspacePath }]
  const sessionId = 'sse-reap-session'
  writeRemoteSessionFile(h.sessionRoot, workspacePath, sessionId)

  const makeMockStream = (backpressured: boolean) => {
    const writes: string[] = []
    let keepAliveArgs: [boolean, number] | undefined
    let timeoutMs: number | undefined
    let socketDestroyed = 0
    let responseDestroyed = 0
    let responseEnded = 0
    const socket = Object.assign(new EventEmitter(), {
      destroyed: false,
      setKeepAlive(enable: boolean, delay: number) {
        keepAliveArgs = [enable, delay]
      },
      setTimeout(ms: number, cb?: () => void) {
        timeoutMs = ms
        if (cb) this.once('timeout', cb)
      },
      destroy() {
        socketDestroyed += 1
        this.destroyed = true
      }
    })
    const res = Object.assign(new EventEmitter(), {
      status: 0,
      headers: {} as Record<string, string>,
      headersSent: false,
      writableEnded: false,
      destroyed: false,
      writableLength: 0,
      writableNeedDrain: false,
      socket,
      setHeader(name: string, value: string) { this.headers[name.toLowerCase()] = value },
      writeHead(status: number, headers: Record<string, string> = {}) {
        this.status = status
        this.headers = headers
        this.headersSent = true
      },
      write(chunk: string) {
        writes.push(String(chunk))
        if (backpressured) {
          this.writableNeedDrain = true
          return false
        }
        return true
      },
      end() {
        responseEnded += 1
        this.writableEnded = true
      },
      destroy() {
        responseDestroyed += 1
        this.destroyed = true
      }
    })
    return {
      res,
      socket,
      writes,
      get keepAliveArgs() { return keepAliveArgs },
      get timeoutMs() { return timeoutMs },
      get socketDestroyed() { return socketDestroyed },
      get responseDestroyed() { return responseDestroyed },
      get responseEnded() { return responseEnded }
    }
  }

  // 1. Backpressured SSE stream: heartbeats must NOT pile up or defeat the 60s drain timeout.
  const wedged = makeMockStream(true)
  await h.internals.handleRequest(
    remoteTestRequest({ url: `/api/events?workspaceId=ws-reap&sessionId=${sessionId}`, token: h.token }),
    wedged.res as unknown as RemoteTestResponse
  )
  assert.deepEqual(wedged.keepAliveArgs, [true, 15_000], 'TCP keep-alive must be enabled on SSE socket')
  assert.equal(h.internals.streams.size, 1)
  // Advance past two 20s heartbeat ticks: heartbeats skip while backpressured.
  t.mock.timers.tick(45_000)
  assert.equal(wedged.writes.length, 1, 'heartbeats must not pile up behind backpressure')
  assert.equal(h.internals.streams.size, 1)
  // Reach the 60s deadline: stream is reaped and force-destroyed.
  t.mock.timers.tick(15_000)
  assert.equal(h.internals.streams.size, 0, 'wedged SSE stream must be reaped at 60s')
  assert.equal(wedged.responseDestroyed, 1)
  assert.equal(wedged.socketDestroyed, 1)
  assert.equal(wedged.res.listenerCount('close'), 0)
  assert.equal(wedged.res.listenerCount('drain'), 0)
  assert.equal(wedged.socket.listenerCount('timeout'), 0)

  // 2. Socket timeout event must pass force = true (destroying response & socket) and clean listeners.
  const timedOut = makeMockStream(false)
  await h.internals.handleRequest(
    remoteTestRequest({ url: `/api/events?workspaceId=ws-reap&sessionId=${sessionId}`, token: h.token }),
    timedOut.res as unknown as RemoteTestResponse
  )
  assert.equal(h.internals.streams.size, 1)
  assert.equal(timedOut.timeoutMs, 60_000)
  timedOut.socket.emit('timeout')
  assert.equal(h.internals.streams.size, 0)
  assert.equal(timedOut.responseDestroyed, 1, 'socket timeout must force-destroy response')
  assert.equal(timedOut.socketDestroyed, 1, 'socket timeout must force-destroy socket')
  assert.equal(timedOut.res.listenerCount('close'), 0)
  assert.equal(timedOut.res.listenerCount('drain'), 0)
  assert.equal(timedOut.socket.listenerCount('timeout'), 0)
})

test('GET /api/session probes with lstat/nlink/ctimeNs, includes pathKey and identity guard in sessionSnapshotBody, and clears caches on stop/dispose/revoke', async (t) => {
  const h = remoteHarness(t)
  const workspacePath = path.join(h.userData, 'cache-hardening-ws')
  mkdirSync(workspacePath, { recursive: true })
  h.settings.workspaces = [{ id: 'ws-cache', path: workspacePath }]

  const sessionA = 'session-cache-a'
  const sessionB = 'session-cache-b'
  const fileA = writeRemoteSessionFile(h.sessionRoot, workspacePath, sessionA)
  writeRemoteSessionFile(h.sessionRoot, workspacePath, sessionB)

  const cacheInternals = h.service as unknown as {
    server: { close: (cb: () => void) => void; closeAllConnections: () => void } | null
    sessionSnapshots: Map<string, { identity: string; messages: unknown[]; safe: unknown[]; truncated: boolean }>
    sessionSnapshotBody: { signature: string; body: string } | null
    lastCompressed: { body: string; compressed: Buffer } | null
    activityCache: { at: number; signature: string; core: string; body: string; etag: string } | null
    stopServer: () => Promise<void>
  }

  // 1. First fetch populates sessionSnapshots and sessionSnapshotBody with pathKey in signature.
  const first = await h.request({
    url: `/api/session?workspaceId=ws-cache&sessionId=${sessionA}`,
    token: h.token,
    headers: { 'accept-encoding': 'gzip' }
  })
  assert.equal(first.status, 200)
  assert.equal(cacheInternals.sessionSnapshots.size, 1)
  assert.ok(cacheInternals.sessionSnapshotBody, 'sessionSnapshotBody should be populated for regular file')
  assert.ok(
    cacheInternals.sessionSnapshotBody!.signature.startsWith(`${pathKeyOf(fileA)}|`),
    'sessionSnapshotBody signature must include pathKey(ref.file)'
  )

  // 2. Adding a hardlink (nlink > 1) must bypass the lstat cache and hit openSessionFile (which rejects hardlinks with 404).
  const hardlinkPath = path.join(path.dirname(fileA), 'hardlink-copy.jsonl')
  let createdHardlink = false
  try {
    linkSync(fileA, hardlinkPath)
    createdHardlink = true
  } catch {
    t.diagnostic('hard links unavailable in this environment')
  }
  if (createdHardlink) {
    // Also plant an empty-identity sentinel in sessionSnapshotBody to prove identity === '' never reads it.
    cacheInternals.sessionSnapshotBody = { signature: '|idle|||', body: '{"poisoned":true}' }
    const afterHardlink = await h.request({
      url: `/api/session?workspaceId=ws-cache&sessionId=${sessionA}`,
      token: h.token
    })
    assert.equal(afterHardlink.status, 404, 'hard-linked session file must not be served from cache')
    assert.equal(afterHardlink.body.includes('poisoned'), false)
    rmSync(hardlinkPath, { force: true })
  }

  // 3. Replacing a cached session file with a symlink must bypass the cache and be rejected by openSessionFile.
  const targetCopy = path.join(h.userData, 'outside-copy.jsonl')
  writeFileSync(targetCopy, readFileSync(fileA))
  rmSync(fileA, { force: true })
  let createdSymlink = false
  try {
    symlinkSync(targetCopy, fileA, 'file')
    createdSymlink = true
  } catch {
    t.diagnostic('file symlinks unavailable in this environment')
  }
  if (createdSymlink) {
    const afterSymlink = await h.request({
      url: `/api/session?workspaceId=ws-cache&sessionId=${sessionA}`,
      token: h.token
    })
    assert.equal(afterSymlink.status, 404, 'symlinked session file must not be served from cache')
    rmSync(fileA, { force: true })
  }
  writeFileSync(fileA, readFileSync(targetCopy))

  // 4. Populate all four caches (sessionSnapshots, sessionSnapshotBody, lastCompressed, activityCache).
  const repopulated = await h.request({
    url: `/api/session?workspaceId=ws-cache&sessionId=${sessionB}`,
    token: h.token,
    headers: { 'accept-encoding': 'gzip' }
  })
  assert.equal(repopulated.status, 200)
  const act = await h.request({ url: '/api/activity', token: h.token })
  assert.equal(act.status, 200)
  assert.equal(cacheInternals.sessionSnapshots.size, 1)
  assert.ok(cacheInternals.sessionSnapshotBody)
  assert.ok(cacheInternals.activityCache)

  // 5. revokeDevice() must evict that device's snapshot entries and clear shared body/compressed/activity caches.
  const deviceId = h.service.status().devices[0]?.id
  assert.ok(deviceId)
  await h.service.revokeDevice(deviceId!)
  assert.equal(cacheInternals.sessionSnapshots.size, 0, 'revokeDevice must evict revoked device sessionSnapshots')
  assert.equal(cacheInternals.sessionSnapshotBody, null, 'revokeDevice must clear sessionSnapshotBody')
  assert.equal(cacheInternals.lastCompressed, null, 'revokeDevice must clear lastCompressed')
  assert.equal(cacheInternals.activityCache, null, 'revokeDevice must clear activityCache')

  // 6. stopServer() and dispose() must also clear all four caches.
  cacheInternals.server = { close: (cb) => cb(), closeAllConnections: () => {} }
  cacheInternals.sessionSnapshots.set('dev|file', { identity: '1', messages: [], safe: [], truncated: false })
  cacheInternals.sessionSnapshotBody = { signature: 'sig', body: '{}' }
  cacheInternals.lastCompressed = { body: '{}', compressed: Buffer.from('x') }
  cacheInternals.activityCache = { at: Date.now(), signature: 's', core: '{}', body: '{}', etag: '"e"' }
  await cacheInternals.stopServer()
  assert.equal(cacheInternals.sessionSnapshots.size, 0)
  assert.equal(cacheInternals.sessionSnapshotBody, null)
  assert.equal(cacheInternals.lastCompressed, null)
  assert.equal(cacheInternals.activityCache, null)

  cacheInternals.sessionSnapshots.set('dev|file', { identity: '1', messages: [], safe: [], truncated: false })
  cacheInternals.sessionSnapshotBody = { signature: 'sig', body: '{}' }
  cacheInternals.lastCompressed = { body: '{}', compressed: Buffer.from('x') }
  cacheInternals.activityCache = { at: Date.now(), signature: 's', core: '{}', body: '{}', etag: '"e"' }
  await h.service.dispose()
  assert.equal(cacheInternals.sessionSnapshots.size, 0)
  assert.equal(cacheInternals.sessionSnapshotBody, null)
  assert.equal(cacheInternals.lastCompressed, null)
  assert.equal(cacheInternals.activityCache, null)
})
