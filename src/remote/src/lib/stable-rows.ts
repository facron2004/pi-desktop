/**
 * Keep the React element a transcript row already had.
 *
 * A streaming answer arrives as one changed item among a hundred unchanged
 * ones, and the view re-renders on every frame. Mapping the rows again built a
 * hundred new element objects per frame for text that had not moved; React then
 * had to compare each of them to discover that nothing changed. A row's element
 * is a pure function of the item object (which the reducer already keeps stable
 * for untouched items) and, for an assistant row, of the set of tool ids it may
 * draw. Handing back the same element object is what makes a frame cost one
 * row instead of a transcript.
 *
 * The cache is keyed by the item's id, and entries for rows no longer mounted
 * are dropped, so a long conversation's history cannot grow it without bound.
 */
import { useRef } from 'react'

export interface RowCacheEntry<T> {
  item: unknown
  deps: unknown
  node: T
}

export function stableRowNodes<Item extends { id: string }, Deps, Node>(
  cache: Map<string, RowCacheEntry<Node>>,
  items: readonly Item[],
  depsOf: (item: Item) => Deps,
  make: (item: Item, key: string) => Node
): Node[] {
  const nodes: Node[] = []
  const live = new Set<string>()
  for (const item of items) {
    live.add(item.id)
    const deps = depsOf(item)
    const cached = cache.get(item.id)
    if (cached && cached.item === item && cached.deps === deps) {
      nodes.push(cached.node)
      continue
    }
    const node = make(item, item.id)
    cache.set(item.id, { item, deps, node })
    nodes.push(node)
  }
  for (const key of cache.keys()) {
    if (!live.has(key)) cache.delete(key)
  }
  return nodes
}

/** The hook a transcript uses; the cache lives as long as the view does. */
export function useStableRows<Item extends { id: string }, Deps, Node>(
  items: readonly Item[],
  depsOf: (item: Item) => Deps,
  make: (item: Item, key: string) => Node
): Node[] {
  const cache = useRef<Map<string, RowCacheEntry<Node>>>(new Map())
  return stableRowNodes(cache.current, items, depsOf, make)
}
