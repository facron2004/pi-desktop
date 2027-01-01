/**
 * Unit tests for the conversation reducer and the thread view model.
 *
 * They run against the real Pi event shapes observed on the wire: RPC
 * `message_update` is delta-only, `tool_execution_update.partialResult` is
 * a snapshot rather than an increment, and parallel tools finish in
 * completion order rather than in call order.
 *
 *   node tests/run.mjs
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { buildToolTypes } from '../scripts/build-tool-types.mts'
import { planTestRetry } from '../scripts/test-retry.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))

// The tests are TypeScript, so they are bundled to plain JS first. esbuild
// ships with electron-vite, so this adds no dependency to the project.
const require = createRequire(import.meta.url)
const esbuild = require('esbuild')

/**
 * Every suite, bundled and run in one `node --test` invocation.
 *
 * `thread.test.ts` covers the reducer, which is where the transcript is
 * projected; `run-state.test.ts` covers the run phase, which the store
 * decides from the same events. Both matter for the conversation, so both
 * run here rather than in separate commands nobody remembers to call.
 */
const suites = [
  'thread.test.ts',
  'run-revival.test.ts',
  'run-clock.test.ts',
  'run-state.test.ts',
  'live-animation.test.ts',
  'projects.test.ts',
  'project-folders.test.ts',
  'settings.test.ts',
  'shortcuts.test.ts',
  'image-data.test.ts',
  'image-canvas.test.ts',
  'user-data.test.ts',
  'app-updates.test.ts',
  'update-notes.test.ts',
  'update-attempt.test.ts',
  'update-flow.test.ts',
  'process-tree.test.ts',
  'setup-args.test.ts',
  'pi-cli.test.ts',
  'locate.test.ts',
  'session-metrics.test.ts',
  'session-markdown.test.ts',
  'settings-search.test.ts',
  'storage-usage.test.ts',
  'data-import.test.ts',
  'storage-settings.test.ts',
  'storage-display.test.ts',
  'plugins-settings.test.ts',
  'resource-details.test.ts',
  'hooks.test.ts',
  'theme-import.test.ts',
  'terminal-font.test.ts',
  'session-export.test.ts',
  'session-timing.test.ts',
  'session-timing-shared.test.ts',
  'generation-timing.test.ts',
  'model-stalls.test.ts',
  'context-reading.test.ts',
  'session-context.test.ts',
  'context-composition.test.ts',
  'context-card.test.ts',
  'context-overview.test.ts',
  'context-page.test.ts',
  'git-status.test.ts',
  'git-objects.test.ts',
  'git-diff-tree.test.ts',
  'turn-undo.test.ts',
  'git-history-cache.test.ts',
  'git-diff-cache.test.ts',
  'file-search.test.ts',
  'git-log.test.ts',
  'diff-fold.test.ts',
  'session-rail.test.ts',
  'tool-icons.test.ts',
  'read-range.test.ts',
  'task-status-door.test.ts',
  'command-palette.test.ts',
  'command-label.test.ts',
  'reveal-scroll.test.ts',
  'permissions.test.ts',
  'task-modes.test.ts',
  'tool-types.test.ts',
  'computer-use.test.ts',
  'browser-use.test.ts',
  'browser-agent-hint.test.ts',
  'subagent.test.ts',
  'swarm.test.ts',
  'swarm-git.test.ts',
  'swarm-view.test.ts',
  'with-timeout.test.ts',
  'subagent-tree.test.ts',
  'subagents.test.ts',
  'file-status.test.ts',
  'fonts.test.ts',
  'ui-font.test.ts',
  'font-scale.test.ts',
  'theme-presets.test.ts',
  'theme-brand-marks.test.ts',
  'accent-ink.test.ts',
  'update-notice.test.ts',
  'goal-display.test.ts',
  'elapsed-format.test.ts',
  'commit-graph.test.ts',
  'message-text.test.ts',
  'project-order.test.ts',
  'cli-version.test.ts',
  'pi-cli-update.test.ts',
  'providers.test.ts',
  'provider-presets.test.ts',
  'model-catalog.test.ts',
  'retry-policy.test.ts',
  'rpc-trace.test.ts',
  'cwd-gate.test.ts',
  'session-scope.test.ts',
  'session-switch-lifecycle.test.ts',
  'new-chat-prewarm.test.ts',
  'standby-startup.test.ts',
  'command-catalog.test.ts',
  'memory-summary-cache.test.ts',
  'sessions-cache.test.ts',
  'session-delta.test.ts',
  'session-remove.test.ts',
  'sessions-targeted.test.ts',
  'rpc-args.test.ts',
  'session-fixture.test.ts',
  'supervisor.test.ts',
  'runtime-ensure.test.ts',
  'runtime-session-path.test.ts',
  'window-controls.test.ts',
  'window-state.test.ts',
  'keep-awake.test.ts',
  'notification-identity.test.ts',
  'project-trust.test.ts',
  'sidebar-view.test.ts',
  'code-window.test.ts',
  'file-viewer-toolbar.test.ts',
  'code-block-fold.test.ts',
  'code-block-render.test.ts',
  'sidebar-fold.test.ts',
  'sidebar-project-fold.test.ts',
  'navigation-policy.test.ts',
  'webview-policy.test.ts',
  'session-concurrency.test.ts',
  'rpc-client.test.ts',
  'extension-dialog-protocol.test.ts',
  'ask-choice.test.ts',
  'ask-dock.test.ts',
  'side-chat-doors.test.ts',
  'usage-line.test.ts',
  'composer-lines.test.ts',
  'stream-events.test.ts',
  'hydration-merge.test.ts',
  'streaming-markdown.test.ts',
  'streaming-reveal.test.ts',
  'search.test.ts',
  'scroll-memory.test.ts',
  'conversation-helpers.test.ts',
  'turns.test.ts',
  'changes.test.ts',
  'file-change-summary.test.ts',
  'thinking.test.ts',
  'thinking-format.test.ts',
  'terminal-shell.test.ts',
  'terminal-startup.test.ts',
  'view-state.test.ts',
  'live-sessions.test.ts',
  'tray.test.ts',
  'tray-conversations.test.ts',
  'tray-placement.test.ts',
  'url-link.test.ts',
  'image-echo.test.ts',
  'setup-install.test.ts',
  'git-branches.test.ts',
  'pull-request.test.ts',
  'pull-request-news.test.ts',
  'mcp.test.ts',
  'mcp-status.test.ts',
  'remote-access.test.ts',
  'remote-tunnel.test.ts',
  'sidebar-session-menu.test.ts',
  'remote-control.test.ts',
  'remote-session-state.test.ts',
  'remote-storage-cache.test.ts',
  'remote-app.test.ts',
  'im-channels.test.ts',
  'im-channel-logos.test.ts',
  'fs-read.test.ts',
  'ipc-window.test.ts',
  'ipc-stream-coalescing.test.ts',
  'screenshot-window.test.ts',
  'search-cancel.test.ts',
  'search-clear.test.ts',
  'text-search.test.ts',
  'remote-tool-log.test.ts',
  'workspace-panel.test.ts',
  'task-panel.test.ts',
  'task-registry.test.ts',
  'commands-page.test.ts',
  'background-notice.test.ts',
  'scheduled-tasks.test.ts',
  'scheduled-task-bridge.test.ts',
  'scheduled-create-modes.test.ts',
  'scheduled-session-mode.test.ts',
  'session-tree.test.ts',
  'renderer-utils.test.ts',
  'i18n.test.ts',
  'i18n-coverage.test.ts',
  'source-hygiene.test.ts',
  'doc-paths.test.ts',
  'suite-registry.test.ts',
  'setup-payload.test.ts',
  'compaction-error.test.ts',
  'extension-notices.test.ts',
  'highlight-cache.test.ts',
  'highlight-languages.test.ts',
  'markdown-render.test.ts',
  'new-chat-opening.test.ts',
  'reload-place.test.ts',
  'hover-tip.test.ts',
  'native-tooltip.test.ts',
  'sidebar-tip.test.ts',
  'wordmark.test.ts',
  'marketplace.test.ts',
  'marketplace-details.test.ts',
  'marketplace-packaging.test.ts',
  'packaging-unpack.test.ts',
  'pi-catalog.test.ts',
  'npm-catalog.test.ts',
  'npm-details.test.ts',
  'composer-files.test.ts',
  'memory.test.ts',
  'memory-fold.test.ts',
  'archive-fold.test.ts',
  'auto-title.test.ts',
  'prompt-prediction.test.ts',
  'branch-menu-worktree.test.ts',
  'title-sync.test.ts',
  'agents.test.ts',
  'subagent-usage.test.ts',
  'subagent-worktree.test.ts',
  'mermaid-plugin.test.ts',
  'mermaid-renderer.test.ts',
  'local-packages.test.ts',
  'official-catalog.test.ts',
  'pm-toolkit.test.ts',
  'pm-connectors.test.ts',
  'pm-feedback.test.ts',
  'pm-competitor.test.ts',
  'pm-pricing.test.ts',
  'image-generation.test.ts',
  'image-tool.test.ts',
  'side-chat-store.test.ts',
  'side-chat-supervisor.test.ts',
  'side-chat-sync.test.ts',
  'multi-rpc-stress.test.ts',
  // Adversarial and stress suites that used to live behind their own runners.
  // A suite nothing invokes is worse than no suite: it reads as coverage and
  // cannot fail. They run here, with the shared electron mock.
  'adversarial-ipc-stress.test.ts',
  'adversarial-stress-m2.test.ts',
  'challenger-m1-adversarial.test.ts',
  'challenger-m1-c2.test.ts',
  'challenger-m1-v2-stress.test.ts',
  'challenger-m2-ux-lifecycle-stress.test.ts',
  'session-supervisor-lru-stress.test.ts',
  // The last four behind their own runners. Their runners each carried a
  // smaller Electron mock than this one, and when `app.getAppPath` came into
  // use they crashed before the first test — unnoticed, because nothing called
  // them. They are `.test.ts` now, so `suite-registry` can see them too.
  'adversarial-dialog-stress.test.ts',
  'challenger.test.ts',
  'challenger-r2.test.ts',
  'challenger-r3-idle-guard.test.ts',
  'tab-focus.test.ts',
  'task-rail.test.ts',
  'list-keys.test.ts',
  'row-nav.test.ts',
  'escape-ownership.test.ts',
  'sidebar-fold-head.test.ts',
  'sidebar-scroll-inset.test.ts',
  'ux-dialogs-wave1.test.ts',
  'personalization-save.test.ts',
  'ux-chat-wave1.test.ts',
  'ux-chrome-wave1.test.ts',
  'ux-wave1-polish.test.ts',
  'ux-wave2-polish.test.ts',
  'ux-wave3-polish.test.ts',
  'ux-wave4-polish.test.ts',
  'ux-visual-wave2.test.ts',
  'active-bubble-motion.test.ts',
  'ux-runtime-wave2.test.ts',
  'ux-flows-wave2.test.ts',
  'ux-core-wave3.test.ts',
  'ux-main-wave3.test.ts',
  'ux-state-wave3.test.ts',
  'ux-controls-wave4.test.ts',
  'ux-state-wave4.test.ts',
  'ux-term-browser-wave4.test.ts',
  'ux-targets-wave5.test.ts',
  'ux-doors-wave7.test.ts',
  'conversation-nav.test.ts',
  'now-clock.test.ts',
  'panel-memory.test.ts',
  'lazy-door.test.ts',
  'ux-drop-folder-wave14.test.ts',
  'launcher-actions-wave16.test.ts',
  'launcher-panels-wave17.test.ts',
  'shortcuts-panels-wave18.test.ts',
  'tooltip-chords-wave19.test.ts',
  'menu-toggles-wave21.test.ts',
  'page-chords-wave22.test.ts',
  'desk-chords-wave24.test.ts',
  'panel-chords-wave27.test.ts',
  'shortcut-search-focus-wave30.test.ts',
  'ipc-error-wave31.test.ts',
  'marketplace-rate-limit-wave33.test.ts',
  'manage-empty-wave34.test.ts',
  'create-copy-wave35.test.ts',
  'install-confirm-source-wave36.test.ts',
  'create-toast-open-wave37.test.ts',
  'goal-elapsed-row-wave38.test.ts',
  'failure-notice-wave39.test.ts',
  'usage-page-wave40.test.ts',
  'html-preview.test.ts',
  'panel-maximize-transition.test.ts',
  'test-retry.test.ts',
  'cache-controls.test.ts'
]
const debug = process.argv.includes('--debug')
// `node tests/run.mjs --only=tray` runs one suite while debugging it, with the
// same bundler, mock and env the full run uses.
const only = process.argv.find((arg) => arg.startsWith('--only='))?.slice('--only='.length)
const selected = only ? suites.filter((suite) => suite.includes(only)) : suites
if (selected.length === 0) throw new Error(`no suite matches --only=${only}`)

