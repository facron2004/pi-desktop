import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { after, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { imageToolExtension } from '../src/main/pi/image-tool'
import { localizeToolError } from '../src/renderer/src/components/conversation/ToolResultPanel'
import { translate } from '../src/renderer/src/lib/i18n'

const read = (rel: string): string => readFileSync(path.resolve(process.cwd(), rel), 'utf8')

type Tool = {
  name: string
  execute: (id: string, params: Record<string, unknown>, signal?: AbortSignal) => Promise<{
    content: { type: string; text?: string }[]
    isError?: boolean
  }>
}

const tempDir = mkdtempSync(path.join(process.cwd(), '.tmp-ux-controls-w4-'))
const extensionFile = path.join(tempDir, 'image-tool-ext.mjs')
writeFileSync(extensionFile, imageToolExtension(), 'utf8')
after(() => rmSync(tempDir, { recursive: true, force: true }))

async function loadImageTool(): Promise<Tool> {
  const mod = (await import(pathToFileURL(extensionFile).href)) as {
    default: (pi: { registerTool: (tool: Tool) => void }) => void
  }
  let tool: Tool | undefined
  mod.default({
    registerTool: (definition) => {
      tool = definition
    }
  })
  assert.ok(tool, 'generate_image tool was not registered')
  return tool
}

test('#125-4: global.css caps .modal__editor vertical resize so .modal__foot is never clipped', () => {
  const globalCss = read('src/renderer/src/styles/global.css')
  assert.match(
    globalCss,
    /\.modal__editor\s*\{[\s\S]{0,400}?resize:\s*vertical;[\s\S]{0,120}?max-height:\s*min\(46vh,\s*400px\);/
  )
})

test('#125-6: image-tool emits clean translatable errors for network, HTTP, timeout, cancel, and empty responses', async () => {
  const tool = await loadImageTool()
  const project = mkdtempSync(path.join(process.cwd(), '.tmp-ux-controls-w4-proj-'))
  const originalCwd = process.cwd()
  const originalFetch = globalThis.fetch
  const zh = (text: string) => translate(text, 'zh-CN')

  process.chdir(project)
  try {
    // 1. Empty prompt
    const emptyPrompt = await tool.execute('c-empty', { prompt: '   ' })
    assert.equal(emptyPrompt.isError, true)
    assert.equal(emptyPrompt.content[0]?.text, 'Image prompt is required')
    assert.equal(localizeToolError(emptyPrompt.content[0]?.text ?? '', zh), '请填写图片提示词')

    // 2. Unreachable gateway
    globalThis.fetch = (async () => {
      throw new TypeError('fetch failed')
    }) as unknown as typeof globalThis.fetch
    const unreachable = await tool.execute('c-net', { prompt: 'a mountain lake' })
    assert.equal(unreachable.isError, true)
    assert.equal(unreachable.content[0]?.text, 'Could not reach the image gateway')
    assert.equal(localizeToolError(unreachable.content[0]?.text ?? '', zh), '无法连接图片生成服务')

    // 3. HTTP status with detail + API key redaction
    globalThis.fetch = (async () => ({
      ok: false,
      status: 502,
      text: async () => 'upstream gateway rejected Bearer magpie',
      json: async () => ({})
    })) as unknown as typeof globalThis.fetch
    const httpErr = await tool.execute('c-http', { prompt: 'a mountain lake' })
    assert.equal(httpErr.isError, true)
    assert.equal(
      httpErr.content[0]?.text,
      'Image generation failed (HTTP 502): upstream gateway rejected Bearer [redacted]'
    )
    assert.equal(
      localizeToolError(httpErr.content[0]?.text ?? '', zh),
      '图片生成失败（HTTP 502）：upstream gateway rejected Bearer [redacted]'
    )

    // 4. Timeout
    globalThis.fetch = (async () => {
      const err = new Error('timed out')
      err.name = 'TimeoutError'
      throw err
    }) as unknown as typeof globalThis.fetch
    const timedOut = await tool.execute('c-timeout', { prompt: 'a mountain lake' })
    assert.equal(timedOut.isError, true)
    assert.equal(timedOut.content[0]?.text, 'Image generation timed out')
    assert.equal(localizeToolError(timedOut.content[0]?.text ?? '', zh), '图片生成超时')

    // 5. Caller cancellation
    const ac = new AbortController()
    globalThis.fetch = (async () => {
      ac.abort()
      const err = new Error('aborted')
      err.name = 'AbortError'
      throw err
    }) as unknown as typeof globalThis.fetch
    const cancelled = await tool.execute('c-abort', { prompt: 'a mountain lake' }, ac.signal)
    assert.equal(cancelled.isError, true)
    assert.equal(cancelled.content[0]?.text, 'Image generation was cancelled')
    assert.equal(localizeToolError(cancelled.content[0]?.text ?? '', zh), '图片生成已取消')

    // 6. No images returned
    globalThis.fetch = (async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ data: [] }),
      json: async () => ({ data: [] })
    })) as unknown as typeof globalThis.fetch
    const noImages = await tool.execute('c-none', { prompt: 'a mountain lake' })
    assert.equal(noImages.isError, true)
    assert.equal(noImages.content[0]?.text, 'Image generation returned no images')
    assert.equal(localizeToolError(noImages.content[0]?.text ?? '', zh), '图片生成没有返回图片')
  } finally {
    globalThis.fetch = originalFetch
    process.chdir(originalCwd)
    rmSync(project, { recursive: true, force: true })
  }
})

