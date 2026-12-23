import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { sessionIndicator, sessionMark } from '../src/renderer/src/lib/session-indicator'
import {
  DEFAULT_PROJECT_ICON_COLOR,
  projectIconColor,
  projectIconEmoji
} from '../src/renderer/src/lib/project-icons'
import { searchProjectIcons } from '../src/renderer/src/lib/project-icon-search'
import { collectProjects } from '../src/renderer/src/lib/projects'

test('a waiting dialog outranks every other mark', () => {
  assert.equal(
    sessionIndicator({ isStreaming: true, notice: 'error', needsInput: true }),
    'needs-input'
  )
  assert.equal(sessionIndicator({ isStreaming: true, needsInput: true }), 'needs-input')
})

test('a failure outranks an unread mark', () => {
  assert.equal(sessionIndicator({ notice: 'error' }), 'error')
  assert.equal(sessionIndicator({ notice: 'unread' }), 'unread')
})

test('a running conversation with nothing to notice is running', () => {
  assert.equal(sessionIndicator({ isStreaming: true }), 'running')
  assert.equal(sessionIndicator({}), 'idle')
})

test('each mark has one drawing, and a failure wears the alert glyph', () => {
  assert.equal(sessionMark('error'), 'alert')
  assert.equal(sessionMark('unread'), 'dot')
  assert.equal(sessionMark('running'), 'spinner')
  assert.equal(sessionMark('needs-input'), 'badge')
  assert.equal(sessionMark('idle'), 'none')
})

test('an unknown tint falls back to the neutral one', () => {
  assert.equal(projectIconColor(undefined), DEFAULT_PROJECT_ICON_COLOR)
  assert.equal(projectIconColor('chartreuse'), DEFAULT_PROJECT_ICON_COLOR)
  assert.equal(projectIconColor('blue'), 'blue')
})

test('only a single character can be worn as a project icon', () => {
  assert.equal(projectIconEmoji(undefined), undefined)
  assert.equal(projectIconEmoji('  '), undefined)
  assert.equal(projectIconEmoji('🚀'), '🚀')
  assert.equal(projectIconEmoji('🚀🎯'), undefined)
})

test('the emoji search finds an entry by its keywords, in either language', () => {
  const byEnglish = searchProjectIcons('code')
  assert.ok(byEnglish.length > 0, 'the laptop should be found by "code"')
  const byChinese = searchProjectIcons('编程')
  assert.ok(byChinese.length > 0, 'the laptop should be found by "编程"')
  assert.deepEqual(
    byEnglish.map((entry) => entry.emoji),
    byChinese.map((entry) => entry.emoji),
    'both languages should lead to the same emoji'
  )
})

test('a search with no hit returns nothing', () => {
  assert.deepEqual(searchProjectIcons('zzz-no-such-emoji'), [])
})

test('a project keeps the icon and the tint it was given', () => {
  const projects = collectProjects(
    [
      {
        id: 'ws-1',
        path: 'E:\\Program\\Pi Desktop',
        name: 'Pi Desktop',
        lastOpenedAt: 1000,
        icon: '🚀',
        iconColor: 'blue' as const
      }
    ],
    []
  )
  assert.equal(projects.length, 1)
  assert.equal(projects[0].icon, '🚀')
  assert.equal(projects[0].iconColor, 'blue')
})

test('a folder that is only known from disk wears no icon', () => {
  const projects = collectProjects(
    [],
    [
      {
        id: 'sess-1',
        file: 'sess-1.jsonl',
        cwd: 'E:\\Program\\Other',
        preview: 'hello',
        updatedAt: 2000,
        messageCount: 1
      }
    ]
  )
  assert.equal(projects.length, 1)
  assert.equal(projects[0].icon, undefined)
  assert.equal(projects[0].iconColor, undefined)
})

