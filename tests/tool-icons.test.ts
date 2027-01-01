import test from 'node:test'
import assert from 'node:assert/strict'
import {
  Bot,
  Camera,
  ClipboardList,
  Clock,
  FilePen,
  FilePlus,
  FileSearch,
  FileText,
  FolderOpen,
  Globe,
  ImagePlus,
  Keyboard,
  ListChecks,
  MessageCircleQuestion,
  Monitor,
  MousePointerClick,
  Plug,
  SquareTerminal,
  Target,
  Terminal,
  TextSearch,
  Users,
  Wrench
} from 'lucide-react'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { toolIconOf, toneIconOf } from '../src/renderer/src/lib/tool-icons'
import { summarizeTool, toolRendererOf, toolToneOf } from '../src/renderer/src/lib/tool-renderers'

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

test('only a confirmed goal outcome can label the tool row as complete', () => {
  const call = {
    kind: 'tool' as const, id: 'g', toolCallId: 'g', toolName: 'desktop_goal_finish',
    args: { status: 'complete', summary: 'Verified the first change' }, order: 1, timestamp: 0
  }
  for (const status of ['proposed', 'running', 'error', 'aborted'] as const) {
    assert.equal(summarizeTool({ ...call, status }).label, 'Goal')
  }
  for (const [status, label] of [['progress', 'Goal progress'], ['complete', 'Goal complete'], ['blocked', 'Goal blocked']]) {
    const row = summarizeTool({ ...call, status: 'ok', details: { status } })
    assert.equal(row.label, label)
    assert.equal(row.detail, call.args.summary)
  }
  const unchanged = summarizeTool({ ...call, status: 'ok', details: { status: 'unchanged' } })
  assert.equal(unchanged.label, 'No new progress')
  assert.ok(!unchanged.detail)
  assert.equal(summarizeTool({ ...call, status: 'ok' }).label, 'Goal complete')
})

