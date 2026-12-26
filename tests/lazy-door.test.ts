import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { isChunkLoadFailure, lazyDoor } from '../src/renderer/src/lib/lazy-door'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server.browser'

/**
 * Wave 12: a door's own loader is not a suspense round-trip.
 *
 * React.lazy starts its loader at the first render and retries through the
 * scheduler when the promise resolves. Measured with
 * `output/audit/check-lazy-preload.mjs`, a first open cost ~320 ms even after
 * every chunk and icon dependency had been imported beforehand (6 ms), while a
 * second mount of the same dialog cost 11 ms. `lazyDoor` starts the loader in an
 * effect and re-renders through local state instead; the first open now costs
 * what the module costs.
 */

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

test('preloading a conversation shares one load and skips the fallback on first open', async () => {
  let loads = 0
  const Thread = lazyDoor(async () => {
    loads++
    return { default: () => createElement('article', null, 'first message') }
  }, 'loading')
  assert.equal(loads, 0)
  Thread.preload()
  Thread.preload()
  assert.equal(renderToStaticMarkup(createElement(Thread)), 'loading')
  await Promise.resolve()
  assert.equal(renderToStaticMarkup(createElement(Thread)), '<article>first message</article>')
  assert.equal(loads, 1)
})

test('the door starts its loader itself and re-renders when it lands', () => {
  const source = read('src/renderer/src/lib/lazy-door.tsx')
  assert.match(source, /export function lazyDoor</)
  assert.match(source, /useEffect\(\(\) => \{/, 'the loader does not start in an effect')
  assert.match(source, /start\(\)/, 'the door never starts its loader')
  assert.match(source, /const listeners = new Set<\(\) => void>\(\)/)
  assert.match(source, /createElement\(loaded/, 'the loaded component is never rendered')
  assert.match(source, /if \(failure\) throw failure/, 'a failed chunk has no path to the error boundary')
  assert.match(source, /started = true/, 'the loader can start twice')
})

test('a chunk removed by a rebuild offers a reload, not a dead Retry', () => {
  assert.equal(
    isChunkLoadFailure(
      new Error('Failed to fetch dynamically imported module: file:///app/assets/InspectorPanel-old.js')
    ),
    true
  )
  assert.equal(isChunkLoadFailure(new Error('Loading chunk 42 failed.')), true)
  assert.equal(isChunkLoadFailure(new Error('Importing a module script failed.')), true)
  assert.equal(isChunkLoadFailure(new Error('Cannot read properties of undefined')), false)
  assert.equal(isChunkLoadFailure('ERR_FILE_NOT_FOUND'), true)

  const source = read('src/renderer/src/lib/lazy-door.tsx')
  assert.match(source, /doorReload/)
  assert.match(source, /window\.location\.reload\(\)/)
  // A failed import must keep its listeners so the boundary's Retry can start
  // the loader again; clearing them made the failure permanent.
  assert.match(source, /let failure: RecoverableFailure \| null = null/)
  assert.match(source, /for \(const listener of listeners\) listener\(\)\n\s{6}\}\)/)

  const boundary = read('src/renderer/src/components/ErrorBoundary.tsx')
  assert.match(boundary, /doorRetry/)
  assert.match(boundary, /t\(reloadWindow \? 'Reload the window' : 'Retry'\)/)
})

test('every lazy surface goes through the door, not React.lazy', () => {
  const app = read('src/renderer/src/App.tsx')
  assert.doesNotMatch(app, /\blazy\(/, 'a component still uses React.lazy')
  const doors = [...app.matchAll(/lazyDoor\(/g)].length
  assert.ok(doors >= 15, `only ${doors} doors use the shared loader`)
  for (const component of [
    'LauncherDialog',
    'SettingsScreen',
    'SessionTreeDialog',
    'ShortcutsDialog',
    'McpDialog',
    'EditProjectDialog',
    'InspectorPanel',
    'TerminalPanel',
    'BrowserView',
    'ImageViewer',
    'SwarmPanel',
    'ScheduledTasksDialog',
    'Marketplace'
  ]) {
    assert.match(app, new RegExp(`const ${component} = lazyDoor\\(`), `${component} is not behind the door`)
  }
  // The dialogs keep the delayed pill as their own fallback, so a genuinely
  // cold chunk (a first run from a slow disk) still answers the press.
  assert.match(app, /const SettingsScreen = lazyDoor\([\s\S]{0,220}<FeatureLoading \/>/)
  assert.match(app, /const LauncherDialog = lazyDoor\([\s\S]{0,220}<OverlayLoading \/>/)
  // Panels fall back to the page's own loading mark.
  assert.match(app, /const InspectorPanel = lazyDoor\([\s\S]{0,220}<FeatureLoading \/>/)

  // The second wave of surfaces: settings pages, the diff view, mermaid, the
  // commit dialogs and the project icon picker all paid the same first-mount
  // wait before they went through the door.
  for (const file of [
    'src/renderer/src/components/SettingsScreen.tsx',
    'src/renderer/src/components/Sidebar.tsx',
    'src/renderer/src/components/TaskPanel.tsx',
    'src/renderer/src/components/conversation/ToolResultPanel.tsx',
    'src/renderer/src/components/Markdown.tsx'
  ]) {
    const source = read(file)
    assert.doesNotMatch(source, /\blazy\(/, `${file} still uses React.lazy`)
    assert.match(source, /lazyDoor\(/, `${file} has a lazy surface outside the door`)
  }
  assert.match(
    read('src/renderer/src/components/SettingsScreen.tsx'),
    /const GeneralSettings = lazyDoor\([\s\S]{0,220}<FeatureLoading \/>/
  )
  assert.match(read('src/renderer/src/components/SettingsScreen.tsx'), /const MemorySettings = lazyDoor\(/)
  assert.match(read('src/renderer/src/components/conversation/ToolResultPanel.tsx'), /const DiffView = lazyDoor\(/)
  assert.match(read('src/renderer/src/components/Markdown.tsx'), /const MermaidDiagram = lazyDoor\(/)
  assert.match(read('src/renderer/src/components/TaskPanel.tsx'), /const CommitDialog = lazyDoor\(/)
  assert.match(read('src/renderer/src/components/Sidebar.tsx'), /const ProjectIconPicker = lazyDoor\(/)
})
