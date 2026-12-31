import { languageForFilePath } from '@shared/file-languages'
import type { createBundledHighlighter } from 'shiki/core'
import { HighlightCache, ResolvedHighlightCache, highlightCacheKey } from './highlight-cache'

/**
 * Syntax highlighting for code blocks and the file viewer.
 *
 * The languages are imported one by one instead of using `shiki/bundle/web`:
 * that bundle only ships 80 grammars and rejects the rest outright, and it
 * would pull every grammar into the build even though a conversation rarely
 * shows more than a couple of languages.
 */
const LANGUAGES = {
  awk: () => import('@shikijs/langs/awk'),
  bat: () => import('@shikijs/langs/bat'),
  c: () => import('@shikijs/langs/c'),
  cmake: () => import('@shikijs/langs/cmake'),
  cpp: () => import('@shikijs/langs/cpp'),
  csharp: () => import('@shikijs/langs/csharp'),
  css: () => import('@shikijs/langs/css'),
  dart: () => import('@shikijs/langs/dart'),
  diff: () => import('@shikijs/langs/diff'),
  dockerfile: () => import('@shikijs/langs/dockerfile'),
  dotenv: () => import('@shikijs/langs/dotenv'),
  elixir: () => import('@shikijs/langs/elixir'),
  fish: () => import('@shikijs/langs/fish'),
  go: () => import('@shikijs/langs/go'),
  graphql: () => import('@shikijs/langs/graphql'),
  groovy: () => import('@shikijs/langs/groovy'),
  hcl: () => import('@shikijs/langs/hcl'),
  html: () => import('@shikijs/langs/html'),
  ini: () => import('@shikijs/langs/ini'),
  java: () => import('@shikijs/langs/java'),
  javascript: () => import('@shikijs/langs/javascript'),
  json: () => import('@shikijs/langs/json'),
  jsonc: () => import('@shikijs/langs/jsonc'),
  jsx: () => import('@shikijs/langs/jsx'),
  kotlin: () => import('@shikijs/langs/kotlin'),
  lua: () => import('@shikijs/langs/lua'),
  makefile: () => import('@shikijs/langs/makefile'),
  markdown: () => import('@shikijs/langs/markdown'),
  nix: () => import('@shikijs/langs/nix'),
  nushell: () => import('@shikijs/langs/nushell'),
  perl: () => import('@shikijs/langs/perl'),
  php: () => import('@shikijs/langs/php'),
  powershell: () => import('@shikijs/langs/powershell'),
  proto: () => import('@shikijs/langs/proto'),
  python: () => import('@shikijs/langs/python'),
  r: () => import('@shikijs/langs/r'),
  reg: () => import('@shikijs/langs/reg'),
  ruby: () => import('@shikijs/langs/ruby'),
  rust: () => import('@shikijs/langs/rust'),
  scala: () => import('@shikijs/langs/scala'),
  scss: () => import('@shikijs/langs/scss'),
  shellscript: () => import('@shikijs/langs/shellscript'),
  sql: () => import('@shikijs/langs/sql'),
  svelte: () => import('@shikijs/langs/svelte'),
  swift: () => import('@shikijs/langs/swift'),
  terraform: () => import('@shikijs/langs/terraform'),
  toml: () => import('@shikijs/langs/toml'),
  tsx: () => import('@shikijs/langs/tsx'),
  typescript: () => import('@shikijs/langs/typescript'),
  vue: () => import('@shikijs/langs/vue'),
  xml: () => import('@shikijs/langs/xml'),
  yaml: () => import('@shikijs/langs/yaml'),
  zig: () => import('@shikijs/langs/zig')
} as const

type Grammar = keyof typeof LANGUAGES