test('#125-6: localizeToolError translates known prefixes and preserves raw shell output', () => {
  const zh = (text: string) => translate(text, 'zh-CN')
  assert.equal(localizeToolError('Image generation failed: fetch failed', zh), '图片生成失败：无法连接图片生成服务')
  assert.equal(localizeToolError('Image gateway HTTP 502: bad gateway', zh), '图片生成服务返回 HTTP 502：bad gateway')
  assert.equal(localizeToolError('Output directory escapes the project', zh), '输出目录超出了项目范围')
  assert.equal(localizeToolError('Extension error: boom', zh), '扩展错误：boom')
  assert.equal(localizeToolError('fatal: not a git repository', zh), 'fatal: not a git repository')
  assert.equal(localizeToolError('npm ERR! Missing script: "dev"', zh), 'npm ERR! Missing script: "dev"')
})

test('#125-6: Composer image-mode picker, budget/non-image toasts, localized alt, and ARIA/focusPanel are wired', () => {
  const composer = read('src/renderer/src/components/Composer.tsx')
  assert.match(composer, /onClick=\{\(\) => void pickFiles\(\{ imagesOnly: true \}\)\}/)
  assert.match(composer, /isReferenceImagePath\(item\.path\)/)
  assert.match(composer, /showToast\(t\('Only image files can be added as references'\), 'warning'\)/)
  assert.match(composer, /if \(referenceTooLarge\) \{\s*useAppStore\.getState\(\)\.showToast\(t\('Image is too large to attach'\), 'warning'\)/)
  assert.match(composer, /alt=\{t\('Reference image'\)\}/)
  assert.doesNotMatch(composer, /alt="reference"/)
  assert.match(composer, /role="menuitemradio"[\s\S]{0,60}?aria-checked=\{!value\}/)
  assert.match(composer, /role="menuitemradio"[\s\S]{0,60}?aria-checked=\{value === id\}/)
  assert.match(composer, /className="image-params-popover"\s*focusPanel/)
  assert.match(composer, /composer__image-chip--params"[\s\S]{0,120}?aria-haspopup="dialog"/)
  assert.match(composer, /className="image-params" role="dialog" aria-label=\{t\('Image size and quality'\)\}/)
  // The mode chip is composer state, not typed text: it lives in the image
  // context above the input row, so the textarea keeps its full width and the
  // five-line cap of a normal prompt instead of scrolling with its first line
  // clipped. Both image chips also carry a caret, like the main model chip.
  const contextBlock = /className="composer__image-context"[\s\S]*?<\/div>\s*\) : null\}/.exec(composer)?.[0] ?? ''
  assert.match(contextBlock, /className="composer__image-badge"/, 'the image mode chip left the context above the input row')
  const inputRow = /className="composer__input-row"[\s\S]*?<textarea/.exec(composer)?.[0] ?? ''
  assert.ok(inputRow.length > 0, 'the input row markup is missing')
  assert.doesNotMatch(inputRow, /composer__image-badge/, 'the image mode chip is back inside the input row')
  assert.doesNotMatch(composer, /composer__input--image/, 'image mode gave the textarea its own variant again')
  assert.match(composer, /composer__image-chip--model"[\s\S]{0,500}?<ChevronDown size=\{11\} className="pill__caret"/, 'the image model chip has no caret')
  assert.match(composer, /composer__image-chip--params"[\s\S]{0,700}?<ChevronDown size=\{11\} className="pill__caret"/, 'the image params chip has no caret')
  const globalCss = read('src/renderer/src/styles/global.css')
  // The params panel is wider than the generic 340px popover cap; without its
  // own max-width the ratio row and the six quality steps were clipped.
  assert.match(
    globalCss,
    /\.popover\.image-params-popover\s*\{[\s\S]*?max-width:\s*min\(480px,\s*calc\(100vw - 24px\)\);/,
    'the image params popover is back under the generic 340px cap'
  )
})

test('#125-6: ToolCard GeneratedImageStrip shows read-failure notice with Try again and localizes error previews', () => {
  const toolCard = read('src/renderer/src/components/ToolCard.tsx')
  const resultPanel = read('src/renderer/src/components/conversation/ToolResultPanel.tsx')

  assert.match(resultPanel, /<LogOutput text=\{localizeToolError\(visibleResult, t\)\} className="tool__error" \/>/)
  assert.match(toolCard, /localizeToolError\(failure, t\)/)
  assert.match(toolCard, /const \[failed, setFailed\] = useState<Record<string, boolean>>\(\{\}\)/)
  assert.match(toolCard, /const \[retryToken, setRetryToken\] = useState\(0\)/)
  assert.match(toolCard, /tool__image-placeholder--error/)
  assert.match(toolCard, /t\('This image could not be loaded\.'\)/)
  assert.match(toolCard, /onClick=\{\(\) => retryPath\(path\)\}[\s\S]{0,120}?busy \? t\('Retrying…'\) : t\('Try again'\)/)
})

test('#125-7: SidebarTip only prevents Escape default once the hover card is visible', () => {
  const tip = read('src/renderer/src/components/SidebarTip.tsx')
  assert.match(
    tip,
    /if \(event\.key !== 'Escape'\) return[\s\S]{0,160}?if \(tipRef\.current\) event\.preventDefault\(\)\s*dismiss\(\)/
  )
})

test('#125-8: EffortSlider keeps tabIndex across busy IPC, coalesces rapid steps, ignores non-left pointer, and cleans empty title', () => {
  const slider = read('src/renderer/src/components/EffortSlider.tsx')
  assert.match(slider, /tabIndex=\{ready && !disabled && levels\.length > 1 \? 0 : -1\}/)
  assert.match(slider, /const queuedIndexRef = useRef<number \| null>\(null\)/)
  assert.match(slider, /if \(busyRef\.current\) \{[\s\S]{0,180}?queuedIndexRef\.current = clamped/)
  assert.match(slider, /if \(event\.button !== 0 \|\| !interactive\) return/)
  assert.match(slider, /const modelButtonTitle = modelLabel \? `\$\{t\('Select model'\)\}: \$\{modelLabel\}` : t\('Select model'\)/)
  assert.doesNotMatch(slider, /title=\{`\$\{t\('Select model'\)\}: \$\{modelLabel \?\? ''\}`\}/)
})

test('#125-10: the effort card claims no levels only when a reading said so', () => {
  const slider = read('src/renderer/src/components/EffortSlider.tsx')
  const topBar = read('src/renderer/src/components/TopBar.tsx')
  // A painted `piState` is not an answer: `setModel` writes the model before Pi
  // hears it, so the live level list is still empty. Reading that paint as a
  // verdict is what printed "No reasoning" over a model that does reason (and
  // dropped the level from the chip) — the reported card. The empty branch now
  // names what the next send would carry and says only which reading is missing;
  // a model Pi really cannot reason with comes back as `off`, which is content.
  assert.doesNotMatch(slider, /piState \? t\('No reasoning'\)/)
  assert.doesNotMatch(slider, /piState\s*\?\s*t\('This model has no reasoning levels'\)/)
  assert.match(slider, /const coldOff = !fallbackLevel \|\| fallbackLevel\.toLowerCase\(\) === 'off'/)
  assert.match(slider, /data-off=\{coldOff \? 'true' : undefined\}/)
  assert.match(
    slider,
    /\{levelsLoading\s*\?\s*t\('Loading model reasoning levels…'\)\s*:\s*t\('No reasoning levels available for this model\.'\)\}/
  )
  // The picker draws Pi's list once the process answered and the static
  // catalogue of the same model until then, so a cold or freshly painted chat
  // still has the levels its model offers.
  assert.match(
    topBar,
    /const availableThinkingLevels = preferredThinkingLevels\(thinkingLevels, configuredThinkingLevels\)/
  )
  assert.match(topBar, /if \(thinkingLevels\.length > 0\) \{/)
})

test('#125-9: GeneralSettings, UsageSettings, and AppearanceSettings UX and accessibility fixes hold', () => {
  const general = read('src/renderer/src/components/settings/GeneralSettings.tsx')
  // A picker that rejects with something that is not an Error must still show
  // its reason — the old hand conversion answered those with '' and swapped in
  // the generic fallback.
  assert.match(general, /showToast\(t\(errorTextOr\(error, 'Could not pick directory'\)\), 'error'\)/)
  assert.doesNotMatch(general, /instanceof Error/, 'the hand conversion is back')
  assert.match(general, /value=\{settings\.language \?\? 'en'\}/)
  assert.doesNotMatch(general, /value=\{settings\.language \?\? 'zh-CN'\}/)
  assert.match(general, /if \(savingKey\) return/)
  // Computer Use moved to Settings → Extensions → Plugins with the other
  // built-in capabilities; General no longer carries it.
  const plugins = read('src/renderer/src/components/settings/PluginsSettings.tsx')
  assert.match(plugins, /savingKey === 'computer'\s*\?\s*t\('Updating…'\)/)
  assert.doesNotMatch(general, /savingKey === 'computer'/)
  // Agent environment, Compact history and Plugins were dead switches: nothing
  // in the app ever read the fields they wrote, so the rows are gone with them.
  assert.doesNotMatch(general, /pluginsEnabled/, 'the dead Plugins switch is back')
  assert.doesNotMatch(general, /compactChatHistory/, 'the dead Compact history switch is back')
  assert.doesNotMatch(general, /agentEnvironment/, 'the dead Agent environment control is back')
  assert.match(general, /saveToggle\('links', \{ urlOpenTarget: 'internal' \}\)/)
  assert.match(general, /saveToggle\('language', \{ language: value as 'zh-CN' \| 'en' \}\)/)
  assert.match(general, /savingKey === 'links'/)
  // The Pi CLI path is chosen, not typed: the whole selector opens the native
  // picker and saves exactly what the dialog returned.
  assert.match(general, /className="settings-path-select__trigger"/)
  assert.match(general, /window\.pi\.dialog\.pickPiCli\(settings\.piPath \|\| undefined\)/)
  assert.match(general, /t\(pickingPiPath \? 'Choosing…' : 'Browse…'\)/)
  assert.match(general, /await savePiPath\(selected\)/)
  assert.doesNotMatch(general, /settings-path-input/)

  const usage = read('src/renderer/src/components/settings/UsageSettings.tsx')
  assert.match(usage, /const \[savingAutoCompaction, setSavingAutoCompaction\] = useState\(false\)/)
  assert.match(usage, /const \[savingAutoRetry, setSavingAutoRetry\] = useState\(false\)/)
  assert.match(usage, /disabled=\{savingAutoCompaction\}/)
  assert.match(usage, /disabled=\{savingAutoRetry\}/)
  assert.match(usage, /window\.addEventListener\('scroll', dismiss, true\)/)
  assert.match(usage, /if \(event\.key !== 'Escape'\) return\s*event\.preventDefault\(\)\s*event\.stopPropagation\(\)/)
  assert.match(
    usage,
    /className="usage-model-row"[\s\S]{0,160}?tabIndex=\{0\}[\s\S]{0,160}?aria-label=\{labelParts\.join\(' · '\)\}[\s\S]{0,240}?onFocus=/
  )

  const appearance = read('src/renderer/src/components/settings/AppearanceSettings.tsx')
  assert.doesNotMatch(appearance, /className="font-menu"\s+role="listbox"/)
  assert.match(appearance, /className="font-menu__list" role="listbox" aria-label=\{t\('Font'\)\}/)
  assert.match(
    appearance,
    /if \(event\.key === 'Escape' && fontQuery\) \{\s*event\.preventDefault\(\)\s*event\.stopPropagation\(\)\s*setFontQuery\(''\)/
  )
  assert.match(appearance, /if \(event\.key === 'Enter' && fontChoices\.length > 0\)/)
  assert.match(appearance, /if \(pendingMode \|\| resetting \|\| savingKey\) return/)
  assert.match(appearance, /pendingMode === 'light' \? `\$\{t\('Light'\)\} · \$\{t\('Updating…'\)\}` : t\('Light'\)/)
  assert.match(appearance, /resetting \? 'Resetting…' : 'Reset to default settings'/)
  assert.match(appearance, /saveChoice\('font-scale', \{ fontScale: fontScaleFromPx\(px\) \}\)/)
  assert.match(appearance, /saveChoice\('diff:unified'/)
  assert.match(appearance, /saveChoice\('terminal'/)
  assert.match(appearance, /saveChoice\('notifications'/)
  assert.match(appearance, /saveChoice\('motion'/)
  assert.match(appearance, /saveChoice\('theme'/)
  assert.match(appearance, /saveChoice\('accent'/)
  assert.match(appearance, /saveChoice\('tone'/)
  assert.match(appearance, /saveChoice\('font'/)
  assert.match(
    appearance,
    /\.then\(\(\) => showToast\(t\('Appearance reset to defaults'\)\)\)/,
    'the reset toast must wait until the settings file answers'
  )
})
