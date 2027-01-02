import { app } from 'electron'
import type { AgentMessage, AppSettings, MemoryScope, SessionMeta } from '@shared/types'
import { runPiCli } from '../pi/cli'
import { goalExperienceText, verifiedGoalExperiences } from './goal-experience'
import {
  getSessionMetaFromHandle,
  openSessionFile,
  readSessionConversation,
  type SessionConversationRead
} from '../sessions'
import {
  buildMemoryPrompt,
  buildTranscript,
  hasExplicitGlobalScopeEvidence,
  parseMemoryResponse,
  shouldLearnFromSession
} from './prompt'
import { memoryPathKey, type MemoryCandidate, type MemorySessionRevision, type MemoryStore } from './store'

export interface ExtractionRunArgs {
  prompt: string
  cwd: string
  model?: string
  customPiPath?: string
  timeoutMs: number
  signal?: AbortSignal
}

export type ExtractionRunner = (
  args: ExtractionRunArgs
) => Promise<{ code: number | null; stdout: string; stderr: string }>

export interface ExtractionDeps {
  readMessages?: (file: string) => Promise<AgentMessage[]>
  readConversation?: (file: string) => Promise<SessionConversationRead>
  getMeta?: (file: string) => Promise<SessionMeta | null>
  run?: ExtractionRunner
  /** Isolated directory for the throwaway Pi process. */
  userDataDir?: string
  timeoutMs?: number
}

export interface ExtractionOutcome {
  added: number
  skipped?: string
  error?: string
  candidates?: MemoryCandidate[]
  /** True when the commit also recorded the revision mark, in its own lock. */
  marked?: boolean
}

const DEFAULT_TIMEOUT_MS = 180_000

/**
 * A throwaway Pi process, not the conversation's process: extracting memory
 * must not append messages to the session or compete with the live run.
 * Extensions, skills, MCP and context files are off so the prompt is the only
 * input and a project's local configuration cannot influence the extractor.
 */
async function defaultRunner(args: ExtractionRunArgs): Promise<{
  code: number | null
  stdout: string
  stderr: string
}> {
  const cliArgs = [
    '--print',
    '--no-session',
    '--no-tools',
    '--no-extensions',
    '--no-skills',
    '--no-mcp',
    '--no-context-files',
    '--no-approve'
  ]
  if (args.model) cliArgs.push('--model', args.model)
  return runPiCli(cliArgs, {
    cwd: args.cwd,
    customPiPath: args.customPiPath,
    input: args.prompt,
    timeoutMs: args.timeoutMs,
    signal: args.signal
  })
}

