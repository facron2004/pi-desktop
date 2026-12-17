// Pi normalizes a missing cache count to zero. Magpie's Doubao Work adapter
// cannot distinguish a miss from an unreported count in those transcripts.
export function unknownCacheInput(
  model: string | undefined,
  usage: { input: number; cacheRead: number; cacheWrite: number; cacheUnknown?: boolean }
): number {
  if (usage.cacheRead || usage.cacheWrite) return 0
  const unknown = usage.cacheUnknown ?? /^(?:magpie\/)?doubao-work\//i.test(model ?? '')
  return unknown ? usage.input : 0
}
