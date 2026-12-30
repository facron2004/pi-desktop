import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { mkdtempSync, existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  clearDownloadedInstaller,
  clearStaleDownloads,
  downloadAppInstaller,
  findDownloadedInstaller,
  launchAppInstaller,
  pruneDownloadedInstaller,
  readDownloadedInstaller,
  supportsAppUpdate
} from '../src/main/app-update-installer'
import {
  APP_UPDATE_RECHECK_MS,
  appUpdateCheckDue,
  appUpdateCheckedAt,
  appUpdateInstall,
  applyAppUpdate,
  availableAppUpdate,
  checkForAppUpdates,
  lastAppUpdateCheck,
  noteAppReleaseStatus,
  noteAppUpdateCheck,
  noteAppUpdateChecked,
  noteAppUpdateCheckFailed,
  notePiCliUpdateCheckFailed,
  piCliUpdateCheckDue,
  PI_CLI_UPDATE_RECHECK_MS,
  UPDATE_CHECK_RETRY_MS,
  noteAppUpdateProgress,
  notePiCliUpdate,
  notePiCliUpdateChecked,
  piCliUpdate,
  piCliUpdateCheckedAt,
  restoreDownloadedAppUpdate,
  restorePersistedAppUpdate,
  restoreUpdateCheckStamps,
  resetUpdateCheckClocks,
  runAutomaticAppUpdateCheck,
  runAutomaticPiCliUpdateCheck,
  startAppUpdateDownload,
  subscribeAppUpdateCheck,
  subscribeAvailableAppUpdate,
  subscribePiCliUpdate,
  appUpdateResultNotice,
  dismissAppUpdateResult,
  subscribeAppUpdateResult
} from '../src/renderer/src/lib/app-update'
import {
  clearUpdateState,
  noteUpdateCheckStamp,
  readUpdateCheckStamps,
  readUpdateState,
  readUpdateStateForVersion,
  UPDATE_CHECK_STAMPS_FILE,
  writeUpdateState
} from '../src/main/update-state'
import {
  APP_RELEASE_PAGE_URL,
  checkAppVersion,
  fetchInstallerBytes,
  fetchLatestAppVersion,
  isNewerVersion
} from '../src/main/app-updates'
import {
  persistAppReleaseUpdateState,
  persistPiCliUpdateState
} from '../src/main/ipc'

test('reads and normalizes the latest GitHub release redirect', async () => {
  const version = await fetchLatestAppVersion(async (url, options) => {
    assert.equal(url, APP_RELEASE_PAGE_URL)
    assert.equal(options?.method, 'HEAD')
    assert.equal(options?.redirect, 'manual')
    return new Response(null, {
      status: 302,
      headers: { location: 'https://github.com/facron2004/pi-desktop/releases/tag/v0.10.8' }
    })
  })

  assert.equal(version, '0.10.8')
})

test('compares numeric version segments', () => {
  assert.equal(isNewerVersion('0.10.10', '0.10.9'), true)
  assert.equal(isNewerVersion('0.10.7', '0.10.7'), false)
  assert.equal(isNewerVersion('0.10.6', '0.10.7'), false)
})

test('compares semantic versions with prereleases and build metadata', () => {
  assert.equal(isNewerVersion('1.5.0', '1.5.0-beta.1'), true)
  assert.equal(isNewerVersion('1.5.0-beta.11', '1.5.0-beta.2'), true)
  assert.equal(isNewerVersion('1.5.0-beta.2', '1.5.0-beta.11'), false)
  assert.equal(isNewerVersion('1.5.0+build.2', 'v1.5.0+build.1'), false)
  assert.equal(isNewerVersion('1.5.0-01', '1.5.0-beta'), false)
})

test('reports a newer app release', async () => {
  const status = await checkAppVersion('0.10.7', async () =>
    new Response(null, {
      status: 302,
      headers: { location: 'https://github.com/facron2004/pi-desktop/releases/tag/v0.10.8' }
    })
  )

  assert.deepEqual(status, { current: '0.10.7', latest: '0.10.8', hasUpdate: true })
})

test('keeps the current version and surfaces GitHub errors', async () => {
  const status = await checkAppVersion('0.10.7', async () => new Response(null, { status: 403 }))

  assert.equal(status.current, '0.10.7')
  assert.equal(status.hasUpdate, false)
  assert.match(status.error ?? '', /HTTP 403/)
})

test('rejects malformed GitHub release tags', async () => {
  await assert.rejects(
    fetchLatestAppVersion(async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'https://github.com/facron2004/pi-desktop/releases/tag/latest' }
      })
    ),
    /invalid latest release tag/
  )
})

test('rejects redirects away from the trusted GitHub host', async () => {
  await assert.rejects(
    fetchLatestAppVersion(async () =>
      new Response(null, { status: 302, headers: { location: 'https://example.com/releases/tag/v0.10.8' } })
    ),
    /unexpected release host/
  )
})

test('opens the public latest release page', () => {
  assert.equal(APP_RELEASE_PAGE_URL, 'https://github.com/facron2004/pi-desktop/releases/latest')
})

const updateBytes = Buffer.from('MZ fixture installer bytes; never executed')
const updateVersion = '0.11.2'
const fixtureAsset = (name = 'Pi.Desktop-0.11.2-x64.exe') => ({
  name, size: updateBytes.length, digest: `sha256:${createHash('sha256').update(updateBytes).digest('hex')}`
})
const fixtureRelease = (assets = [fixtureAsset()]) => ({ tag_name: 'v0.11.2', draft: false, prerelease: false, assets })
const downloadOptions = (directory: string, fetcher: typeof fetch, onProgress = (_progress: unknown) => {}) => ({
  directory, fetcher, currentVersion: '0.11.1', arch: 'x64', onProgress
})