/**
 * The temp root every suite runs against, in canonical long form.
 *
 * A Windows CI runner hands its temp folder out as an 8.3 short name
 * (`C:\Users\RUNNER~1\AppData\Local\Temp`), while every path the app resolves
 * comes back long (`C:\Users\runneradmin\AppData\Local\Temp`). Suites that
 * compare a `tmpdir()`-derived path with a `realpath()`-derived one then fail on
 * nothing but spelling, which is how the first release workflow run failed ten
 * path tests. Canonicalising once here — and handing the same root to the test
 * process — makes the two spellings agree on any machine.
 */
const tempRoot = (() => {
  const raw = tmpdir()
  try {
    return realpathSync.native(raw)
  } catch {
    return raw
  }
})()

const out = mkdtempSync(path.join(tempRoot, 'pi-desktop-tests-'))
const mockElectron = path.join(out, 'mock-electron.mjs')
writeFileSync(
  mockElectron,
  `export const app = { getPath: () => "C:/tmp", getAppPath: () => process.cwd(), isPackaged: false, getVersion: () => "0.7.3", setAppUserModelId: () => {}, whenReady: () => Promise.resolve(), on: () => {}, exit: () => {}, quit: () => {}, requestSingleInstanceLock: () => true };
export const dialog = { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showSaveDialog: async () => ({ canceled: true, filePath: undefined }) };
export const BrowserWindow = class { static getAllWindows() { return [] } isDestroyed() { return false } };
export const webContents = { getAllWebContents: () => [] };
export const Menu = { buildFromTemplate: () => ({}) };
export const Tray = class {
  static instances = [];
  constructor(image) { this.image = image; this.handlers = new Map(); this.destroyed = false; Tray.instances.push(this) }
  setContextMenu() {}
  setImage(image) { this.image = image }
  setToolTip() {}
  on(event, handler) { this.handlers.set(event, handler) }
  emit(event) { this.handlers.get(event)?.() }
  destroy() { this.destroyed = true }
  isDestroyed() { return this.destroyed }
};
const ipcHandlers = new Map();
export const ipcMain = {
  handle: (channel, handler) => { ipcHandlers.set(channel, handler); },
  removeHandler: (channel) => { ipcHandlers.delete(channel); },
  on: () => {},
  _invoke: async (channel, event, ...args) => {
    const handler = ipcHandlers.get(channel);
    if (!handler) throw new Error("No handler registered for " + channel);
    return handler(event, ...args);
  },
  _reset: () => ipcHandlers.clear()
};
export const shell = { showItemInFolder: () => {}, openPath: async () => "", trashItem: async () => {} };
export const Notification = class { show() {} };
export const nativeTheme = { shouldUseDarkColors: false };
const powerSaveBlockerState = { nextId: 1, started: new Map() };
export const powerSaveBlocker = {
  start: (kind) => {
    const id = powerSaveBlockerState.nextId++;
    powerSaveBlockerState.started.set(id, kind);
    return id;
  },
  stop: (id) => { powerSaveBlockerState.started.delete(id); },
  isStarted: (id) => powerSaveBlockerState.started.has(id),
  _started: () => [...powerSaveBlockerState.started.entries()],
  _clear: () => { powerSaveBlockerState.started.clear(); powerSaveBlockerState.nextId = 1; }
};
const fakeImage = { isEmpty: () => false, resize: () => fakeImage, setTemplateImage: () => {} };
export const nativeImage = { createFromPath: () => fakeImage, createFromBuffer: () => fakeImage };
const display = { id: 1, workArea: { x: 0, y: 0, width: 1280, height: 720 } };
export const screen = { getDisplayMatching: () => display, getAllDisplays: () => [display] };
`
)