export async function extractFromSession(
  store: MemoryStore,
  sessionFile: string,
  options: {
    cwd?: string
    settings?: AppSettings
    deps?: ExtractionDeps
    shouldCommit?: () => boolean
    storeGeneration?: number
    signal?: AbortSignal
    /** The revision this extraction read; the commit records it in its lock. */
    revision?: MemorySessionRevision
  } = {}
): Promise<ExtractionOutcome> {
  const deps = options.deps ?? {}
  const settings = options.settings
  const storeGeneration = options.storeGeneration ?? store.generation()
  const opened = !deps.getMeta || (!deps.readMessages && !deps.readConversation)
    ? await openSessionFile(sessionFile)
    : null
  if ((!deps.getMeta || (!deps.readMessages && !deps.readConversation)) && !opened) {
    return { added: 0, skipped: "Conversation file is not in Pi's session store" }
  }

  let meta: SessionMeta | null | undefined
  let cwd: string | undefined
  let messages: AgentMessage[] = []
  let externalContext = false
  let contextChecked = true
  let methods: ReturnType<typeof verifiedGoalExperiences> | undefined
  try {
    if (deps.getMeta) {
      try {
        meta = await deps.getMeta(sessionFile)
      } catch {
        meta = null
      }
    } else if (opened) {
      const stats = await opened.handle.stat()
      meta = await getSessionMetaFromHandle(opened.target, opened.handle, stats)
    }
    cwd = options.cwd ?? meta?.cwd
    if (!cwd) return { added: 0, skipped: 'Could not determine the conversation folder' }

    if (deps.readConversation) {
      const conversation = await deps.readConversation(sessionFile)
      messages = conversation.messages
      externalContext = conversation.externalContext
      contextChecked = conversation.contextChecked !== false
    } else if (deps.readMessages) {
      messages = await deps.readMessages(sessionFile)
    } else if (opened) {
      const conversation = await readSessionConversation(opened.target, opened.handle, {
        stripImageData: true,
        onGoalHistory: branch => { methods = verifiedGoalExperiences(branch) }
      })
      messages = conversation.messages
      externalContext = conversation.externalContext
      contextChecked = conversation.contextChecked
    }
  } finally {
    if (opened) await opened.handle.close().catch(() => {})
  }

  const transcript = buildTranscript(messages)
  const enough = shouldLearnFromSession(transcript)
  if (!enough.ok && !methods?.length) {
    // Even a very short conversation can retract its own earlier verdict.
    const source = memoryPathKey(sessionFile)
    if (!methods || !store.readEntries().some(entry => entry.goalMethod && memoryPathKey(entry.source) === source)) {
      return { added: 0, skipped: enough.reason }
    }
  }
  if (
    options.settings?.memorySkipExternalContext !== false &&
    (transcript.externalContext || externalContext)
  ) {
    return { added: 0, skipped: 'External-context conversation' }
  }
  if (options.settings?.memorySkipExternalContext !== false && !contextChecked) {
    return { added: 0, skipped: 'External-context status is unknown for this conversation' }
  }
  if (options.signal?.aborted || (options.shouldCommit && !options.shouldCommit())) {
    return { added: 0, skipped: 'Memory generation was cancelled' }
  }

  const projectName = cwd.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || cwd
  // A short goal may contain a verified method even when its prose does
  // not warrant a model call. Commit both kinds through the same generation,
  // cancellation and session revision checks.
  const candidates: MemoryCandidate[] = (methods ?? []).map(goalMethod => ({
    scope: 'project', kind: 'knowledge', text: goalExperienceText(goalMethod), goalMethod,
    projectPath: cwd, projectName, source: sessionFile
  }))
  let raw = ''
  let error: string | undefined
  if (enough.ok) {
    const runner = deps.run ?? defaultRunner
    const result = await runner({
      prompt: buildMemoryPrompt({ cwd, projectName, transcript: transcript.text }),
      cwd: deps.userDataDir ?? app.getPath('userData'),
      model: settings?.memoryModel?.trim() || settings?.model || meta?.model,
      customPiPath: settings?.piPath,
      timeoutMs: deps.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      signal: options.signal
    }).catch((cause: unknown) => {
      if (!methods?.length) throw cause
      return { code: 1, stdout: '', stderr: cause instanceof Error ? cause.message : String(cause) }
    })
    if (options.signal?.aborted) return { added: 0, skipped: 'Memory generation was cancelled' }
    if (result.code === 0) raw = result.stdout.trim()
    if (!raw) {
      error = result.stderr.trim() || 'Memory extraction failed'
      if (!methods?.length) return { added: 0, error }
      // These methods were verified in the conversation. Preserve them
      // independently and leave the failed prose extraction retryable.
    }
  }
  for (const { scopeEvidence, text, kind, scope: requested } of raw ? parseMemoryResponse(raw) : []) {
    const scope: MemoryScope = requested === 'global' &&
      hasExplicitGlobalScopeEvidence(scopeEvidence, transcript.userMessages)
      ? 'global'
      : 'project'
    candidates.push({
      text, kind, scope,
      projectPath: scope === 'project' ? cwd : undefined,
      projectName: scope === 'project' ? projectName : undefined,
      source: sessionFile
    })
  }
  const committed = await store.commitExtraction(
    sessionFile,
    { cwd, candidates, raw, refreshGoalMethods: methods !== undefined },
    storeGeneration,
    options.shouldCommit,
    !error && options.revision ? { stats: options.revision } : undefined
  )
  if (!committed) return { added: 0, skipped: 'Memory generation was cancelled' }
  if (error) return { added: committed.added, candidates, error }
  const marked = committed.marked ? { marked: true } : {}
  if (!candidates.length) return { added: 0, skipped: 'No durable memories found', candidates, ...marked }
  return { added: committed.added, candidates, ...marked }
}
