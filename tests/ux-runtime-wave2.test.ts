import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server.browser'
import { app, dialog, ipcMain, shell } from 'electron'
import { registerIpc } from '../src/main/ipc'
import { fitBoundsToDisplay } from '../src/main/window-state'
import { remoteToolStatusLabel, shouldClearSubmittedMessage } from '../src/remote/src/lib/format'
import { Composer } from '../src/remote/src/components/Composer'
import { DialogCard } from '../src/remote/src/components/DialogCard'
import {
  clearAllRevealedOffsets,
  clearRevealedOffset,
  readInitialRevealOffset,
  rememberRevealedOffset
} from '../src/renderer/src/components/conversation/StreamingText'
import { AssistantMessage } from '../src/renderer/src/components/conversation/AssistantMessage'
import type { ToolItem } from '../src/renderer/src/lib/thread'
import type { Turn } from '../src/renderer/src/lib/turns'

const root = process.cwd()

function readSource(relativePath: string): string {
  return readFileSync(path.resolve(root, relativePath), 'utf8')
}

function relativeLuminance(hex: string): number {
  const clean = hex.replace(/^#/, '')
  const expanded = clean.length === 3
    ? clean.split('').map((c) => c + c).join('')
    : clean
  const [r, g, b] = [0, 2, 4]
    .map((offset) => parseInt(expanded.slice(offset, offset + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(fgHex)
  const l2 = relativeLuminance(bgHex)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

/* ------------------------------------------------------------------ *
 * Finding 1: Export toast "Open" opens main-process-recorded exports
 * saved outside the workspace while keeping outside/exec paths blocked
 * ------------------------------------------------------------------ */

test('F1 — shell:openPath allows exact Markdown & HTML exports outside workspace while blocking arbitrary outside files and executables', async () => {
  const base = mkdtempSync(path.join(tmpdir(), 'pi-wave2-export-open-'))
  const userData = path.join(base, 'userdata')
  const workspace = path.join(base, 'project')
  const desktopDir = path.join(base, 'desktop')
  const mdExport = path.join(desktopDir, 'exported-chat.md')
  const htmlExport = path.join(desktopDir, 'exported-chat.html')
  const arbitraryOutside = path.join(desktopDir, 'not-exported.html')
  const insideExec = path.join(workspace, 'runner.exe')
  const originalGetPath = app.getPath
  const originalOpenPath = shell.openPath
  const originalSaveDialog = dialog.showSaveDialog
  const opened: string[] = []
  let nextSavePath = ''

  try {
    mkdirSync(userData, { recursive: true })
    mkdirSync(workspace, { recursive: true })
    mkdirSync(desktopDir, { recursive: true })
    writeFileSync(arbitraryOutside, '<html></html>', 'utf8')
    writeFileSync(insideExec, 'MZ', 'utf8')

    app.getPath = () => userData
    shell.openPath = async (target: string) => {
      opened.push(target)
      return ''
    }
    ;(dialog as unknown as { showSaveDialog: (...args: unknown[]) => Promise<{ canceled: boolean; filePath?: string }> }).showSaveDialog =
      async () => ({ canceled: false, filePath: nextSavePath })


    const anyIpc = ipcMain as any
    anyIpc._reset()
    registerIpc({
      supervisor: {
        has: (key: string) => key === 'draft:active',
        request: async (_key: string, command: string, payload?: { outputPath?: string }) => {
          if (command === 'export_html' && payload?.outputPath) {
            writeFileSync(payload.outputPath, '<html><body>chat</body></html>', 'utf8')
          }
          return {}
        }
      } as any,
      settings: {
        get: () => ({
          activeWorkspaceId: 'ws-1',
          workspaces: [{ id: 'ws-1', path: workspace, name: 'project', lastOpenedAt: 1 }]
        })
      } as any,
      getWindow: () => null,
      terminals: { create: () => {} } as any
    } as any)

    // 1. Export Markdown outside workspace -> shell:openPath permits that exact file
    nextSavePath = mdExport
    const mdResult = await anyIpc._invoke('sessions:exportMarkdown', {}, 'draft:active', '# Exported\n\nHello')
    assert.equal(mdResult.cancelled, false)
    assert.equal(mdResult.path, mdExport)
    assert.equal(await anyIpc._invoke('shell:openPath', {}, mdExport), '')

    // 2. Export HTML outside workspace -> shell:openPath permits that exact file on toast Open click
    nextSavePath = htmlExport
    const htmlResult = await anyIpc._invoke('sessions:exportHtml', {}, 'draft:active')
    assert.equal(htmlResult.cancelled, false)
    assert.equal(htmlResult.path, htmlExport)
    opened.length = 0 // Clear the immediate openFile call inside exportHtml to test toast Open separately
    assert.equal(await anyIpc._invoke('shell:openPath', {}, htmlExport), '')
    assert.deepEqual(opened, [htmlExport])

    // 3. Arbitrary outside document NOT exported by us remains rejected
    assert.equal(
      await anyIpc._invoke('shell:openPath', {}, arbitraryOutside),
      'Path is not available inside the open project.'
    )

    // 4. Executable inside workspace remains rejected
    assert.equal(
      await anyIpc._invoke('shell:openPath', {}, insideExec),
      'Only an exported document can be opened from here.'
    )

    // 5. Replacing an exported path with a symlink (when OS permits symlink creation) is refused
    const swappedLink = path.join(desktopDir, 'swapped-export.md')
    nextSavePath = swappedLink
    await anyIpc._invoke('sessions:exportMarkdown', {}, 'draft:active', '# Temporary')
    unlinkSync(swappedLink)
    let symlinkCreated = false
    try {
      symlinkSync(arbitraryOutside, swappedLink)
      symlinkCreated = true
    } catch {
      // Windows without developer mode / SeCreateSymbolicLinkPrivilege skips symlink creation.
    }
    if (symlinkCreated) {
      assert.equal(
        await anyIpc._invoke('shell:openPath', {}, swappedLink),
        'Path is not available inside the open project.'
      )
    }

    // 6. Exported-path allowlist is bounded to 64 entries (oldest outside export evicted)
    for (let i = 0; i < 65; i += 1) {
      nextSavePath = path.join(desktopDir, `batch-${i}.md`)
      await anyIpc._invoke('sessions:exportMarkdown', {}, 'draft:active', `# Export ${i}`)
    }
    assert.equal(
      await anyIpc._invoke('shell:openPath', {}, mdExport),
      'Path is not available inside the open project.',
      'exports evicted past the 64-entry cap must no longer be permitted'
    )
    assert.equal(
      await anyIpc._invoke('shell:openPath', {}, path.join(desktopDir, 'batch-64.md')),
      '',
      'most recent export remains permitted'
    )
  } finally {
    app.getPath = originalGetPath
    shell.openPath = originalOpenPath
    dialog.showSaveDialog = originalSaveDialog
    rmSync(base, { recursive: true, force: true })
  }
})

/* ------------------------------------------------------------------ *
 * Finding 2, 5, 6: Remote Web UI layout, composer, unpair, dialogs,
 * WCAG contrast, and tool status labels
 * ------------------------------------------------------------------ */

test('F2 — Remote Web UI pins shell height to 100dvh with internal scrollers and starts a conversation at its bottom', () => {
  const shell = readSource('src/remote/src/styles/shell.css')
  const conversation = readSource('src/remote/src/styles/conversation.css')
  const view = readSource('src/remote/src/views/ConversationView.tsx')

  // The phone shell is exactly one visible viewport tall and hides its
  // overflow, so the composer can never be pushed behind the keyboard by a
  // long transcript. `visualViewport` supplies the real height (the keyboard
  // changes it without changing `100dvh`); the dvh value is the fallback.
  const shellMatch = shell.match(/\.m-shell\s*\{[^}]*\}/)
  assert.ok(shellMatch, '.m-shell rule must exist')
  assert.match(shellMatch[0], /\bheight:\s*var\(--m-viewport-h, 100dvh\)/)
  assert.match(shellMatch[0], /\boverflow:\s*hidden\b/)
  assert.doesNotMatch(shellMatch[0], /\bmin-height:\s*100dvh\b/)
  assert.match(readSource('src/remote/src/lib/viewport.ts'), /visualViewport\.height/)

  // Every scroller inside it is bounded and owns its own overflow.
  assert.match(shell, /\.m-scroll\s*\{[^}]*flex:\s*1;[^}]*min-height:\s*0;[^}]*overflow-y:\s*auto/)
  assert.match(conversation, /\.m-conv__scroll\s*\{[^}]*flex:\s*1;[^}]*min-height:\s*0;[^}]*overflow-y:\s*auto/)

  // Opening a conversation starts at its bottom, whatever the previous one left.
  assert.match(view, /useEffect\(\(\) => \{[\s\S]{0,200}stick\.current = true/)
  assert.match(view, /element\.scrollTop = element\.scrollHeight/)
})

test('F5 — Remote composer clears trailing whitespace, scopes drafts per chat/workspace, auto-grows, and uses >=16px inputs', () => {
  // Trailing whitespace / newlines must still clear composer after send
  assert.equal(shouldClearSubmittedMessage('hello world ', 'hello world ', 'hello world'), true)
  assert.equal(shouldClearSubmittedMessage('hello world\n', 'hello world\n', 'hello world'), true)
  assert.equal(shouldClearSubmittedMessage('  hello world  ', 'hello world ', 'hello world'), true)
  assert.equal(shouldClearSubmittedMessage('typed something new', 'hello world ', 'hello world'), false)

  const conversation = readSource('src/remote/src/styles/conversation.css')
  const composer = readSource('src/remote/src/components/Composer.tsx')
  const store = readSource('src/remote/src/lib/store.ts')

  // iOS Safari auto-zoom prevention: composer textarea & dialog inputs/textareas must be >= 16px
  const composerTextarea = conversation.match(/\.m-composer textarea\s*\{[^}]*\}/)
  assert.ok(composerTextarea)
  assert.match(composerTextarea[0], /font-size:\s*16px/)
  const dialogInputs = conversation.match(/\.m-dialog-card__form input,\s*\n?\s*\.m-dialog-card__form textarea\s*\{[^}]*\}/)
  assert.ok(dialogInputs)
  assert.match(dialogInputs[0], /font-size:\s*16px/)

  // Drafts are scoped per conversation and survive a relaunch; the composer
  // grows to a bounded height instead of pushing the transcript away.
  assert.match(store, /setDraft: \(key: string, text: string\) => void/)
  assert.match(store, /drafts\[key\] = text/)
  assert.match(store, /storage\.saveDrafts/)
  assert.match(composer, /const MAX_HEIGHT_PX = \d+/)
  assert.match(composer, /Math\.min\(element\.scrollHeight, MAX_HEIGHT_PX\)/)
  assert.match(composer, /nativeEvent\.isComposing/)
  // The phone send control is an icon too, so a send in flight has to rename it.
  for (const busy of [false, true]) {
    const html = renderToStaticMarkup(createElement(Composer, {
      value: 'hello', busy, onChange() {}, onSend() {}
    }))
    assert.match(html, busy ? /<button\b[^>]*aria-label="发送中…"/ : /<button\b[^>]*aria-label="发送"/)
  }
  // The project page starts a chat with the same composer, so its send control
  // is the one above rather than a second implementation of it.
  const project = readSource('src/remote/src/views/ProjectView.tsx')
  assert.match(project, /<Composer\b/)
  assert.match(project, /busy=\{busy\}/)
  assert.match(project, /inputId="remote-newchat"/)
  const banner = readSource('src/remote/src/components/ConnectionBanner.tsx')
  assert.match(banner, /retrying \? '重试中…' : '重试'/)
  const actions = readSource('src/remote/src/components/SessionActionsSheet.tsx')
  assert.match(actions, /conversation\?\.stopping \? '正在停止…' : '停止运行'/)
  assert.match(actions, /saving \? '保存中…' : '保存'/)
  assert.match(actions, /readOnly=\{saving\}/)
  assert.match(actions, /if \(saving\) return/)
})