/** Fence tags and file extensions that name a grammar differently. */
const ALIASES: Record<string, Grammar> = {
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  ps1: 'powershell',
  psm1: 'powershell',
  psd1: 'powershell',
  ps1xml: 'powershell',
  pssc: 'powershell',
  psrc: 'powershell',
  pwsh: 'powershell',
  posh: 'powershell',
  'powershell-ise': 'powershell',
  powershell_ise: 'powershell',
  'powershell-core': 'powershell',
  'powershell.exe': 'powershell',
  'pwsh.exe': 'powershell',
  cmd: 'bat',
  'cmd.exe': 'bat',
  batch: 'bat',
  dos: 'bat',
  nt: 'bat',
  btm: 'bat',
  regedit: 'reg',
  sh: 'shellscript',
  bash: 'shellscript',
  zsh: 'shellscript',
  ash: 'shellscript',
  dash: 'shellscript',
  ksh: 'shellscript',
  mksh: 'shellscript',
  csh: 'shellscript',
  tcsh: 'shellscript',
  shell: 'shellscript',
  console: 'shellscript',
  'shell-session': 'shellscript',
  'sh-session': 'shellscript',
  terminal: 'shellscript',
  bashrc: 'shellscript',
  zshrc: 'shellscript',
  'sh.exe': 'shellscript',
  'bash.exe': 'shellscript',
  nu: 'nushell',
  docker: 'dockerfile',
  containerfile: 'dockerfile',
  make: 'makefile',
  mk: 'makefile',
  gnumakefile: 'makefile',
  justfile: 'makefile',
  tf: 'terraform',
  tfvars: 'terraform',
  protobuf: 'proto',
  yml: 'yaml',
  env: 'dotenv',
  cfg: 'ini',
  conf: 'ini',
  cnf: 'ini',
  properties: 'ini',
  editorconfig: 'ini',
  gitconfig: 'ini',
  jsonl: 'json',
  json5: 'jsonc',
  md: 'markdown',
  mdx: 'markdown',
  py: 'python',
  pyw: 'python',
  pyi: 'python',
  python3: 'python',
  py3: 'python',
  rb: 'ruby',
  rs: 'rust',
  kt: 'kotlin',
  kts: 'kotlin',
  cs: 'csharp',
  'c#': 'csharp',
  golang: 'go',
  'c++': 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  hh: 'cpp',
  hxx: 'cpp',
  h: 'c',
  htm: 'html',
  svg: 'xml',
  patch: 'diff',
  gql: 'graphql',
  pl: 'perl',
  pm: 'perl',
  gradle: 'groovy',
  jenkinsfile: 'groovy',
  ex: 'elixir',
  exs: 'elixir',
  rlang: 'r',
  sc: 'scala'
}

const THEMES = {
  'github-dark-default': () => import('@shikijs/themes/github-dark-default'),
  'github-light-default': () => import('@shikijs/themes/github-light-default')
} as const

type Theme = keyof typeof THEMES

type Highlighter = Awaited<
  ReturnType<ReturnType<typeof createBundledHighlighter<Grammar, Theme>>>
>

const DARK: Theme = 'github-dark-default'
const LIGHT: Theme = 'github-light-default'
/** Shiki renders plain text without loading a grammar. */
const PLAIN = 'text'

let highlighterPromise: Promise<Highlighter> | null = null

/**
 * Recently highlighted snippets.
 *
 * The same code block can appear several times in one answer (an example
 * repeated per section) or while a stable block is reassembled; Shiki's
 * tokenizer is deterministic for `(code, language, theme)`, so the HTML can be
 * reused instead of re-tokenising the same text. The cache is deliberately
 * small: code can be large, and stale snippets are not worth keeping for the
 * life of the window.
 */
const highlightCache = new HighlightCache()
const resolvedHighlightCache = new ResolvedHighlightCache()
const languageLoadPromises = new WeakMap<Highlighter, Map<Grammar, Promise<void>>>()

const MAX_HIGHLIGHT_CHARS = 250_000
// Chunking yields between lines, but a single grammar match can block the
// renderer for seconds. Keep the entire block plain rather than dropping
// multiline grammar state at a long line.
const MAX_HIGHLIGHT_LINE = 2_048

function hasLongLine(code: string): boolean {
  if (code.length <= MAX_HIGHLIGHT_LINE) return false
  let start = 0
  while (code.length - start > MAX_HIGHLIGHT_LINE) {
    const newline = code.indexOf('\n', start)
    if (newline < 0) return true
    const end = code[newline - 1] === '\r' ? newline - 1 : newline
    if (end - start > MAX_HIGHLIGHT_LINE) return true
    start = newline + 1
  }
  return false
}

// Large blocks can share tokenization, but never keep their finished HTML.
// Limit their pending keys separately so they cannot displace small snippets.
const largeHighlights = new HighlightCache(MAX_HIGHLIGHT_CHARS, 8)
// An unsignalled reader needs the result until completion. Other readers
// can leave independently when their file, theme or message changes.
const readers = new WeakMap<Promise<string>, Set<AbortSignal | undefined>>()
const CHUNKED_HIGHLIGHT_LINE_THRESHOLD = 80
const CHUNKED_HIGHLIGHT_LINES = 50
const HIGHLIGHT_SLICE_BUDGET_MS = 10
// A transcript can mount many fences in one turn of the event loop. Charge
// their synchronous work together, without counting time between requests.
let highlightWorkMs = 0

