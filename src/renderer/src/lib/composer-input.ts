/** Once there are more hard lines than fit, wrapping cannot make the box shorter. */
export function countComposerBreaks(text: string, limit: number): number {
  let count = 0
  let offset = 0
  while (count < limit) {
    const newline = text.indexOf('\n', offset)
    if (newline < 0) break
    count++
    offset = newline + 1
  }
  return count
}

export interface MentionMatch {
  query: string
  start: number
  cursor: number
}

/** Only the word ending at the caret can open the file list. */
export function detectMention(text: string, cursor: number): MentionMatch | null {
  if (cursor <= 0) return null
  // A local word boundary rules out every earlier mention. An unbroken
  // path can be arbitrarily long, so keep the full lookup for that case.
  const tail = text.slice(Math.max(0, cursor - 64), cursor)
  if (!tail.includes('@') && (cursor <= 64 || /\s/.test(tail))) return null
  const at = text.lastIndexOf('@', cursor - 1)
  if (at < 0 || (at > 0 && !/\s/.test(text[at - 1]))) return null
  const query = text.slice(at + 1, cursor)
  return /\s/.test(query) ? null : { query, start: at, cursor }
}
