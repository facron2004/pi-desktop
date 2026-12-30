import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { SHORTCUTS, chordsFor } from '../src/renderer/src/lib/shortcuts'
import { translate } from '../src/renderer/src/lib/i18n'

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

test('the Commands page is a panel page with its own chord and start card', () => {
  const panel = read('src/renderer/src/components/ToolPanel.tsx')
  assert.match(panel, /'commands'/)
  assert.match(panel, /view: 'commands',[\s\S]{0,160}?label: 'Commands'/)
  assert.match(panel, /commands: 'open-commands'/)
  assert.doesNotMatch(panel, /entry\.view !== 'task'/, 'the old Task page filter is still there')
  for (const id of ['open-commands'] as const) {
    assert.deepEqual(chordsFor(id, {}), [['Ctrl', 'Alt', 'K']])
    assert.ok(SHORTCUTS.find((entry) => entry.id === id)?.label, `${id} has no label`)
  }
  assert.equal(translate('Open the commands page', 'zh-CN'), '打开命令页')
  assert.equal(translate('Commands', 'zh-CN'), '命令')
})

test('the shell opens the page from its chord and the View menu names it', () => {
  const app = read('src/renderer/src/App.tsx')
  assert.match(app, /matches\('open-commands'\)\)\s*\{\s*event\.preventDefault\(\)\s*openCommands\(\)/)
  assert.match(app, /openCommands,/)
  assert.match(app, /const openCommands = useCallback\(/)
  assert.match(app, /const openTask = useCallback\(/)
  assert.match(app, /setRunTaskTarget\(target\)/)
  assert.match(app, /panelView === 'commands'/)
  assert.match(app, /<CommandsPanel target=\{runTaskTarget\} onSelect=\{setRunTaskTarget\} \/>/)
  assert.match(app, /const CommandsPanel = lazyDoor\(/)
  assert.doesNotMatch(app, /TaskRunPanel/)

  assert.match(app, /onOpenCommands=\{openCommands\}/)
  const menu = read('src/renderer/src/components/AppMenuBar.tsx')
  assert.match(menu, /onOpenCommands: \(\) => void/)
  assert.match(menu, /label: t\('Commands'\), onSelect: onOpenCommands, shortcut: chord\('open-commands'\)/)
  // One surface, one name: the rail is task status everywhere.
  assert.match(menu, /taskRailOpen \? t\('Hide task status'\) : t\('Show task status'\)/)
  assert.doesNotMatch(menu, /Show task panel|Hide task panel/)
})

test('a command target carries its conversation, and opening one from elsewhere selects it', () => {
  const app = read('src/renderer/src/App.tsx')
  assert.match(
    app,
    /if \(target\.sessionKey !== activeKey\) \{[\s\S]{0,240}?selectSession\(meta, 'task-commands'\)/
  )
  assert.match(app, /if \(view !== 'commands'\) setRunTaskTarget\(null\)/)
  assert.match(app, /const CommandsPanel = lazyDoor\(/)
})

test('the page reads the registry, never a re-minted item id', () => {
  const page = read('src/renderer/src/components/CommandsPanel.tsx')
  assert.match(page, /taskRecordsOfThread\(/)
  assert.match(page, /findTaskRecord\(/)
  assert.match(page, /taskRecordsAcrossThreads\(/)
  assert.match(page, /loadToolOutput\(selected\.target\.sessionKey, selected\.target\.taskKey/)
  assert.doesNotMatch(page, /entry\.kind === 'tool' && entry\.id ===/)
  // It is a page, not a second transcript: no Thread/ToolCard/Markdown imports.
  assert.doesNotMatch(page, /from '\.\/Thread'|from '\.\/ToolCard'|from '\.\/Markdown'|from '\.\/conversation\/AssistantMessage'/)
  // The page keeps the three honest controls and no invented per-row stop.
  assert.match(page, /Stop the run/)
  assert.match(page, /Stop your commands/)
  assert.match(page, /Run in terminal/)
  assert.match(page, /Reuse this command/)
  assert.match(page, /pi:terminal-run/)
  assert.match(page, /Session only/)
  assert.doesNotMatch(page, /Show in conversation/)
})

test('the registry view is grouped by conversation scope and says what it covers', () => {
  const page = read('src/renderer/src/components/CommandsPanel.tsx')
  assert.match(page, /This conversation/)
  assert.match(page, /Loaded conversations/)
  assert.match(page, /Only the recent part of this conversation was read/)
  assert.match(page, /A command that ran for at least two seconds stays on this list\./)
  assert.match(page, /setLimit\(\(value\) => value \+ 50\)/)
  // Run settlement must re-evaluate the index so finished/unrecorded shell
  // tasks do not remain stuck on "Running".
  assert.match(page, /const activeRunSignature = useAppStore\(/)
  assert.match(page, /const threadsMetaVersion = useAppStore\(/)
  assert.match(page, /activeRunSignature,\s*threadsMetaVersion/)
})

test('a live log follows its output, and the reader can leave and rejoin the tail', () => {
  const log = read('src/renderer/src/components/conversation/LogOutput.tsx')
  assert.match(log, /follow = false/)
  assert.match(log, /tail \|\| \(follow && !leftTail\)/)
  assert.match(log, /setLeftTail\(true\)/)
  assert.match(log, /setLeftTail\(false\)/)
  assert.match(log, /t\('Jump to latest'\)/)
})
