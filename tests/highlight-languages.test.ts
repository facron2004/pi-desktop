import assert from 'node:assert/strict'
import { test } from 'node:test'
import { highlightCode, readHighlightedCodeSync, resolveHighlightLanguage } from '../src/renderer/src/lib/highlight'

test('plain and unknown fences escape markup, preserve blank lines and respect cache and theme', async () => {
  const code = '<script>&"\'\r\n\nend\n'
  for (const language of ['text', '', 'unknown-grammar']) {
    const html = await highlightCode(code, language, true)
    assert.equal(readHighlightedCodeSync(code, language, true), html)
    assert.match(html, /github-dark-default/)
    assert.ok(html.includes('&lt;script&gt;&amp;&quot;&#39;'))
    assert.equal(html.includes('\r'), false)
    assert.equal(html.match(/class="line"/g)?.length, 4)
    const light = await highlightCode(code, language, false, { cache: false })
    assert.match(light, /github-light-default/)
    assert.equal(readHighlightedCodeSync(code, language, false), null)
  }
})

test('resolveHighlightLanguage resolves PowerShell aliases, paths, and qualifiers safely', () => {
  const psInputs = [
    'ps1',
    'PS1',
    'powershell',
    'pwsh',
    'posh',
    'psm1',
    'psd1',
    'ps1xml',
    'powershell.exe',
    'pwsh.exe',
    '.ps1',
    'deploy.ps1',
    'scripts/deploy.ps1',
    'C:\\Scripts\\Deploy.PS1',
    'ps1:deploy.ps1',
    'file:scripts/deploy.ps1',
    'powershell{1,3}'
  ]
  for (const input of psInputs) {
    assert.equal(resolveHighlightLanguage(input), 'powershell', `expected powershell for ${input}`)
  }

  assert.equal(resolveHighlightLanguage('bat'), 'bat')
  assert.equal(resolveHighlightLanguage('cmd'), 'bat')
  assert.equal(resolveHighlightLanguage('cmd.exe'), 'bat')
  assert.equal(resolveHighlightLanguage('scripts\\build.bat'), 'bat')
  assert.equal(resolveHighlightLanguage('fish'), 'fish')
  assert.equal(resolveHighlightLanguage('nu'), 'nushell')
  assert.equal(resolveHighlightLanguage('Dockerfile.prod'), 'dockerfile')
  assert.equal(resolveHighlightLanguage('.env.local'), 'dotenv')
  assert.equal(resolveHighlightLanguage('Makefile'), 'makefile')

  // Prototype names and unknown Windows paths stay plain text.
  assert.equal(resolveHighlightLanguage('C:\\unknown\\notes.unknown'), null)
  assert.equal(resolveHighlightLanguage('constructor'), null)
  assert.equal(resolveHighlightLanguage('__proto__'), null)
  assert.equal(resolveHighlightLanguage('toString'), null)
  assert.equal(resolveHighlightLanguage('text'), null)
})

