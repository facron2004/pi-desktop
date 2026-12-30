import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  APP_COMMANDS,
  appCommandName,
  normalizeAppCommandInput
} from '../src/renderer/src/lib/app-commands'
import { choiceOptionIndexForDigit } from '../src/renderer/src/components/ExtensionDialog'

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

test('an interjection goes into the conversation instead of a queue card', () => {
  const composer = read('src/renderer/src/components/Composer.tsx')
  // Only a follow-up is parked: Pi delivers it when the run ends, so it needs a
  // row above the box. A steering message is already held for the current turn's
  // next step and the transcript draws it where it will land.
  assert.match(
    composer,
    /const pendingQueue = queue\.followUp\.map/,
    'the queue card still lists steering messages'
  )
  assert.doesNotMatch(
    composer,
    /queue\.steering\.map/,
    'a steering message is rendered as a queue entry'
  )
  assert.match(composer, /className="composer__queue-tag">\{t\('Queue'\)\}/, 'the card lost its one tag')
  assert.match(composer, /queueAction === 'recall' \? 'Recalling…' : 'Recall queued messages to editor'/)
  assert.match(composer, /queueAction === 'discard' \? 'Discarding…' : 'Discard'/)

  // The bubble Pi is holding reads as sent: the agent has it.
  const item = read('src/renderer/src/components/MessageItem.tsx')
  assert.match(item, /data-pending=\{item\.pending && !item\.steering/, 'a held interjection is dimmed like an unsent prompt')
  assert.match(
    item,
    /\{item\.pending && !item\.steering \? \(/,
    'a held interjection still says it is waiting to be sent'
  )

  // And what Pi has not echoed yet is a bubble, not a second turn: the store
  // marks it `steering` so the transcript folds it into the run it interrupted.
  // It goes in when the reader sends against an open run, not when Pi answers
  // (a prompt is deferred while a settle handler such as a throttle retry
  // runs), and the queued answer only covers a send made against a settled run.
  const store = read('src/renderer/src/store/useAppStore.ts')
  assert.match(
    store,
    /function paintsInterjection\(thread: SessionThread \| undefined, kind: QueueKind\): boolean/,
    'one rule decides what counts as an interjection'
  )
  assert.match(
    store,
    /const showInterjection = paintsInterjection\(view\.threads\[key\], kind\)[\s\S]{0,400}?steering: true/,
    'an interjection is not put in the conversation as the reader typed it'
  )
  assert.match(
    store,
    /const settledItems = crashed\s*\?\s*dropUndeliveredSteers/,
    'a settle other than a crash drops an interjection Pi still holds'
  )
  assert.match(store, /function dropUndeliveredSteers/, 'an undelivered interjection would outlive its run')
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
    // The window is the markup between two attributes of the same button, and it
    // grew when the row learned which choice it was advised to take: the option
    // button carries id, role, tabIndex, aria-selected and then its class.
    /type="button"[\s\S]{0,260}?className="modal__option"|className="modal__option"[\s\S]{0,260}?type="button"/,
    'listbox option buttons must declare type="button"'
  )
  assert.match(
    dialog,
    /optionsRef\.current\?\.focus\(\{ preventScroll: true \}\)/,
    'clicking an option must keep listbox focus for keyboard Enter/arrow navigation'
  )
})

test('ExtensionDialog select listbox supports 1-9 digit selection matching the option number hints', () => {
  assert.equal(choiceOptionIndexForDigit('1', 3), 0)
  assert.equal(choiceOptionIndexForDigit('3', 3), 2)
  assert.equal(choiceOptionIndexForDigit('4', 3), null)
  assert.equal(choiceOptionIndexForDigit('0', 3), null)
  assert.equal(choiceOptionIndexForDigit('a', 3), null)

  const dialog = read('src/renderer/src/components/ExtensionDialog.tsx')
  assert.match(
    dialog,
    /!event\.ctrlKey && !event\.metaKey && !event\.altKey[\s\S]{0,120}?choiceOptionIndexForDigit\(event\.key, options\.length\)/,
    'listbox key handler must gate 1-9 shortcut on unmodified keys'
  )
  assert.match(
    dialog,
    /if \(digitIndex !== null\) \{\s*event\.preventDefault\(\)\s*setSelected\(options\[digitIndex\]\)\s*setCustom\(''\)/,
    'digit shortcut must select the matching option and clear custom text'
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

test('the swarm mode chip is one borderless chip, and pressing it leaves the mode', () => {
  const composer = read('src/renderer/src/components/Composer.tsx')
  const css = read('src/renderer/src/styles/add-menu.css')

  // One chip for every mode. Swarm used to add a bordered two-part box whose
  // left half opened the Swarm page, so entering a mode put a control of a
  // different kind in the bar; it is the same `.composer__mode` button now.
  assert.doesNotMatch(composer, /composer__swarm-mode|composer__swarm-roster/, 'the bordered swarm box came back')
  assert.doesNotMatch(composer, /onOpenSwarm/, 'the chip opens the Swarm page again')
  assert.doesNotMatch(css, /\.composer__swarm-mode|\.composer__swarm-roster/, 'swarm chip chrome is back in the stylesheet')
  assert.match(css, /\.composer__mode\s*\{[^}]*\}/)
  assert.doesNotMatch(css, /\.composer__mode\s*\{[^}]*border:/, 'the mode chip wears a border')

  // The chip prints the mode's own name, not a sentence about it: `Swarm`,
  // never `Swarm Mode`.
  assert.match(composer, /swarm: \{ label: 'Swarm', leave: 'Leave Swarm Mode' \}/)
  assert.doesNotMatch(composer, /label: 'Swarm Mode'/)

  // The live reading is the colour, and the label stays the mode's own name.
  // The chip used to print `Swarm 2` while workers ran; a naked count glued to
  // the mode name read as a broken label, and the roster is where that number
  // belongs. A failed worker stays the roster's reading — the chip never turns
  // red.
  assert.match(
    composer,
    /data-tone=\{agentMode === 'swarm' && swarmPulse\.working > 0 \? 'run' : undefined\}/
  )
  assert.match(composer, /<span>\{t\(modeChip\.label\)\}<\/span>/)
  assert.doesNotMatch(composer, /Swarm \{count\}|swarmPulse\.working\)\)/, 'the mode chip prints a worker count again')
  assert.doesNotMatch(css, /\.composer__mode\[data-tone[^{]*\{[^}]*::before/, 'the swarm chip grew its state dot back')
  assert.doesNotMatch(composer, /data-tone=\{[^}]*swarmPulse\.failed/, 'the swarm chip still picks the danger tone')
  assert.doesNotMatch(css, /\.composer__mode[^{]*\{[^}]*status-danger/, 'the mode chip carries the danger ink')

  // A mode chip's active state is its ink: hovering strengthens the text and
  // paints no grey pill behind it, for every mode.
  assert.match(css, /\.composer__mode:hover:not\(:disabled\)\s*\{[^}]*color: var\(--text\)/, 'hovering a mode chip does not strengthen its ink')
  assert.doesNotMatch(css, /\.composer__mode:hover[^{]*\{[^}]*background/, 'a mode chip paints a grey pill on hover')

  // A press is the way out of the mode, exactly like the goal, plan and
  // plugin chips; the Swarm page keeps its own doors.
  assert.match(
    composer,
    /className="composer__mode"[\s\S]{0,800}?onClick=\{\(\) => void setScopedAgentMode\('default'\)\}/
  )
})

test('Use in the marketplace lands as a chip in the composer, not as invented text', () => {
  const marketplace = read('src/renderer/src/components/Marketplace.tsx')
  const composer = read('src/renderer/src/components/Composer.tsx')
  const store = read('src/renderer/src/store/useAppStore.ts')
  const drafts = read('src/renderer/src/lib/composer-drafts.ts')
  const useLib = read('src/renderer/src/lib/composer-use.ts')

  // The card's Use action no longer types a reference into the textarea: it
  // opens the conversation and hands the entry's chip to the composer.
  assert.match(marketplace, /attachComposerUse\(use\)/, 'Use still opens a conversation without the chip')
  assert.doesNotMatch(marketplace, /insertIntoComposer\(reference/, 'Use still types its reference into the box')
  assert.match(marketplace, /kind: entry\.kind === 'skill' \? 'skill' : 'plugin'/)
  assert.match(store, /attachComposerUse\(use, sessionKey\)/, 'the chip never reaches a draft')
  assert.match(useLib, /export function composerUseText/, 'the chip has no send text')
  assert.match(drafts, /draft\.text\.trim\(\) \|\| draft\.command \|\| draft\.use/, 'a chip alone is an empty draft')

  // The box draws the entry's own name in the capsule a slash command wears,
  // and Backspace twice takes it away like the command chip.
  assert.match(composer, /composerUse && UseIcon \? \(/)
  assert.match(composer, /t\(composerUse\.kind === 'skill' \? 'Skill' : 'Plugin'\)/)
  assert.match(composer, /composerUseText\(currentDraft\.use, language\)/)
  assert.match(composer, /\(command \|\| composerUse\) && event\.key === 'Backspace'/)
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
  assert.match(thread, /hasMatch\(searchableChunks\(turn, workspacePath\), query\)/, 'ThreadTurnView search match must pass workspacePath')

  assert.match(markdown, /Array\.isArray\(children\)/, 'Markdown Highlight must handle mixed string/element child arrays')
  assert.match(markdown, /td\(\{[\s\S]{0,120}?<Marked>/, 'Markdown table cells must highlight search matches')
  assert.match(markdown, /th\(\{[\s\S]{0,120}?<Marked>/, 'Markdown table headers must highlight search matches')
  assert.match(markdown, /del\(\{[\s\S]{0,120}?<Marked>/, 'Markdown strikethrough must highlight search matches')
  assert.match(markdown, /<a[\s\S]{0,420}?<Marked>\{children\}<\/Marked>/, 'Markdown links must highlight search matches')
})

test('a finished generated picture is the answer: the picture alone, and not an artifact row', () => {
  const assistant = read('src/renderer/src/components/conversation/AssistantMessage.tsx')
  const toolCard = read('src/renderer/src/components/ToolCard.tsx')
  const css = read('src/renderer/src/styles/global.css')

  // A settled call draws the picture alone; a running or failed one keeps the
  // row, because there the row is the only reading.
  assert.match(
    assistant,
    /presentation=\{tool\.status === 'ok' \? 'picture' : 'card'\}/,
    'a settled generate_image still draws its row above the picture'
  )
  assert.match(
    toolCard,
    /presentation === 'picture' && item\.toolName === 'generate_image'/,
    'the picture presentation is not scoped to generate_image'
  )
  assert.match(
    toolCard,
    /<GeneratedImageStrip item=\{item\} target=\{imageTarget\} standalone \/>/,
    'the picture presentation is not the strip alone'
  )
  // Standing alone, the picture sits on the text edge rather than at the
  // card's indented glance.
  assert.match(
    css,
    /\.tool__images\[data-standalone\] \{[^}]*padding: 0;/,
    'a standalone picture keeps the card gutter'
  )
})

test('Side Chat image reuse, hydration/error visibility, and layout CSS are fixed', () => {
  const toolCard = read('src/renderer/src/components/ToolCard.tsx')
  const sidePanel = read('src/renderer/src/components/side-chat/SideChatPanel.tsx')
  const sideCss = read('src/renderer/src/styles/side-chat.css')

  assert.match(toolCard, /const imageTarget = surface === 'side' \? 'side' : 'main'/, 'ToolCard must scope image reuse by surface')
  assert.match(toolCard, /target: imageTarget/, 'reuseImage must pass scoped target')
  assert.match(toolCard, /<GeneratedImageStrip item=\{item\} target=\{imageTarget\} \/>/, 'GeneratedImageStrip must receive scoped target')

  assert.match(sidePanel, /state\.hydratingSessions\?\.\[key\]/, 'SideChatPanel must mount Thread while hydrating')
  assert.match(sidePanel, /Boolean\(thread\.error\)/, 'SideChatPanel must mount Thread when thread has an error')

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
    /\.app:has\(\.tool-panel--maximized:not\(\[hidden\]\)\)\s+\.main\s+\.session-rail/,
    'maximized panel rule must only hide the main session rail, not Side Chat, and only while the panel is on screen'
  )
})

test('goal.css uses valid design tokens and keyboard focus styles', () => {
  const goalCss = read('src/renderer/src/styles/goal.css')
  assert.doesNotMatch(goalCss, /var\(--success\b/, 'goal.css must not reference undefined --success')
  assert.doesNotMatch(goalCss, /var\(--radius-lg\b/, 'goal.css must not reference undefined --radius-lg')
  assert.doesNotMatch(goalCss, /var\(--hover-surface\b/, 'goal.css must not reference undefined --hover-surface')
  assert.match(goalCss, /var\(--status-success\)/, 'goal-done mark should use --status-success')
  assert.match(goalCss, /var\(--status-success-soft\)/, 'goal-done mark should use --status-success-soft')
  assert.match(
    goalCss,
    /\.goal-done\s*\{[^}]*border-radius:\s*var\(--r-md\)/,
    'the completed row is one compact line, so it takes --r-md'
  )
  assert.match(
    goalCss,
    /\.goal-done__objective\s*\{[^}]*text-overflow:\s*ellipsis/,
    'the completed row keeps its objective on one line'
  )
  assert.doesNotMatch(goalCss, /\.goal-done__summary/, 'the completed row must not print the completion summary')
  assert.doesNotMatch(goalCss, /\.goal-done__clear/, 'the completed row must carry no clear control')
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
  assert.match(welcome, /<ThreadErrorBanner[\s\S]{0,200}?message=\{error\}/)
  assert.match(errorNotice, /className="thread-error-banner__text" title=\{t\(message\)\}/)
})

test('a fork is offered from a prompt, an answer, a sidebar row and Pi’s command names', () => {
  const messageItem = read('src/renderer/src/components/MessageItem.tsx')
  const thread = read('src/renderer/src/components/Thread.tsx')
  const sidebar = read('src/renderer/src/components/Sidebar.tsx')
  const store = read('src/renderer/src/store/useAppStore.ts')
  const appCommands = read('src/renderer/src/lib/app-commands.ts')

  // The prompt's own row: copy, fork, edit. Fork carries no native title.
  const promptFork = messageItem.match(
    /<button\b(?:=>|[^>])*?className="ghost-btn ghost-btn--fork"(?:=>|[^>])*?>/
  )?.[0] ?? ''
  assert.match(promptFork, /aria-label=\{t\('Fork from this prompt'\)\}/)
  assert.doesNotMatch(promptFork, /\btitle=/)
  assert.match(messageItem, /<GitFork size=\{12\} \/>/)

  // The answer's row offers the fork beside the copy, only on the Main surface.
  assert.match(thread, /onFork=\{isMainSurface && activeSessionFile \? forkFromMessage : undefined\}/)
  assert.match(thread, /onForkAnswer=\{isMainSurface && activeSessionFile \? forkAfterAnswer : undefined\}/)
  assert.match(thread, /className="assistant__fork"/)
  assert.match(thread, /aria-label=\{t\('Fork from this answer'\)\}/)
  assert.match(thread, /<GitFork size=\{13\} aria-hidden="true" \/>/)

  // The shared conversation menu names both actions and waits for that run.
  const menu = read('src/renderer/src/components/ConversationMenu.tsx')
  assert.match(sidebar, /onFork=\{\(\) => onForkSession\(session\)\}/)
  assert.match(sidebar, /onDuplicate=\{\(\) => onDuplicateSession\(session\)\}/)
  assert.match(menu, /t\('Fork from the latest state'\)/)
  assert.match(menu, /t\('Duplicate this conversation'\)/)
  assert.equal(
    menu.match(/disabled=\{branchDisabled\}/g)?.length,
    2,
    'both branch actions wait for that conversation’s run'
  )
  // The sidebar's fork is the conversation's latest state, not its last prompt.
  assert.match(store, /async forkSessionFrom\(session\)[\s\S]{0,500}?cloneConversation\(set, get, 'branch'\)/)
  // A right-click opens that same menu by pressing its own trigger; a row with
  // no menu and the rename field keep the platform's context menu.
  assert.match(sidebar, /onContextMenu=\{openActionsFromPointer\}/)
  assert.match(sidebar, /ref=\{moreButtonRef\}/)
  assert.match(sidebar, /more\.getAttribute\('aria-expanded'\) !== 'true'\) more\.click\(\)/)

  // An answer's fork is anchored at the next prompt and leaves the box empty;
  // the last answer clones instead. Pi's /fork and /clone are app commands.
  assert.match(store, /forkAfterAnswer[\s\S]{0,1200}?keepPrompt: false/)
  assert.match(store, /cloneConversation\(set, get, 'branch'\)/)
  assert.match(store, /case 'fork':\n\s+window\.dispatchEvent\(new CustomEvent\('pi:open-session-tree'\)\)/)
  assert.match(store, /case 'clone':\n\s+await get\(\)\.duplicateSession\(\)/)
  assert.match(appCommands, /name: 'fork',/)
  assert.match(appCommands, /name: 'clone',/)
})

test('a generated picture says Saving… while its save dialog is open', () => {
  const message = read('src/renderer/src/components/MessageItem.tsx')
  assert.match(message, /saving \? t\('Saving…'\) : saved \? t\('Saved'\) : t\('Save'\)/)
  assert.match(message, /disabled=\{saving\}/)
  assert.match(message, /aria-busy=\{saving \|\| undefined\}/)
})

test('a sent prompt is edited in place, and Cancel leaves the conversation alone', () => {
  const message = read('src/renderer/src/components/MessageItem.tsx')
  const thread = read('src/renderer/src/components/Thread.tsx')
  const store = read('src/renderer/src/store/useAppStore.ts')
  const css = read('src/renderer/src/styles/global.css')

  // The editor lives where the prompt is, and it carries Cancel and Send.
  assert.match(message, /data-editing=\{editing \? 'true' : undefined\}/)
  assert.match(message, /className="user-msg__editor"/)
  assert.match(message, /className="user-msg__editor-input"/)
  assert.match(message, /t\('Cancel'\)/)
  assert.match(message, /t\(sending \? 'Sending…' : 'Send'\)/)
  assert.match(message, /if \(sending\) return[\s\S]{0,80}?onCancelEdit\?\.\(\)/, 'Cancel must not close the editor while the rewind is in flight')
  // Escape and Cancel close the editor without touching the session, and the
  // keyboard goes back to the pencil that opened it.
  assert.match(message, /event\.nativeEvent\.isComposing/)
  assert.match(message, /event\.key === 'Escape'[\s\S]{0,120}?closeEditor\(\)/)
  assert.match(message, /const closeEditor = \(\) => \{[\s\S]{0,200}?onCancelEdit\?\.\(\)/)
  assert.match(message, /editButtonRef\.current\?\.focus\(\)/)
  assert.match(message, /className="btn btn--sm"[^>]*onClick=\{closeEditor\}/)
  assert.match(message, /event\.key !== 'Enter' \|\| event\.shiftKey/)
  assert.match(message, /sendShortcut === 'ctrlEnter' \? withModifier/)
  assert.match(message, /submitEdit\(\)/)
  // The pencil opens the editor instead of rewinding the branch: the old
  // immediate-recall wiring is gone from the thread.
  assert.match(thread, /const \[editingUserId, setEditingUserId\] = useState<string \| null>\(null\)/)
  assert.match(thread, /onEdit=\{isMainSurface && activeSessionFile \? beginMessageEdit : undefined\}/)
  assert.match(thread, /onSubmitEdit=\{submitEditedMessage\}/)
  assert.doesNotMatch(thread, /onEdit=\{isMainSurface && activeSessionFile \? editMessageFrom/)
  assert.match(thread, /const edited = await submitMessageEdit\(item, text\)/)
  // The store refuses an empty edit before the branch moves, and keeps the
  // reader's text if the send fails after the rewind.
  assert.match(store, /async submitMessageEdit\(target, text\)/)
  assert.match(store, /if \(!\(text \?\? ''\)\.trim\(\) && !hasImages\) return false/)
  assert.match(store, /get\(\)\.insertIntoComposer\(prompt, 'replace', edit\.key\)/)
  // The editor is styled as an editor (a bubble that grew), not as a badge.
  assert.match(css, /\.user-msg\[data-editing='true'\] \.user-msg__bubble/)
  assert.match(css, /\.user-msg__editor-input/)
})

test('AddMenu supports ArrowDown/ArrowUp/Home/End and ArrowRight submenu navigation over enabled items', () => {
  const addMenu = read('src/renderer/src/components/AddMenu.tsx')

  assert.match(addMenu, /event\.key === 'ArrowRight' && page === 'actions'/)
  assert.match(addMenu, /subpage === 'diagrams' \|\| subpage === 'skills'/)
  assert.match(addMenu, /data-page=\{entry\.key\}/)
  assert.match(addMenu, /'ArrowDown'[\s\S]{0,40}?'ArrowUp'[\s\S]{0,40}?'Home'[\s\S]{0,40}?'End'/)
  assert.match(addMenu, /button:not\(:disabled\)/)
})

test('Main/Side crash or stop surfaces Try again recovery and freezes RunStatusRow clock while disconnected', () => {
  const errorNotice = read('src/renderer/src/components/conversation/ErrorNotice.tsx')
  const thread = read('src/renderer/src/components/Thread.tsx')
  const composer = read('src/renderer/src/components/Composer.tsx')
  const statusRow = read('src/renderer/src/components/RunStatusRow.tsx')

  assert.match(errorNotice, /onRetry\?: \(\) => void/)
  assert.match(errorNotice, /onClick=\{onRetry\}[\s\S]{0,120}?t\(retrying \? 'Restarting…' : 'Try again'\)/)
  assert.match(errorNotice, /aria-busy=\{retrying \|\| undefined\}/)
  // Recovery is offered whenever no run is live: a failed process, a lost
  // transport, or a settled run that kept its error on screen (a crash that
  // revived and settled would otherwise show a banner with no way forward).
  assert.match(
    thread,
    /onRetry=\{[\s\S]{0,240}?transport === 'disconnected'[\s\S]{0,80}?run\.settled[\s\S]{0,60}?\? retryThreadSession[\s\S]{0,20}?: undefined/
  )
  assert.match(composer, /const canRestartPi =[\s\S]{0,220}?!canCompose[\s\S]{0,220}?status\.phase !== 'starting'/)
  // The press disables the control while it runs instead of unmounting it under
  // the keyboard.
  assert.match(composer, /setRestartingPi\(true\)[\s\S]{0,140}?restartSession\(draftKeyOrNothing\)/)
  assert.match(composer, /disabled=\{restartingPi\}/)
  assert.match(composer, /aria-busy=\{restartingPi \|\| undefined\}/)
  assert.match(composer, /t\(restartingPi \? 'Restarting…' : 'Try again'\)/)
  assert.match(statusRow, /const running = \(Boolean\(compacting\) \|\| run\.phase !== 'idle'\) && transport === 'connected'/)
})

test('a thought is drawn where its stretch happened, merged until the next prose', () => {
  const assistant = read('src/renderer/src/components/conversation/AssistantMessage.tsx')
  // The held stretch leaves through the process flush, so it always lands in
  // front of the tool group it led to rather than above every other row.
  const flush = assistant.match(/const flushProcess = \(\) => \{([\s\S]*?)\n {2}\}/)
  assert.ok(flush, 'the process flush is gone')
  const body = flush[1]
  assert.ok(body.includes('flushThinking()'), 'the process flush no longer emits the held thought')
  assert.ok(
    body.indexOf('flushThinking()') < body.indexOf('flushTools()'),
    'a thought now leaves after its tool group instead of in front of it'
  )
  // A thought does not divide the stretch: the tool group keeps one fold and
  // every thought before the next prose joins one row, or a silent run of
  // rounds reads as an alternation of tool and thought rows.
  const branch = assistant.match(/if \(block\.type === 'thinking'\) \{([\s\S]*?)\n {6}\}/)
  assert.ok(branch, 'the thinking block branch is gone')
  assert.doesNotMatch(branch[1], /flushProcess\(\)/, 'a thought still splits the tool group it belongs to')
  assert.match(branch[1], /thinking\.parts\.push\(block\.text\)/, 'append thoughts without copying the stretch')
  // One row per stretch, keyed by where it started: a turn-wide key would make
  // every stretch open and close together.
  assert.match(assistant, /key: `\$\{assistant\.id\}-\$\{index\}`/)
  assert.doesNotMatch(assistant, /thinkingParts\.push/, 'thinking is still collected into one block')
  assert.doesNotMatch(assistant, /<ThinkingBlock[^>]*turnId=/, 'the old turn-wide thinking row came back')
  const item = read('src/renderer/src/components/MessageItem.tsx')
  assert.match(item, /const disclosureKey = `thinking-\$\{rowId\}`/)
})

test('chrome components subscribe to useSessionMetaSlice, dead exports are removed, and MessageItem guards IME keyCode 229', () => {
  const scope = read('src/renderer/src/lib/conversation-scope.tsx')
  assert.match(scope, /export function useSessionMetaSlice\(/)
  assert.doesNotMatch(scope, /\buseSessionSelector\b/)

  for (const rel of [
    'src/renderer/src/components/TopBar.tsx',
    'src/renderer/src/components/EffortSlider.tsx',
    'src/renderer/src/components/GoalBar.tsx',
    'src/renderer/src/components/side-chat/SideChatHeader.tsx',
    'src/renderer/src/components/conversation/GoalCompleteRow.tsx',
    'src/renderer/src/components/ContextPanel.tsx'
  ]) {
    const src = read(rel)
    assert.match(src, /useSessionMetaSlice\(/, `${rel} should use useSessionMetaSlice`)
    assert.doesNotMatch(src, /useSessionViewSlice\(/, `${rel} should not subscribe to full useSessionViewSlice`)
  }

  const messageItem = read('src/renderer/src/components/MessageItem.tsx')
  assert.match(messageItem, /event\.nativeEvent\.isComposing \|\| event\.keyCode === 229/)

  const runStatusRow = read('src/renderer/src/components/RunStatusRow.tsx')
  assert.doesNotMatch(runStatusRow, /\bNewContentHint\b/)
})
