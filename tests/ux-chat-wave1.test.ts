import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  APP_COMMANDS,
  appCommandName,
  normalizeAppCommandInput
} from '../src/renderer/src/lib/app-commands'

const read = (relPath: string) => readFileSync(path.resolve(process.cwd(), relPath), 'utf8')

test('all localized app command names contain no whitespace and export-md normalizes in zh-CN', () => {
  const slashToken = /^\s*\/([\p{L}\p{N}_:.-]*)$/u
  for (const command of APP_COMMANDS) {
    for (const lang of ['en', 'zh-CN'] as const) {
      const name = appCommandName(command.name, lang)
      assert.ok(!/\s/.test(name), `command ${command.name} (${lang}) has whitespace: ${name}`)
      assert.match(`/${name}`, slashToken, `command /${name} (${lang}) fails detectSlash`)
    }
  }
  assert.equal(appCommandName('export-md', 'zh-CN'), '导出Markdown')
  assert.equal(normalizeAppCommandInput('/导出Markdown'), '/export-md')
  assert.equal(normalizeAppCommandInput('/导出Markdown notes'), '/export-md notes')
})

test('ExtensionDialog listbox is a single Tab stop with Home/End and active scrollIntoView', () => {
  const dialog = read('src/renderer/src/components/ExtensionDialog.tsx')
  assert.match(dialog, /event\.key === 'Home'/, 'listbox lacks Home key support')
  assert.match(dialog, /event\.key === 'End'/, 'listbox lacks End key support')
  assert.match(dialog, /if \(options\.length === 0\) return/, 'listbox does not guard empty options')
  assert.match(dialog, /scrollIntoView\(\{ block: 'nearest' \}\)/, 'active option does not scroll into view')
  assert.match(
    dialog,
    /className="modal__option"[\s\S]{0,180}?tabIndex=\{-1\}|tabIndex=\{-1\}[\s\S]{0,180}?className="modal__option"/,
    'listbox option buttons must stay out of Tab order (tabIndex={-1})'
  )
  assert.match(
    dialog,
    /type="button"[\s\S]{0,180}?className="modal__option"|className="modal__option"[\s\S]{0,180}?type="button"/,
    'listbox option buttons must declare type="button"'
  )
  assert.match(
    dialog,
    /optionsRef\.current\?\.focus\(\{ preventScroll: true \}\)/,
    'clicking an option must keep listbox focus for keyboard Enter/arrow navigation'
  )
})