try {
  const built = []
  const toolTypes = JSON.stringify(buildToolTypes(path.resolve(here, '..')))
  for (const suite of selected) {
    const bundle = `${suite.replace(/\.ts$/, '')}.mjs`
    await esbuild.build({
      entryPoints: [path.join(here, suite)],
      define: { __PI_TOOL_TYPES__: toolTypes },
      bundle: true,
      format: 'esm',
      platform: 'node',
      outfile: path.join(out, bundle),
      logLevel: 'warning',
      // The renderer compiles JSX with the automatic runtime (tsconfig `react-jsx`),
      // so a component with no `import React` must compile the same way here. With
      // the classic transform, rendering such a component throws "React is not defined".
      jsx: 'automatic',
      // The renderer's own aliases, so the test imports the module the same
      // way the app does.
      alias: {
        '@shared': path.resolve(here, '..', 'src', 'shared'),
        '@renderer': path.resolve(here, '..', 'src', 'renderer', 'src'),
        electron: mockElectron
      }
    })
    built.push(path.join(out, bundle))
  }
  // The suites create their scratch folders through `os.tmpdir()`, so the child
  // process is handed the canonical root. Without this a runner whose `%TEMP%`
  // is an 8.3 alias makes `tmpdir()` and `realpath()` disagree about the same
  // folder.
  const childEnv = { ...process.env, TMPDIR: tempRoot, TMP: tempRoot, TEMP: tempRoot }
  if (debug) {
    execFileSync(process.execPath, [built[0]], { stdio: 'inherit', env: childEnv })
  } else {
    // Bound child-process tests so Windows startup probes do not starve each other.
    // The per-test timeout is what turns a hung suite into one failing test instead
    // of a process that never returns; the outer timeout is the last resort. The
    // force-exit is about imports, not tests: a library that leaves a pending handle
    // (`react-dom/server.browser` does) must not hold the whole run open after its
    // suite has already reported.
    //
    // Output is captured instead of inherited so a suite process that dies at
    // startup can be told apart from a failing test (`scripts/test-retry.mjs`).
    // The runner pipes the same bytes back out either way, so the CI log is
    // unchanged.
    const args = ['--test', '--test-reporter=spec', '--test-concurrency=4', '--test-timeout=180000', '--test-force-exit']
    const run = (files) =>
      spawnSync(process.execPath, [...args, ...files], {
        encoding: 'utf8',
        env: childEnv,
        maxBuffer: 64 * 1024 * 1024,
        timeout: 15 * 60_000
      })
    const emit = (result) => {
      if (result.stdout) process.stdout.write(result.stdout)
      if (result.stderr) process.stderr.write(result.stderr)
    }
    let result = run(built)
    emit(result)
    if (result.status !== 0) {
      const plan = planTestRetry(`${result.stdout ?? ''}\n${result.stderr ?? ''}`)
      const timedOut = result.error?.code === 'ETIMEDOUT' || result.signal === 'SIGTERM'
      if (plan.retry && !timedOut) {
        const targets =
          plan.retry === 'all'
            ? built
            : built.filter((file) =>
                plan.files.some((name) => path.basename(file) === name.split(/[\\/]/).pop())
              )
        if (targets.length > 0) {
          const names = targets.map((file) => path.basename(file)).join(', ')
          process.stdout.write(
            `\n[test] a suite process died before reporting a test (${names}); rerunning it once\n`
          )
          result = run(targets)
          emit(result)
          if (result.status === 0) {
            process.stdout.write('[test] the rerun passed; the first attempt was a runner hiccup\n')
          }
        }
      }
      if (result.status !== 0) {
        if (result.error) process.stderr.write(`[test] ${result.error.message}\n`)
        process.exitCode = result.status || 1
      }
    }
  }
} finally {
  rmSync(out, { recursive: true, force: true })
}
