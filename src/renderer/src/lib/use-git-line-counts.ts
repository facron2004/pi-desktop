/**
 * Ask for the ± line counts a background status read skipped, once.
 *
 * A status read that skips the counts starts one git process fewer, and only the
 * surfaces that show them ask (`refreshGit`'s `counts: false` / `countsPending`).
 * The request waits a tick on purpose: a panel that has just opened asks for a
 * fresh status in the same commit, and that read can carry the counts itself —
 * asking here as well bought a second process for the same working tree (the turn
 * audit read both, 452 ms and 445 ms, for one short turn).
 */
import { useEffect } from 'react'
import { useAppStore } from '../store/useAppStore'

export function useGitLineCounts(): void {
  const pending = useAppStore((state) => state.git?.countsPending === true)
  const ensure = useAppStore((state) => state.ensureGitLineCounts)
  useEffect(() => {
    if (!pending) return
    const timer = window.setTimeout(() => void ensure(), 0)
    return () => window.clearTimeout(timer)
  }, [pending, ensure])
}
