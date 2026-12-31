/** Plain-text search over the conversation, used by the in-thread search bar. */

export type SearchSource = 'You' | 'Pi' | 'Tool'

export interface SearchableChunk {
  turnId: string
  messageId?: string
  blockKey?: string
  source: SearchSource
  text: string
}

export interface SearchHit {
  /** Stable identity of the hit, used as a React key. */
  key: string
  turnId: string
  messageId?: string
  blockKey?: string
  /** Zero-based occurrence within the chunk. */
  occurrence: number
  source: SearchSource
  /** A short piece of text around the match. */
  snippet: string
  /** Offset of the match inside the chunk, used to split the snippet. */
  index: number
}

interface CachedChunkMatches {
  text: string
  lower: string
  needle: string
  indexes: number[]
  scannedLimit: number
  complete: boolean
}

const matchesByChunk = new WeakMap<SearchableChunk, CachedChunkMatches>()

function matchIndexes(chunk: SearchableChunk, needle: string, limit: number): number[] {
  const cached = matchesByChunk.get(chunk)
  const sameText = cached !== undefined && cached.text === chunk.text
  if (sameText) {
    if (cached.needle === needle && (cached.complete || cached.scannedLimit >= limit)) return cached.indexes
    // A complete miss also rules out any longer query containing that word.
    // Keep the shorter miss so backspacing and retyping can reuse it too.
    if (cached.complete && !cached.indexes.length && needle.includes(cached.needle)) return cached.indexes
  }

  // Keep the lowercased text on the chunk so extending or editing a query
  // never re-lowercases megabytes of transcript on every keystroke.
  const text = sameText ? cached.lower : chunk.text.toLowerCase()
  const indexes: number[] = []
  // When extending a prefix that already matched, no occurrence of the longer
  // needle can begin before the prefix's first occurrence.
  let from =
    sameText && cached.needle.length > 0 && cached.indexes.length > 0 && needle.startsWith(cached.needle)
      ? cached.indexes[0]
      : 0
  // Stop at the requested count. A fold never needs to scan the rest of
  // a long answer just to establish that it contains a second match.
  while (indexes.length < limit) {
    const index = text.indexOf(needle, from)
    if (index < 0) break
    indexes.push(index)
    from = index + needle.length
  }
  matchesByChunk.set(chunk, {
    text: chunk.text, lower: text, needle, indexes, scannedLimit: limit, complete: indexes.length < limit
  })
  return indexes
}

/** A disclosure only needs a yes/no answer, without hit keys or snippets. */
export function hasMatch(chunks: readonly SearchableChunk[], query: string): boolean {
  const needle = query.trim().toLowerCase()
  return Boolean(needle) && chunks.some(chunk => matchIndexes(chunk, needle, 1).length > 0)
}

/** Find every occurrence of the query, in chunk order. */
export function findMatches(
  chunks: SearchableChunk[],
  query: string,
  limit = 50
): SearchHit[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return []
  const hits: SearchHit[] = []
  for (const [chunkIndex, chunk] of chunks.entries()) {
    const remaining = Math.max(1, limit - hits.length)
    const indexes = matchIndexes(chunk, needle, remaining)
    for (const [occurrence, index] of indexes.entries()) {
      hits.push({
        key: `${chunk.turnId}:${chunkIndex}:${index}`,
        turnId: chunk.turnId,
        ...(chunk.messageId ? { messageId: chunk.messageId } : {}),
        ...(chunk.blockKey ? { blockKey: chunk.blockKey } : {}),
        source: chunk.source,
        snippet: snippetAround(chunk.text, index, needle.length),
        occurrence,
        index
      })
      if (hits.length >= limit) return hits
    }
  }
  return hits
}

/** A window of text around a match, with the whitespace collapsed. */
function snippetAround(text: string, index: number, length: number): string {
  const start = Math.max(0, index - 32)
  const end = Math.min(text.length, index + length + 48)
  const body = text.slice(start, end).replace(/\s+/g, ' ').trim()
  return `${start > 0 ? '…' : ''}${body}${end < text.length ? '…' : ''}`
}

/** Split a snippet into the parts before, inside and after the match. */
export function splitSnippet(snippet: string, query: string): [string, string, string] {
  const needle = query.trim().toLowerCase()
  if (!needle) return [snippet, '', '']
  const at = snippet.toLowerCase().indexOf(needle)
  if (at === -1) return [snippet, '', '']
  return [snippet.slice(0, at), snippet.slice(at, at + needle.length), snippet.slice(at + needle.length)]
}

/** Turn a short single-line selection into an initial in-thread search query. */
export function extractSearchSelection(selectionText: string | null | undefined, maxLength: number): string | null {
  if (!selectionText) return null
  const trimmed = selectionText.trim()
  if (!trimmed || trimmed.length > maxLength) return null
  if (trimmed.includes('\n') || trimmed.includes('\r')) return null
  return trimmed
}
