/**
 * Choosing the native Feishu delivery format for a text reply.
 *
 * Pi answers in Markdown; sending them as plain `text` messages flattens
 * every heading, list and code fence into one run of characters. When the
 * reply carries Markdown, it is delivered as an interactive card (Card 2.0)
 * with a single `markdown` element, which Feishu renders natively — the
 * same delivery rule the mature bot frameworks use.
 */

/** Block syntax that only pays off rendered: headings, quotes, bullets, ordered items, fences. */
const BLOCK_MARKDOWN = /^\s{0,3}(?:#{1,6}\s|>\s|[-*+]\s|\d+[.)]\s|```|~~~)/m
/** Inline syntax a plain-text bubble would mangle: code spans, bold, links. */
const INLINE_MARKDOWN = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\([^)\n]+\))/
/** A GFM separator row, the part of a table no text bubble can keep readable. */
const TABLE_SEPARATOR = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/m

/** Whether `text` contains syntax that benefits from card Markdown. */
export function containsMarkdown(text: string): boolean {
  if (!text) return false
  return BLOCK_MARKDOWN.test(text) || INLINE_MARKDOWN.test(text) || TABLE_SEPARATOR.test(text)
}

/** An inline Card 2.0 payload with one Markdown element. */
export function buildMarkdownCard(text: string): {
  schema: '2.0'
  config: Record<string, never>
  body: { elements: { tag: 'markdown'; content: string }[] }
} {
  return {
    schema: '2.0',
    config: {},
    body: { elements: [{ tag: 'markdown', content: text }] }
  }
}

/** The Feishu `msg_type` and serialized content for a text reply. */
export function buildTextDelivery(text: string): {
  msgType: 'text' | 'interactive'
  content: string
} {
  if (containsMarkdown(text)) {
    return { msgType: 'interactive', content: JSON.stringify(buildMarkdownCard(text)) }
  }
  return { msgType: 'text', content: JSON.stringify({ text }) }
}
