import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { codeLanguageLabel } from '../src/renderer/src/lib/code-language-label'
import { formatToolArguments, prepareContextCode } from '../src/renderer/src/lib/code-format'

const read = (file: string) => readFileSync(path.resolve(process.cwd(), file), 'utf8')

function extractBlock(css: string, selector: string): string {
  const start = css.indexOf(`\n${selector}`)
  assert.notEqual(start, -1, `missing rule ${selector}`)
  const open = css.indexOf('{', start)
  const close = css.indexOf('}', open)
  return css.slice(open + 1, close)
}

test('codeLanguageLabel turns fence info strings into readable language names', () => {
  assert.equal(codeLanguageLabel(undefined), 'text')
  assert.equal(codeLanguageLabel(''), 'text')
  assert.equal(codeLanguageLabel('   '), 'text')
  assert.equal(codeLanguageLabel('ts'), 'TypeScript')
  assert.equal(codeLanguageLabel('TypeScript'), 'TypeScript')
  assert.equal(codeLanguageLabel('tsx'), 'TSX')
  assert.equal(codeLanguageLabel('py'), 'Python')
  assert.equal(codeLanguageLabel('ps1'), 'PowerShell')
  assert.equal(codeLanguageLabel('PS1'), 'PowerShell')
  assert.equal(codeLanguageLabel('powershell'), 'PowerShell')
  assert.equal(codeLanguageLabel('sh'), 'Shell')
  assert.equal(codeLanguageLabel('bash'), 'Bash')
  assert.equal(codeLanguageLabel('ts{1,3}'), 'TypeScript')
  assert.equal(codeLanguageLabel('ts {1,3}'), 'TypeScript')
  // Filenames keep their own name, whether written as a path or `lang:file`.
  assert.equal(codeLanguageLabel('scripts/deploy.ps1'), 'deploy.ps1')
  assert.equal(codeLanguageLabel('ps1:deploy.ps1'), 'deploy.ps1')
  assert.equal(codeLanguageLabel('python:train.py'), 'train.py')
  // Leading-dot extensions still resolve through the grammar.
  assert.equal(codeLanguageLabel('.ps1'), 'PowerShell')
  // Unknown tags stay polite.
  assert.equal(codeLanguageLabel('gleam'), 'Gleam')
  assert.equal(codeLanguageLabel('MyLang'), 'MyLang')
  assert.equal(codeLanguageLabel('text'), 'text')
})

test('prepareContextCode pretty-prints whole JSON and never damages partial or plain text', () => {
  const raw = '{"task_id":"abc","offset":330000,"wait_ms":0,"nested":{"ok":true}}'
  const json = prepareContextCode(`\n  ${raw}  `)
  assert.equal(json.language, 'json')
  assert.equal(json.formatted, true)
  assert.deepEqual(JSON.parse(json.code), JSON.parse(raw))
  assert.ok(json.code.split('\n').length > 3, 'JSON is indented over multiple lines')

  const array = prepareContextCode('[1,2,{"a":"b"}]')
  assert.equal(array.language, 'json')
  assert.equal(array.formatted, true)

  // A context preview cut at a character limit is not valid JSON: keep its exact bytes.
  const partial = '{"name":"read","args":{"path":"src/main/index.ts","lim'
  const kept = prepareContextCode(partial)
  assert.equal(kept.language, 'text')
  assert.equal(kept.formatted, false)
  assert.equal(kept.code, partial)

  const prose = '# System rules\n\nYou are a helpful assistant.\n- Keep it short'
  assert.deepEqual(prepareContextCode(prose), { code: prose, language: 'text', formatted: false })

  const oversized = '{"a":"' + 'x'.repeat(410_000) + '"}'
  assert.equal(prepareContextCode(oversized).language, 'text')
})

test('formatToolArguments handles objects, JSON strings and cyclic values safely', () => {
  assert.equal(formatToolArguments(undefined), '{}')
  assert.equal(formatToolArguments(null), '{}')
  assert.equal(formatToolArguments({ a: 1 }), '{\n  "a": 1\n}')
  assert.equal(formatToolArguments('{"a":1}'), '{\n  "a": 1\n}')
  assert.equal(formatToolArguments('plain text arg'), 'plain text arg')
  const cyclic: Record<string, unknown> = { name: 'loop' }
  cyclic.self = cyclic
  assert.match(formatToolArguments(cyclic), /"\[Circular\]"/)
})

test('the code surfaces share lifted sheet tokens, wrapping and a glass floating bar', () => {
  const globalCss = read('src/renderer/src/styles/global.css')
  const sessionCss = read('src/renderer/src/styles/session-context.css')

  const bar = extractBlock(globalCss, '.code-block__bar {')
  assert.match(bar, /position:\s*absolute;/)
  assert.match(bar, /opacity:\s*0;/)
  assert.match(bar, /pointer-events:\s*none;/)
  assert.match(bar, /backdrop-filter:\s*blur\(12px\);/)
  assert.match(bar, /background:\s*var\(--surface-glass\);/)

  const wrapCode = extractBlock(globalCss, ".code-block[data-wrap='true'] .shiki-host pre.shiki code,")
  assert.match(wrapCode, /white-space:\s*pre-wrap;/)
  assert.match(wrapCode, /overflow-wrap:\s*anywhere;/)
  assert.match(wrapCode, /width:\s*100%;/)

  const toolSnippet = extractBlock(globalCss, '.tool__body > .snippet,')
  assert.match(toolSnippet, /background:\s*var\(--code-block-surface\);/)
  assert.match(toolSnippet, /border:\s*1px solid var\(--border-subtle\);/)

  const argsBlock = extractBlock(globalCss, '.tool-code-block {')
  assert.match(argsBlock, /background:\s*var\(--code-block-surface\);/)

  const contextCode = extractBlock(sessionCss, '.context-code {')
  assert.match(contextCode, /background:\s*var\(--code-block-surface\);/)
  // The body wrapper must not double-frame the code sheet with a sunken box.
  const body = extractBlock(sessionCss, '.context-row__body {')
  assert.match(body, /background:\s*transparent;/)
})

test('off-screen code blocks defer Shiki highlighting until near the viewport', () => {
  const markdown = read('src/renderer/src/components/Markdown.tsx')
  assert.match(markdown, /function observeCodeBlockNearViewport/)
  assert.match(markdown, /new IntersectionObserver/)
  assert.ok(markdown.includes('const shouldHighlight = isLiveAnswer || nearViewport'))
  assert.ok(markdown.includes('if (isStreaming || !shouldHighlight || readHighlightedCodeSync(code, langKey, isDark) !== null) return'))
})