test('group headings classify by name without formatting tool arguments', () => {
  for (const [toolName, expected] of Object.entries({
    bash: 'command', powershell: 'command', read: 'read', ls: 'search', write: 'edit',
    swarm_task: 'subagent', exit_plan_mode: 'plan', generate_image: 'image',
    computer: 'computer', mcp__server__tool: 'generic', constructor: 'generic'
  })) {
    assert.equal(toolToneOf(toolName), expected)
    const summary = summarizeTool({
      kind: 'tool', id: 't', toolCallId: 't', toolName, args: {}, status: 'ok', order: 1, timestamp: 0
    })
    assert.equal(summary.tone, expected)
  }
  assert.equal(toolRendererOf('constructor'), 'generic')
  const group = read('src/renderer/src/components/ToolGroup.tsx')
  assert.match(group, /counts\[toolToneOf\(item\.toolName\)\]/)
  assert.doesNotMatch(group, /summarizeTool\(/)
})

/**
 * A tool row is read by its glyph before its verb is, and the registry is the
 * one place that decides the drawing. This pins the vocabulary: every kind of
 * work keeps its own glyph, and the two same-verb pairs (write/edit, bash/
 * powershell, ls/grep) draw apart, so a trace of mixed work reads as mixed
 * work at a glance.
 */
test('every kind of tool call wears its own glyph', () => {
  assert.equal(toolIconOf('read', 'read'), FileText)
  assert.equal(toolIconOf('ls', 'search'), FolderOpen)
  assert.equal(toolIconOf('grep', 'search'), TextSearch)
  assert.equal(toolIconOf('find', 'search'), FileSearch)
  assert.equal(toolIconOf('write', 'edit'), FilePlus)
  assert.equal(toolIconOf('edit', 'edit'), FilePen)
  assert.equal(toolIconOf('bash', 'command'), SquareTerminal)
  assert.equal(toolIconOf('powershell', 'command'), Terminal)
  assert.equal(toolIconOf('subagent', 'subagent'), Bot)
  assert.equal(toolIconOf('swarm_task', 'subagent'), Users)
  assert.equal(toolIconOf('desktop_todo', 'generic'), ListChecks)
  assert.equal(toolIconOf('todoWrite', 'generic'), ListChecks)
  assert.equal(toolIconOf('desktop_goal_finish', 'plan'), Target)
  assert.equal(toolIconOf('desktop_schedule', 'generic'), Clock)
  assert.equal(toolIconOf('exit_plan_mode', 'plan'), ClipboardList)
  assert.equal(toolIconOf('desktop_ask_user', 'question'), MessageCircleQuestion)
  assert.equal(toolIconOf('generate_image', 'image'), ImagePlus)
  assert.equal(toolIconOf('mcp__server__tool', 'generic'), Plug)
})

test('an unknown tool falls back to the tone glyph, not a question mark', () => {
  assert.equal(toolIconOf('someExtension', 'edit'), FilePen)
  assert.equal(toolIconOf('someExtension', 'command'), SquareTerminal)
  assert.equal(toolIconOf('someExtension', 'search'), TextSearch)
  assert.equal(toolIconOf('someExtension', 'generic'), Wrench)
  assert.equal(toneIconOf('read'), FileText)
  assert.equal(toneIconOf('edit'), FilePen)
  assert.equal(toneIconOf('command'), SquareTerminal)
  assert.equal(toneIconOf('search'), TextSearch)
  assert.equal(toneIconOf('generic'), Wrench)
})

test('a browser call draws the page or the action it performs', () => {
  assert.equal(toolIconOf('browser', 'generic', { action: 'open' }), Globe)
  assert.equal(toolIconOf('browser', 'generic', { action: 'snapshot' }), Globe)
  assert.equal(toolIconOf('browser', 'generic', { action: 'click' }), MousePointerClick)
  assert.equal(toolIconOf('browser', 'generic', { action: 'type' }), Keyboard)
  assert.equal(toolIconOf('browser', 'generic', { action: 'press' }), Keyboard)
  assert.equal(toolIconOf('browser', 'generic', { action: 'screenshot' }), Camera)
  assert.equal(toolIconOf('browser', 'generic', {}), Globe)
})

test('a computer call draws the action it performs', () => {
  assert.equal(toolIconOf('computer', 'computer', { action: 'click' }), MousePointerClick)
  assert.equal(toolIconOf('computer', 'computer', { action: 'move' }), MousePointerClick)
  assert.equal(toolIconOf('computer', 'computer', { action: 'scroll' }), MousePointerClick)
  assert.equal(toolIconOf('computer', 'computer', { action: 'type' }), Keyboard)
  assert.equal(toolIconOf('computer', 'computer', { action: 'key' }), Keyboard)
  assert.equal(toolIconOf('computer', 'computer', { action: 'screenshot' }), Camera)
  assert.equal(toolIconOf('computer', 'computer', {}), Monitor)
  assert.equal(toolIconOf('computer', 'computer', undefined), Monitor)
})

test('the stream wears the registry, not its own private table', () => {
  const card = read('src/renderer/src/components/ToolCard.tsx')
  const trail = read('src/renderer/src/components/ProcessTrail.tsx')
  const group = read('src/renderer/src/components/ToolGroup.tsx')
  // The row asks for its glyph by tool name and arguments; the batch heads ask
  // by the tone the activity summary chose. Neither keeps a copy of the map.
  assert.match(card, /toolIconOf\(item\.toolName, summary\.tone, item\.args\)/)
  assert.match(trail, /toneIconOf\(activity\.tone\)/)
  assert.match(group, /toneIconOf\(tone\)/)
  assert.doesNotMatch(card, /const TONE_ICONS/, 'ToolCard must not keep a second icon table')
  assert.doesNotMatch(trail, /const ACTION_ICONS/, 'ProcessTrail must not keep a second icon table')
})
