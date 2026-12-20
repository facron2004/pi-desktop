import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { after, test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server.browser'
import type { AppSettings, ContextBreakdown, RuntimeStatus, SessionContextSnapshot } from '@shared/types'
import { contrastRatio, type RgbaColor } from '../src/renderer/src/lib/accent-ink'
import { contextReading } from '../src/renderer/src/lib/context-reading'
import { translate } from '../src/renderer/src/lib/i18n'
import {
  acceptPromptPrediction,
  visiblePromptPrediction
} from '../src/renderer/src/lib/prompt-prediction'
import {
  clearViewState,
  migrateViewState,
  readToolOpen,
  writeToolOpen
} from '../src/renderer/src/lib/view-state'

const read = (rel: string): string => readFileSync(path.resolve(process.cwd(), rel), 'utf8')

function extractBlock(css: string, selector: string, fromIndex = 0): string {
  const firstIdx = css.indexOf(selector, fromIndex)
  assert.ok(firstIdx >= 0, `selector not found: ${selector}`)
  let idx = firstIdx
  while (idx > 0 && css[idx - 1] !== '\n') {
    const nextIdx = css.indexOf(selector, idx + 1)
    if (nextIdx < 0) {
      idx = firstIdx
      break
    }
    idx = nextIdx
  }
  const open = css.indexOf('{', idx)
  assert.ok(open >= 0, `opening brace not found for ${selector}`)
  let depth = 0
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === '{') depth += 1
    else if (css[i] === '}') {
      depth -= 1
      if (depth === 0) return css.slice(open + 1, i)
    }
  }
  throw new Error(`unterminated block for ${selector}`)
}

function readTokens(block: string): Map<string, string> {
  const map = new Map<string, string>()
  for (const match of block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    map.set(match[1], match[2].trim())
  }
  return map
}

function parseCssColor(value: string): RgbaColor {
  const trimmed = value.trim()
  if (trimmed.startsWith('#')) {
    assert.match(trimmed, /^#[0-9a-f]{6}$/i, `expected 6-digit hex color, got ${value}`)
    return {
      r: Number.parseInt(trimmed.slice(1, 3), 16),
      g: Number.parseInt(trimmed.slice(3, 5), 16),
      b: Number.parseInt(trimmed.slice(5, 7), 16),
      a: 1
    }
  }
  const match = /^rgba?\(([^)]+)\)$/i.exec(trimmed)
  assert.ok(match, `unsupported CSS color literal: ${value}`)
  const parts = match[1].split(',').map((part) => Number.parseFloat(part.trim()))
  assert.ok(parts.length >= 3 && parts.every((n) => Number.isFinite(n)), `invalid rgba parts: ${value}`)
  return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 }
}

function mixSrgb(first: RgbaColor, weightFirst: number, second: RgbaColor): RgbaColor {
  const w1 = weightFirst
  const w2 = 1 - w1
  return {
    r: first.r * w1 + second.r * w2,
    g: first.g * w1 + second.g * w2,
    b: first.b * w1 + second.b * w2,
    a: 1
  }
}

/* ------------------------------------------------------------------ *
 * Browser/preload harness for SSR component rendering tests.
 * ------------------------------------------------------------------ */

const prevGlobals = {
  window: (globalThis as Record<string, unknown>).window,
  document: (globalThis as Record<string, unknown>).document,
  localStorage: (globalThis as Record<string, unknown>).localStorage,
  requestAnimationFrame: (globalThis as Record<string, unknown>).requestAnimationFrame,
  cancelAnimationFrame: (globalThis as Record<string, unknown>).cancelAnimationFrame
}

const rootDataset: Record<string, string> = {}
const rootStyle = new Map<string, string>()
const storageMap = new Map<string, string>()
const storageMock = {
  getItem: (key: string) => storageMap.get(key) ?? null,
  setItem: (key: string, value: string) => storageMap.set(key, value),
  removeItem: (key: string) => storageMap.delete(key),
  clear: () => storageMap.clear()
}

const BASE_SETTINGS = {
  workspaces: [{ id: 'ws-1', path: 'C:/wave1-proj', name: 'wave1-proj', lastOpenedAt: 1 }],
  hiddenProjects: [],
  projectOrder: ['C:/wave1-proj'],
  archivedSessions: [],
  pinnedSessions: [],
  lastSessions: [],
  activeWorkspaceId: 'ws-1',
  language: 'en'
} as unknown as AppSettings

;(globalThis as Record<string, unknown>).document = {
  documentElement: {
    dataset: rootDataset,
    style: {
      setProperty: (k: string, v: string) => rootStyle.set(k, v),
      removeProperty: (k: string) => rootStyle.delete(k)
    }
  },
  visibilityState: 'visible',
  hasFocus: () => true,
  addEventListener: () => {},
  removeEventListener: () => {},
  querySelector: () => null
}
;(globalThis as Record<string, unknown>).localStorage = storageMock
;(globalThis as Record<string, unknown>).requestAnimationFrame = (cb: () => void) => {
  cb()
  return 1
}
;(globalThis as Record<string, unknown>).cancelAnimationFrame = () => {}
;(globalThis as Record<string, unknown>).window = {
  pi: {
    app: { info: async () => ({ forcedTheme: undefined, platform: 'win32' }), setTheme: async () => {}, getSystemFonts: async () => [] },
    settings: { get: async () => BASE_SETTINGS, patch: async (patch: Partial<AppSettings>) => ({ ...BASE_SETTINGS, ...patch }) },
    runtime: {
      ensure: async () => ({ ok: true }),
      start: async () => ({ ok: true }),
      has: async () => false,
      stop: async () => {},
      onEvent: () => () => {},
      onStatus: () => () => {},
      onRekey: () => () => {},
      onQueue: () => () => {},
      request: async () => ({}),
      respondUi: async () => {}
    },
    sessions: { list: async () => [], hydrate: async () => ({ messages: [], historyTruncated: false }) },
    workspaces: { add: async () => ({ workspace: BASE_SETTINGS.workspaces[0], settings: BASE_SETTINGS }), pick: async () => undefined },
    git: { status: async () => ({ isRepo: false }) },
    fs: { search: async () => [] }
  },
  location: { search: '' },
  localStorage: storageMock,
  matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
  addEventListener: () => {},
  removeEventListener: () => {},
  setInterval: globalThis.setInterval,
  clearInterval: globalThis.clearInterval,
  setTimeout: globalThis.setTimeout,
  clearTimeout: globalThis.clearTimeout,
  dispatchEvent: () => true
}

