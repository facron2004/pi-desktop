import { useMemo, useRef } from 'react'
import {
  appendStreamingMarkdown,
  splitSettledMarkdown,
  splitStreamingMarkdown,
  type StreamingMarkdownSplit
} from './streaming-markdown'

/** Continue from this message's checkpoint only while its visible text grows. */
export function useStreamingMarkdown(visible: string, revealing: boolean): StreamingMarkdownSplit {
  const previous = useRef<{ text: string; revealing: boolean; split: StreamingMarkdownSplit } | null>(null)
  return useMemo(() => {
    const cached = previous.current
    const next = cached && visible === cached.text && cached.revealing === revealing
      ? cached.split
      : cached && cached.revealing && revealing && visible.startsWith(cached.text)
        ? appendStreamingMarkdown(cached.split, visible.slice(cached.text.length))
        : revealing
          ? splitStreamingMarkdown(visible)
          : splitSettledMarkdown(visible)
    previous.current = { text: visible, revealing, split: next }
    return next
  }, [visible, revealing])
}
