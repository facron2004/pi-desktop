/** Span of one text node inside a flattened Shiki code block. */
export interface SegmentSpan {
  start: number
  end: number
}

/** Match slices targeting a single text node segment. */
export interface SegmentHighlightSlices {
  segmentIndex: number
  /** Local [start, end] slices inside this segment, in descending offset order. */
  slices: [number, number][]
}

/**
 * Map sorted non-overlapping match ranges onto sorted text segments in
 * O(R log S + K) time instead of O(S × R), returning touched segments in
 * descending index order with descending local slices so DOM `splitText`
 * never shifts earlier offsets while preserving exact document mark order.
 */
export function collectSegmentHighlightSlices(
  segments: readonly SegmentSpan[],
  ranges: readonly (readonly [number, number])[]
): SegmentHighlightSlices[] {
  if (segments.length === 0 || ranges.length === 0) return []
  const result: SegmentHighlightSlices[] = []
  let hi = segments.length - 1
  for (let r = ranges.length - 1; r >= 0; r -= 1) {
    const [mStart, mEnd] = ranges[r]
    if (mEnd <= mStart || hi < 0) continue
    if (segments[0].start >= mEnd) break
    let lo = 0
    let right = hi
    while (lo < right) {
      const mid = (lo + right + 1) >> 1
      if (segments[mid].start < mEnd) lo = mid
      else right = mid - 1
    }
    let s = lo
    while (s >= 0 && segments[s].end > mStart) {
      const seg = segments[s]
      const localStart = Math.max(0, mStart - seg.start)
      const localEnd = Math.min(seg.end - seg.start, mEnd - seg.start)
      if (localEnd > localStart) {
        const last = result[result.length - 1]
        if (last && last.segmentIndex === s) {
          last.slices.push([localStart, localEnd])
        } else {
          result.push({ segmentIndex: s, slices: [[localStart, localEnd]] })
        }
      }
      s -= 1
    }
    hi = Math.min(hi, Math.max(0, s + 1))
  }
  return result
}