const HTML_ESCAPE_TEST = /[&<>"']/
const HTML_ESCAPE_GLOBAL = /[&<>"']/g
const HTML_ESCAPE_MAP: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
}

function escapeHtml(value: string): string {
  if (!HTML_ESCAPE_TEST.test(value)) return value
  return value.replace(HTML_ESCAPE_GLOBAL, (ch) => HTML_ESCAPE_MAP[ch])
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now()
}

function yieldFrame(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof window === 'undefined' || typeof MessageChannel === 'undefined') {
      setTimeout(resolve, 0)
      return
    }
    // Give the renderer a new task for each slice without the delay that
    // accumulates when Chromium runs a chain of nested timers.
    const { port1, port2 } = new MessageChannel()
    port1.onmessage = () => {
      port1.close()
      port2.close()
      resolve()
    }
    port2.postMessage(null)
  })
}

async function loadGrammarOnce(highlighter: Highlighter, grammar: Grammar): Promise<void> {
  if (highlighter.getLoadedLanguages().includes(grammar)) return
  let map = languageLoadPromises.get(highlighter)
  if (!map) {
    map = new Map()
    languageLoadPromises.set(highlighter, map)
  }
  const inFlight = map.get(grammar)
  if (inFlight) return inFlight
  const task = highlighter
    .loadLanguage(grammar)
    .then(() => undefined)
    .catch(() => {
      // A grammar that refuses to load is not worth breaking the block over.
    })
    .finally(() => {
      if (map?.get(grammar) === task) map.delete(grammar)
    })
  map.set(grammar, task)
  return task
}

function plainShikiHtml(code: string, isDark: boolean): string {
  const theme = themeName(isDark)
  const bg = isDark ? '#0d1117' : '#ffffff'
  const fg = isDark ? '#e6edf3' : '#1f2328'
  const escaped = escapeHtml(code).replace(/\r?\n/g, '</span>\n<span class="line">')
  const body = `<span class="line">${escaped}</span>`
  return `<pre class="shiki ${theme}" style="background-color:${bg};color:${fg}" tabindex="0"><code>${body}</code></pre>`
}

function formatTokenSpan(text: string, color: string | undefined, fontStyle: number): string {
  if (!fontStyle) {
    return color ? `<span style="color:${color}">${text}</span>` : text
  }
  let style = color ? `color:${color}` : ''
  if (fontStyle & 1) style += style ? ';font-style:italic' : 'font-style:italic'
  if (fontStyle & 2) style += style ? ';font-weight:bold' : 'font-weight:bold'
  if (fontStyle & 4) style += style ? ';text-decoration:underline' : 'text-decoration:underline'
  return style ? `<span style="${style}">${text}</span>` : text
}

const ONLY_WHITESPACE = /^\s+$/

function formatTokenLine(tokens: readonly { content: string; color?: string; fontStyle?: number }[]): string {
  const count = tokens.length
  if (count === 0) return '<span class="line"></span>'
  let inner = ''
  let hasRun = false
  let runColor: string | undefined
  let runStyle = 0
  let runText = ''
  let pendingSpace = ''
  for (let i = 0; i < count; i += 1) {
    const token = tokens[i]
    const color = token.color
    const fontStyle = token.fontStyle ?? 0
    // Match Shiki's mergeWhitespaces: fold non-underlined whitespace-only tokens
    // into the following token so long and short blocks emit fewer <span> nodes.
    if (i + 1 < count && !(fontStyle & 4) && !((tokens[i + 1].fontStyle ?? 0) & 4) && ONLY_WHITESPACE.test(token.content)) {
      pendingSpace += token.content
      continue
    }
    const text = pendingSpace ? pendingSpace + escapeHtml(token.content) : escapeHtml(token.content)
    pendingSpace = ''
    if (!hasRun) {
      hasRun = true
      runColor = color
      runStyle = fontStyle
      runText = text
    } else if (color === runColor && fontStyle === runStyle) {
      runText += text
    } else {
      inner += formatTokenSpan(runText, runColor, runStyle)
      runColor = color
      runStyle = fontStyle
      runText = text
    }
  }
  if (hasRun) inner += formatTokenSpan(runText, runColor, runStyle)
  return `<span class="line">${inner}</span>`
}

function fitsSingleSlice(code: string): boolean {
  let lines = 1
  let lineStart = 0
  let remaining = 512 ** 2
  for (let i = 0; i < code.length; i += 1) {
    if (code.charCodeAt(i) === 10) {
      const len = i > lineStart && code.charCodeAt(i - 1) === 13 ? i - lineStart - 1 : i - lineStart
      remaining -= len * len
      if (remaining < 0) return false
      lines += 1
      if (lines > CHUNKED_HIGHLIGHT_LINE_THRESHOLD) return false
      lineStart = i + 1
    }
  }
  const lastLen = code.length > lineStart && code.charCodeAt(code.length - 1) === 13
    ? code.length - lineStart - 1
    : code.length - lineStart
  return remaining - lastLen * lastLen >= 0
}

