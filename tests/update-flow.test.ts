import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import {
  appUpdateInstall,
  applyAppUpdate,
  isAppUpdateBusyStage,
  isAppUpdateRestarting,
  noteAppUpdateCheck,
  noteAppUpdateProgress,
  restoreDownloadedAppUpdate,
  startAppUpdateDownload
} from '../src/renderer/src/lib/app-update'
import {
  loadAppReleaseNotes,
  resetAppReleaseNotesCache
} from '../src/renderer/src/lib/release-notes'
import { translate } from '../src/renderer/src/lib/i18n'

type FakeBridge = {
  downloadedUpdate: () => Promise<{ version: string; bytes?: number } | null>
  downloadUpdate: (version: string) => Promise<{ success: boolean; version?: string; error?: string }>
  installAppUpdate: (version: string) => Promise<{ success: boolean; version?: string; error?: string }>
  openReleasePage: () => Promise<{ success: boolean }>
  onAppUpdateProgress: (handler: (progress: unknown) => void) => () => void
  releaseNotes: (version?: string) => Promise<{ version: string; markdown: string; source: 'bundled' | 'cache' | 'remote' } | null>
}

function updateHost(overrides: Partial<FakeBridge> = {}): () => void {
  const previousWindow = globalThis.window
  const target = new EventTarget()
  const bridge: FakeBridge = {
    downloadedUpdate: async () => null,
    downloadUpdate: async (version) => ({ success: true, version }),
    installAppUpdate: async (version) => ({ success: true, version }),
    openReleasePage: async () => ({ success: true }),
    onAppUpdateProgress: () => () => {},
    releaseNotes: async () => null,
    ...overrides
  }
  Object.assign(globalThis, { window: Object.assign(target, { pi: { app: bridge } }) })
  return () => {
    Object.assign(globalThis, { window: previousWindow })
  }
}

function resetUpdateFlow(): void {
  noteAppUpdateCheck({
    app: { current: '0.11.1', hasUpdate: false },
    piCli: { current: '1.5.0', hasUpdate: false }
  })
}

test('stage helpers keep download, verification and restart distinct', () => {
  assert.equal(isAppUpdateBusyStage('downloading'), true)
  assert.equal(isAppUpdateBusyStage('verifying'), true)
  assert.equal(isAppUpdateBusyStage('preparing'), true)
  assert.equal(isAppUpdateBusyStage('installing'), true)
  assert.equal(isAppUpdateBusyStage('ready'), false)
  assert.equal(isAppUpdateBusyStage('error'), false)
  assert.equal(isAppUpdateRestarting('preparing'), true)
  assert.equal(isAppUpdateRestarting('installing'), true)
  assert.equal(isAppUpdateRestarting('downloading'), false)
  assert.equal(isAppUpdateRestarting('ready'), false)
})

test('a restored installer wires progress before restarting', async () => {
  resetUpdateFlow()
  let subscriptions = 0
  let listener: ((progress: unknown) => void) | undefined
  const stop = updateHost({
    downloadedUpdate: async () => ({ version: '0.12.1', bytes: 2048 }),
    onAppUpdateProgress: (handler) => {
      subscriptions += 1
      listener = handler
      return () => {}
    },
    installAppUpdate: async () => ({
      success: false,
      error: 'Finish or stop active tasks before updating Pi Desktop.'
    })
  })
  try {
    await restoreDownloadedAppUpdate()
    assert.equal(appUpdateInstall()?.stage, 'ready')
    await applyAppUpdate()
    assert.equal(subscriptions, 1, 'restarting a restored installer must subscribe to progress events')
    assert.equal(typeof listener, 'function')
  } finally {
    stop()
    resetUpdateFlow()
  }
})

