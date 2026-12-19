import { createContext, useCallback, useContext, useMemo, type ReactNode } from 'react'
import { isSideSessionKey } from '@shared/side-chat'
import type { AppLanguage } from '@shared/types'
import { useAppStore } from '../../store/useAppStore'

export type ThreadSurface = 'main' | 'side' | 'subagent'

export interface ThreadEnvValue {
  threadKey: string
  workspacePath?: string
  surface: ThreadSurface
  autoFoldProcess: boolean
  toolCallSummary: boolean
  diffSplit: boolean
  language: AppLanguage
  insertIntoComposer: (text: string, mode?: 'append' | 'replace') => void
  onInspectContext?: (id: string) => void
}

const ThreadEnvContext = createContext<ThreadEnvValue | null>(null)

export function ThreadEnvStoreProvider({
  threadKey: providedThreadKey,
  workspacePath: providedWorkspacePath,
  surface: providedSurface,
  onInspectContext,
  children
}: {
  threadKey?: string
  workspacePath?: string
  surface?: ThreadSurface
  onInspectContext?: (id: string) => void
  children: ReactNode
}) {
  const storeThreadKey = useAppStore((state) => state.activeSessionFile ?? state.draftId ?? 'draft')
  const storeWorkspacePath = useAppStore((state) => state.workspace?.path)
  const autoFoldProcess = useAppStore((state) => state.settings.autoFoldProcess !== false)
  const toolCallSummary = useAppStore((state) => state.settings.toolCallSummary !== false)
  const diffSplit = useAppStore((state) => state.settings.diffSplit === true)
  const language = useAppStore((state) => state.settings.language ?? 'en')
  const storeInsertIntoComposer = useAppStore((state) => state.insertIntoComposer)

  const threadKey = providedThreadKey ?? storeThreadKey
  const workspacePath = providedWorkspacePath ?? storeWorkspacePath
  const surface: ThreadSurface =
    providedSurface ??
    (providedThreadKey?.startsWith('subagent:')
      ? 'subagent'
      : isSideSessionKey(providedThreadKey)
        ? 'side'
        : 'main')

  const insertIntoComposer = useCallback(
    (text: string, mode?: 'append' | 'replace') => {
      storeInsertIntoComposer(text, mode, providedThreadKey)
    },
    [storeInsertIntoComposer, providedThreadKey]
  )

  const value = useMemo<ThreadEnvValue>(
    () => ({
      threadKey,
      workspacePath,
      surface,
      autoFoldProcess,
      toolCallSummary,
      diffSplit,
      language,
      insertIntoComposer,
      onInspectContext
    }),
    [
      threadKey,
      workspacePath,
      surface,
      autoFoldProcess,
      toolCallSummary,
      diffSplit,
      language,
      insertIntoComposer,
      onInspectContext
    ]
  )

  return <ThreadEnvContext.Provider value={value}>{children}</ThreadEnvContext.Provider>
}

export function useThreadEnv(): ThreadEnvValue {
  const ctx = useContext(ThreadEnvContext)
  if (ctx) return ctx
  const state = useAppStore.getState()
  return {
    threadKey: state.activeSessionFile ?? state.draftId ?? 'draft',
    workspacePath: state.workspace?.path,
    surface: 'main',
    autoFoldProcess: state.settings.autoFoldProcess !== false,
    toolCallSummary: state.settings.toolCallSummary !== false,
    diffSplit: state.settings.diffSplit === true,
    language: state.settings.language ?? 'en',
    insertIntoComposer: state.insertIntoComposer
  }
}