test('downloads the matching architecture, verifies its hash and reports completion', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pi-app-update-'))
  const calls: string[] = []
  const progress: { percent: number }[] = []
  try {
    const fetcher: typeof fetch = async (url) => {
      calls.push(String(url))
      return calls.length === 1
        ? Response.json(fixtureRelease([fixtureAsset('Pi.Desktop-0.11.2.exe'), fixtureAsset('Pi.Desktop-0.11.2-arm64.exe'), fixtureAsset()]))
        : new Response(updateBytes)
    }
    const installer = await downloadAppInstaller(updateVersion, downloadOptions(directory, fetcher, (value) => progress.push(value as { percent: number })))
    assert.equal(calls[0], 'https://api.github.com/repos/facron2004/pi-desktop/releases/tags/v0.11.2')
    assert.equal(calls[1], 'https://github.com/facron2004/pi-desktop/releases/download/v0.11.2/Pi.Desktop-0.11.2-x64.exe')
    assert.deepEqual(await readFile(installer), updateBytes)
    assert.deepEqual(await readdir(directory), ['installer.exe', 'installer.json'])
    assert.equal(progress[0]?.percent, 0)
    assert.equal(progress.at(-1)?.percent, 100)
    assert.ok(progress.every((sample, i) => !i || sample.percent >= progress[i - 1]!.percent))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

for (const [name, bytes, pattern] of [
  ['corrupt', Buffer.from('X'.repeat(updateBytes.length)), /verification/],
  ['truncated', updateBytes.subarray(0, 4), /verification/],
  ['oversized', Buffer.concat([updateBytes, Buffer.from('extra')]), /larger than expected/]
] as const) {
  test(`rejects a ${name} installer without replacing the cached verified file`, async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'pi-app-update-'))
    try {
      await writeFile(path.join(directory, 'installer.exe'), 'previous verified installer')
      let requests = 0
      const fetcher: typeof fetch = async () => ++requests === 1 ? Response.json(fixtureRelease()) : new Response(bytes)
      await assert.rejects(downloadAppInstaller(updateVersion, downloadOptions(directory, fetcher)), pattern)
      assert.equal(await readFile(path.join(directory, 'installer.exe'), 'utf8'), 'previous verified installer')
      assert.deepEqual(await readdir(directory), ['installer.exe'])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
}

test('reads the installer size from the public download URL, not the REST API', async () => {
  const calls: string[] = []
  const bytes = await fetchInstallerBytes('0.11.2', 'x64', (async (url, init) => {
    calls.push(String(url))
    assert.equal(init?.method, 'HEAD')
    assert.equal(init?.redirect, 'follow')
    return new Response(null, { status: 200, headers: { 'content-length': '123456' } })
  }) as typeof fetch)

  assert.equal(bytes, 123456)
  assert.equal(
    calls[0],
    'https://github.com/facron2004/pi-desktop/releases/download/v0.11.2/Pi.Desktop-0.11.2-x64.exe'
  )
  assert.ok(!calls.some((url) => url.startsWith('https://api.github.com/')), 'the size read touched the REST API')
})

test('a hanging installer probe costs one deadline, and the version still answers', async (t) => {
  // `AbortSignal.timeout` arms an unref'd timer, so a probe that waits only
  // for the abort lets the event loop drain before the deadline fires. This is
  // the same one deadline, carried by a timer that can always fire.
  const controller = new AbortController()
  const deadline = controller.signal
  const timer = setTimeout(() => controller.abort(), 500)
  t.after(() => clearTimeout(timer))
  let probes = 0
  const status = await checkAppVersion(
    '0.10.7',
    (async (url, init) => {
      if (String(url) === APP_RELEASE_PAGE_URL) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://github.com/facron2004/pi-desktop/releases/tag/v0.10.8' }
        })
      }
      probes += 1
      // The probe must ride the caller's one deadline; a per-candidate timeout
      // is the check that used to hold the update button for ~48 seconds.
      assert.equal(init?.signal, deadline)
      return new Promise<Response>((_resolve, reject) => {
        // A slow runner can spend the whole 50 ms between creating the signal
        // and reaching this mock; the abort event has already fired by then,
        // and a listener attached after it would never reject.
        if (init?.signal?.aborted) {
          reject(new DOMException('This operation was aborted', 'AbortError'))
          return
        }
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('This operation was aborted', 'AbortError'))
        }, { once: true })
      })
    }) as typeof fetch,
    deadline
  )

  // The size is optional: the version reading is the answer and it survives.
  assert.deepEqual(status, { current: '0.10.7', latest: '0.10.8', hasUpdate: true })
  assert.equal(probes, 1, 'after the deadline no further candidate was probed')
})

test('every installer candidate shares the one deadline', async () => {
  const deadline = AbortSignal.timeout(1_000)
  const signals = new Set<AbortSignal>()
  const bytes = await fetchInstallerBytes('0.11.2', 'x64', (async (_url, init) => {
    const signal = init?.signal
    assert.ok(signal)
    signals.add(signal)
    return new Response(null, { status: 404 })
  }) as typeof fetch, deadline)

  assert.equal(bytes, undefined)
  assert.equal(signals.size, 1, 'each candidate started its own timeout')
  assert.equal([...signals][0], deadline)
})