const { useAppStore } = await import('../src/renderer/src/store/useAppStore')
await useAppStore.getState().bootstrap()
const { ThreadEnvStoreProvider } = await import('../src/renderer/src/components/conversation/ThreadEnvContext')
const { CommandOutput } = await import('../src/renderer/src/components/conversation/CommandOutput')
const { AssistantImage } = await import('../src/renderer/src/components/MessageItem')
const { EffortSlider } = await import('../src/renderer/src/components/EffortSlider')
const { ContextPanel } = await import('../src/renderer/src/components/ContextPanel')
const { ContextCard } = await import('../src/renderer/src/components/ContextCard')

after(() => {
  for (const [key, value] of Object.entries(prevGlobals)) {
    if (value === undefined) delete (globalThis as Record<string, unknown>)[key]
    else (globalThis as Record<string, unknown>)[key] = value
  }
})

/* ------------------------------------------------------------------ *
 * Shell gating, menus, dialogs, and panels (352e2d6 / 05351e7 / 314bf5d)
 * ------------------------------------------------------------------ */

test('Settings gating holds across App shortcuts/events, Launcher actions, and AppMenuBar triggers/items', () => {
  const app = read('src/renderer/src/App.tsx')
  const launcher = read('src/renderer/src/components/Launcher.tsx')
  const menuBar = read('src/renderer/src/components/AppMenuBar.tsx')

  // Global keyboard shortcuts and custom events stay quiet while Settings replaces the stage.
  for (const key of [
    "matches('previous-page') || matches('next-page')",
    "matches('previous-chat') || matches('next-chat')",
    "matches('new-chat')",
    "matches('focus-composer')",
    "matches('next-model')",
    "matches('next-thinking')"
  ]) {
    const idx = app.indexOf(`if (${key}) {`)
    assert.ok(idx >= 0, `missing App shortcut branch: ${key}`)
    assert.match(
      app.slice(idx, idx + 140),
      /deskPage\s*===\s*'settings'/,
      `App shortcut ${key} must gate on deskPage === 'settings'`
    )
  }
  assert.match(
    app,
    /if \(matches\('session-tree'\)\) \{\s*const \{ deskPage: currentDeskPage, items: currentItems \} = useAppStore\.getState\(\)\s*if \(currentDeskPage === 'settings' \|\| !currentItems\.length\) return/
  )
  assert.match(
    app,
    /if \(mod && !event\.shiftKey && !event\.altKey && \/\^\[1-9\]\$\/\.test\(event\.key\)\)[\s\S]{0,120}?if \(currentDeskPage === 'settings'\) return/
  )
  assert.match(
    app,
    /const onOpenSessionTree = \(\) => \{\s*const \{ deskPage: currentDeskPage, items: currentItems \} = useAppStore\.getState\(\)\s*if \(currentDeskPage === 'settings' \|\| !currentItems\.length\) return/
  )
  assert.match(
    app,
    /const narrowMainStage = Boolean\(!deskPage && floatingRail\)/,
    'narrowMainStage should fold floating rail cleanly without stale readingContextJump state'
  )
  assert.doesNotMatch(app, /readingContextJump/)

  // Launcher hides mode-* and conversation/project-specific actions when conversationAvailable === false.
  assert.match(launcher, /const CONVERSATION_ACTION_IDS = new Set\(\[[\s\S]*?'copy'[\s\S]*?'model-next'[\s\S]*?'restart-runtime'[\s\S]*?'copy-project-path'[\s\S]*?\]\)/)
  assert.match(
    launcher,
    /shell\.conversationAvailable === false &&\s*\(action\.id\.startsWith\('mode-'\) \|\| CONVERSATION_ACTION_IDS\.has\(action\.id\)\)/
  )
  assert.match(launcher, /if \(action\.id === 'branch'\)\s*\{\s*return hasMessages && hasForkTarget && shell\.conversationAvailable !== false/)
  assert.match(launcher, /if \(MESSAGE_ACTION_IDS\.has\(action\.id\)\)\s*\{\s*return hasMessages && shell\.conversationAvailable !== false/)
  assert.match(app, /conversationAvailable:\s*deskPage !== 'settings'/)

  // AppMenuBar disables sidebar toggle, File exports, and View panel/thread items while Settings is open.
  assert.match(menuBar, /settingsOpen\s*=\s*false/)
  assert.match(menuBar, /className="app-menu__button"[\s\S]{0,120}?disabled=\{settingsOpen\}/)
  assert.match(menuBar, /label: `\$\{t\('Export conversation'\)\}…`,[\s\S]{0,100}?disabled: !hasItems \|\| settingsOpen/)
  assert.match(menuBar, /label: `\$\{t\('Export as Markdown'\)\}…`,[\s\S]{0,100}?disabled: !hasItems \|\| settingsOpen/)
  for (const label of [
    "t('Side chat')",
    "t('Review changes')",
    "t('Review')",
    "t('Commands')",
    "t('Project files')",
    "t('Browser')",
    "t('Images')",
    "t('Swarm')",
    "t('Terminal')",
    "t('Scheduled tasks')",
    "t('Plugin and skill marketplace')"
  ]) {
    assert.match(
      menuBar,
      new RegExp(`${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]{0,120}?disabled:\\s*settingsOpen`),
      `AppMenuBar View item ${label} must disable while settingsOpen`
    )
  }
  assert.match(menuBar, /t\('Compact'\), onSelect: onCompact, disabled: !canCompact \|\| settingsOpen/)
})

test('AppMenuBar supports ArrowLeft/ArrowRight menu bar traversal and ArrowDown opening', () => {
  const menuBar = read('src/renderer/src/components/AppMenuBar.tsx')
  assert.match(menuBar, /interface MenuBarEntry \{\s*trigger: HTMLButtonElement \| null\s+open: boolean\s+close: \(\) => void\s*\}/)
  assert.match(menuBar, /const groupsRef = useRef<HTMLElement \| null>\(null\)/)
  assert.match(menuBar, /const menuEntriesRef = useRef<MenuBarEntry\[\]>\(\[\]\)/)
  assert.match(menuBar, /if \(event\.isComposing \|\| event\.keyCode === 229\) return/)
  assert.match(menuBar, /event\.key !== 'ArrowLeft' && event\.key !== 'ArrowRight' && event\.key !== 'ArrowDown'/)
  assert.match(menuBar, /const inBar = Boolean\(groupsRef\.current\?\.contains\(active\)\)/)
  assert.match(menuBar, /const inPopover = Boolean\(active\.closest\('\.app-menu__popover'\)\)/)
  assert.match(menuBar, /if \(event\.key === 'ArrowDown'\) \{[\s\S]{0,180}?active\.click\(\)/)
  assert.match(menuBar, /const delta = event\.key === 'ArrowRight' \? 1 : -1/)
  assert.match(menuBar, /const nextIndex = \(currentIndex \+ delta \+ entries\.length\) % entries\.length/)
  assert.match(
    menuBar,
    /if \(openIndex >= 0\) \{\s*entries\[openIndex\]\?\.close\(\)\s*nextTrigger\.focus\(\)\s*nextTrigger\.click\(\)\s*return\s*\}\s*nextTrigger\.focus\(\)/
  )
  for (const idx of [0, 1, 2, 3]) {
    assert.match(menuBar, new RegExp(`<MenuGroup\\s+index=\\{${idx}\\}\\s+entriesRef=\\{menuEntriesRef\\}`))
  }
})

test('AgentSettings Escape cancels image output dir without committing on blur and locks Reset cleanly', () => {
  const agent = read('src/renderer/src/components/settings/AgentSettings.tsx')
  assert.match(agent, /const \[imageDirBusy, setImageDirBusy\] = useState<'save' \| 'reset' \| null>\(null\)/)
  assert.match(agent, /const cancelImageOutputDirRef = useRef\(false\)/)
  assert.match(
    agent,
    /const isImageOutputDirDefault =\s*!settings\.imageOutputDir\?\.trim\(\) && imageOutputDirDraft\.trim\(\) === DEFAULT_IMAGE_OUTPUT_DIR/
  )
  assert.match(agent, /onFocus=\{\(\) => \{\s*cancelImageOutputDirRef\.current = false\s*\}\}/)
  assert.match(
    agent,
    /onBlur=\{\(\) => \{\s*if \(cancelImageOutputDirRef\.current\) \{\s*cancelImageOutputDirRef\.current = false\s*return\s*\}\s*commitImageOutputDir\(\)\s*\}\}/
  )
  assert.match(
    agent,
    /if \(event\.key === 'Escape'\) \{\s*event\.preventDefault\(\)\s*event\.stopPropagation\(\)\s*cancelImageOutputDirRef\.current = true\s*setImageOutputDirDraft\(settings\.imageOutputDir \?\? DEFAULT_IMAGE_OUTPUT_DIR\)\s*event\.currentTarget\.blur\(\)\s*\}/
  )
  assert.match(agent, /disabled=\{imageDirBusy !== null \|\| isImageOutputDirDefault\}/)
  assert.match(agent, /aria-busy=\{imageDirBusy === 'reset' \|\| undefined\}/)
  assert.match(agent, /if \(!ok\) setImageOutputDirDraft\(previousDraft\)/)
  assert.match(agent, /t\(imageDirBusy === 'reset' \? 'Resetting…' : 'Reset'\)/)
})

test('ImChannelSettings renders a single error alert, routes Create IM Bot through Popover for Escape, and guards Send code', () => {
  const im = read('src/renderer/src/components/ImChannelSettings.tsx')
  assert.match(im, /import \{ handleListboxTriggerKeyDown, Popover \} from '\.\/Popover'/)
  assert.doesNotMatch(im, /\bmenuOpen\b|\bsetMenuOpen\b|className="im-bots__menu"/, 'custom menu state must stay replaced by Popover')
  assert.match(im, /<div className="im-bots__create">\s*<Popover[\s\S]{0,200}?className="im-bots__create-trigger"[\s\S]{0,450}?handleListboxTriggerKeyDown/)
  assert.match(im, /<div role="menu" aria-label=\{t\('Create IM Bot'\)\}>/)
  assert.match(im, /\{selected\.error \? \(\s*<p className="im-bot-test" data-tone="error" role="alert">\{t\(selected\.error\)\}<\/p>\s*\) : null\}/)
  assert.doesNotMatch(im, /!testLine && selected\.state === 'error' && selected\.error/, 'duplicate selected.error fallback returned')
  assert.match(im, /\{testLine \? \(\s*<p className="im-bot-test" data-tone=\{testLine\.ok \? 'ok' : 'error'\} role=\{testLine\.ok \? 'status' : 'alert'\}>\{testLine\.text\}<\/p>\s*\) : null\}/)
  assert.match(im, /const \[sendingCode, setSendingCode\] = useState\(false\)/)
  assert.match(im, /if \(!selected \|\| !verifyCode\.trim\(\) \|\| sendingCode\) return/)
  assert.match(im, /disabled=\{sendingCode \|\| !verifyCode\.trim\(\)\}[\s\S]{0,100}?aria-busy=\{sendingCode \|\| undefined\}/)
  assert.match(im, /sendingCode \? t\('Sending…'\) : t\('Send code'\)/)
})

test('ExtensionDialog root carries tabIndex=-1 and ConfirmDialog locks dismissal and controls on confirmBusy', () => {
  const ext = read('src/renderer/src/components/ExtensionDialog.tsx')
  assert.match(ext, /ref=\{dialogRef\}[\s\S]{0,160}?role="dialog"\s+tabIndex=\{-1\}/)

  const confirm = read('src/renderer/src/components/ConfirmDialog.tsx')
  assert.match(confirm, /const dismiss = \(\) => \{\s*if \(confirmBusy\) return\s*onCancel\(\)\s*\}/)
  assert.match(confirm, /useDialogFocus\(dialogRef, dismiss\)/)
  assert.match(confirm, /className="modal-layer" onMouseDown=\{dismiss\}/)
  assert.match(confirm, /className="icon-btn"[\s\S]{0,120}?onClick=\{dismiss\}[\s\S]{0,80}?disabled=\{confirmBusy \|\| undefined\}/)
  assert.match(confirm, /<button type="button" className="btn" onClick=\{dismiss\} disabled=\{confirmBusy \|\| undefined\}/)
  assert.match(
    confirm,
    /disabled=\{Boolean\(confirmDisabled \|\| confirmBusy\)\}\s+aria-busy=\{confirmBusy \|\| undefined\}/
  )
})

test('CommandsPanel uses Popover filter listbox, disables stop actions while busy, and offers Clear the filter on filtered empty', () => {
  const panel = read('src/renderer/src/components/CommandsPanel.tsx')
  const css = read('src/renderer/src/styles/commands.css')

  assert.doesNotMatch(panel, /<select\b/, 'native select must stay replaced by Popover listbox')
  assert.match(panel, /import \{ Popover, handleListboxTriggerKeyDown \} from '\.\/Popover'/)
  assert.match(panel, /className="commands__filter-popover"/)
  assert.match(
    panel,
    /className="commands__filter-btn"[\s\S]{0,180}?aria-haspopup="listbox"[\s\S]{0,260}?handleListboxTriggerKeyDown\(event, open, toggle\)/
  )
  assert.match(panel, /className="commands__filter-menu" role="listbox" aria-label=\{t\('Filter commands'\)\}/)
  assert.match(panel, /role="option"[\s\S]{0,80}?aria-selected=\{entry\.value === filter\}/)

  assert.match(panel, /const stopRun = useCallback\(async \(\) => \{\s*if \(!selected \|\| stopping !== null\) return/)
  assert.match(panel, /const stopInline = useCallback\(async \(\) => \{\s*if \(!selected \|\| stopping !== null\) return/)
  assert.equal((panel.match(/disabled=\{stopping !== null\}/g) ?? []).length, 2)
  assert.match(panel, /aria-busy=\{stopping === 'run' \|\| undefined\}/)
  assert.match(panel, /aria-busy=\{stopping === 'inline' \|\| undefined\}/)

  assert.match(panel, /filter !== 'all' && allRecords\.length > 0/)
  assert.match(panel, /t\('No commands match the filter\.'\)/)
  assert.match(panel, /<button type="button" className="commands__link" onClick=\{\(\) => setFilter\('all'\)\}>\s*\{t\('Clear the filter'\)\}/)
  assert.equal(translate('No commands match the filter.', 'zh-CN'), '没有匹配过滤条件的命令。')
  assert.equal(translate('Clear the filter', 'zh-CN'), '清除筛选')

  assert.match(css, /\.commands__filter-btn\s*\{/)
  assert.match(css, /\.commands__filter-option\[aria-selected='true'\]\s*\{/)
  assert.match(css, /\.commands__state-line\[data-status='aborted'\] \.commands__state-word\s*\{\s*color:\s*var\(--text-secondary\);/)
})

/* ------------------------------------------------------------------ *
 * Context panels, EffortSlider, Composer ghost text, CommandOutput,
 * FileChangeSummary preview, and MessageItem inspect (352e2d6/b68fa54/f854528/314bf5d)
 * ------------------------------------------------------------------ */

test('ContextPanel separates permanent .ctx__note from transient .ctx__hint, and SessionContextPanel retains errors and prevents Escape default', () => {
  const statsReading = contextReading({
    stats: { contextUsage: { tokens: 1200, contextWindow: 10000, percent: 12 } },
    items: []
  })
  assert.equal(statsReading.tokens, 1200)
  assert.equal(statsReading.source, 'pi')

  const prev = useAppStore.getState()
  try {
    useAppStore.setState({
      items: [
        {
          id: 'a-wave1',
          kind: 'assistant',
          blocks: [{ type: 'text', text: 'ok' }],
          streaming: false,
          timestamp: 1,
          order: 1,
          usage: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, totalTokens: 1200 }
        }
      ]
    })
    const populatedHtml = renderToStaticMarkup(createElement(ContextPanel, {}))
    assert.match(populatedHtml, /class="ctx__note"/)
    assert.match(populatedHtml, /Estimated from the transcript/)
    assert.doesNotMatch(populatedHtml, /role="dialog"/)
    assert.doesNotMatch(
      populatedHtml,
      /class="ctx__hint"/,
      'settled non-empty ContextPanel must not render .ctx__hint (reserved for transient loading/empty status)'
    )
    assert.equal((populatedHtml.match(/aria-describedby="[^"]+"/g) ?? []).length, 2)

    useAppStore.setState({ items: [] })
    const emptyHtml = renderToStaticMarkup(createElement(ContextPanel, {}))
    assert.equal((emptyHtml.match(/class="ctx__note"/g) ?? []).length, 1)
    assert.match(emptyHtml, /<p class="ctx__hint" role="status">Pi has not reported statistics for this conversation yet\.<\/p>/)
  } finally {
    useAppStore.setState(prev)
  }

  const contextPanel = read('src/renderer/src/components/ContextPanel.tsx')
  assert.match(contextPanel, /<p className="ctx__note" id=\{breakdownNoteId\}>\{breakdownHint\}<\/p>/)
  assert.match(contextPanel, /id=\{sourceNoteId\}/)
  assert.equal((contextPanel.match(/className="ctx__hint"/g) ?? []).length, 2)

  const globalCss = read('src/renderer/src/styles/global.css')
  const sessionCtxCss = read('src/renderer/src/styles/session-context.css')
  assert.match(globalCss, /\.ctx__hint,\s*\.ctx__note\s*\{/)
  assert.match(sessionCtxCss, /\.session-context \.ctx__hint,\s*\.session-context \.ctx__note\s*\{/)

  const sessionCtx = read('src/renderer/src/components/SessionContextPanel.tsx')
  const catchBlock = sessionCtx.match(/catch \{\s*if \(!cancelled\) \{([\s\S]*?)\}\s*\}/)?.[1] ?? ''
  assert.match(catchBlock, /setFailed\(true\)/)
  assert.doesNotMatch(catchBlock, /setSnapshot\(undefined\)/, 'SessionContextPanel must retain last snapshot on refresh failure')
  assert.match(
    sessionCtx,
    /if \(event\.key === 'Escape' && query\) \{\s*event\.preventDefault\(\)\s*event\.stopPropagation\(\)\s*setQuery\(''\)\s*\}/
  )
})

test('the context card prints the semantic buckets against the window', () => {
  const snapshot: SessionContextSnapshot = {
    source: 'live',
    partial: false,
    historyPartial: false,
    measures: [
      { group: 'system', category: 'preamble', count: 1, chars: 400 },
      { group: 'system', category: 'project_context', count: 1, chars: 200 },
      { group: 'system', category: 'skills', count: 1, chars: 300 },
      { group: 'tools', category: 'definition', tool: 'read', count: 1, chars: 200 },
      { group: 'tools', category: 'definition', tool: 'bash', count: 1, chars: 100 },
      { group: 'tools', category: 'mcpDefinition', tool: 'mcp__github__create_issue', count: 1, chars: 100 },
      { group: 'tools', category: 'toolGuide', count: 1, chars: 100 },
      { group: 'messages', category: 'user', count: 1, chars: 100 },
      { group: 'messages', category: 'toolResult', count: 1, chars: 300 }
    ],
    turns: [],
    entries: [
      {
        group: 'system',
        category: 'project_context',
        name: 'project_context',
        text: '<project_instructions path="C:/proj/AGENTS.md">alpha</project_instructions>',
        chars: 200
      },
      {
        group: 'system',
        category: 'skills',
        name: 'skills',
        text:
          '<available_skills><skill><name>pdf</name><description>Read PDFs</description>' +
          '<location>C:/skills/pdf/SKILL.md</location></skill></available_skills>',
        chars: 300
      }
    ]
  }
  const breakdown: ContextBreakdown = {
    systemPrompt: 500,
    toolDefinitions: 300,
    conversationMessages: 200,
    source: 'request',
    total: 1000
  }
  const html = renderToStaticMarkup(
    createElement(ContextCard, {
      reading: {
        tokens: 1000,
        contextWindow: 2000,
        percent: 50,
        source: 'pi',
        tokensTotal: 1000,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cost: null
      },
      breakdown,
      snapshot,
      loading: false,
      failed: false,
      onRetry: () => {}
    })
  )
  assert.match(html, /ctx-card__eyebrow/)
  assert.match(html, /50% used/)
  assert.match(html, /1K \/ 2K/)
  for (const label of [
    'Messages',
    'Memory files',
    'System tools',
    'System prompt',
    'Skills',
    'MCP tools',
    'Free space'
  ]) {
    assert.match(html, new RegExp(label), `the card is missing ${label}`)
  }
  // Every share divides by the window, so Free space's half is printed beside
  // it and the rows plus Free space add up to 100%.
  assert.match(html, /ctx-card__share">50%</)
  assert.doesNotMatch(html, /ctx-card__resources|ctx-card__section|ctx-card__foot/)
  assert.doesNotMatch(html, /ctx__breakdown--fine|ctx__breakdown-row--group/)
})

test('the context card paints no fill when there is no reading', () => {
  const snapshot: SessionContextSnapshot = {
    source: 'live',
    partial: false,
    historyPartial: false,
    measures: [{ group: 'system', category: 'preamble', count: 1, chars: 400 }],
    turns: [],
    entries: []
  }
  const html = renderToStaticMarkup(
    createElement(ContextCard, {
      reading: {
        tokens: null,
        contextWindow: 2000,
        percent: null,
        source: 'transcript',
        tokensTotal: 0,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cost: null
      },
      breakdown: {
        systemPrompt: 500,
        toolDefinitions: 300,
        conversationMessages: 200,
        source: 'request',
        total: 1000
      },
      snapshot,
      loading: false,
      failed: false,
      onRetry: () => {}
    })
  )
  // A full track would claim a window the card cannot measure; the page paints
  // zero for the same null reading.
  assert.match(html, /style="width:0%"/)
  assert.match(html, /Context used/)
  assert.match(html, /— \/ 2K/)
  assert.doesNotMatch(html, /Free space/)

  // With neither a reading nor a window, the shares still divide by something
  // real — the rows' own sum — instead of a placeholder denominator.
  const bare = renderToStaticMarkup(
    createElement(ContextCard, {
      reading: {
        tokens: null,
        contextWindow: null,
        percent: null,
        source: 'transcript',
        tokensTotal: 0,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cost: null
      },
      breakdown: {
        systemPrompt: 500,
        toolDefinitions: 300,
        conversationMessages: 200,
        source: 'request',
        total: 1000
      },
      snapshot: { ...snapshot, measures: [] },
      loading: false,
      failed: false,
      onRetry: () => {}
    })
  )
  assert.doesNotMatch(bare, /50000%/)
  const bareShares = [...bare.matchAll(/ctx-card__share">([^<]+)</g)].map((match) => match[1])
  assert.deepEqual(bareShares, ['50%', '30%', '20%'])
})

test('an unscaled split falls back to the three group totals', () => {
  const snapshot: SessionContextSnapshot = {
    source: 'live',
    partial: false,
    // A bounded history estimates each group by chars/4 and does not cover the
    // reading; the card must not divide that estimate by the window.
    historyPartial: true,
    measures: [
      { group: 'system', category: 'preamble', count: 1, chars: 400 },
      { group: 'tools', category: 'definition', tool: 'read', count: 1, chars: 200 },
      { group: 'messages', category: 'user', count: 1, chars: 100 }
    ],
    turns: [],
    entries: []
  }
  const html = renderToStaticMarkup(
    createElement(ContextCard, {
      reading: {
        tokens: 1000,
        contextWindow: 2000,
        percent: 50,
        source: 'transcript',
        tokensTotal: 1000,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cost: null
      },
      breakdown: {
        systemPrompt: 500,
        toolDefinitions: 300,
        conversationMessages: 200,
        source: 'request',
        total: 1000
      },
      snapshot,
      loading: false,
      failed: false,
      onRetry: () => {}
    })
  )
  for (const label of ['Messages', 'System tools', 'System prompt', 'Free space']) {
    assert.match(html, new RegExp(label), `the fallback card is missing ${label}`)
  }
  assert.doesNotMatch(html, /MCP tools/)
  assert.doesNotMatch(html, /ctx-card__section/)
  assert.match(html, /style="width:50%"/)
})

test('a breakdown with an unknown remainder prints it instead of stretching', () => {
  const snapshot: SessionContextSnapshot = {
    source: 'live',
    partial: false,
    historyPartial: false,
    measures: [
      { group: 'system', category: 'preamble', count: 1, chars: 400 },
      { group: 'tools', category: 'definition', tool: 'read', count: 1, chars: 200 }
    ],
    turns: [],
    entries: []
  }
  const html = renderToStaticMarkup(
    createElement(ContextCard, {
      reading: {
        tokens: 1000,
        contextWindow: 2000,
        percent: 50,
        source: 'transcript',
        tokensTotal: 1000,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cost: null
      },
      // The conversation row is unknown: the remaining 200 tokens must be a
      // row of their own, not spread across the two known groups.
      breakdown: {
        systemPrompt: 500,
        toolDefinitions: 300,
        conversationMessages: null,
        source: 'request',
        total: 800
      },
      snapshot,
      loading: false,
      failed: false,
      onRetry: () => {}
    })
  )
  assert.match(html, /Unattributed/)
  assert.match(html, /Free space/)
  assert.doesNotMatch(html, /Messages/)
  const shares = [...html.matchAll(/ctx-card__share">([^<]+)</g)].map((match) => match[1])
  assert.deepEqual(shares, ['25%', '15%', '10%', '50%'])
})

test('EffortSlider allows cold-start catalog defaults and prints Unavailable when empty and not loading', () => {
  const prev = useAppStore.getState()
  try {
    useAppStore.setState({
      status: { phase: 'stopped' } as RuntimeStatus,
      piState: undefined
    })
    const coldSliderHtml = renderToStaticMarkup(
      createElement(EffortSlider, {
        disabled: false,
        availableLevels: ['low', 'medium', 'high'],
        levelsLoading: false,
        onBusyChange: () => {}
      })
    )
    assert.match(coldSliderHtml, /role="slider"/)
    assert.match(coldSliderHtml, /aria-disabled="false"/)
    assert.match(coldSliderHtml, /tabindex="0"/)

    const loadingHtml = renderToStaticMarkup(
      createElement(EffortSlider, {
        disabled: false,
        availableLevels: [],
        levelsLoading: true,
        onBusyChange: () => {}
      })
    )
    assert.match(loadingHtml, /Automatic \(Pi default\)/)
    assert.match(loadingHtml, /Loading model reasoning levels…/)

    const unavailableHtml = renderToStaticMarkup(
      createElement(EffortSlider, {
        disabled: false,
        availableLevels: [],
        levelsLoading: false,
        onBusyChange: () => {}
      })
    )
    assert.match(unavailableHtml, /<div class="effort-card__title"[^>]*>Unavailable<\/div>/)
    assert.match(unavailableHtml, /No reasoning levels available for this model\./)
    assert.equal(translate('Unavailable', 'zh-CN'), '不可用')
  } finally {
    useAppStore.setState(prev)
  }

  const slider = read('src/renderer/src/components/EffortSlider.tsx')
  assert.match(slider, /const ready = slice\.status\.phase === 'ready' \|\| isSide \|\| availableLevels\.length > 0/)
})

test('Composer ghost text gates on cwdWait, dismisses on Escape, wires aria-describedby, and has chip remove controls', () => {
  assert.equal(
    visiblePromptPrediction({
      enabled: true,
      prediction: { key: 's1', text: 'Run tests' },
      key: 's1',
      emptyDraft: true,
      canCompose: true,
      runActive: false,
      listOpen: false
    }),
    'Run tests'
  )
  assert.equal(acceptPromptPrediction('', 'Run tests'), 'Run tests')
  assert.equal(acceptPromptPrediction('user typed', 'Run tests'), 'user typed')

  const composer = read('src/renderer/src/components/Composer.tsx')
  assert.match(composer, /const ghostDescId = useId\(\)/)
  assert.match(composer, /const \[ghostDismissed, setGhostDismissed\] = useState\(false\)/)
  assert.match(composer, /const ghostSuggestion = cwdWait \|\| ghostDismissed \? '' : rawGhostSuggestion/)
  assert.match(composer, /setGhostDismissed\(false\)/)
  assert.match(
    composer,
    /if \(\s*ghostSuggestion &&\s*event\.key === 'Escape' &&[\s\S]{0,160}?\) \{\s*event\.preventDefault\(\)\s*event\.stopPropagation\(\)\s*setGhostDismissed\(true\)\s*clearPromptPrediction\(\)\s*return\s*\}/
  )
  assert.match(composer, /<span id=\{ghostDescId\} className="sr-only">/)
  assert.match(composer, /aria-describedby=\{ghostSuggestion \? ghostDescId : undefined\}/)
  assert.equal((composer.match(/className="composer__chip-remove"/g) ?? []).length, 3)
})

test('CommandOutput renders a single toggle without a leading caret and persists open state in view-state', () => {
  const threadKey = 'wave1-cmd-thread'
  clearViewState(threadKey)
  try {
    const bashItem = {
      id: 'bash-wave1',
      kind: 'bash' as const,
      command: 'npm test',
      output: 'all green\n',
      exitCode: 0,
      timestamp: 1,
      order: 1
    }

    const closedHtml = renderToStaticMarkup(
      createElement(
        ThreadEnvStoreProvider,
        { threadKey },
        createElement(CommandOutput, { item: bashItem })
      )
    )
    const toggleMatch = closedHtml.match(/<button\b[^>]*class="tool-link__toggle"[^>]*>[\s\S]*?<\/button>/)
    assert.ok(toggleMatch, 'CommandOutput must render .tool-link__toggle button')
    assert.match(toggleMatch[0], /aria-expanded="false"/)
    assert.match(toggleMatch[0], /<span class="tool-link__target">/)
    assert.doesNotMatch(toggleMatch[0], /class="caret"/, 'CommandOutput toggle must not have a leading caret')
    assert.doesNotMatch(closedHtml, /<button\b[^>]*class="tool-link__target"/, 'CommandOutput must not render a second target button')

    assert.equal(readToolOpen(threadKey, bashItem.id), undefined)
    writeToolOpen(threadKey, bashItem.id, true)
    assert.equal(readToolOpen(threadKey, bashItem.id), true)

    const reopenedHtml = renderToStaticMarkup(
      createElement(
        ThreadEnvStoreProvider,
        { threadKey },
        createElement(CommandOutput, { item: bashItem })
      )
    )
    assert.match(reopenedHtml, /aria-expanded="true"/)
    assert.match(reopenedHtml, /class="tool__body"/)

    migrateViewState(threadKey, 'wave1-cmd-saved.jsonl')
    assert.equal(readToolOpen('wave1-cmd-saved.jsonl', bashItem.id), true)
  } finally {
    clearViewState(threadKey)
    clearViewState('wave1-cmd-saved.jsonl')
  }

  const commandOutput = read('src/renderer/src/components/conversation/CommandOutput.tsx')
  assert.match(commandOutput, /writeToolOpen\(threadKey, item\.id, next\)/)
})

test('FileChangeSummary diff preview uses an accessible non-tooltip region with pin/focus restore controls', () => {
  const summary = read('src/renderer/src/components/FileChangeSummary.tsx')
  const row = read('src/renderer/src/components/conversation/FileChangeRow.tsx')

  assert.doesNotMatch(summary, /role="tooltip"/)
  assert.match(
    summary,
    /className="file-change__preview"\s+role="region"\s+aria-label=\{`\$\{t\('Diff preview'\)\}: \$\{hovered\.path\}`\}\s+tabIndex=\{-1\}/
  )
  assert.match(summary, /const \[pinned, setPinned\] = useState\(false\)/)
  assert.match(summary, /const previewTriggerRef = useRef<HTMLButtonElement \| null>\(null\)/)
  assert.match(summary, /if \(restoreFocus\) \{[\s\S]{0,120}?requestAnimationFrame\(\(\) => trigger\?\.focus\(\)\)/)
  assert.match(summary, /if \(event\.key !== 'Escape'\) return\s*event\.preventDefault\(\)\s*closePreview\(pinned\)/)
  assert.match(summary, /requestAnimationFrame\(\(\) => previewRef\.current\?\.focus\(\)\)/)
  assert.match(summary, /<FileChangePreview key=\{hovered\.path\} change=\{hovered\} onClose=\{\(\) => closePreview\(true\)\} \/>/)

  assert.match(
    row,
    /className="file-change__preview-toggle"[\s\S]{0,160}?aria-expanded=\{Boolean\(previewOpen\)\}[\s\S]{0,80}?aria-controls=\{previewOpen \? previewId : undefined\}/
  )
  assert.match(row, /className="icon-btn file-change__preview-close"/)
})

test('Assistant images keep their transcript anchors without an inspect button', () => {
  const mainHtml = renderToStaticMarkup(
    createElement(
      ThreadEnvStoreProvider,
      { threadKey: 'wave1-img' },
      createElement(AssistantImage, { data: 'AAAA', mimeType: 'image/png', blockKey: 'assistant-9-0' })
    )
  )
  assert.match(mainHtml, /<figure class="assistant__image" data-search-chunk="assistant-9-0">/)
  assert.doesNotMatch(mainHtml, /ghost-btn--inspect|Inspect in context/)

  const sideHtml = renderToStaticMarkup(
    createElement(
      ThreadEnvStoreProvider,
      { threadKey: 'side:wave1-img', surface: 'side' },
      createElement(AssistantImage, { data: 'AAAA', mimeType: 'image/png', blockKey: 'assistant-9-0' })
    )
  )
  assert.doesNotMatch(sideHtml, /ghost-btn--inspect/)
})

/* ------------------------------------------------------------------ *
 * Dark contrast tokens and 24px vs preserved 20px target locks
 * ------------------------------------------------------------------ */

test('Dark contrast tokens and lifted CSS rules meet >= 4.5:1 WCAG AA contrast', () => {
  const tokensCss = read('src/renderer/src/styles/tokens.css')
  const darkTokens = readTokens(extractBlock(tokensCss, ':root {'))
  const get = (name: string) => parseCssColor(darkTokens.get(name)!)

  const dCanvas = get('--surface-canvas')
  const dChrome = get('--surface-chrome')
  const dRaised = get('--surface-raised')
  const dOverlay = get('--surface-overlay')
  const dHover = get('--bg-hover')
  const dActive = get('--bg-active')
  const dBubble = get('--bubble-surface')
  const dTextPrimary = get('--text-primary')
  const dTextSecondary = get('--text-secondary')
  const dTextTertiary = get('--text-tertiary')
  const dAccent = get('--accent')

  for (const [label, bg] of [
    ['canvas', dCanvas],
    ['chrome', dChrome],
    ['raised', dRaised],
    ['overlay', dOverlay],
    ['bg-hover', dHover],
    ['bg-active', dActive]
  ] as const) {
    const ratio = contrastRatio(dTextSecondary, bg)
    assert.ok(ratio >= 4.5, `dark --text-secondary on ${label} (${ratio.toFixed(2)}:1) fell below 4.5:1`)
  }
  assert.ok(contrastRatio(dTextTertiary, dCanvas) >= 4.5, 'dark --text-tertiary on canvas must clear 4.5:1')
  assert.ok(contrastRatio(dTextTertiary, dOverlay) >= 4.5, 'dark --text-tertiary on overlay must clear 4.5:1')

  // Derived color-mix formulas used for .settings-tag, .modal__option-rec, and bubble file links.
  assert.ok(
    contrastRatio(mixSrgb(dTextPrimary, 0.55, dTextSecondary), dActive) >= 4.5,
    '.settings-tag color-mix on dark --bg-active must clear 4.5:1'
  )
  assert.ok(
    contrastRatio(mixSrgb(dTextPrimary, 0.3, dTextSecondary), dHover) >= 4.5,
    '.modal__option-rec color-mix on dark --bg-hover must clear 4.5:1'
  )
  assert.ok(
    contrastRatio(mixSrgb(dTextPrimary, 0.78, dAccent), dBubble) >= 4.5,
    'dark user bubble .md-file-link color-mix on --bubble-surface must clear 4.5:1'
  )

  // Verify the CSS rules upgraded to those AA tokens stay locked.
  const sessionCtxCss = read('src/renderer/src/styles/session-context.css')
  assert.match(extractBlock(sessionCtxCss, '.context-row__label > span {'), /color:\s*var\(--text-secondary\);/)
  assert.match(extractBlock(sessionCtxCss, '.context-row__size {'), /color:\s*var\(--text-secondary\);/)
  const providersCss = read('src/renderer/src/styles/providers.css')
  assert.match(extractBlock(providersCss, '.provider-row__meta {'), /color:\s*var\(--text-secondary\);/)

  const hooksCss = read('src/renderer/src/styles/hooks-settings.css')
  assert.match(extractBlock(hooksCss, '.hooks-empty__events code {'), /color:\s*var\(--text-secondary\);/)

  const marketplaceCss = read('src/renderer/src/styles/marketplace.css')
  assert.match(extractBlock(marketplaceCss, '.marketplace-card__category {'), /color:\s*var\(--text-secondary\);/)

  const globalCss = read('src/renderer/src/styles/global.css')
  assert.match(
    extractBlock(globalCss, '.settings-tag {'),
    /color:\s*color-mix\(in srgb, var\(--text-primary\) 55%, var\(--text-secondary\)\);/
  )
  assert.match(
    extractBlock(globalCss, '.modal__option:hover .modal__option-rec,'),
    /color:\s*color-mix\(in srgb, var\(--text-primary\) 30%, var\(--text-secondary\)\);/
  )
  assert.match(
    extractBlock(globalCss, ":root:not([data-theme='light']) .user-msg__bubble .md-file-link,"),
    /color:\s*color-mix\(in srgb, var\(--text-pure\) 78%, var\(--accent-text\)\);/
  )
})

test('24px WCAG pointer target locks hold while preserved 20px inline-row controls stay bounded', () => {
  const tokensCss = read('src/renderer/src/styles/tokens.css')
  assert.match(tokensCss, /--ctl-xs:\s*24px;/)

  const streamCss = read('src/renderer/src/styles/conversation-stream.css')
  const globalCss = read('src/renderer/src/styles/global.css')
  const marketplaceCss = read('src/renderer/src/styles/marketplace.css')
  const railCss = read('src/renderer/src/styles/session-rail.css')
  const sideCss = read('src/renderer/src/styles/side-chat.css')
  const commitCss = read('src/renderer/src/styles/commit-history.css')
  const appearanceCss = read('src/renderer/src/styles/appearance.css')
  const shortcutsCss = read('src/renderer/src/styles/shortcuts.css')
  const branchCss = read('src/renderer/src/styles/branch-menu.css')
  const modelCss = read('src/renderer/src/styles/model-picker.css')
  const usageCss = read('src/renderer/src/styles/usage-bar.css')

  // Scoped 24px locks (must not widen span.tool-link__target inside CommandOutput/ToolCard).
  const btnToolTarget = extractBlock(streamCss, 'button.tool-link__target {')
  assert.match(btnToolTarget, /min-width:\s*var\(--ctl-xs\);/)
  assert.match(btnToolTarget, /min-height:\s*var\(--ctl-xs\);/)
  assert.match(btnToolTarget, /padding-block:\s*max\(0px, calc\(\(var\(--ctl-xs\) - var\(--leading-small\)\) \/ 2\)\);/)

  const marketplaceTrigger = extractBlock(marketplaceCss, '.marketplace-card__trigger {')
  assert.match(marketplaceTrigger, /min-width:\s*var\(--ctl-xs\);/)
  assert.match(marketplaceTrigger, /min-height:\s*var\(--ctl-xs\);/)
  assert.match(marketplaceTrigger, /padding:\s*max\(0px, calc\(\(var\(--ctl-xs\) - var\(--leading-body\)\) \/ 2\)\) 0;/)

  for (const [css, selector] of [
    [streamCss, '.assistant__usage {'],
    [streamCss, '.file-change__main {'],
    [streamCss, '.file-change__preview-toggle {'],
    [streamCss, '.file-change__preview-close {'],
    [streamCss, '.run-status__stop {'],
    [streamCss, '.run-status__jump {'],
    [globalCss, '.assistant__image figcaption .ghost-btn {'],
    [globalCss, '.user-msg__images .lightbox-trigger,'],
    [globalCss, '.settings-nav__search input {'],
    [globalCss, '.settings-nav__search button {'],
    [globalCss, '.user-msg__actions .ghost-btn {'],
    [globalCss, '.composer__attachment-remove {'],
    [globalCss, '.composer__file-remove {'],
    [globalCss, '.composer__image-ref-remove {'],
    [globalCss, '.composer__chip-remove {'],
    [globalCss, '.app-toast__action {'],
    [globalCss, '.app-toast__open {'],
    [globalCss, '.app-toast__close {'],
    [globalCss, '.code-block__tool {'],
    [sideCss, '.side-ref-chip__remove {'],
    [commitCss, '.change-graph__copy {'],
    [appearanceCss, '.font-menu__clear {'],
    [appearanceCss, '.color-picker__swatch {'],
    [appearanceCss, '.usage-metric__hint {'],
    [shortcutsCss, '.shortcuts-search__clear {'],
    [branchCss, '.branch-menu__search-clear {'],
    [branchCss, '.branch-menu__changes-badge {'],
    [branchCss, '.branch-menu__retry {'],
    [branchCss, '.branch-menu__action-btn {'],
    [modelCss, '.effort-card__point {']
  ] as const) {
    const block = extractBlock(css, selector)
    assert.match(
      block,
      /(?:width|min-width|height|min-height):\s*var\(--ctl-xs\);/,
      `${selector} lost its 24px (--ctl-xs) target lock`
    )
  }

  // The turn rail is the one deliberate exception: its ticks are a compact
  // timeline (a 2px mark in a 14px pitch), so the marker keeps the original
  // 12px row and widens its hit area by a hair instead of taking a 24px row.
  const railMarker = extractBlock(railCss, '.session-rail__marker {')
  assert.match(railMarker, /height:\s*12px;/)
  assert.match(railMarker, /flex:\s*0 0 12px;/)
  assert.match(extractBlock(railCss, '.session-rail__marker::before {'), /inset:\s*-1px -8px;/)

  assert.match(usageCss, /--usage-target-height:\s*max\(24px, var\(--usage-control-height\)\);/)
  assert.match(extractBlock(usageCss, '.usage-bar__control {'), /height:\s*var\(--usage-target-height\);/)
  assert.match(extractBlock(usageCss, '.usage-bar .context-ring {'), /height:\s*var\(--usage-target-height\);/)

  // Preserved 20px locks required by tests/ui-regressions.mjs (4px gap keeps 24px circle clearance).
  const assistantActions = extractBlock(streamCss, '.assistant__copy,\n.assistant__fork {')
  assert.match(assistantActions, /width:\s*20px;/)
  assert.match(assistantActions, /height:\s*20px;/)
  assert.match(assistantActions, /margin-left:\s*var\(--sp-1\);/)

  const queueActions = extractBlock(globalCss, '.composer__queue-action {')
  assert.match(queueActions, /width:\s*20px;/)
  assert.match(queueActions, /height:\s*20px;/)
  assert.match(extractBlock(globalCss, '.composer__queue-actions {'), /gap:\s*var\(--sp-1\);/)

  // Prompt action row stays flush so 24px buttons stay within 24px clearance above .turn__head.
  assert.match(extractBlock(globalCss, '.user-msg__actions {'), /padding-top:\s*0;/)
})