// Long comment lines can take roughly quadratic time to tokenize. Allow
// about four 256-character lines or one 512-character line per batch.
// A longer line runs alone so its grammar state is never split mid-line.
function chunkEnd(lines: string[], start: number, maxLines: number): number {
  const limit = Math.min(lines.length, start + maxLines)
  let remaining = 512 ** 2
  for (let i = start; i < limit; i++) {
    remaining -= lines[i].length ** 2
    if (remaining < 0) return Math.max(start + 1, i)
  }
  return limit
}

async function highlightInChunks(
  highlighter: Highlighter,
  code: string,
  lang: Grammar | typeof PLAIN,
  theme: Theme,
  checkReaders: () => void
): Promise<string> {
  if (highlightWorkMs >= HIGHLIGHT_SLICE_BUDGET_MS) {
    await yieldFrame()
    highlightWorkMs = 0
    checkReaders()
  }
  let sliceStart = nowMs()
  if (fitsSingleSlice(code)) {
    // Bypass Shiki's HAST tree construction and HTML serializer for the common
    // single-slice path; formatTokenLine emits the same line markup directly.
    const result = highlighter.codeToTokens(code, { lang, theme })
    const bg = result.bg ?? (theme === DARK ? '#0d1117' : '#ffffff')
    const fg = result.fg ?? (theme === DARK ? '#e6edf3' : '#1f2328')
    const themeClass = (result.themeName as Theme | undefined) ?? theme
    const rows = result.tokens
    const formatted = new Array<string>(rows.length)
    for (let i = 0; i < rows.length; i += 1) {
      formatted[i] = formatTokenLine(rows[i])
    }
    const html = `<pre class="shiki ${themeClass}" style="background-color:${bg};color:${fg}" tabindex="0"><code>${formatted.join('\n')}</code></pre>`
    highlightWorkMs += nowMs() - sliceStart
    return html
  }
  const lines = code.split(/\r?\n/)

  let grammarState: ReturnType<Highlighter['getLastGrammarState']> | undefined
  let bg = theme === DARK ? '#0d1117' : '#ffffff'
  let fg = theme === DARK ? '#e6edf3' : '#1f2328'
  let themeClass = theme
  const lineHtml: string[] = []

  for (let start = 0; start < lines.length;) {
    const end = chunkEnd(lines, start, CHUNKED_HIGHLIGHT_LINES)
    const chunk = lines.slice(start, end).join('\n')
    const result = highlighter.codeToTokens(chunk, {
      lang,
      theme,
      ...(grammarState ? { grammarState } : {})
    })
    grammarState = result.grammarState
    if (start === 0) {
      if (result.bg) bg = result.bg
      if (result.fg) fg = result.fg
      if (result.themeName) themeClass = result.themeName as Theme
    }
    for (const row of result.tokens) {
      lineHtml.push(formatTokenLine(row))
    }
    start = end
    if (start < lines.length && highlightWorkMs + nowMs() - sliceStart >= HIGHLIGHT_SLICE_BUDGET_MS) {
      highlightWorkMs = HIGHLIGHT_SLICE_BUDGET_MS
      await yieldFrame()
      highlightWorkMs = 0
      checkReaders()
      sliceStart = nowMs()
    }
  }

  const html = `<pre class="shiki ${themeClass}" style="background-color:${bg};color:${fg}" tabindex="0"><code>${lineHtml.join('\n')}</code></pre>`
  highlightWorkMs += nowMs() - sliceStart
  return html
}

function getHighlighter(): Promise<Highlighter> {
  if (!highlighterPromise) {
    // The highlighter itself is a separate chunk, so the app starts without
    // paying for a grammar engine it may never need.
    highlighterPromise = (async () => {
      const [{ createBundledHighlighter }, { createJavaScriptRegexEngine }] = await Promise.all([
        import('shiki/core'),
        import('shiki/engine/javascript')
      ])
      const createHighlighter = createBundledHighlighter({
        langs: LANGUAGES,
        themes: THEMES,
        // The JavaScript engine keeps the renderer free of WebAssembly, which
        // the app's content security policy does not allow.
        engine: () => createJavaScriptRegexEngine({ forgiving: true })
      })
      // The themes load up front; grammars are pulled in on demand.
      return createHighlighter({ themes: [DARK, LIGHT], langs: [] })
    })().catch((error) => {
      highlighterPromise = null
      throw error
    })
  }
  return highlighterPromise
}