test('F6 — Remote UI confirms unpair, allows dismissing errors + retrying projects, cancels select dialogs, meets WCAG AA, and labels aborted tools', () => {
  assert.equal(remoteToolStatusLabel('ok'), '完成')
  assert.equal(remoteToolStatusLabel('error'), '错误')
  assert.equal(remoteToolStatusLabel('aborted'), '已中止')
  assert.equal(remoteToolStatusLabel('running'), '运行中')
  assert.equal(remoteToolStatusLabel('proposed'), '等待')

  const tokens = readSource('src/remote/src/styles/tokens.css')
  const deviceSheet = readSource('src/remote/src/components/DeviceSheet.tsx')
  const home = readSource('src/remote/src/views/HomeView.tsx')
  const dialogCard = readSource('src/remote/src/components/DialogCard.tsx')

  // Unpairing is two-step: the first press only reveals the confirmation, and
  // only the confirmation calls unpair(). A native confirm() would block the page.
  assert.match(deviceSheet, /const \[confirming, setConfirming\] = useState\(false\)/)
  assert.match(deviceSheet, /onClick=\{\(\) => setConfirming\(true\)\}/)
  assert.match(deviceSheet, /m-sheet__confirm/)
  assert.match(deviceSheet, /unpair\(\)/)
  assert.doesNotMatch(deviceSheet, /window\.confirm\(/)

  // A failed project list says so and offers a retry instead of a blank column.
  assert.match(home, /workspacesError/)
  assert.match(home, /m-list__retry/)
  assert.match(home, /refreshHome\(\)/)

  // A forwarded select dialog always offers Cancel with { cancelled: true } (AGENTS.md #7)
  const select = renderToStaticMarkup(createElement(DialogCard, {
    dialog: { type: 'remote_dialog_request', id: 'question', method: 'select', options: ['继续'] },
    busy: false, onAnswer() {}
  }))
  assert.match(select, /<button\b[^>]*>(?:(?!<\/button>)[\s\S])*取消<\/button>/)
  assert.match(dialogCard, /setPending\('cancel'\)\s*onAnswer\(\{ cancelled: true \}\)/)
  assert.match(dialogCard, /sending \? `\$\{[^}]+\} · 发送中…`/)
  // A typed answer names only the press that is in flight. Cancel must not
  // leave Send saying it is the one going out.
  assert.match(dialogCard, /pending === 'cancel' \? '发送中…' : '取消'/)
  assert.match(dialogCard, /pending === 'submit' \? '发送中…' : '发送'/)
  const conversation = readSource('src/remote/src/views/ConversationView.tsx')
  assert.match(conversation, /const answering = [^\n]*answeringDialog === true/)
  assert.match(conversation, /answering\s*\?\s*'正在发送回答…'/)

  // The primary button's ink clears WCAG AA against the accent it sits on.
  const accentMatch = tokens.match(/--m-accent:\s*(#[0-9a-fA-F]{3,6})/)
  const inkMatch = tokens.match(/--m-accent-ink:\s*(#[0-9a-fA-F]{3,6})/)
  assert.ok(accentMatch && inkMatch, 'accent and its ink must exist')
  const ratio = contrastRatio(inkMatch[1], accentMatch[1])
  assert.ok(ratio >= 4.5, `Expected --m-accent-ink on --m-accent contrast >= 4.5:1, got ${ratio.toFixed(2)}:1`)
})

/* ------------------------------------------------------------------ *
 * Finding 3 & 4: Store stopSession race & setThinkingLevel / rollback
 * (Full behavioral coverage also lives in tests/run-state.test.ts)
 * ------------------------------------------------------------------ */

test('F3 & F4 — store checks hasRuntimeEnsure in stopSession/setThinkingLevel, rolls back unset piState, and gates cycleThinkingLevel toast', () => {
  const storeSource = readSource('src/renderer/src/store/useAppStore.ts')

  // F3: stopSession treats in-flight ensureRuntime as launching and records aborted in catch when !runId
  const stopBlock = storeSource.match(/async stopSession\(sessionKey\)\s*\{[\s\S]*?\n {2}\},\n\n {2}async clearQueue/)
  assert.ok(stopBlock, 'stopSession block must exist')
  assert.match(stopBlock[0], /const launching = ownGet\(\)\.status\.phase === 'starting' \|\| hasRuntimeEnsure\(key\)/)
  assert.match(stopBlock[0], /!state\.run\.runId && \(launching \|\| ensurePending\)/)
  assert.match(stopBlock[0], /outcome: 'aborted'/)

  // F4: setThinkingLevel returns Promise<boolean>, checks hasRuntimeEnsure, queues pendingThinkingSelections for Main, and gates cycleThinkingLevel toast
  assert.match(storeSource, /setThinkingLevel:\s*\([\s\S]*?\)\s*=>\s*Promise<boolean>/)
  const thinkingBlock = storeSource.match(/async setThinkingLevel\(level, options\)\s*\{[\s\S]*?\n {2}\},\n\n {2}\/\*\*/)
  assert.ok(thinkingBlock, 'setThinkingLevel block must exist')
  assert.match(thinkingBlock[0], /hasRuntimeEnsure\(threadKey\(key\)\)/)
  assert.match(thinkingBlock[0], /pendingThinkingSelections\.set\(liveTargetKey, level\)/)
  assert.match(thinkingBlock[0], /return \{ piState: undefined \}/)

  const cycleBlock = storeSource.match(/async cycleThinkingLevel\([\s\S]*?\n {2}\},\n\n {2}async compact/)
  assert.ok(cycleBlock, 'cycleThinkingLevel block must exist')
  assert.match(cycleBlock[0], /const changed = await get\(\)\.setThinkingLevel\(/)
  assert.match(cycleBlock[0], /if \(changed\)\s*\{\s*get\(\)\.showToast\(/)
})

/* ------------------------------------------------------------------ *
 * Finding 7 & 8: Window clamping to display workArea & renderer crash
 * recovery with cooldown, localized dialog, and hidden tray reload
 * ------------------------------------------------------------------ */

test('F7 — app-main clamps initial/restored window bounds via fitBoundsToDisplay before BrowserWindow and setContentSize', () => {
  const clamped = fitBoundsToDisplay(
    { width: 1480, height: 940 },
    { x: 0, y: 0, width: 1280, height: 672 }
  )
  assert.deepEqual(clamped, { width: 1280, height: 672 })

  const appMain = readSource('src/main/app-main.ts')
  // A measurement harness may pin the viewport on top of the remembered size
  // (see harnessWindowSize); everything else is still clamped to the display.
  assert.match(appMain, /const bounds = harnessWindowSize\(\) \?\? fitBoundsToDisplay\(initialBounds\(\)\)/)
  assert.match(appMain, /minWidth:\s*Math\.min\(WINDOW_MIN_WIDTH,\s*bounds\.width\)/)
  assert.match(appMain, /minHeight:\s*Math\.min\(WINDOW_MIN_HEIGHT,\s*bounds\.height\)/)
})

test('F8 — app-main recovers from render-process-gone with logging, cooldown auto-reload, localized prompt, and hidden-window reveal reload', () => {
  const appMain = readSource('src/main/app-main.ts')

  // Must ignore clean-exit, log non-clean crashes unconditionally (not gated on !app.isPackaged), and guard isDestroyed()
  const goneBlock = appMain.match(/window\.webContents\.on\('render-process-gone',[\s\S]*?\n {2}\}\)/)
  assert.ok(goneBlock, 'render-process-gone listener must exist')
  assert.match(goneBlock[0], /details\.reason === 'clean-exit'/)
  assert.match(goneBlock[0], /logRendererCrash\(details\.reason,\s*details\.exitCode\)/)
  assert.match(goneBlock[0], /window\.isDestroyed\(\)/)
  assert.match(goneBlock[0], /crashedWhileHidden\.add\(window\)/)
  assert.match(goneBlock[0], /RENDERER_CRASH_COOLDOWN_MS/)
  assert.match(goneBlock[0], /dialog\.showMessageBox/)
  assert.match(goneBlock[0], /\['Reload',\s*'Quit'\]/)
  assert.match(goneBlock[0], /\['重新加载',\s*'退出'\]/)

  // revealNow must reload a window that crashed while hidden in tray
  const revealBlock = appMain.match(/function revealNow\(\): void \{[\s\S]*?\n\}/)
  assert.ok(revealBlock, 'revealNow must exist')
  assert.match(revealBlock[0], /crashedWhileHidden\.has\(mainWindow\)/)
  assert.match(revealBlock[0], /windowReloaders\.get\(mainWindow\)\?\.\(\)/)
})

/* ------------------------------------------------------------------ *
 * Finding 9: StreamingText remembers revealed offset across remounts
 * ------------------------------------------------------------------ */

test('F9 — StreamingText resumes live blocks after remount without blanking while preserving first-mount reveal at 0', () => {
  clearAllRevealedOffsets()
  try {
    assert.equal(readInitialRevealOffset('msg-99-0', 4000, true, false), 0)
    rememberRevealedOffset('msg-99-0', 3100)
    assert.equal(readInitialRevealOffset('msg-99-0', 4000, true, false), 3100)
    assert.equal(readInitialRevealOffset('msg-99-0', 2500, true, false), 2500)
    clearRevealedOffset('msg-99-0')
    assert.equal(readInitialRevealOffset('msg-99-0', 4000, true, false), 0)

    const assistantSource = readSource('src/renderer/src/components/conversation/AssistantMessage.tsx')
    assert.match(assistantSource, /revealKey=\{`\$\{assistant\.id\}-\$\{index\}`\}/)
  } finally {
    clearAllRevealedOffsets()
  }
})

test('live prose after tool calls stays styled as commentary until the turn settles', () => {
  const tool: ToolItem = {
    kind: 'tool',
    id: 'tool-1',
    toolCallId: 'call-1',
    toolName: 'bash',
    args: { command: 'npm test' },
    status: 'ok',
    timestamp: 2,
    order: 2
  }
  const multiStepTurn: Turn = {
    id: 'turn-1',
    steers: [],
    tools: [tool],
    notices: [],
    bash: [],
    assistants: [
      {
        kind: 'assistant',
        id: 'a-1',
        order: 1,
        timestamp: 1,
        streaming: false,
        blocks: [
          { type: 'text', text: 'Step one commentary' },
          { type: 'toolCall', id: 'call-1', name: 'bash' }
        ]
      },
      {
        kind: 'assistant',
        id: 'a-2',
        order: 3,
        timestamp: 3,
        streaming: true,
        blocks: [{ type: 'text', text: 'Step two streaming prose' }]
      }
    ]
  }
  const toolMap = new Map<string, ToolItem>([[tool.toolCallId, tool]])

  // While live after process tools, the latest streaming paragraph keeps
  // data-commentary="true" so it matches the spacing and ink of earlier steps.
  const liveHtml = renderToStaticMarkup(
    createElement(AssistantMessage, { turn: multiStepTurn, toolMap, liveTail: true, processOpen: true })
  )
  assert.match(liveHtml, /data-search-chunk="a-1-0" data-commentary="true"/)
  assert.match(liveHtml, /data-search-chunk="a-2-0" data-commentary="true"/)

  // Once the turn settles, the closing reply drops data-commentary so it opens
  // at the document's own rhythm (--sp-5) and full reply ink.
  const settledTurn: Turn = {
    ...multiStepTurn,
    assistants: [
      multiStepTurn.assistants[0],
      { ...multiStepTurn.assistants[1], streaming: false }
    ]
  }
  const settledHtml = renderToStaticMarkup(
    createElement(AssistantMessage, { turn: settledTurn, toolMap, liveTail: false, processOpen: true })
  )
  assert.match(settledHtml, /data-search-chunk="a-1-0" data-commentary="true"/)
  assert.match(settledHtml, /data-search-chunk="a-2-0"(?! data-commentary="true")/)

  // A live turn with no process tools (pure text reply) keeps full reply styling.
  const pureTextTurn: Turn = {
    id: 'turn-2',
    steers: [],
    tools: [],
    notices: [],
    bash: [],
    assistants: [
      {
        kind: 'assistant',
        id: 'a-3',
        order: 1,
        timestamp: 1,
        streaming: true,
        blocks: [{ type: 'text', text: 'Direct reply' }]
      }
    ]
  }
  const pureHtml = renderToStaticMarkup(
    createElement(AssistantMessage, { turn: pureTextTurn, toolMap: new Map(), liveTail: true, processOpen: true })
  )
  assert.match(pureHtml, /data-search-chunk="a-3-0"(?! data-commentary="true")/)
})