test('a rate-limited release API falls back to the public downloads and checksums', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pi-app-update-'))
  const calls: string[] = []
  const digest = createHash('sha256').update(updateBytes).digest('hex')
  try {
    const fetcher: typeof fetch = async (url, init) => {
      const href = String(url)
      calls.push(href)
      if (href.startsWith('https://api.github.com/')) {
        return new Response('rate limit exceeded', {
          status: 403,
          headers: { 'x-ratelimit-remaining': '0' }
        })
      }
      if (href.endsWith('/SHA256SUMS.txt')) {
        return new Response(`${digest}  Pi.Desktop-0.11.2-x64.exe\n`)
      }
      if (init?.method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: { 'content-length': String(updateBytes.length) }
        })
      }
      return new Response(updateBytes)
    }
    const installer = await downloadAppInstaller(updateVersion, downloadOptions(directory, fetcher))
    assert.deepEqual(await readFile(installer), updateBytes)
    assert.ok(calls.includes('https://github.com/facron2004/pi-desktop/releases/download/v0.11.2/SHA256SUMS.txt'))
    assert.equal(
      calls.filter((url) => !url.startsWith('https://api.github.com/')).length,
      3,
      'the fallback should read the checksums, HEAD the asset and download it once'
    )
    const stored = readDownloadedInstaller(directory, '0.11.1')
    assert.equal(stored?.digest, `sha256:${digest}`)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a release API 500 is an error, not a reason to read public files', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pi-app-update-'))
  const calls: string[] = []
  try {
    const fetcher: typeof fetch = async (url) => {
      calls.push(String(url))
      return new Response(null, { status: 503 })
    }
    await assert.rejects(
      downloadAppInstaller(updateVersion, downloadOptions(directory, fetcher)),
      /HTTP 503/
    )
    assert.equal(calls.length, 1, 'a server error must not fall back')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('rejects old versions, traversal, unsupported architectures and unsigned metadata before downloading', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pi-app-update-'))
  let requests = 0
  const fetcher: typeof fetch = async () => {
    requests++
    return Response.json(fixtureRelease([{ ...fixtureAsset(), digest: '' }]))
  }
  try {
    for (const version of ['0.11.1', '0.11.0', '../installer', '1.2.3/other', '9'.repeat(100)]) {
      await assert.rejects(downloadAppInstaller(version, downloadOptions(directory, fetcher)), /not a newer release/)
    }
    await assert.rejects(downloadAppInstaller(updateVersion, { ...downloadOptions(directory, fetcher), arch: 'ia32' }), /architecture/)
    assert.equal(requests, 0)
    await assert.rejects(downloadAppInstaller(updateVersion, downloadOptions(directory, fetcher)), /No verified installer/)
    assert.equal(requests, 1)
    assert.deepEqual(await readdir(directory), [])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('rejects release errors and a mismatched release tag', async () => {
  const options = downloadOptions(tmpdir(), async () => new Response(null, { status: 503 }))
  await assert.rejects(downloadAppInstaller(updateVersion, options), /HTTP 503/)
  await assert.rejects(downloadAppInstaller(updateVersion, { ...options, fetcher: async () => Response.json({ ...fixtureRelease(), tag_name: 'v0.11.3' }) }), /release is invalid/)
})

test('uses the universal installer when an architecture-specific asset is absent', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pi-app-update-'))
  const urls: string[] = []
  try {
    const fetcher: typeof fetch = async (url) => {
      urls.push(String(url))
      return urls.length === 1 ? Response.json(fixtureRelease([fixtureAsset('Pi.Desktop-0.11.2.exe')])) : new Response(updateBytes)
    }
    await downloadAppInstaller(updateVersion, { ...downloadOptions(directory, fetcher), arch: 'arm64' })
    assert.ok(urls[1]?.endsWith('/Pi.Desktop-0.11.2.exe'))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a failed installer response creates no executable', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pi-app-update-'))
  let requests = 0
  try {
    const fetcher: typeof fetch = async () => ++requests === 1 ? Response.json(fixtureRelease()) : new Response(null, { status: 404 })
    await assert.rejects(downloadAppInstaller(updateVersion, downloadOptions(directory, fetcher)), /HTTP 404/)
    assert.deepEqual(await readdir(directory), [])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('automatic installation requires an installed Windows build', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pi-app-update-'))
  try {
    const executable = path.join(directory, 'Pi Desktop.exe')
    await writeFile(executable, 'exe')
    await writeFile(path.join(directory, 'install.json'), '{}')
    assert.equal(supportsAppUpdate(true, 'win32', executable), false)
    await writeFile(path.join(directory, 'Uninstall Pi Desktop.exe'), '')
    assert.equal(supportsAppUpdate(true, 'win32', executable), true)
    await rm(path.join(directory, 'Uninstall Pi Desktop.exe'))
    await writeFile(path.join(directory, 'install.json'), JSON.stringify({ version: '1.0.0', installDir: directory }))
    assert.equal(supportsAppUpdate(true, 'win32', executable), true)
    assert.equal(supportsAppUpdate(false, 'win32', executable), false)
    assert.equal(supportsAppUpdate(true, 'darwin', executable), false)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('launches the verified setup file without a shell and with restart flags', async () => {
  const child = Object.assign(new EventEmitter(), { unref() {} })
  const spawnProcess = ((file, args, options) => {
    assert.equal(file, 'C:/verified update/installer.exe')
    assert.deepEqual(args, ['--updated', '/S', '--force-run', `--install-dir=${path.dirname(process.execPath)}`])
    assert.deepEqual(options, { detached: true, stdio: 'ignore', windowsHide: true })
    queueMicrotask(() => child.emit('spawn'))
    return child
  }) as Parameters<typeof launchAppInstaller>[1]
  await launchAppInstaller('C:/verified update/installer.exe', spawnProcess)
  const failed = ((..._args: unknown[]) => {
    queueMicrotask(() => child.emit('error', new Error('EACCES')))
    return child
  }) as Parameters<typeof launchAppInstaller>[1]
  await assert.rejects(launchAppInstaller('C:/verified update/installer.exe', failed), /EACCES/)
})

test('a restart with no stored reading adds nothing', async () => {
  const previousWindow = globalThis.window
  const target = new EventTarget()
  Object.assign(globalThis, { window: Object.assign(target, { pi: { app: { updateState: async () => null } } }) })
  try {
    await restorePersistedAppUpdate()
    assert.equal(lastAppUpdateCheck(), null)
    assert.equal(availableAppUpdate(), null)
  } finally {
    Object.assign(globalThis, { window: previousWindow })
  }
})

test('the startup cache restores a release and a late cache read preserves a newer check', async () => {
  const previousWindow = globalThis.window
  const target = new EventTarget()
  const state = {
    app: { current: '0.11.1', latest: '0.11.2', hasUpdate: true },
    piCli: { current: '1.5.0', latest: '1.5.2', hasUpdate: true },
    checkedAt: 1730000000000
  }
  let resolveDelayed!: (value: typeof state) => void
  const delayedState = new Promise<typeof state>((resolve) => { resolveDelayed = resolve })
  let reads = 0
  const bridge = { app: { updateState: async () => ++reads === 1 ? delayedState : state } }
  Object.assign(globalThis, { window: Object.assign(target, { pi: bridge }) })
  try {
    const delayedRestore = restorePersistedAppUpdate()
    await restorePersistedAppUpdate()
    assert.deepEqual(availableAppUpdate(), { current: '0.11.1', latest: '0.11.2' })
    assert.deepEqual(lastAppUpdateCheck()?.app, state.app)
    // The pair the check stored rides along, so the About page's CLI row is the
    // reading that was actually fetched instead of an invented one.
    assert.deepEqual(piCliUpdate(), { current: '1.5.0', latest: '1.5.2', hasUpdate: true })

    const fresh = {
      app: { current: '0.11.1', latest: '0.11.3', hasUpdate: true },
      piCli: { current: '1.5.2', latest: '1.5.3', hasUpdate: true }
    }
    noteAppUpdateCheck(fresh)
    resolveDelayed(state)
    await delayedRestore
    assert.equal(lastAppUpdateCheck(), fresh)
    assert.equal(availableAppUpdate()?.latest, '0.11.3')
    // A late restore must not put yesterday's CLI reading back over the live one.
    assert.deepEqual(piCliUpdate(), fresh.piCli)
    await restorePersistedAppUpdate()
    assert.equal(reads, 2)
  } finally {
    Object.assign(globalThis, { window: previousWindow })
  }
})

test('a manual check says "you are current" once, and an update only lights the button', async () => {
  const previousWindow = globalThis.window
  const current = { app: { current: '0.11.13', hasUpdate: false }, piCli: { current: '1.6.0', hasUpdate: false } }
  const newer = { app: { current: '0.11.13', latest: '0.11.14', hasUpdate: true }, piCli: { current: '1.6.0', hasUpdate: false } }
  let next: unknown = current
  const bridge = { app: { checkUpdate: async () => next } }
  Object.assign(globalThis, { window: Object.assign(new EventTarget(), { pi: bridge }) })
  const notices: unknown[] = []
  const unsubscribe = subscribeAppUpdateResult((notice) => notices.push(notice))
  try {
    dismissAppUpdateResult()
    await checkForAppUpdates()
    assert.deepEqual(appUpdateResultNotice(), { kind: 'current', current: '0.11.13' })
    assert.deepEqual(notices.at(-1), { kind: 'current', current: '0.11.13' })
    dismissAppUpdateResult()
    assert.equal(appUpdateResultNotice(), null)

    // A release to install belongs on the sidebar button: no notice, and one
    // that is already showing is dismissed.
    next = newer
    await checkForAppUpdates()
    assert.equal(appUpdateResultNotice(), null)

    // A check that could not answer says so instead of passing silently.
    next = { app: { current: '0.11.13', hasUpdate: false, error: 'offline' }, piCli: { current: '1.6.0', hasUpdate: false } }
    await checkForAppUpdates()
    assert.deepEqual(appUpdateResultNotice(), { kind: 'error', error: 'offline' })
  } finally {
    unsubscribe()
    dismissAppUpdateResult()
    Object.assign(globalThis, { window: previousWindow })
  }
})

test('a manual check that finds the app current names the built-in CLI update', async () => {
  const previousWindow = globalThis.window
  const result = {
    app: { current: '0.11.13', hasUpdate: false },
    piCli: { current: '1.6.0', latest: '1.6.1', hasUpdate: true }
  }
  const bridge = { app: { checkUpdate: async () => result } }
  Object.assign(globalThis, { window: Object.assign(new EventTarget(), { pi: bridge }) })
  try {
    dismissAppUpdateResult()
    await checkForAppUpdates()
    // "Up to date" is only half the answer: the agent is old, and the About
    // page is where it is upgraded. The notice must say so.
    assert.deepEqual(appUpdateResultNotice(), {
      kind: 'current',
      current: '0.11.13',
      piCli: { current: '1.6.0', latest: '1.6.1' }
    })
    // A CLI check that failed, or found nothing, leaves no version to name.
    bridge.app.checkUpdate = async () => ({
      app: { current: '0.11.13', hasUpdate: false },
      piCli: { current: '1.6.0', hasUpdate: false, error: 'offline' }
    })
    await checkForAppUpdates()
    assert.deepEqual(appUpdateResultNotice(), { kind: 'current', current: '0.11.13' })
  } finally {
    dismissAppUpdateResult()
    Object.assign(globalThis, { window: previousWindow })
  }
})

test('a manual check shares one request, publishes the reading and stays retryable', async () => {
  const previousWindow = globalThis.window
  const target = new EventTarget()
  const readings: unknown[] = []
  const result = { app: { current: '0.11.1', latest: '0.11.2', hasUpdate: true }, piCli: { current: '1.5.0', hasUpdate: false } }
  let calls = 0
  let resolve!: (value: typeof result) => void
  const pending = new Promise<typeof result>((done) => { resolve = done })
  const bridge = { app: { checkUpdate: () => { calls++; return pending } } }
  Object.assign(globalThis, { window: Object.assign(target, { pi: bridge }) })
  const unsubscribe = subscribeAvailableAppUpdate((next) => readings.push(next))
  try {
    const first = checkForAppUpdates()
    assert.equal(checkForAppUpdates(), first)
    resolve(result)
    await first
    assert.equal(calls, 1)
    // The answer goes to the sidebar button — no dialog event on the window.
    assert.deepEqual(readings.at(-1), { current: '0.11.1', latest: '0.11.2' })
    // A failed check keeps the last good reading rather than replacing it.
    bridge.app.checkUpdate = () => Promise.reject(new Error('offline'))
    await assert.rejects(checkForAppUpdates(), /offline/)
    assert.deepEqual(availableAppUpdate(), { current: '0.11.1', latest: '0.11.2' })
    bridge.app.checkUpdate = async () => result
    await checkForAppUpdates()
    assert.deepEqual(readings.at(-1), { current: '0.11.1', latest: '0.11.2' })
    // The manual result is kept in full, not just the sidebar's summary.
    assert.equal(lastAppUpdateCheck(), result)
  } finally {
    unsubscribe()
    Object.assign(globalThis, { window: previousWindow })
  }
})

test('a persisted check survives resubscribing and a failed check keeps it', () => {
  const seen: unknown[] = []
  const result = {
    app: { current: '0.11.1', latest: '0.11.2', hasUpdate: true },
    piCli: { current: '1.5.0', hasUpdate: false }
  }
  const stop = subscribeAppUpdateCheck((value) => seen.push(value))
  try {
    noteAppUpdateCheck(result)
    assert.equal(lastAppUpdateCheck(), result)
    // Closing and reopening settings is a fresh subscriber that reads
    // lastAppUpdateCheck() on mount; the version is still there.
    const stopReopened = subscribeAppUpdateCheck(() => {})
    assert.equal(lastAppUpdateCheck(), result)
    stopReopened()
    // A network failure keeps the last good reading; a check that says the
    // running version is current clears it.
    noteAppUpdateCheck({
      app: { current: '0.11.1', hasUpdate: false, error: 'offline' },
      piCli: { current: '1.5.0', hasUpdate: false }
    })
    assert.equal(lastAppUpdateCheck(), result)
    const current = { app: { current: '0.11.2', hasUpdate: false }, piCli: { current: '1.5.0', hasUpdate: false } }
    noteAppUpdateCheck(current)
    assert.equal(lastAppUpdateCheck(), current)
    assert.deepEqual(seen, [result, current])
  } finally {
    stop()
  }
})

test('an app release is remembered for the sidebar and a failed check keeps it', () => {
  const seen: Array<{ latest: string } | null> = []
  const stop = subscribeAvailableAppUpdate((update) => seen.push(update ? { latest: update.latest } : null))
  try {
    noteAppUpdateCheck({
      app: { current: '0.11.5', latest: '0.12.0', hasUpdate: true },
      piCli: { current: '1.5.0', hasUpdate: false }
    })
    assert.deepEqual(availableAppUpdate(), { current: '0.11.5', latest: '0.12.0' })
    noteAppUpdateCheck({
      app: { current: '0.11.5', hasUpdate: false, error: 'offline' },
      piCli: { current: '1.5.0', hasUpdate: false }
    })
    assert.equal(availableAppUpdate()?.latest, '0.12.0')
    noteAppUpdateCheck({
      app: { current: '0.12.0', latest: '0.12.0', hasUpdate: false },
      piCli: { current: '1.5.0', hasUpdate: false }
    })
    assert.equal(availableAppUpdate(), null)
    assert.deepEqual(seen, [{ latest: '0.12.0' }, null])
  } finally {
    stop()
  }
})


test('the bundled CLI keeps its own reading, whatever the app release says', () => {
  // A clean slot: the checks above already filled it.
  notePiCliUpdate({ current: '1.5.0', hasUpdate: false })
  const seen: Array<boolean | undefined> = []
  const stop = subscribePiCliUpdate((status) => seen.push(status?.hasUpdate))
  try {
    notePiCliUpdate({ current: '1.5.0', latest: '1.5.2', hasUpdate: true })
    assert.deepEqual(piCliUpdate(), { current: '1.5.0', latest: '1.5.2', hasUpdate: true })
    // A check that cannot reach npm keeps the reading it already has: the About
    // page must not lose a newer CLI because the machine went offline.
    notePiCliUpdate({ current: '1.5.0', hasUpdate: false, error: 'offline' })
    // The last good version stays on screen, and the failure is published so the
    // About page can say the check did not answer.
    assert.equal(piCliUpdate()?.hasUpdate, true)
    assert.equal(piCliUpdate()?.error, 'offline')
    // A full check answers both questions, so it refreshes this slot too — the
    // app half being current says nothing about the agent.
    noteAppUpdateCheck({
      app: { current: '0.11.5', hasUpdate: false },
      piCli: { current: '1.5.2', hasUpdate: false }
    })
    assert.deepEqual(piCliUpdate(), { current: '1.5.2', hasUpdate: false })
    assert.deepEqual(seen, [true, true, false])
  } finally {
    stop()
  }
})

test('the update reading survives a restart on disk', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-desktop-update-state-'))
  try {
    // Nothing checked yet: no reading.
    assert.equal(readUpdateState(dir), null)

    writeUpdateState(dir, {
      app: { current: '0.11.1', latest: '0.11.2', hasUpdate: true, installerBytes: 42 },
      checkedAt: 1730000000000
    })
    const stored = readUpdateState(dir)
    assert.deepEqual(stored?.app, { current: '0.11.1', latest: '0.11.2', hasUpdate: true, installerBytes: 42 })
    assert.equal(stored?.checkedAt, 1730000000000)

    // A corrupt file is treated as no reading at all, so a broken file never
    // keeps the app from checking again.
    writeFileSync(path.join(dir, 'update-state.json'), '{ not json', 'utf8')
    assert.equal(readUpdateState(dir), null)

    // A reading without a version is not a reading.
    writeFileSync(path.join(dir, 'update-state.json'), JSON.stringify({ checkedAt: 1 }), 'utf8')
    assert.equal(readUpdateState(dir), null)

    // The running version being the newest one clears the stored reading.
    writeUpdateState(dir, { app: { current: '0.11.1', latest: '0.11.1', hasUpdate: false }, checkedAt: 1 })
    clearUpdateState(dir)
    assert.equal(readUpdateState(dir), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the stored reading keeps both halves the check reported', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-desktop-update-pair-'))
  try {
    writeUpdateState(dir, {
      app: { current: '0.11.1', latest: '0.11.2', hasUpdate: true },
      piCli: { current: '1.5.0', latest: '1.5.2', hasUpdate: true },
      checkedAt: 1730000000000
    })
    const restored = readUpdateStateForVersion(dir, '0.11.1')
    // A restored app release must not be paired with an invented Pi CLI
    // reading: the About page shows both, and only one of them is a guess.
    assert.deepEqual(restored?.piCli, { current: '1.5.0', latest: '1.5.2', hasUpdate: true })
    // A malformed Pi CLI half is dropped without discarding the app half.
    writeFileSync(
      path.join(dir, 'update-state.json'),
      JSON.stringify({
        app: { current: '0.11.1', latest: '0.11.2', hasUpdate: true },
        piCli: { hasUpdate: true },
        checkedAt: 1
      }),
      'utf8'
    )
    const partial = readUpdateStateForVersion(dir, '0.11.1')
    assert.equal(partial?.app?.latest, '0.11.2')
    assert.equal(partial?.piCli, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a reading from another version is not restored', () => {  const dir = mkdtempSync(path.join(tmpdir(), 'pi-desktop-update-version-'))
  try {
    // A reading taken while 0.11.1 was running.
    writeUpdateState(dir, {
      app: { current: '0.11.1', latest: '0.11.2', hasUpdate: true },
      checkedAt: 1730000000000
    })
    // The same version is still running: the reading applies.
    assert.equal(readUpdateStateForVersion(dir, '0.11.1')?.app?.latest, '0.11.2')
    // The app was updated to 0.11.2: the stored release is now the running
    // one, so there is nothing to offer and the reading must not be restored.
    assert.equal(readUpdateStateForVersion(dir, '0.11.2'), null)
    assert.equal(readUpdateStateForVersion(dir, '0.12.0'), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a reading that is not newer than the running version is not restored', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-desktop-update-stale-'))
  try {
    writeUpdateState(dir, {
      app: { current: '0.11.1', latest: '0.11.1', hasUpdate: false },
      checkedAt: 1730000000000
    })
    assert.equal(readUpdateStateForVersion(dir, '0.11.1'), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

const downloadFixture = () => {
  const calls: string[] = []
  // Route on the URL rather than the call count: a test may download twice,
  // and the release document is only ever the API answer.
  const fetcher: typeof fetch = async (url) => {
    calls.push(String(url))
    return String(url).startsWith('https://api.github.com/')
      ? Response.json(fixtureRelease())
      : new Response(updateBytes)
  }
  return { calls, fetcher }
}

test('a finished download is remembered for the next run', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pi-app-update-'))
  try {
    const { fetcher } = downloadFixture()
    const installer = await downloadAppInstaller(updateVersion, downloadOptions(directory, fetcher))
    const stored = readDownloadedInstaller(directory, '0.11.1')
    assert.equal(stored?.version, '0.11.2')
    assert.equal(stored?.bytes, updateBytes.length)
    assert.equal(stored?.path, installer)
    // Only an installer newer than the running version is offered, and only
    // for the exact release a check would name.
    assert.equal(findDownloadedInstaller(directory, '0.11.2', '0.11.1')?.path, installer)
    assert.equal(findDownloadedInstaller(directory, '0.11.3', '0.11.1'), undefined)
    // After the update the stored installer is the running one: not offered.
    assert.equal(readDownloadedInstaller(directory, '0.11.2'), undefined)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a finished download is reused without touching the network', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pi-app-update-'))
  try {
    const { fetcher } = downloadFixture()
    const installer = await downloadAppInstaller(updateVersion, downloadOptions(directory, fetcher))
    const progress: number[] = []
    const offline: typeof fetch = async () => {
      throw new Error('the cached installer must not be downloaded again')
    }
    const reused = await downloadAppInstaller(
      updateVersion,
      downloadOptions(directory, offline, (value) => progress.push((value as { percent: number }).percent))
    )
    assert.equal(reused, installer)
    assert.deepEqual(progress, [100])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a same-size corrupt cached installer is downloaded again', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pi-app-update-'))
  try {
    const initial = downloadFixture()
    const installer = await downloadAppInstaller(updateVersion, downloadOptions(directory, initial.fetcher))
    await writeFile(installer, Buffer.alloc(updateBytes.length))

    await assert.rejects(downloadAppInstaller(updateVersion, downloadOptions(directory, async () => {
      throw new Error('offline')
    })), /offline/)
    const retry = downloadFixture()
    assert.equal(await downloadAppInstaller(updateVersion, downloadOptions(directory, retry.fetcher)), installer)
    assert.equal(retry.calls.length, 2, 'the corrupt installer must be replaced')
    assert.deepEqual(await readFile(installer), updateBytes)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a legacy installer record is verified once without downloading the file again', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pi-app-update-'))
  try {
    const installer = path.join(directory, 'installer.exe')
    await writeFile(installer, updateBytes)
    await writeFile(path.join(directory, 'installer.json'), JSON.stringify({
      version: updateVersion, bytes: updateBytes.length
    }))
    const { fetcher, calls } = downloadFixture()
    assert.equal(await downloadAppInstaller(updateVersion, downloadOptions(directory, fetcher)), installer)
    assert.equal(calls.length, 1, 'legacy bytes need the published digest')
    assert.equal(await downloadAppInstaller(updateVersion, downloadOptions(directory, async () => {
      throw new Error('a verified legacy installer must work offline after migration')
    })), installer)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a record and its installer are dropped when they no longer match', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pi-app-update-'))
  try {
    const { fetcher } = downloadFixture()
    await downloadAppInstaller(updateVersion, downloadOptions(directory, fetcher))
    // A truncated file is not an installer: the record is stale, so a later
    // request downloads again instead of launching a broken setup.
    await writeFile(path.join(directory, 'installer.exe'), 'truncated')
    assert.equal(readDownloadedInstaller(directory, '0.11.1'), undefined)
    await downloadAppInstaller(updateVersion, downloadOptions(directory, fetcher))
    // A record for another release is pruned; the newest release keeps its
    // verified pair.
    pruneDownloadedInstaller(directory, '0.11.3')
    assert.equal(readDownloadedInstaller(directory, '0.11.1'), undefined)
    assert.deepEqual(await readdir(directory), [])
    await downloadAppInstaller(updateVersion, downloadOptions(directory, fetcher))
    pruneDownloadedInstaller(directory, '0.11.2')
    assert.ok(findDownloadedInstaller(directory, '0.11.2', '0.11.1'))
    clearDownloadedInstaller(directory)
    assert.deepEqual(await readdir(directory), [])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

type FakeAppBridge = {
  downloadedUpdate: () => Promise<{ version: string; bytes?: number } | null>
  downloadUpdate: (version: string) => Promise<{ success: boolean; version?: string; error?: string }>
  installAppUpdate: (version: string) => Promise<{ success: boolean; version?: string; error?: string }>
  openReleasePage: () => Promise<{ success: boolean }>
  onAppUpdateProgress: (handler: (progress: unknown) => void) => () => void
}

/** A renderer window with just the update bridge; returns a restore function. */
function updateHost(overrides: Partial<FakeAppBridge> = {}): () => void {
  const previousWindow = globalThis.window
  const target = new EventTarget()
  const bridge: FakeAppBridge = {
    downloadedUpdate: async () => null,
    downloadUpdate: async (version) => ({ success: true, version }),
    installAppUpdate: async (version) => ({ success: true, version }),
    openReleasePage: async () => ({ success: true }),
    onAppUpdateProgress: () => () => {},
    ...overrides
  }
  Object.assign(globalThis, { window: Object.assign(target, { pi: { app: bridge } }) })
  return () => {
    Object.assign(globalThis, { window: previousWindow })
  }
}

/** A check that finds nothing resets every reading the module keeps. */
function resetDownloadState(): void {
  noteAppUpdateCheck({
    app: { current: '0.11.1', hasUpdate: false },
    piCli: { current: '1.5.0', hasUpdate: false }
  })
}

test('the download record follows a download and installs the stored version', async () => {
  resetDownloadState()
  const downloads: string[] = []
  let installed: string | undefined
  const stop = updateHost({
    downloadUpdate: async (version) => {
      downloads.push(version)
      return { success: true, version }
    },
    installAppUpdate: async (version) => {
      installed = version
      return { success: true, version }
    }
  })
  try {
    const pending = startAppUpdateDownload('0.12.0', { supported: true, bytes: 4096 })
    assert.equal(appUpdateInstall()?.stage, 'downloading')
    // An event from another release must not drive this ring.
    noteAppUpdateProgress({ version: '0.11.9', stage: 'downloading', percent: 90 })
    assert.equal(appUpdateInstall()?.percent, 0)
    noteAppUpdateProgress({
      version: '0.12.0',
      stage: 'downloading',
      percent: 41.6,
      transferredBytes: 1700,
      totalBytes: 4096
    })
    assert.equal(appUpdateInstall()?.percent, 42)
    assert.equal(appUpdateInstall()?.totalBytes, 4096)
    assert.equal((await pending).success, true)
    assert.equal(appUpdateInstall()?.stage, 'ready')
    assert.equal(appUpdateInstall()?.percent, 100)
    // Late events from the finished stream cannot take the ring back down.
    noteAppUpdateProgress({ version: '0.12.0', stage: 'downloading', percent: 99 })
    assert.equal(appUpdateInstall()?.stage, 'ready')
    assert.deepEqual(await applyAppUpdate(), { success: true, version: '0.12.0' })
    assert.deepEqual(downloads, ['0.12.0'])
    assert.equal(installed, '0.12.0')
  } finally {
    stop()
  }
})

test('a failed download is reported and a click can retry it', async () => {
  resetDownloadState()
  let attempts = 0
  const stop = updateHost({
    downloadUpdate: async (version) => {
      attempts += 1
      return attempts === 1 ? { success: false, error: 'offline' } : { success: true, version }
    }
  })
  try {
    const failed = await startAppUpdateDownload('0.12.1', { supported: true })
    assert.equal(failed.success, false)
    assert.equal(appUpdateInstall()?.stage, 'error')
    assert.equal(appUpdateInstall()?.error, 'offline')
    // Nothing verified is on disk, so a click cannot restart into it.
    assert.equal(await applyAppUpdate(), null)
    const retried = await startAppUpdateDownload('0.12.1', { supported: true })
    assert.equal(retried.success, true)
    assert.equal(appUpdateInstall()?.stage, 'ready')
  } finally {
    stop()
  }
})

test('a refused restart keeps the installer ready to retry', async () => {
  resetDownloadState()
  const stop = updateHost({
    installAppUpdate: async () => ({
      success: false,
      error: 'Finish or stop active tasks before updating Pi Desktop.'
    })
  })
  try {
    await startAppUpdateDownload('0.12.2', { supported: true })
    const result = await applyAppUpdate()
    assert.equal(result?.success, false)
    // The installer is still on disk: the record must stay ready, with the
    // reason the restart was refused.
    assert.equal(appUpdateInstall()?.stage, 'ready')
    assert.match(appUpdateInstall()?.error ?? '', /Finish or stop active tasks/)
  } finally {
    stop()
  }
})

test('a restart restores the downloaded installer instead of downloading again', async () => {
  resetDownloadState()
  let downloads = 0
  const stop = updateHost({
    downloadedUpdate: async () => ({ version: '0.12.3', bytes: 2048 }),
    downloadUpdate: async (version) => {
      downloads += 1
      return { success: true, version }
    }
  })
  try {
    await restoreDownloadedAppUpdate()
    assert.deepEqual(appUpdateInstall(), {
      version: '0.12.3',
      stage: 'ready',
      percent: 100,
      transferredBytes: 2048,
      totalBytes: 2048
    })
    // A check that names another release drops the restored installer.
    noteAppUpdateCheck({
      app: { current: '0.11.1', latest: '0.12.4', hasUpdate: true },
      piCli: { current: '1.5.0', hasUpdate: false }
    })
    assert.equal(appUpdateInstall(), null)
    assert.equal(downloads, 0)
  } finally {
    stop()
  }
})

test('a restore racing a live download leaves the download alone', async () => {
  resetDownloadState()
  let finishDownload: ((value: { success: boolean; version?: string }) => void) | undefined
  const stop = updateHost({
    downloadedUpdate: async () => ({ version: '0.12.4', bytes: 1 }),
    downloadUpdate: () => new Promise((resolve) => {
      finishDownload = resolve
    })
  })
  try {
    const pending = startAppUpdateDownload('0.12.5', { supported: true })
    await restoreDownloadedAppUpdate()
    assert.equal(appUpdateInstall()?.version, '0.12.5')
    assert.equal(appUpdateInstall()?.stage, 'downloading')
    finishDownload?.({ success: true, version: '0.12.5' })
    await pending
    assert.equal(appUpdateInstall()?.stage, 'ready')
  } finally {
    stop()
  }
})

test('a build without self-update opens the release page instead of downloading', async () => {
  resetDownloadState()
  let opened = 0
  const stop = updateHost({
    downloadUpdate: async () => {
      throw new Error('a portable build must not download an installer')
    },
    openReleasePage: async () => {
      opened += 1
      return { success: true }
    }
  })
  try {
    const result = await startAppUpdateDownload('0.13.0', { supported: false })
    assert.equal(result.success, true)
    assert.equal(opened, 1)
    assert.equal(appUpdateInstall(), null)
  } finally {
    stop()
  }
})

test('a failed check keeps a downloaded installer the reader can still restart into', async () => {
  resetDownloadState()
  const stop = updateHost({ downloadedUpdate: async () => ({ version: '0.12.0', bytes: 4096 }) })
  try {
    // A verified installer from an earlier run, put back at startup.
    await restoreDownloadedAppUpdate()
    assert.equal(appUpdateInstall()?.stage, 'ready')
    assert.equal(availableAppUpdate(), null, 'no check has offered the release in this run')

    // The check that follows cannot reach GitHub. A failure says nothing about
    // the bytes already on disk, so "restart to install" must survive it.
    noteAppUpdateCheck({
      app: { current: '0.11.1', hasUpdate: false, error: 'offline' },
      piCli: { current: '1.5.0', hasUpdate: false }
    })
    assert.equal(availableAppUpdate(), null)
    assert.equal(appUpdateInstall()?.stage, 'ready', 'a failed check dropped the downloaded installer')
  } finally {
    stop()
    resetDownloadState()
  }
})

test('a staging folder left by a killed download is swept, a live one is kept', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'pi-desktop-update-staging-'))
  try {
    const stale = path.join(directory, 'download-killed')
    const live = path.join(directory, 'download-running')
    const slowLive = path.join(directory, 'download-slow-windows')
    mkdirSync(stale)
    mkdirSync(live)
    mkdirSync(slowLive)
    const staleFile = path.join(stale, 'installer.exe')
    const slowLiveFile = path.join(slowLive, 'installer.exe')
    writeFileSync(staleFile, 'half a setup file', 'utf8')
    writeFileSync(path.join(live, 'installer.exe'), 'half a setup file', 'utf8')
    writeFileSync(slowLiveFile, 'streaming bytes', 'utf8')
    // Two hours old: both folder and partial file have stopped updating.
    const old = new Date(Date.now() - 2 * 60 * 60_000)
    utimesSync(staleFile, old, old)
    utimesSync(stale, old, old)
    // Simulate Windows NTFS where folder mtime stays old while installer.exe keeps updating.
    utimesSync(slowLive, old, old)
    // The pair this sweep must not touch.
    writeFileSync(path.join(directory, 'installer.exe'), 'verified', 'utf8')

    clearStaleDownloads(directory)

    assert.equal(existsSync(stale), false, 'the killed download left its staging folder behind')
    assert.equal(existsSync(live), true, 'a download still running had its staging folder swept')
    assert.equal(existsSync(slowLive), true, 'a slow download with a fresh installer.exe mtime must not be swept')
    assert.equal(existsSync(path.join(directory, 'installer.exe')), true, 'the sweep ate the verified installer')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('concurrent downloadAppInstaller calls serialize via lock and reuse the verified cache', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pi-app-update-concurrent-'))
  try {
    const { fetcher, calls } = downloadFixture()
    const slowFetcher: typeof fetch = async (url, init) => {
      await new Promise((resolve) => setTimeout(resolve, 25))
      return fetcher(url, init)
    }
    const [first, second] = await Promise.all([
      downloadAppInstaller(updateVersion, downloadOptions(directory, slowFetcher)),
      downloadAppInstaller(updateVersion, downloadOptions(directory, slowFetcher))
    ])
    assert.equal(first, second)
    // One release lookup and one download for the first caller; the second
    // re-reads the published digest (no file transfer) to confirm the cache is
    // still this release's installer.
    assert.equal(calls.length, 3, 'second concurrent caller must reuse the verified cache after acquiring the lock')
    assert.deepEqual(await readdir(directory), ['installer.exe', 'installer.json'])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

/**
 * The renderer's two check schedules reset with its window, so both checks ran
 * on every launch — a GitHub release read and up to two registry fetches
 * (0.5–1.2 s each here). They are seeded from the stamps the main process keeps
 * when a check answers, so a launch inside the 12-hour interval asks nothing.
 */
test('the automatic check schedule is seeded from the stamps a launch kept', async () => {
  const previousWindow = globalThis.window
  const now = Date.now()
  const app = now - 3 * 60 * 60 * 1000
  const piCli = now - 90 * 60 * 1000
  Object.assign(globalThis, {
    window: Object.assign(new EventTarget(), {
      pi: { app: { updateCheckStamps: async () => ({ app, piCli }) } }
    })
  })
  try {
    // The clocks are module state and only ever move forward, so a test that ran
    // earlier in this suite has already answered a check. Start from nothing, or
    // the seeded stamp below cannot be the reading.
    resetUpdateCheckClocks()
    await restoreUpdateCheckStamps()
    assert.equal(appUpdateCheckedAt(), app, 'the app check was not seeded')
    assert.equal(piCliUpdateCheckedAt(), piCli, 'the CLI check was not seeded')
    // The gate `App.tsx` uses reads the seeded clock: half an hour after the
    // stamp, still inside the window, a launch asks nothing.
    assert.equal(appUpdateCheckDue(app + 30 * 60 * 1000), false, 'the seeded app reading was not the gate')
    assert.equal(appUpdateCheckDue(now), true, 'a three-hour-old reading must be asked again')
    assert.equal(piCliUpdateCheckDue(now), false, 'the CLI reading was still inside its window')
    // An attempt this session is newer than the stamp and is not overwritten.
    noteAppUpdateChecked(now)
    await restoreUpdateCheckStamps()
    assert.equal(appUpdateCheckedAt(), now, "an older stamp replaced this session's attempt")
  } finally {
    Object.assign(globalThis, { window: previousWindow })
  }
})

test('a bridge without the stamp door leaves the schedule as it was', async () => {
  const previousWindow = globalThis.window
  Object.assign(globalThis, { window: Object.assign(new EventTarget(), { pi: { app: {} } }) })
  const before = appUpdateCheckedAt()
  try {
    await restoreUpdateCheckStamps()
    assert.equal(appUpdateCheckedAt(), before, 'a missing door zeroed the schedule')
  } finally {
    Object.assign(globalThis, { window: previousWindow })
  }
})

test('the check stamps survive a launch, and a corrupt file is no stamp', (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'pi-update-stamps-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  assert.deepEqual(readUpdateCheckStamps(directory), {}, 'an empty folder reported a stamp')
  const at = Date.now() - 60_000
  noteUpdateCheckStamp(directory, 'piCli', at)
  assert.deepEqual(readUpdateCheckStamps(directory), { piCli: at })
  // The two checks are separate: one answer must not move the other's clock.
  noteUpdateCheckStamp(directory, 'app', at + 1)
  assert.deepEqual(readUpdateCheckStamps(directory), { app: at + 1, piCli: at })
  // A broken file means "no stamp": the next launch asks rather than trusting it.
  writeFileSync(path.join(directory, UPDATE_CHECK_STAMPS_FILE), '{"app":', 'utf8')
  assert.deepEqual(readUpdateCheckStamps(directory), {})
})

/**
 * The window the automatic check actually uses. A twelve-hour window shared with
 * the launch meant a morning check hid every release published before an evening
 * launch, so only the manual entries (Help -> Check for updates, the About page)
 * ever found one.
 */
test('an app reading older than its window asks again, and a failure retries in minutes', () => {
  const now = Date.now()
  assert.equal(APP_UPDATE_RECHECK_MS, 60 * 60 * 1000, 'the app check window drifted from an hour')
  assert.ok(PI_CLI_UPDATE_RECHECK_MS > APP_UPDATE_RECHECK_MS, 'the CLI must stay the slower check')

  // A fresh answer covers a launch, however often the app is restarted.
  noteAppUpdateChecked(now - 30 * 60 * 1000)
  assert.equal(appUpdateCheckDue(now), false, 'a half-hour-old reading asked again')

  // Past the window the launch asks - this is the case that used to be silent.
  noteAppUpdateChecked(now - APP_UPDATE_RECHECK_MS - 1000)
  assert.equal(appUpdateCheckDue(now), true, 'a stale reading did not ask again')

  // A check that answered nothing must not close the gate for a whole window:
  // the reading in hand is stale, so the retry window is what holds it back.
  noteAppUpdateChecked(now - 2 * APP_UPDATE_RECHECK_MS)
  noteAppUpdateCheckFailed(now)
  assert.equal(appUpdateCheckDue(now + UPDATE_CHECK_RETRY_MS - 1000), false, 'a failed attempt asked again at once')
  assert.equal(appUpdateCheckDue(now + UPDATE_CHECK_RETRY_MS + 1000), true, 'a failed attempt never asked again')

  // An answer closes the gate for its own window again, retry or not.
  noteAppUpdateChecked(now)
  assert.equal(appUpdateCheckDue(now + 1000), false)
  assert.equal(appUpdateCheckDue(now + APP_UPDATE_RECHECK_MS + 1000), true)

  // The CLI keeps its own, slower window and its own retry.
  notePiCliUpdateChecked(now)
  assert.equal(piCliUpdateCheckDue(now + APP_UPDATE_RECHECK_MS), false, 'the CLI check followed the app window')
  notePiCliUpdateCheckFailed(now)
  assert.equal(piCliUpdateCheckDue(now + UPDATE_CHECK_RETRY_MS + 1000), false, 'a CLI failure reopened inside its window')
  notePiCliUpdateChecked(now - PI_CLI_UPDATE_RECHECK_MS - 1000)
  assert.equal(piCliUpdateCheckDue(now), true, 'a stale CLI reading did not ask again')
})

/**
 * The automatic check now asks GitHub only, so its reading arrives without the
 * CLI half. The About page shows a pair: the CLI half must be the reading already
 * in hand, never a version invented from the app's own number.
 */
test('an app-only reading decides the app release and leaves the CLI slot alone', () => {
  notePiCliUpdate({ current: '1.12.0', latest: '1.12.0', hasUpdate: false })
  noteAppReleaseStatus({
    current: '0.17.10',
    latest: '0.18.0',
    hasUpdate: true,
    installerBytes: 1024
  })

  assert.deepEqual(availableAppUpdate(), { current: '0.17.10', latest: '0.18.0', bytes: 1024 })
  assert.equal(lastAppUpdateCheck()?.app.latest, '0.18.0')
  assert.equal(
    lastAppUpdateCheck()?.piCli.current,
    '1.12.0',
    'the app-only reading replaced the CLI half with a made-up version'
  )
  assert.equal(piCliUpdate()?.current, '1.12.0', 'an app-only reading overwrote the CLI slot')
})

test('persistAppReleaseUpdateState drops obsolete piCli across app upgrades and persistPiCliUpdateState refreshes current version', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pi-desktop-update-reanchor-'))
  try {
    // Previous app version 0.17.10 stored an obsolete CLI update notice.
    writeUpdateState(dir, {
      app: { current: '0.17.10', latest: '0.18.0', hasUpdate: true },
      piCli: { current: '1.10.0', latest: '1.11.0', hasUpdate: true },
      checkedAt: 1000
    })

    // After upgrading to 0.18.0, hourly app-only check sees 0.18.1: must NOT carry
    // over 0.17.10's obsolete piCli reading into the 0.18.0-anchored snapshot.
    persistAppReleaseUpdateState(dir, {
      current: '0.18.0',
      latest: '0.18.1',
      hasUpdate: true
    })
    const upgraded = readUpdateStateForVersion(dir, '0.18.0')
    assert.equal(upgraded?.app?.latest, '0.18.1')
    assert.equal(upgraded?.piCli, undefined, 'obsolete piCli from 0.17.10 must not be re-anchored to 0.18.0')

    // A fresh CLI check for 0.18.0 populates piCli on the active snapshot.
    persistPiCliUpdateState(dir, '0.18.0', {
      current: '1.12.0',
      latest: '1.12.1',
      hasUpdate: true
    })
    assert.deepEqual(readUpdateStateForVersion(dir, '0.18.0')?.piCli, {
      current: '1.12.0',
      latest: '1.12.1',
      hasUpdate: true
    })

    // Another app-only check on the SAME running version 0.18.0 preserves its piCli.
    persistAppReleaseUpdateState(dir, {
      current: '0.18.0',
      latest: '0.18.2',
      hasUpdate: true
    })
    assert.deepEqual(readUpdateStateForVersion(dir, '0.18.0')?.piCli, {
      current: '1.12.0',
      latest: '1.12.1',
      hasUpdate: true
    })

    // Upgrading the CLI clears the stale CLI update flag in update-state.json.
    persistPiCliUpdateState(dir, '0.18.0', {
      current: '1.12.1',
      latest: '1.12.1',
      hasUpdate: false
    })
    assert.deepEqual(readUpdateStateForVersion(dir, '0.18.0')?.piCli, {
      current: '1.12.1',
      latest: '1.12.1',
      hasUpdate: false
    })

    // Failed CLI checks or mismatched app versions never overwrite disk state.
    persistPiCliUpdateState(dir, '0.18.0', { current: '1.12.1', hasUpdate: false, error: 'offline' })
    persistPiCliUpdateState(dir, '0.19.0', { current: '1.13.0', latest: '1.13.0', hasUpdate: false })
    assert.deepEqual(readUpdateStateForVersion(dir, '0.18.0')?.piCli, {
      current: '1.12.1',
      latest: '1.12.1',
      hasUpdate: false
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('automatic checks coalesce at module scope and manual checks sync the recheck clocks', async () => {
  const previousWindow = globalThis.window
  let appCalls = 0
  let cliCalls = 0
  let resolveApp!: (value: { current: string; hasUpdate: boolean }) => void
  let resolveCli!: (value: { current: string; latest: string; hasUpdate: boolean }) => void
  const bridge = {
    app: {
      checkAppUpdate: () => {
        appCalls += 1
        return new Promise<{ current: string; hasUpdate: boolean }>((resolve) => {
          resolveApp = resolve
        })
      },
      checkPiCliUpdate: () => {
        cliCalls += 1
        return new Promise<{ current: string; latest: string; hasUpdate: boolean }>((resolve) => {
          resolveCli = resolve
        })
      },
      checkUpdate: async () => ({
        app: { current: '0.18.0', hasUpdate: false },
        piCli: { current: '1.12.0', latest: '1.12.0', hasUpdate: false }
      })
    }
  }
  Object.assign(globalThis, { window: Object.assign(new EventTarget(), { pi: bridge }) })
  try {
    // 1. Concurrent automatic app checks share one in-flight request (even across effect rebuilds).
    resetUpdateCheckClocks()
    const firstApp = runAutomaticAppUpdateCheck()
    const secondApp = runAutomaticAppUpdateCheck()
    assert.equal(firstApp, secondApp)
    assert.equal(appCalls, 1)
    resolveApp({ current: '0.18.0', hasUpdate: false })
    await firstApp
    assert.equal(appUpdateCheckDue(), false)

    // 2. Concurrent automatic CLI checks share one in-flight request.
    resetUpdateCheckClocks()
    const firstCli = runAutomaticPiCliUpdateCheck()
    const secondCli = runAutomaticPiCliUpdateCheck()
    assert.equal(firstCli, secondCli)
    assert.equal(cliCalls, 1)
    resolveCli({ current: '1.12.0', latest: '1.12.0', hasUpdate: false })
    await firstCli
    assert.equal(piCliUpdateCheckDue(), false)

    // 3. A successful manual check updates both renderer recheck clocks so
    // automatic tickers do not immediately fire redundant network requests.
    resetUpdateCheckClocks()
    assert.equal(appUpdateCheckDue(), true)
    assert.equal(piCliUpdateCheckDue(), true)
    await checkForAppUpdates()
    assert.equal(appUpdateCheckDue(), false)
    assert.equal(piCliUpdateCheckDue(), false)
    assert.equal(await runAutomaticAppUpdateCheck(), null)
    assert.equal(await runAutomaticPiCliUpdateCheck(), null)
    assert.equal(appCalls, 1)
    assert.equal(cliCalls, 1)

    // 4. A manual check with errors leaves the failed half's clock unadvanced.
    resetUpdateCheckClocks()
    bridge.app.checkUpdate = async () => ({
      app: { current: '0.18.0', hasUpdate: false, error: 'offline' },
      piCli: { current: '1.12.0', hasUpdate: false, error: 'offline' }
    }) as any
    await checkForAppUpdates()
    assert.equal(appUpdateCheckedAt(), 0)
    assert.equal(piCliUpdateCheckedAt(), 0)
  } finally {
    dismissAppUpdateResult()
    Object.assign(globalThis, { window: previousWindow })
  }
})
