import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

/**
 * Nothing in the app stages a side chat for the reader.
 *
 * The panel is still there — the menu entry, the launcher command, `Ctrl+Shift+L`
 * and the tool-panel tab open it — but every door that used to carry content
 * into it is gone: the selection bar, the reply and tool-row "Ask Side Chat"
 * buttons, the file-change summary's review door, the goal bar's break-down
 * button, the task rail's two break-down buttons, the Inspector's review
 * actions, and the panel's own preset starters (`Review`, `Break down` and the
 * empty-state chips). The preset prompt builder went with them.
 *
 * This suite walks the sources so a door cannot come back without a decision:
 * if one is wanted again, add it deliberately and change this test.
 */

const root = process.cwd()

function sourceFiles(dir: string, into: string[] = []): string[] {
  for (const entry of readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const relative = path.posix.join(dir, entry.name)
    if (entry.isDirectory()) sourceFiles(relative, into)
    else if (/\.(ts|tsx)$/.test(entry.name)) into.push(relative)
  }
  return into
}

const read = (file: string) => readFileSync(path.join(root, file), 'utf8')

const rendererFiles = sourceFiles('src/renderer/src')

test('no renderer source carries content into the side chat', () => {
  const forbidden: Array<[string, RegExp]> = [
    ['askSideChat', /askSideChat/],
    ['runSidePreset', /runSidePreset/],
    ['SideChatPresetKind', /SideChatPresetKind/],
    ['buildPresetPrompt', /buildPresetPrompt/],
    ['ThreadSelectionBar', /ThreadSelectionBar/],
    ['a side-chat preset', /preset:\s*'(?:explain-live|summarize-main|diagnose-error|breakdown-plan|review-session|review-worktree)'/]
  ]
  const hits: string[] = []
  for (const file of rendererFiles) {
    const source = read(file)
    for (const [label, pattern] of forbidden) {
      if (pattern.test(source)) hits.push(`${label} in ${file}`)
    }
  }
  assert.deepEqual(hits, [], `a side-chat door came back: ${hits.join(', ')}`)
})

test('the shared types no longer describe a side-chat preset', () => {
  const shared = read('src/shared/side-chat.ts')
  assert.doesNotMatch(shared, /SideChatPresetKind/)
  assert.doesNotMatch(shared, /preset\?/)
  assert.doesNotMatch(shared, /stepText/)
  // References are the one thing a side prompt may still carry.
  assert.match(shared, /references\?: SideChatReference\[\]/)
})

test('the side chat panel keeps its clear control and nothing that starts work', () => {
  const header = read('src/renderer/src/components/side-chat/SideChatHeader.tsx')
  assert.match(header, /t\('Clear side chat'\)/, 'the header lost its clear control')
  assert.match(header, /clearing \? 'Clearing…' : 'Clear side chat'/)
  assert.doesNotMatch(header, /setConfirmClearOpen\(false\)\s*onClear\(\)/)
  assert.doesNotMatch(header, /onRunPreset/, 'the header still starts a preset')
  const empty = read('src/renderer/src/components/side-chat/SideChatEmptyState.tsx')
  assert.doesNotMatch(empty, /onSelectPreset|side-empty__chip/, 'the empty state still offers starters')
  // The panel still opens: the tab, the menu, the launcher and the chord stay.
  const shortcuts = read('src/renderer/src/lib/shortcuts.ts')
  assert.match(shortcuts, /'toggle-side-chat'/, 'the side chat lost its chord')
  const panel = read('src/renderer/src/components/ToolPanel.tsx')
  assert.match(panel, /'side-chat'/, 'the side chat lost its panel tab')
})

test('the transcript and the review surfaces no longer offer the side chat', () => {
  const thread = read('src/renderer/src/components/Thread.tsx')
  assert.doesNotMatch(thread, /assistant__ask-side/)
  assert.doesNotMatch(thread, /onReviewInSideChat/)
  const tool = read('src/renderer/src/components/ToolCard.tsx')
  assert.doesNotMatch(tool, /tool-link__ask-side|Ask Side Chat about this tool call/)
  const changes = read('src/renderer/src/components/FileChangeSummary.tsx')
  assert.doesNotMatch(changes, /Review in Side Chat/)
  const inspector = read('src/renderer/src/components/InspectorPanel.tsx')
  assert.doesNotMatch(inspector, /Review in Side Chat/)
  const goal = read('src/renderer/src/components/GoalBar.tsx')
  assert.doesNotMatch(goal, /Break down goal in Side Chat/)
  const tasks = read('src/renderer/src/components/TaskPanel.tsx')
  assert.doesNotMatch(tasks, /Break down .* in Side Chat/)
})