test('Composer prompt history supports multiline recall and resets on manual edits', () => {
  const composer = read('src/renderer/src/components/Composer.tsx')
  assert.match(composer, /export function promptHistoryStep\(/, 'missing promptHistoryStep helper')
  assert.match(composer, /caretOnFirstLine/, 'ArrowUp must check first line boundary')
  assert.match(composer, /caretOnLastLine/, 'ArrowDown must check last line boundary')
  assert.match(composer, /selectionStart !== selectionEnd/, 'history recall must not hijack text selection')
  assert.match(
    composer,
    /onChange=\{\(event\) => \{[\s\S]{0,220}?setHistoryIndex\(-1\)/,
    'typing into a recalled prompt must reset historyIndex'
  )
})

test('Composer slash/mention popups dismiss cleanly on Escape/Shift+Tab and keep textarea focus on mousedown', () => {
  const composer = read('src/renderer/src/components/Composer.tsx')
  const palette = read('src/renderer/src/components/CommandPalette.tsx')
  const mention = read('src/renderer/src/components/FileMention.tsx')

  assert.match(
    composer,
    /if \(slash\) \{\s*if \(event\.key === 'Escape'\) \{\s*event\.preventDefault\(\)\s*closePalette\(\)\s*return\s*\}\s*if \(event\.key === 'Tab' && event\.shiftKey\) \{\s*(?:\/\/[^\n]*\n\s*)*closePalette\(\)\s*return\s*\}/,
    'empty slash palette must close on Escape and Shift+Tab'
  )
  assert.match(composer, /blurTimerRef/, 'blur dismiss timer must be tracked and cancellable')
  assert.match(
    composer,
    /onFocus=\{\(\) => \{[\s\S]{0,180}?window\.clearTimeout\(blurTimerRef\.current\)/,
    'refocusing textarea must cancel pending blur dismiss timer'
  )
  assert.match(
    palette,
    /className="palette"[\s\S]{0,400}?onMouseDown=\{\(event\) => event\.preventDefault\(\)\}/,
    'CommandPalette root must prevent mousedown blur'
  )
  assert.match(
    mention,
    /className="mention"[\s\S]{0,400}?onMouseDown=\{\(event\) => event\.preventDefault\(\)\}/,
    'FileMention root must prevent mousedown blur'
  )
})

test('Composer waits for trailing whitespace before locking slash commands and loads skills for AddMenu', () => {
  const composer = read('src/renderer/src/components/Composer.tsx')
  const addMenu = read('src/renderer/src/components/AddMenu.tsx')

  assert.match(
    composer,
    /export function recognizeCommandInput[\s\S]{0,200}?\/\^\\s\*\\\/\(\[\^\\s\/\]\+\)\\s\+\(\[\\s\\S\]\*\)\$\/u/,
    'recognizeCommandInput must require trailing whitespace so prefix-sharing commands stay reachable'
  )
  assert.match(composer, /onOpenSkills=\{loadSkillCommands\}/, 'Composer must pass onOpenSkills to AddMenu')
  assert.match(composer, /loadingSkills=\{loadingSkillCommands\}/, 'Composer must pass loadingSkills to AddMenu')
  assert.match(
    addMenu,
    /if \(page !== 'skills' \|\| skillCommands\.length > 0\) return\s*onOpenSkills\?\.\(\)/,
    'AddMenu must trigger skill loading when Skills opens'
  )
  assert.match(addMenu, /t\('Loading skills…'\)/, 'AddMenu must show loading state while skills refresh')
  assert.match(
    addMenu,
    /title=\{busy && taskMode \? t\('Stop the current run before changing modes'\) : undefined\}/,
    'disabled task modes in AddMenu must explain why they are disabled'
  )
})

test('Composer supports OS file drag-and-drop across the composer box and toasts oversized clipboard images', () => {
  const composer = read('src/renderer/src/components/Composer.tsx')
  assert.match(composer, /data-drag-over=\{dragOver \? 'true' : undefined\}/, 'missing data-drag-over hook on .composer')
  assert.match(composer, /onDragOver=\{\(event\) => \{[\s\S]{0,200}?event\.preventDefault\(\)/, 'missing dragover preventDefault on .composer')
  assert.match(composer, /event\.dataTransfer\.dropEffect = 'copy'/, 'missing dropEffect on .composer dragover')
  assert.match(composer, /t\('Image is too large to attach'\)/, 'missing feedback toast for oversized clipboard images')
  assert.doesNotMatch(
    composer,
    /<textarea[\s\S]*?onDrop=/,
    'drop handler should live on .composer rather than only on <textarea>'
  )
})

test('Thread in-conversation search fixes first-Enter jump, hit clamping, focus restore, pi:search-conversation, and Markdown highlights', () => {
  const thread = read('src/renderer/src/components/Thread.tsx')
  const markdown = read('src/renderer/src/components/Markdown.tsx')

  assert.match(thread, /window\.addEventListener\('pi:search-conversation', onSearchConversation\)/, 'missing pi:search-conversation listener')
  assert.match(thread, /window\.removeEventListener\('pi:search-conversation', onSearchConversation\)/, 'missing pi:search-conversation cleanup')
  assert.match(thread, /searchJumpedRef/, 'first Enter must jump to hit 0 before stepping')
  assert.match(thread, /searchReturnFocusRef/, 'closing search must restore focus')
  assert.match(thread, /setHitIndex\(\(current\) => Math\.min\(current, hits\.length - 1\)\)/, 'hitIndex must clamp when results shrink')
  assert.match(thread, /const searchResultsId = useId\(\)/, 'search results id must use useId()')
  assert.match(
    thread,
    /aria-controls=\{searchResultsOpen && hits\.length > 0 \? searchResultsId : undefined\}/,
    'aria-controls must only reference mounted results'
  )
  assert.doesNotMatch(thread, /hits\.slice\(0, 6\)/, 'search results dropdown must not silently cap at 6 hits')
  assert.match(thread, /<span className="thread-search__source">\{t\(hit\.source\)\}<\/span>/, 'search source label must be translated')
  assert.match(thread, /searchableChunks\(\[turn\], workspacePath\)/, 'ThreadTurnView search match must pass workspacePath')

  assert.match(markdown, /Array\.isArray\(children\)/, 'Markdown Highlight must handle mixed string/element child arrays')
  assert.match(markdown, /td\(\{[\s\S]{0,120}?<Marked>/, 'Markdown table cells must highlight search matches')
  assert.match(markdown, /th\(\{[\s\S]{0,120}?<Marked>/, 'Markdown table headers must highlight search matches')
  assert.match(markdown, /del\(\{[\s\S]{0,120}?<Marked>/, 'Markdown strikethrough must highlight search matches')
  assert.match(markdown, /<a[\s\S]{0,420}?<Marked>\{children\}<\/Marked>/, 'Markdown links must highlight search matches')
})

test('Side Chat image reuse, hydration/error visibility, error text selection, and layout CSS are fixed', () => {
  const toolCard = read('src/renderer/src/components/ToolCard.tsx')
  const sidePanel = read('src/renderer/src/components/side-chat/SideChatPanel.tsx')
  const selBar = read('src/renderer/src/components/side-chat/ThreadSelectionBar.tsx')
  const sideCss = read('src/renderer/src/styles/side-chat.css')

  assert.match(toolCard, /const imageTarget = surface === 'side' \? 'side' : 'main'/, 'ToolCard must scope image reuse by surface')
  assert.match(toolCard, /target: imageTarget/, 'reuseImage must pass scoped target')
  assert.match(toolCard, /<GeneratedImageStrip item=\{item\} target=\{imageTarget\} \/>/, 'GeneratedImageStrip must receive scoped target')

  assert.match(sidePanel, /state\.hydratingSessions\?\.\[key\]/, 'SideChatPanel must mount Thread while hydrating')
  assert.match(sidePanel, /Boolean\(thread\.error\)/, 'SideChatPanel must mount Thread when thread has an error')

  assert.match(selBar, /node\.closest\('\.notice\[data-level="error"\], \.thread-error-banner'\)/, 'ThreadSelectionBar must recognize error notice/banner selections')
  assert.match(selBar, /kind: 'error'/, 'ThreadSelectionBar must dispatch error reference for error selections')

  assert.doesNotMatch(sideCss, /\.side-empty\s*\{[^}]*min-height:\s*220px/, '.side-empty must not lock min-height to 220px')
  assert.match(sideCss, /\.side-empty\s*\{[^}]*overflow-y:\s*auto/, '.side-empty must scroll vertically when tight')
  assert.match(sideCss, /\.side-chat__refs-tray\s*\{[^}]*padding:\s*0 var\(--sp-6\) var\(--sp-2\)/, '.side-chat__refs-tray must align horizontally with composer')
})

test('SessionRail uses unique tooltip IDs and scopes maximized hiding to .main', () => {
  const rail = read('src/renderer/src/components/SessionRail.tsx')
  const railCss = read('src/renderer/src/styles/session-rail.css')

  assert.match(rail, /const tooltipId = useId\(\)/, 'SessionRail must generate unique tooltip IDs via useId()')
  assert.doesNotMatch(rail, /`session-turn-\$\{index\}`/, 'SessionRail must not emit hardcoded colliding session-turn IDs')
  assert.match(
    railCss,
    /\.app:has\(\.tool-panel--maximized\)\s+\.main\s+\.session-rail/,
    'maximized panel rule must only hide the main session rail, not Side Chat'
  )
})

test('goal.css uses valid design tokens and keyboard focus styles', () => {
  const goalCss = read('src/renderer/src/styles/goal.css')
  assert.doesNotMatch(goalCss, /var\(--success\b/, 'goal.css must not reference undefined --success')
  assert.doesNotMatch(goalCss, /var\(--radius-lg\b/, 'goal.css must not reference undefined --radius-lg')
  assert.doesNotMatch(goalCss, /var\(--hover-surface\b/, 'goal.css must not reference undefined --hover-surface')
  assert.match(goalCss, /var\(--status-success\)/, 'goal-done mark should use --status-success')
  assert.match(goalCss, /var\(--status-success-soft\)/, 'goal-done mark should use --status-success-soft')
  assert.match(goalCss, /var\(--r-lg\)/, 'goal-done should use --r-lg')
  assert.match(goalCss, /\.goal-done:focus-within\s+\.goal-done__clear/, 'goal-done clear button should appear on focus-within')
  assert.match(goalCss, /\.goal-done__clear:focus-visible\s*\{[^}]*outline:/, 'goal-done clear button needs a focus-visible ring')
})

test('ARIA menu semantics and tooltips are present on ImageModelPicker, message actions, and error banners', () => {
  const composer = read('src/renderer/src/components/Composer.tsx')
  const thread = read('src/renderer/src/components/Thread.tsx')
  const messageItem = read('src/renderer/src/components/MessageItem.tsx')
  const welcome = read('src/renderer/src/components/Welcome.tsx')
  const errorNotice = read('src/renderer/src/components/conversation/ErrorNotice.tsx')

  assert.match(composer, /className="composer__image-model-list" role="menu" aria-label=\{t\('Image model'\)\}/)
  assert.match(composer, /aria-haspopup="menu"/)
  // Reply copy and user message actions intentionally use HoverTip via aria-label
  // without native title attributes (guarded by tests/ui-regressions.mjs).
  const replyCopyBtn = thread.match(/<button\b(?:=>|[^>])*?className="assistant__copy"(?:=>|[^>])*?>/)?.[0] ?? ''
  assert.match(replyCopyBtn, /aria-label=\{t\(replyCopied \? 'Copied' : 'Copy this answer'\)\}/)
  assert.doesNotMatch(replyCopyBtn, /\btitle=/)
  const userCopyBtn = messageItem.match(/<button\b(?:=>|[^>])*?onClick=\{\(\) => onCopy\(item\.id, item\.text\)\}(?:=>|[^>])*?>/)?.[0] ?? ''
  assert.match(userCopyBtn, /aria-label=\{t\(copied === item\.id \? 'Copied' : 'Copy your message'\)\}/)
  assert.doesNotMatch(userCopyBtn, /\btitle=/)
  const userEditBtn = messageItem.match(/<button\b(?:=>|[^>])*?className="ghost-btn ghost-btn--edit"(?:=>|[^>])*?>/)?.[0] ?? ''
  assert.match(userEditBtn, /aria-label=\{t\('Edit message'\)\}/)
  assert.doesNotMatch(userEditBtn, /\btitle=/)
  assert.match(welcome, /className="thread-error-banner__text" title=\{t\(error\)\}/)
  assert.match(errorNotice, /className="thread-error-banner__text" title=\{t\(message\)\}/)
})