test('Sidebar keys live/attention projections on threadsMetaVersion, lazy-loads picker, and paginates expansion/hits', () => {
  const source = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/Sidebar.tsx'), 'utf8')
  assert.match(source, /state\.threadsMetaVersion/)
  assert.match(source, /SESSION_PAGE_SIZE/)
  assert.match(source, /visibleContentHits/)
  // The icon picker is still its own chunk; it opens through lazyDoor now.
  assert.match(source, /lazyDoor\(/)
  assert.doesNotMatch(source, /\blazy\(/)
  assert.equal(source.includes('useShallow'), false)
})

test('the view menu names the button that opened it while the setting is written', () => {
  const sidebar = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/Sidebar.tsx'), 'utf8')
  assert.match(sidebar, /if \(savingView\) return/)
  assert.match(sidebar, /savingView \? 'Updating…' : 'View options'/)
  assert.match(sidebar, /saveView\(\{ sidebarGroupBy: 'flat' \}\)/)
  assert.doesNotMatch(sidebar, /void updateSettings\(\{ sidebarGroupBy:/)
})

test('renaming a project keeps the field until the settings file answers', () => {
  const sidebar = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/Sidebar.tsx'), 'utf8')
  assert.match(sidebar, /projectRenameBusy \? t\('Renaming…'\)/)
  assert.match(sidebar, /readOnly=\{projectRenameBusy\}/)
  assert.match(sidebar, /if \(projectRenameBusyRef\.current\) return/)
  assert.doesNotMatch(sidebar, /await renameProject\(projectId, trimmed\)\s*setRenamingProjectId\(null\)/)
})

test('renaming a conversation keeps the field until the file answers', () => {
  const sidebar = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/Sidebar.tsx'), 'utf8')
  assert.match(sidebar, /if \(ok\) setRenaming\(null\)/)
  assert.match(sidebar, /renamingBusy \? 'Renaming…' : 'Rename conversation'/)
  assert.match(sidebar, /readOnly=\{renamingBusy\}/)
  assert.match(sidebar, /if \(renamingBusy\) return/)
})

test('deleting a conversation names that row while the runtime is still stopping', () => {
  const source = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/Sidebar.tsx'), 'utf8')
  const css = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/styles/sidebar-workspace.css'), 'utf8')
  assert.match(source, /const \[deletingFiles, setDeletingFiles\]/, 'the sidebar must remember which file is leaving')
  assert.match(
    source,
    /setDeletingFiles\(\(current\) => \{[\s\S]{0,180}?next\.add\(target\.file\)[\s\S]{0,220}?void deleteSession\(target\.file\)\.finally/,
    'the row must be marked before the delete, and cleared when it settles'
  )
  assert.match(source, /deleting=\{deletingFiles\.has\(session\.file\)\}/, 'only the conversation being removed is marked')
  assert.match(source, /disabled=\{deleting\}/, 'that row must not open while it is leaving')
  assert.match(source, /t\(deleting \? 'Deleting…' : stopping \? 'Stopping…' : 'running'\)/, 'its spinner must not keep saying the run is still going')
  assert.match(source, /session-item__deleting[\s\S]{0,80}?t\('Deleting…'\)/, 'the action slot must say the deletion in words')
  assert.match(css, /\.session-item__deleting,[\s\S]{0,200}?white-space: nowrap/, 'the word stays one line in the action slot')
})

test('stopping a run from the row names that wait', () => {
  const source = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/Sidebar.tsx'), 'utf8')
  const css = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/styles/sidebar-workspace.css'), 'utf8')
  assert.match(source, /thread\.run\.phase === 'aborting'/, 'the row must hear that the stop has been asked for')
  assert.match(source, /session-item__stopping[\s\S]{0,80}?t\('Stopping…'\)/, 'the stop control must say the stop in words')
  const menu = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/ConversationMenu.tsx'), 'utf8')
  assert.match(menu, /stopping \? t\('Stopping…'\) : t\('Stop this conversation'\)/, 'the menu must not offer another stop')
  assert.match(css, /\.session-item__stopping \{[\s\S]{0,160}?white-space: nowrap/, 'the word stays one line in the action slot')
})

test('removing a project names that row while the settings write is still going', () => {
  const source = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/Sidebar.tsx'), 'utf8')
  const css = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/styles/sidebar-workspace.css'), 'utf8')
  assert.match(source, /const \[removingPaths, setRemovingPaths\]/, 'the sidebar must remember which project is leaving')
  assert.match(
    source,
    /setRemovingPaths\(\(current\) => \{[\s\S]{0,160}?next\.add\(target\.path\)[\s\S]{0,240}?void removeWorkspace\(\{ id: target\.id, path: target\.path \}\)\.finally/,
    'the row must be marked before the removal, and cleared when it settles'
  )
  assert.match(source, /disabled=\{removing\}/, 'that row must not open while it is leaving')
  assert.match(source, /project__removing[\s\S]{0,200}?t\('Removing…'\)/, 'the row must say the removal in words')
  assert.match(css, /\.project__removing \{[\s\S]{0,280}?white-space: nowrap/, 'the word stays one line beside the name')
})

test('a queued project switch names that one row, not every row', () => {
  const source = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/Sidebar.tsx'), 'utf8')
  const css = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/styles/global.css'), 'utf8')
  assert.match(source, /data-pending=\{pendingSwitch \? 'true' : undefined\}/, 'a boolean false must not mark every project')
  assert.match(source, /project__waiting[\s\S]{0,80}?t\('Waiting…'\)/, 'the queued project must say it is waiting')
  assert.doesNotMatch(css, /\.project\[data-pending\][^{]*\{[^}]*content:\s*'·'/, 'the name must not grow a dot')
  assert.match(css, /\.project__waiting \{[\s\S]{0,240}?white-space: nowrap/, 'the word stays one line beside the name')
})

test('project-icons stays free of project-icon-data so the emoji table stays in the lazy picker chunk', () => {
  const iconsSource = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/lib/project-icons.ts'), 'utf8')
  assert.equal(iconsSource.includes('project-icon-data'), false)
  const pickerSource = readFileSync(path.resolve(process.cwd(), 'src/renderer/src/components/ProjectIconPicker.tsx'), 'utf8')
  assert.match(pickerSource, /project-icon-search/)
})