test('highlightCode tokenizes PowerShell and Batch snippets cleanly', async () => {
  const psScript = '\uFEFFparam([string]$Target = "prod")\r\nGet-ChildItem -Path $Target | Out-Null\r\n'
  const [fromTag, fromFile, fromPwsh, fromBat] = await Promise.all([
    highlightCode(psScript, 'ps1', true),
    highlightCode(psScript, 'deploy.ps1', true),
    highlightCode(psScript, 'pwsh', false),
    highlightCode('@echo off\r\nsetlocal\r\necho Hello %1\r\n', 'cmd', true)
  ])

  for (const html of [fromTag, fromFile, fromPwsh, fromBat]) {
    assert.match(html, /class="shiki/)
    assert.match(html, /style="color:#/)
  }
})

test('a pathological single line keeps the whole block readable without tokenization', async () => {
  const long = 'x'.repeat(33_000)
  for (const code of ['// ' + long + '<&>\r\nconst answer = 42', '/*\n' + long + '<&>']) {
    const html = await highlightCode(code, 'ts', true)
    assert.ok(html.includes(long + '&lt;&amp;&gt;'))
    assert.equal(html.match(/class="line"/g)?.length, 2)
    assert.doesNotMatch(html, /style="color:#/)
  }
  const boundary = await highlightCode(' '.repeat(2048) + '\r\nconst answer = 42', 'ts', true)
  assert.match(boundary, /style="color:#/)
})

test('abandoned highlights stop without caching and a later mount can retry', async () => {
  const code = 'const abandoned = 17'
  const controller = new AbortController()
  const task = highlightCode(code, 'ts', true, { signal: controller.signal })
  controller.abort()
  await assert.rejects(task, { name: 'AbortError' })
  assert.equal(readHighlightedCodeSync(code, 'ts', true), null)
  const retry = await highlightCode(code, 'ts', true)
  assert.match(retry, /abandoned/)
  assert.equal(readHighlightedCodeSync(code, 'ts', true), retry)
})

test('closing one view keeps the highlight alive for another reader', async () => {
  const code = 'const sharedAnswer = 42'
  const first = new AbortController()
  const second = new AbortController()
  const task = highlightCode(code, 'ts', true, { signal: first.signal })
  const other = highlightCode(code, 'ts', true, { signal: second.signal })
  assert.equal(task, other)
  first.abort()
  assert.match(await other, /sharedAnswer/)
})

test('short fences share a time budget and queued work can be cancelled before it starts', async t => {
  let clock = 0
  t.mock.method(performance, 'now', () => (clock += 12))
  await highlightCode('const firstFence = 1', 'ts', true)
  const controller = new AbortController()
  const code = 'const queuedFence = 2'
  const queued = highlightCode(code, 'ts', true, { signal: controller.signal })
  setTimeout(() => controller.abort(), 0)
  await assert.rejects(queued, { name: 'AbortError' })
  assert.equal(readHighlightedCodeSync(code, 'ts', true), null)
  assert.match(await highlightCode(code, 'ts', true), /queuedFence/)
})

test('wide lines yield even in short blocks and carry multiline grammar state', async t => {
  const code = ['/*' + 'a'.repeat(600), 'const a = 42', '*/', 'const a = 42'].join('\r\n')
  // Simulate a slow batch without tying the test to the speed of this CPU.
  let clock = 0
  t.mock.method(performance, 'now', () => (clock += 20))
  const controller = new AbortController()
  const task = highlightCode(code, 'ts', true, { signal: controller.signal })
  setTimeout(() => controller.abort(), 0)
  await assert.rejects(task, { name: 'AbortError' })
  const html = await highlightCode(code, 'ts', true)
  const lines = html.split('\n')
  assert.equal(lines.length, 4)
  assert.match(lines[1], />const a = 42<\/span>/)
  assert.match(lines[3], />const<\/span>/)
})

test('long code shares only pending work for the same grammar and theme', async () => {
  const code = '// repeated comment in a long code block\n'.repeat(850) + 'const answer = 42'
  const first = highlightCode(code, 'ts', true)
  assert.equal(highlightCode(code, 'typescript', true), first)
  const light = highlightCode(code, 'ts', false)
  const uncached = highlightCode(code, 'ts', true, { cache: false })
  assert.notEqual(light, first)
  assert.notEqual(uncached, first)
  const [html, other, direct] = await Promise.all([first, light, uncached])
  assert.equal(html, direct)
  assert.notEqual(html, other)
  assert.equal(readHighlightedCodeSync(code, 'ts', true), null)
  const later = highlightCode(code, 'ts', true)
  assert.notEqual(later, first)
  assert.equal(await later, html)
})

test('highlightCode chunks large multi-line comments cleanly and honors cache: false', async () => {
  const lines = [
    'const header = 1',
    '/*',
    ...Array.from({ length: 120 }, (_, i) => `comment line ${i}`),
    '*/',
    'export const trailer = "done"'
  ]
  const code = lines.join('\n')
  const html = await highlightCode(code, 'ts', true)
  const renderedLines = html.match(/<span class="line">/g)?.length ?? 0
  assert.equal(renderedLines, lines.length)
  assert.match(html, /export/)
  assert.equal(readHighlightedCodeSync(code, 'ts', true), html)

  const partial = 'const transientStreamingSnippet = 12345'
  await highlightCode(partial, 'ts', true, { cache: false })
  assert.equal(readHighlightedCodeSync(partial, 'ts', true), null)
})

test('single-slice and chunked highlighting escape markup, keep font styles, and merge redundant spans', async () => {
  const snippet = [
    '// *italic* comment with <tag> & "quotes" and \'apos\'',
    'export function check(a: number, b: number): boolean {',
    '  return a < b && b > 0',
    '}'
  ].join('\n')

  const shortHtml = await highlightCode(snippet, 'ts', true, { cache: false })
  assert.equal((shortHtml.match(/<span class="line">/g) ?? []).length, 4)
  assert.match(shortHtml, /&lt;tag&gt;/)
  assert.match(shortHtml, /&amp;/)
  assert.match(shortHtml, /&quot;quotes&quot;/)
  assert.match(shortHtml, /&#39;apos&#39;/)

  const mdHtml = await highlightCode('**bold** and *italic* text', 'markdown', true, { cache: false })
  assert.match(mdHtml, /font-weight:bold/)
  assert.match(mdHtml, /font-style:italic/)

  const longCode = Array.from({ length: 120 }, (_, i) => `const v${i} = ${i} < 100 && ${i} > 0`).join('\n')
  const longHtml = await highlightCode(longCode, 'ts', true, { cache: false })
  assert.equal((longHtml.match(/<span class="line">/g) ?? []).length, 120)
  // Whitespace tokens between keywords/identifiers are merged into adjacent spans
  // instead of emitting standalone space-only <span> elements.
  assert.doesNotMatch(longHtml, /<span style="[^"]*"> <\/span>/)
})