test('the progress record advances through verifying, ready and the restart handoff without going backwards', async () => {
  resetUpdateFlow()
  let resolveDownload: (() => void) | undefined
  let resolveInstall: (() => void) | undefined
  const stop = updateHost({
    downloadUpdate: (version) =>
      new Promise((resolve) => {
        resolveDownload = () => resolve({ success: true, version })
      }),
    installAppUpdate: () =>
      new Promise((resolve) => {
        resolveInstall = () =>
          resolve({
            success: false,
            error: 'Finish or stop active tasks before updating Pi Desktop.'
          })
      })
  })
  try {
    const pending = startAppUpdateDownload('0.12.0', { supported: true, bytes: 4096 })
    assert.equal(appUpdateInstall()?.stage, 'downloading')
    noteAppUpdateProgress({
      version: '0.12.0',
      stage: 'downloading',
      percent: 41.6,
      transferredBytes: 1700,
      totalBytes: 4096
    })
    assert.equal(appUpdateInstall()?.stage, 'downloading')
    assert.equal(appUpdateInstall()?.percent, 42)
    assert.equal(appUpdateInstall()?.transferredBytes, 1700)

    noteAppUpdateProgress({
      version: '0.12.0',
      stage: 'verifying',
      percent: 99,
      transferredBytes: 4096,
      totalBytes: 4096
    })
    assert.equal(appUpdateInstall()?.stage, 'verifying')
    assert.equal(appUpdateInstall()?.percent, 99)
    // The stream's final 100% event arrives before the IPC answer; the record
    // stays on "verifying" rather than flashing back to "downloading".
    noteAppUpdateProgress({
      version: '0.12.0',
      stage: 'downloading',
      percent: 100,
      transferredBytes: 4096,
      totalBytes: 4096
    })
    assert.equal(appUpdateInstall()?.stage, 'verifying')
    assert.equal(appUpdateInstall()?.percent, 100)
    resolveDownload?.()
    await pending
    assert.equal(appUpdateInstall()?.stage, 'ready')
    assert.equal(appUpdateInstall()?.percent, 100)

    const applying = applyAppUpdate()
    assert.equal(appUpdateInstall()?.stage, 'preparing')
    noteAppUpdateProgress({ version: '0.12.0', stage: 'preparing', percent: 100 })
    assert.equal(appUpdateInstall()?.stage, 'preparing')
    // A late cache/download event cannot pull the bar back out of restarting.
    noteAppUpdateProgress({ version: '0.12.0', stage: 'downloading', percent: 12 })
    assert.equal(appUpdateInstall()?.stage, 'preparing')
    noteAppUpdateProgress({ version: '0.12.0', stage: 'installing', percent: 100 })
    assert.equal(appUpdateInstall()?.stage, 'installing')
    noteAppUpdateProgress({ version: '0.12.0', stage: 'preparing', percent: 100 })
    assert.equal(appUpdateInstall()?.stage, 'installing')
    resolveInstall?.()
    const result = await applying
    assert.equal(result?.success, false)
    assert.equal(appUpdateInstall()?.stage, 'ready')
    assert.match(appUpdateInstall()?.error ?? '', /Finish or stop active tasks/)
  } finally {
    stop()
    resetUpdateFlow()
  }
})

test('release notes are fetched once per version, a failure can be retried, and the cache is versioned', async () => {
  resetAppReleaseNotesCache()
  let calls = 0
  let fail = true
  const stop = updateHost({
    releaseNotes: async (version) => {
      calls += 1
      if (fail) return null
      return { version: version ?? '', markdown: `# Notes for ${version}`, source: 'remote' }
    }
  })
  try {
    assert.equal(await loadAppReleaseNotes('0.19.0'), null)
    assert.equal(calls, 1)
    fail = false
    const [first, second] = await Promise.all([
      loadAppReleaseNotes('0.19.0'),
      loadAppReleaseNotes('0.19.0')
    ])
    assert.equal(first?.markdown, '# Notes for 0.19.0')
    assert.equal(second?.markdown, '# Notes for 0.19.0')
    assert.equal(calls, 2, 'two concurrent reads shared one bridge request')
    const again = await loadAppReleaseNotes('0.19.0')
    assert.equal(again?.markdown, '# Notes for 0.19.0')
    assert.equal(calls, 2, 'a loaded note stays cached for this window')
    const other = await loadAppReleaseNotes('0.20.0')
    assert.equal(other?.markdown, '# Notes for 0.20.0')
    assert.equal(calls, 3, 'a different version has its own request and cache entry')
  } finally {
    stop()
    resetAppReleaseNotesCache()
  }
})