function themeName(isDark: boolean): Theme {
  return isDark ? DARK : LIGHT
}

function lookupDirectGrammar(key: string): Grammar | null {
  if (!key) return null
  if (Object.hasOwn(LANGUAGES, key)) return key as Grammar
  return Object.hasOwn(ALIASES, key) ? ALIASES[key] : null
}

/**
 * Resolve a fence info tag, alias, filename, path, or `lang:file` qualifier into
 * a bundled Shiki grammar id, or `null` for plain text.
 */
export function resolveHighlightLanguage(name: string): Grammar | null {
  const key = name.trim().toLowerCase()
  if (!key) return null

  const direct = lookupDirectGrammar(key)
  if (direct) return direct

  const fromFile = languageForFilePath(key)
  if (fromFile) {
    const resolved = lookupDirectGrammar(fromFile)
    if (resolved) return resolved
  }

  // Handle `lang:path` or `file:deploy.ps1` without splitting `C:\scripts\run.ps1`.
  if (!/^[a-z]:[\\/]/.test(key)) {
    const colon = key.indexOf(':')
    if (colon !== -1) {
      const left = key.slice(0, colon).trim()
      const right = key.slice(colon + 1).trim()
      const fromColon =
        lookupDirectGrammar(left) ??
        lookupDirectGrammar(right) ??
        lookupDirectGrammar(languageForFilePath(right))
      if (fromColon) return fromColon
    }
  }

  // Handle fence tags with attached range metadata such as `powershell{1,3}`.
  const metaMatch = /^([^{[\s]+)[{[]/.exec(key)
  if (metaMatch?.[1] && metaMatch[1] !== key) {
    return resolveHighlightLanguage(metaMatch[1])
  }

  return null
}

/** Return previously highlighted HTML synchronously when cached. */
export function readHighlightedCodeSync(code: string, language: string, isDark: boolean): string | null {
  const key = highlightCacheKey(code, language, isDark)
  if (key === undefined) return null
  return resolvedHighlightCache.get(key) ?? null
}

export function highlightCode(
  code: string,
  language: string,
  isDark: boolean,
  options?: { cache?: boolean; signal?: AbortSignal }
): Promise<string> {
  const signal = options?.signal
  if (signal?.aborted) return Promise.reject(signal.reason)
  const useCache = options?.cache !== false
  const key = highlightCacheKey(code, language, isDark)
  if (key !== undefined) {
    const html = resolvedHighlightCache.get(key)
    if (html !== undefined) return Promise.resolve(html)
  }
  if (code.length > MAX_HIGHLIGHT_CHARS || hasLongLine(code)) {
    return Promise.resolve(plainShikiHtml(code, isDark))
  }

  // Unlabelled fences and unknown languages need only escaped line markup.
  // Avoid loading Shiki and both themes until a grammar actually needs them.
  const grammar = resolveHighlightLanguage(language)
  if (!grammar) {
    const html = plainShikiHtml(code, isDark)
    if (useCache && key !== undefined) resolvedHighlightCache.set(key, code.length, html)
    return Promise.resolve(html)
  }

  const flights = key === undefined ? largeHighlights : highlightCache
  const flightKey = useCache ? key ?? `${themeName(isDark)}\u0000${grammar}\u0000${code}` : undefined
  if (flightKey !== undefined) {
    const cached = flights.get(flightKey)
    if (cached) {
      readers.get(cached)?.add(signal)
      return cached
    }
  }

  const active = new Set([signal])
  const checkReaders = (): void => {
    for (const reader of active) {
      if (!reader?.aborted) return
      active.delete(reader)
    }
    // A new mount must not join this task while its rejection propagates.
    if (flightKey !== undefined) flights.deleteIfValue(flightKey, pending)
    throw new DOMException('Highlight no longer needed', 'AbortError')
  }
  const pending: Promise<string> = (async () => {
    const highlighter = await getHighlighter()
    checkReaders()
    await loadGrammarOnce(highlighter, grammar)
    checkReaders()
    const lang = highlighter.getLoadedLanguages().includes(grammar) ? grammar : PLAIN
    const html = await highlightInChunks(highlighter, code, lang, themeName(isDark), checkReaders)
    if (useCache && key !== undefined) resolvedHighlightCache.set(key, code.length, html)
    return html
  })()

  if (flightKey !== undefined) {
    readers.set(pending, active)
    flights.set(flightKey, code.length, pending)
    void pending.finally(() => {
      readers.delete(pending)
      flights.deleteIfValue(flightKey, pending)
    }).catch(() => {})
  }
  return pending
}
