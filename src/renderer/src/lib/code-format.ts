/**
 * Helpers for showing tool arguments and context payloads as code rather than
 * an unformatted monospace run. Pure functions only, so the context page, the
 * tool card and their tests all share the same rules.
 */

export type PreparedCode = {
  code: string
  language: 'json' | 'text'
  formatted: boolean
}

// Above this size `JSON.parse` costs more on the main thread than the block is
// worth; very long payloads stay as plain text and keep their original bytes.
const MAX_JSON_PARSE_CHARS = 400_000

function looksLikeJson(text: string): boolean {
  const trimmed = text.trimStart()
  return trimmed.startsWith('{') || trimmed.startsWith('[')
}

/** Pretty-print a JSON string when it parses cleanly; otherwise leave it alone. */
export function prepareContextCode(text: string): PreparedCode {
  if (!looksLikeJson(text) || text.length > MAX_JSON_PARSE_CHARS) {
    return { code: text, language: 'text', formatted: false }
  }
  try {
    const parsed: unknown = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object') {
      return { code: text, language: 'text', formatted: false }
    }
    return { code: JSON.stringify(parsed, null, 2), language: 'json', formatted: true }
  } catch {
    // A truncated context preview is not valid JSON; showing its original text
    // beats rejecting it or half-formatting it.
    return { code: text, language: 'text', formatted: false }
  }
}

/** Stringify a tool's argument object for display, never throwing on odd values. */
export function formatToolArguments(args: unknown): string {
  if (args === undefined || args === null) return '{}'
  if (typeof args === 'string') {
    const prepared = prepareContextCode(args)
    return prepared.language === 'json' ? prepared.code : args
  }
  try {
    const seen = new WeakSet<object>()
    const text = JSON.stringify(args, (_key, value: unknown) => {
      if (value && typeof value === 'object') {
        if (seen.has(value)) return '[Circular]'
        seen.add(value)
      }
      return value
    }, 2)
    return text === undefined ? String(args) : text
  } catch {
    try {
      return String(args)
    } catch {
      return '{}'
    }
  }
}
