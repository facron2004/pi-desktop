import type { ContextEntry } from '@shared/types'
import { categoryLabels, matchesContextFilter, type ContextFilter } from './context-stats'

interface ContextRowMatch {
  entry: ContextEntry
  index: number
  label: string
  hit: number
}

/** One inspector snapshot, language and filter. Only a search pays for
 * lowercase text, and closing or refreshing the panel releases the index. */
export function createContextSearch(
  entries: readonly ContextEntry[],
  filter: ContextFilter | undefined,
  translate: (label: string) => string
) {
  const rows: ContextRowMatch[] = []
  for (const [index, entry] of entries.entries()) {
    if (filter && !matchesContextFilter(entry, filter)) continue
    const label = entry.name ?? (entry.group === 'messages' ? '' : translate(categoryLabels[entry.category]))
    rows.push({ entry, index, label, hit: -1 })
  }
  const text: string[] = []
  const labels: string[] = []
  let previous = ''
  let matches: ContextRowMatch[] = []
  return (term: string): readonly ContextRowMatch[] => {
    if (!term) return filter ? rows : rows.filter(row => row.entry.group === 'messages')
    if (term === previous) return matches
    // Extending a query can only narrow the result. Recheck its first
    // occurrence because a longer word may start later in the same message.
    const candidates = previous && term.startsWith(previous) ? matches : rows
    const next: ContextRowMatch[] = []
    for (const row of candidates) {
      const { index } = row
      const hit = (text[index] ??= row.entry.text.toLowerCase()).indexOf(term)
      if (hit < 0 && !(labels[index] ??= row.label.toLowerCase()).includes(term)) continue
      next.push(hit === row.hit ? row : { ...row, hit })
    }
    previous = term
    matches = next
    return next
  }
}