test('the update button popover carries version details, progress, restart copy and release notes; no banner remains', () => {
  const read = (relative: string): string =>
    readFileSync(path.resolve(process.cwd(), relative), 'utf8')
  assert.equal(existsSync(path.resolve(process.cwd(), 'src/renderer/src/components/UpdateBar.tsx')), false)
  assert.equal(existsSync(path.resolve(process.cwd(), 'src/renderer/src/styles/update-bar.css')), false)
  const tip = read('src/renderer/src/components/UpdateTipBody.tsx')
  assert.match(tip, /role="progressbar"/)
  assert.match(tip, /Restart and install/)
  assert.match(tip, /This popup disappears after the update finishes/)
  assert.match(tip, /loadAppReleaseNotes\(version\)/)
  assert.match(tip, /<Markdown>\{compactReleaseNotes\(notes\.markdown\)\}<\/Markdown>/)
  assert.match(tip, /t\("What's new"\)/)
  assert.match(tip, /t\('Not now'\)/)
  assert.match(tip, /const ActionIcon = busy \? Loader2/)
  assert.match(tip, /data-busy=\{busy \|\| undefined\}/)

  const tipCss = read('src/renderer/src/styles/update-tip.css')
  assert.match(tipCss, /\.update-tip__track/)
  assert.match(tipCss, /\.update-tip__fill/)
  assert.match(tipCss, /data-indeterminate='true'/)
  assert.match(tipCss, /\.update-tip__spin/)
  assert.match(tipCss, /prefers-reduced-motion/)

  const tipShell = read('src/renderer/src/styles/sidebar-tip.css')
  assert.match(tipShell, /\.sidebar-tip\[data-interactive='true'\]/)
  assert.match(tipShell, /\.sidebar-tip--update/)

  const sidebarTip = read('src/renderer/src/components/SidebarTip.tsx')
  assert.match(sidebarTip, /'pull-request' \| 'update'/)
  assert.match(sidebarTip, /variant === 'update' \? ' sidebar-tip--update'/)
  assert.match(sidebarTip, /variant === 'pull-request' \|\| variant === 'update' \? 'true'/)
  assert.match(sidebarTip, /onMouseEnter=\{onMouseEnter\}/)
  assert.match(sidebarTip, /onMouseLeave=\{onMouseLeave\}/)

  const sidebar = read('src/renderer/src/components/Sidebar.tsx')
  assert.match(sidebar, /UpdateTipBody/)
  assert.match(sidebar, /variant="update"/)
  assert.match(sidebar, /cardRef=\{updateTipCardRef\}/)
  assert.match(sidebar, /onMouseEnter=\{clearUpdateTipClose\}/)
  assert.match(sidebar, /onMouseLeave=\{closeUpdateTipSoon\}/)
  assert.match(sidebar, /label: t\('Current version'\)/)
  assert.match(sidebar, /dismissedUpdateVersion: version/)
  assert.match(sidebar, /UpdateTipBody\.preload\(\)/)

  const app = read('src/renderer/src/App.tsx')
  assert.doesNotMatch(app, /<UpdateBar/)
  assert.doesNotMatch(app, /UpdateBar/)
  assert.match(app, /updateOutcome/)
  assert.match(app, /The update did not finish\. Pi Desktop is still on v\{version\}\./)
  assert.match(app, /UpdateShutdownOverlay/)
  assert.match(app, /subscribeAppUpdateInstall/)
  assert.match(
    read('src/renderer/src/lib/app-update.ts'),
    /export async function applyAppUpdate[\s\S]*?ensureProgressSubscription\(\)/
  )

  const overlay = read('src/renderer/src/components/UpdateShutdownOverlay.tsx')
  assert.match(overlay, /import appIcon from '\.\.\/assets\/app-icon\.png'/)
  assert.match(overlay, /update-shutdown__icon/)
  assert.match(overlay, /update-shutdown__cell/)
  assert.doesNotMatch(overlay, /Loader2/)
  assert.match(overlay, /role="status"/)
  assert.match(overlay, /Restarting to install the update…/)
  assert.match(overlay, /Closing background tasks and preparing to restart\./)
  assert.match(overlay, /Pi Desktop will close and reopen automatically to finish updating\./)

  const shutdownCss = read('src/renderer/src/styles/update-shutdown.css')
  assert.match(shutdownCss, /\.update-shutdown \{/)
  assert.match(shutdownCss, /place-items: center/)
  assert.match(shutdownCss, /text-align: center/)
  assert.match(shutdownCss, /z-index: var\(--z-modal\)/)
  assert.match(shutdownCss, /\.update-shutdown__track/)
  assert.match(shutdownCss, /\.update-shutdown__cell/)
  assert.match(shutdownCss, /update-shutdown-charge-6/)
  assert.match(shutdownCss, /prefers-reduced-motion/)
  assert.ok(existsSync(path.resolve(process.cwd(), 'src/renderer/src/assets/app-icon.png')))
  assert.match(
    read('src/renderer/src/lib/app-update.ts'),
    /export async function applyAppUpdate[\s\S]*?ensureProgressSubscription\(\)/
  )

  const ipc = read('src/main/ipc.ts')
  assert.match(ipc, /app:releaseNotes/)
  assert.match(ipc, /app:updateOutcome/)
  assert.match(ipc, /stage: 'preparing'/)
  assert.match(ipc, /recordUpdateAttempt\(/)
  assert.match(ipc, /clearUpdateAttempt\(/)

  const preload = read('src/preload/index.ts')
  assert.match(preload, /releaseNotes:/)
  assert.match(preload, /updateOutcome:/)

  const releaseScript = read('scripts/prepare-release-assets.ps1')
  assert.match(releaseScript, /RELEASE_NOTES\.md/)
  assert.match(read('electron-builder.yml'), /docs\/releases\/\*\*\/\*/)

  const dialog = read('src/renderer/src/components/ReleaseNotesDialog.tsx')
  assert.match(dialog, /loadAppReleaseNotes\(version\)/)
  assert.match(dialog, /<Markdown>\{notes\.markdown\}<\/Markdown>/)
  assert.match(dialog, /No release notes are available for this version\./)

  const about = read('src/renderer/src/components/settings/AboutSettings.tsx')
  assert.match(about, /ReleaseNotesDialog/)
  assert.match(about, /View release notes/)
  assert.match(about, /t\("What's new"\)/)
  assert.match(about, /settings-upgrade-detail/)
  assert.match(about, /Verifying the update…/)
  assert.match(about, /Preparing to restart and update…/)
})

test('new update copy has a Chinese reading', () => {
  for (const key of [
    'Verifying the update…',
    'Preparing to restart and update…',
    "What's new",
    "What's new in v{version}",
    'Loading release notes…',
    'No release notes are available for this version.',
    'Pi Desktop will close and reopen automatically. This popup disappears after the update finishes.',
    'Updated to Pi Desktop v{version}. See what changed in About.',
    'The update did not finish. Pi Desktop is still on v{version}.'
  ]) {
    assert.notEqual(translate(key, 'zh-CN'), key, `${key} must have a Chinese translation`)
  }
})
