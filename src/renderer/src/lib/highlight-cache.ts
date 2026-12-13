export const HIGHLIGHT_CACHE_LIMIT = 128
export const MAX_CACHED_HIGHLIGHT_CODE_UNITS = 32 * 1024
// Token spans can dwarf the source. Bound the combined key and HTML lengths
// as well as the entry count, even when every snippet fits the source cap.
export const MAX_RESOLVED_HIGHLIGHT_UNITS = 8 * 1024 * 1024

export function highlightCacheKey(code: string, language: string, isDark: boolean): string | undefined {
  if (code.length > MAX_CACHED_HIGHLIGHT_CODE_UNITS) return undefined
  return `${isDark ? 'dark' : 'light'}\u0000${language}\u0000${code}`
}

/** Bounded LRU storing resolved HTML strings so remounted blocks paint synchronously. */
export class ResolvedHighlightCache {
  private readonly entries = new Map<string, string>()
  private units = 0

  get size(): number {
    return this.entries.size
  }

  get(key: string): string | undefined {
    const value = this.entries.get(key)
    if (value === undefined) return undefined
    this.entries.delete(key)
    this.entries.set(key, value)
    return value
  }

  set(key: string, codeUnits: number, value: string): void {
    if (codeUnits > MAX_CACHED_HIGHLIGHT_CODE_UNITS) return
    const weight = key.length + value.length
    if (weight > MAX_RESOLVED_HIGHLIGHT_UNITS) return
    this.remove(key)
    this.entries.set(key, value)
    this.units += weight
    while (this.entries.size > HIGHLIGHT_CACHE_LIMIT || this.units > MAX_RESOLVED_HIGHLIGHT_UNITS) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.remove(oldest)
    }
  }

  private remove(key: string): void {
    const value = this.entries.get(key)
    if (value === undefined) return
    this.units -= key.length + value.length
    this.entries.delete(key)
  }
}

export class HighlightCache {
  private readonly entries = new Map<string, Promise<string>>()

  constructor(
    private readonly maxCodeUnits = MAX_CACHED_HIGHLIGHT_CODE_UNITS,
    private readonly limit = HIGHLIGHT_CACHE_LIMIT
  ) {}

  get size(): number {
    return this.entries.size
  }

  get(key: string): Promise<string> | undefined {
    const value = this.entries.get(key)
    if (!value) return undefined
    this.entries.delete(key)
    this.entries.set(key, value)
    return value
  }

  set(key: string, codeUnits: number, value: Promise<string>): void {
    if (codeUnits > this.maxCodeUnits) return
    this.entries.delete(key)
    this.entries.set(key, value)
    while (this.entries.size > this.limit) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
  }

  deleteIfValue(key: string, value: Promise<string>): void {
    if (this.entries.get(key) === value) this.entries.delete(key)
  }
}
