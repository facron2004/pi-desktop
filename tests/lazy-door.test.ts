import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'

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

test('every lazy surface goes through the door, not React.lazy', () => {
  const app = read('src/renderer/src/App.tsx')
  assert.doesNotMatch(app, /\blazy\(/, 'a component still uses React.lazy')
  const doors = [...app.matchAll(/lazyDoor\(/g)].length
  assert.ok(doors >= 15, `only ${doors} doors use the shared loader`)
  for (const component of [
    'LauncherDialog',
    'SettingsDialog',
    'SessionTreeDialog',
    'ShortcutsDialog',
    'McpDialog',
    'EditProjectDialog',
    'InspectorPanel',
    'TerminalPanel',
    'BrowserView',
    'ImageViewer',
    'MusicPanel',
    'SwarmPanel',
    'ScheduledTasksDialog',
    'Marketplace'
  ]) {
    assert.match(app, new RegExp(`const ${component} = lazyDoor\\(`), `${component} is not behind the door`)
  }
  // The dialogs keep the delayed pill as their own fallback, so a genuinely
  // cold chunk (a first run from a slow disk) still answers the press.
  assert.match(app, /const SettingsDialog = lazyDoor\([\s\S]{0,220}<OverlayLoading \/>/)
  assert.match(app, /const LauncherDialog = lazyDoor\([\s\S]{0,220}<OverlayLoading \/>/)
  // Panels fall back to the page's own loading mark.
  assert.match(app, /const InspectorPanel = lazyDoor\([\s\S]{0,220}<FeatureLoading \/>/)

  // The second wave of surfaces: settings pages, the diff view, mermaid, the
  // commit dialogs and the project icon picker all paid the same first-mount
  // wait before they went through the door.
  for (const file of [
    'src/renderer/src/components/SettingsDialog.tsx',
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
    read('src/renderer/src/components/SettingsDialog.tsx'),
    /const GeneralSettings = lazyDoor\([\s\S]{0,220}<FeatureLoading \/>/
  )
  assert.match(read('src/renderer/src/components/SettingsDialog.tsx'), /const MemorySettings = lazyDoor\(/)
  assert.match(read('src/renderer/src/components/conversation/ToolResultPanel.tsx'), /const DiffView = lazyDoor\(/)
  assert.match(read('src/renderer/src/components/Markdown.tsx'), /const MermaidDiagram = lazyDoor\(/)
  assert.match(read('src/renderer/src/components/TaskPanel.tsx'), /const CommitDialog = lazyDoor\(/)
  assert.match(read('src/renderer/src/components/Sidebar.tsx'), /const ProjectIconPicker = lazyDoor\(/)
})
