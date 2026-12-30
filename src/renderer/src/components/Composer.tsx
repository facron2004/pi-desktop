import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowUp,
  Check,
  ChevronDown,
  CornerDownLeft,
  Image as ImageIcon,
  ListChecks,
  Loader2,
  Network,
  Plus,
  RotateCcw,
  Sparkles,
  Square,
  Trash2,
  Wrench,
  X
} from 'lucide-react'
import { useShallow } from 'zustand/react/shallow'
import {
  draftKeyOf,
  editableComposerDraft,
  useAppStore,
  type ComposerDraft,
  type ComposerDraftCommand,
  type ComposerDraftFile,
  type ComposerDraftImage,
  type ComposerDraftUse,
  type ComposerImageOptions,
  type QueueKind
} from '../store/useAppStore'
import { readSessionViewSlice, useConversationScope } from '../lib/conversation-scope'
import { releaseAskDockHost, setAskDockHost, type AskDockSurface } from '../lib/ask-dock'
import {
  DEFAULT_IMAGE_QUALITY,
  DEFAULT_IMAGE_SIZE,
  GOAL_STATUS_KEY,
  IMAGE_MODELS,
  IMAGE_QUALITIES,
  MAX_COMPOSER_IMAGE_BYTES,
  MAX_IMAGE_DATA_BYTES,
  MAX_SEARCH_QUERY_LENGTH
} from '@shared/types'
import type { AgentMode, AppLanguage, FileEntry, PiCommand } from '@shared/types'
import { readGoalStatus } from '@shared/task-mode-state'
import { goalBarVisible } from '@shared/goal-display'
import { appCommandName, stagedCommandPrompt } from '../lib/app-commands'
import { commandDisplayName } from '../lib/command-label'
import { parseSwarmSnapshots, summarizeSwarm, SWARM_STATUS_KEY } from '../lib/swarm'
import { commandIcon } from '../lib/command-source'
import { revealRow } from '../lib/reveal-scroll'
import { composerDraftAfterSend } from '../lib/composer-drafts'
import { countComposerBreaks, detectMention, type MentionMatch } from '../lib/composer-input'
import { composerUseText } from '../lib/composer-use'
import {
  composerFileToken,
  extractFilePathMentions,
  isAbsoluteFilePath,
  makeComposerFile,
  mergeComposerFiles
} from '../lib/composer-files'
import {
  IMAGE_RATIO_OPTIONS,
  imageModelName,
  imageQualityLabel,
  imageRatioLabel
} from '../lib/image-options'
import { filterCommands } from '../lib/commands'
import { listPageSize, listSelectionAfter } from '../lib/list-keys'
import {
  acceptPromptPrediction,
  visiblePromptPrediction
} from '../lib/prompt-prediction'
import { relativePath } from '../lib/path'
import { useT } from '../lib/i18n'
import { CommandPalette } from './CommandPalette'
import { ConfirmDialog } from './ConfirmDialog'
import { FileIcon } from './FileIcon'
import { FileMention } from './FileMention'
import { ModelPicker } from './TopBar'
import { ImageButton } from './Lightbox'
import { ProjectSelector } from './ProjectSelector'
import { BranchMenu } from './BranchMenu'
import { PullRequestChip, PullRequestWatcher } from './PullRequestChip'
import { PermissionPicker } from './PermissionPicker'
import { AddMenu } from './AddMenu'
import { Popover } from './Popover'
import { GoalTargetIcon } from './GoalTargetIcon'
import { GoalBar } from './GoalBar'
import { UsageBar } from './UsageBar'

interface SlashMatch {
  query: string
  start: number
  cursor: number
}

const EMPTY_IMAGES: ComposerDraftImage[] = []
const EMPTY_FILES: ComposerDraftFile[] = []
const EMPTY_HISTORY: string[] = []
const REFERENCE_IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|bmp|svg|ico|avif)$/i
const PI_FILE_DRAG_MIME = 'application/x-pi-file'

export function isReferenceImagePath(filePath: string): boolean {
  return REFERENCE_IMAGE_EXT.test(filePath.trim())
}

/** True when a drag carries OS files or a file dragged from the workspace tree. */
export function hasDroppedFiles(
  dataTransfer: { types?: ArrayLike<string> | null } | null | undefined
): boolean {
  const types = Array.from(dataTransfer?.types ?? [])
  return types.includes('Files') || types.includes(PI_FILE_DRAG_MIME)
}

/** Extract a valid dragged workspace file path from the FileTree drag payload. */
export function droppedPiFilePath(
  dataTransfer: { getData: (format: string) => string } | null | undefined
): string | null {
  const raw = dataTransfer?.getData(PI_FILE_DRAG_MIME)?.trim()
  if (!raw || !isAbsoluteFilePath(raw)) return null
  return raw
}

/** True when a composer has anything ready to submit (including scoped Side Chat quotes). */
export function composerHasDraftContent(input: {
  command?: ComposerDraftCommand | null
  use?: ComposerDraftUse | null
  text: string
  imagesCount: number
  filesCount: number
  sideQuotesCount?: number
}): boolean {
  return Boolean(
    input.command ||
      input.use ||
      input.text.trim() ||
      input.imagesCount > 0 ||
      input.filesCount > 0 ||
      (input.sideQuotesCount ?? 0) > 0
  )
}

/** What each task mode asks the user to type, so the box says what the mode does. */
const MODE_COMPOSER_PROMPTS: Partial<Record<AgentMode, string>> = {
  goal: 'Describe the goal to work toward…',
  plan: 'Describe the task to plan…',
  swarm: 'Describe the mission for the team…',
  plugin: 'Describe the extension to build…'
}

/** The chip above the composer names the active mode and how to leave it. */
const MODE_CHIPS: Record<Exclude<AgentMode, 'default'>, { label: string; leave: string }> = {
  goal: { label: 'Goal', leave: 'Leave Goal Mode' },
  plan: { label: 'Plan', leave: 'Leave Plan Mode' },
  swarm: { label: 'Swarm', leave: 'Leave Swarm Mode' },
  plugin: { label: 'Plugin', leave: 'Leave Plugin Mode' }
}

interface EnterImageModeDetail {
  prompt?: string
  options?: Partial<ComposerImageOptions>
  referenceImage?: {
    data: string
    mimeType: string
    name?: string
  }
  off?: boolean
  target?: 'main' | 'side'
}

function makeDraftImage(
  data: string,
  mimeType: string,
  bytes: number,
  name = 'image'
): ComposerDraftImage {
  const id =
    globalThis.crypto?.randomUUID?.() ??
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  return { id, type: 'image', name, bytes, data, mimeType }
}

function sumImageBytes(images: readonly ComposerDraftImage[]): number {
  let total = 0
  for (const image of images) total += image.bytes
  return total
}

function imageByteLength(data: string): number {
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor(data.length * 3 / 4) - padding)
}

/** Detect a `/command` token that ends at the caret. */
function detectSlash(text: string, cursor: number): SlashMatch | null {
  const before = text.slice(0, cursor)
  const match = before.match(/^\s*\/([\p{L}\p{N}_:.-]*)$/u)
  if (!match) return null
  const query = match[1]
  return { query, start: before.indexOf('/'), cursor }
}

function findCommand(commands: PiCommand[], token: string, language: AppLanguage): PiCommand | undefined {
  const normalized = token.toLocaleLowerCase()
  return commands.find((command) => {
    const localized = command.source === 'app' ? appCommandName(command.name, language) : command.name
    return command.name.toLocaleLowerCase() === normalized || localized.toLocaleLowerCase() === normalized
  })
}

export function recognizeCommandInput(
  text: string,
  commands: PiCommand[],
  language: AppLanguage
): { command: ComposerDraftCommand; argument: string } | undefined {
  const match = /^\s*\/([^\s/]+)\s+([\s\S]*)$/u.exec(text)
  if (!match) return undefined
  const command = findCommand(commands, match[1], language)
  if (!command) return undefined
  return { command: { name: command.name, source: command.source }, argument: match[2] ?? '' }
}

export interface PromptHistoryStepInput {
  key: 'ArrowUp' | 'ArrowDown'
  text: string
  selectionStart: number
  selectionEnd: number
  history: readonly string[]
  historyIndex: number
}

/**
 * Decide whether an Up/Down press should step through sent-prompt history.
 *
 * When a prompt is already recalled (`historyIndex >= 0`), Up steps older only
 * from the first line and Down steps newer only from the last line, so arrows
 * still move the caret across lines inside a multiline prompt. Editing text
 * resets `historyIndex` to `-1`, so a drafted edit is never overwritten.
 */
export function promptHistoryStep({
  key,
  text,
  selectionStart,
  selectionEnd,
  history,
  historyIndex
}: PromptHistoryStepInput): { index: number; text: string } | null {
  if (!history.length || selectionStart !== selectionEnd) return null
  if (key === 'ArrowUp') {
    const caretOnFirstLine = !text.slice(0, selectionStart).includes('\n')
    if (text && !(historyIndex >= 0 && caretOnFirstLine)) return null
    if (historyIndex >= history.length - 1) return null
    const next = historyIndex + 1
    return { index: next, text: history[next] }
  }
  const caretOnLastLine = !text.slice(selectionEnd).includes('\n')
  if (historyIndex < 0 || !caretOnLastLine) return null
  const next = historyIndex - 1
  return { index: next, text: next < 0 ? '' : history[next] }
}

/**
 * The height at which the box stops growing.
 *
 * The box grows with the prompt and then scrolls inside itself, so a long
 * prompt cannot push the conversation it belongs to off the screen. The limit
 * is the stylesheet's `max-height`, written as a line count so a font-scale
 * preset keeps the same number of visible lines; reading it back leaves one
 * number rather than a token and a constant that drift apart.
 */
function composerMaxHeight(node: HTMLTextAreaElement): number {
  const limit = Number.parseFloat(getComputedStyle(node).maxHeight)
  return Number.isFinite(limit) && limit > 0 ? limit : Number.POSITIVE_INFINITY
}

export const Composer = memo(function Composer() {
  // The composer follows the conversation scope it is rendered in. Without a
  // provider that scope is the main conversation, and its slice reads exactly
  // the fields this component used to read from the top-level store; the side
  // panel renders the same component under `surface="side"`, so one input box
  // serves both conversations instead of a second hand-written one.
  const scope = useConversationScope()
  const isMainSurface = scope.surface === 'main'
  const slice = useAppStore(
    useShallow((state) => {
      const view = readSessionViewSlice(state, scope)
      return {
        sessionKey: view.sessionKey,
        isStreaming: view.isStreaming,
        aborting: view.run.phase === 'aborting',
        queue: view.queue,
        status: view.status,
        cwdWait: view.cwdWait,
        commands: view.commands,
        clientKey: view.clientKey,
        // The transcript changes on every streamed batch; the box only asks
        // whether there is a conversation yet, so it must not repaint the
        // composer once per frame to answer that.
        hasDialogue: view.items.length > 0,
        // Both main and side conversations own an independent mode, swarm, and goal.
        swarmRosterText: view.uiStatuses.find((entry) => entry.key === SWARM_STATUS_KEY)?.text,
        goalStatusText: view.uiStatuses.find((entry) => entry.key === GOAL_STATUS_KEY)?.text,
        agentMode: view.agentMode
      }
    })
  )
  // The draft belongs to the scoped conversation, never to whichever one the app
  // happens to display. A side surface that has not resolved its session yet
  // keeps the local fallback draft instead of borrowing the main one.
  const viewDraftKey = useAppStore((state) => draftKeyOf(state))
  const draftKey = isMainSurface
    ? (scope.sessionKey ?? viewDraftKey)
    : (scope.sessionKey ?? slice.sessionKey)
  // `insertIntoComposer` and `set_editor_text` write a per-key record. A scoped
  // surface reads that key's record; the main surface keeps reading the
  // projected field, which the store fills for the conversation on screen.
  const insertKey = scope.sessionKey ?? (isMainSurface ? undefined : draftKey || undefined)
  // Store actions that default to "the conversation on screen" must not do that
  // from a scoped surface: an empty key makes them no-ops until this box has a
  // session of its own, instead of reaching into whichever chat is displayed.
  const draftKeyOrNothing = draftKey || (isMainSurface ? undefined : '')
  const submitComposerDraft = useAppStore((state) => state.submitComposerDraft)
  const restartSession = useAppStore((state) => state.restartSession)
  const stop = useAppStore((state) => state.stop)
  const stopSession = useAppStore((state) => state.stopSession)
  const isStreaming = slice.isStreaming
  const aborting = slice.aborting
  const queue = slice.queue
  const status = slice.status
  const cwdWait = slice.cwdWait
  const prewarmRuntime = useAppStore((state) => state.prewarmRuntime)
  const workspace = useAppStore((state) => state.workspace)
  const agentMode = slice.agentMode
  const swarmPulse = useMemo(
    () => summarizeSwarm(parseSwarmSnapshots(slice.swarmRosterText)),
    [slice.swarmRosterText]
  )
  const goalOnScreen = useMemo(
    () => goalBarVisible(readGoalStatus(slice.goalStatusText)?.status),
    [slice.goalStatusText]
  )
  const setAgentMode = useAppStore((state) => state.setAgentMode)
  const setScopedAgentMode = useCallback(
    (mode: AgentMode) => setAgentMode(mode, draftKeyOrNothing),
    [setAgentMode, draftKeyOrNothing]
  )
  const commands = slice.commands
  const refreshSkillCommands = useAppStore((state) => state.refreshSkillCommands)
  const language = useAppStore((state) => state.settings.language ?? 'en')
  const clientKey = slice.clientKey
  const submitting = useAppStore((state) => Boolean(state.submittingDrafts[clientKey]))
  const clearQueue = useAppStore((state) => state.clearQueue)
  // A message edit can be taken back until something is sent from here.
  const undoEdit = useAppStore((state) => state.rewindUndo === true)
  const undoRewind = useAppStore((state) => state.undoRewind)
  const draftEntry = useAppStore(
    useCallback((state) => (draftKey ? editableComposerDraft(state, draftKey) : undefined), [draftKey])
  )
  const hasSideQuotes = useAppStore(
    useCallback(
      (state) => !isMainSurface && Boolean(draftKey && (state.sideQuotes[draftKey]?.length ?? 0) > 0),
      [isMainSurface, draftKey]
    )
  )
  const updateDraft = useAppStore((state) => state.updateDraft)
  const clearComposerText = useAppStore((state) => state.clearComposerText)
  // A scoped surface reads only its own conversation's record; until it has a key
  // there is nothing to read, because the projected field belongs to the main
  // conversation and must not leak into the side box.
  const composerText = useAppStore(
    useCallback(
      (state) =>
        insertKey
          ? state.composerTexts[insertKey]
          : isMainSurface
            ? state.composerText
            : undefined,
      [insertKey, isMainSurface]
    )
  )
  const composerInsert = useAppStore(
    useCallback(
      (state) =>
        insertKey
          ? state.composerInserts[insertKey]
          : isMainSurface
            ? state.composerInsert
            : undefined,
      [insertKey, isMainSurface]
    )
  )
  const fontScale = useAppStore((state) => state.settings.fontScale ?? 1)
  const sendShortcut = useAppStore((state) => state.settings.sendShortcut ?? 'enter')
  const plainTextEditor = useAppStore((state) => state.settings.plainTextEditor === true)
  const pasteMentions = useAppStore((state) => state.settings.pasteMentions === true)
  const predictionEnabled = useAppStore((state) => state.settings.promptPrediction === true)
  const prediction = useAppStore((state) => state.promptPrediction)
  const clearPromptPrediction = useAppStore((state) => state.clearPromptPrediction)
  const hasDialogue = slice.hasDialogue
  const t = useT()

  // Used only on initial mount before bootstrap assigns a draftId or session file.
  const [fallbackDraft, setFallbackDraft] = useState<ComposerDraft>({
    text: '',
    images: EMPTY_IMAGES
  })
  const fallbackDraftRef = useRef(fallbackDraft)
  fallbackDraftRef.current = fallbackDraft

  // Clearing the queue is an RPC. Both controls stay disabled until it answers,
  // so a second click cannot race the first one's restore.
  const [queueAction, setQueueAction] = useState<null | 'recall' | 'discard'>(null)
  const [discardQueueOpen, setDiscardQueueOpen] = useState(false)
  // A restart is in flight: the button stays on screen (disabled) until the
  // process answers, so a keyboard user does not lose their place mid-press.
  const [restartingPi, setRestartingPi] = useState(false)

  const draft = draftKey ? draftEntry : fallbackDraft
  const text = draft?.text ?? ''
  const command = draft?.command
  const composerUse = draft?.use
  const images = draft?.images ?? EMPTY_IMAGES
  const files = draft?.files ?? EMPTY_FILES
  const history = draft?.history ?? EMPTY_HISTORY
  const image = draft?.image

  const draftKeyRef = useRef(draftKey)
  draftKeyRef.current = draftKey
  const clientKeyRef = useRef(clientKey)
  clientKeyRef.current = clientKey

  const [historyNav, setHistoryNav] = useState<{ key: string; index: number }>({
    key: '',
    index: -1
  })
  const historyIndex = historyNav.key === draftKey ? historyNav.index : -1
  const setHistoryIndex = useCallback((index: number) => {
    setHistoryNav({ key: draftKeyRef.current, index })
  }, [])

  const patchDraft = useCallback(
    (targetKey: string, updater: (prev: ComposerDraft) => ComposerDraft) => {
      if (targetKey) {
        updateDraft(targetKey, updater)
        return
      }
      setFallbackDraft((prev) => updater(prev))
    },
    [updateDraft]
  )

  const readTargetDraft = useCallback((targetKey: string): ComposerDraft => {
    if (targetKey) return editableComposerDraft(useAppStore.getState(), targetKey) ?? { text: '', images: EMPTY_IMAGES }
    return fallbackDraftRef.current
  }, [])

  /**
   * Stop the conversation this box belongs to.
   *
   * A scoped surface names its own session; only the default surface keeps using
   * the store's `stop()`, which aborts whatever the app displays. A side box
   * that has not resolved its session stops nothing — never the main chat.
   */
  const stopCurrent = useCallback(() => {
    if (isMainSurface) {
      if (scope.sessionKey) void stopSession(scope.sessionKey)
      else void stop()
      return
    }
    const target = scope.sessionKey ?? draftKey
    if (target) void stopSession(target)
  }, [scope.sessionKey, isMainSurface, draftKey, stopSession, stop])

  const focusComposer = useCallback(() => {
    requestAnimationFrame(() => {
      const node = textareaRef.current
      if (!node) return
      node.focus()
      const end = node.value.length
      node.setSelectionRange(end, end)
    })
  }, [])

  const defaultImageOptions = useCallback((): ComposerImageOptions => {
    const settings = useAppStore.getState().settings
    return {
      model: settings.imageModel ?? '',
      size: settings.imageSize ?? DEFAULT_IMAGE_SIZE,
      quality: settings.imageQuality ?? DEFAULT_IMAGE_QUALITY,
      count: 1
    }
  }, [])

  const exitImageMode = useCallback(() => {
    patchDraft(draftKeyRef.current, (prev) => ({ ...prev, image: undefined }))
  }, [patchDraft])

  /** Put the composer into image mode without leaving the conversation. */
  const enterImageMode = useCallback((input?: string | EnterImageModeDetail) => {
    const detail: EnterImageModeDetail =
      typeof input === 'string' ? { prompt: input } : (input ?? {})
    if (detail.off) {
      exitImageMode()
      focusComposer()
      return
    }
    const targetKey = draftKeyRef.current
    const currentImages = readTargetDraft(targetKey).images
    let referenceTooLarge = false
    if (detail.referenceImage?.data && detail.referenceImage?.mimeType) {
      const refData = detail.referenceImage.data
      if (!currentImages.some((item) => item.data === refData)) {
        const bytes = imageByteLength(refData)
        const committed = sumImageBytes(currentImages)
        if (bytes > 0 && (bytes > MAX_IMAGE_DATA_BYTES || committed + bytes > MAX_COMPOSER_IMAGE_BYTES)) {
          referenceTooLarge = true
        }
      }
    }
    patchDraft(targetKey, (prev) => {
      const baseOptions = prev.image ?? defaultImageOptions()
      const nextOptions: ComposerImageOptions = {
        ...baseOptions,
        ...(detail.options?.model !== undefined ? { model: detail.options.model } : {}),
        ...(detail.options?.size !== undefined ? { size: detail.options.size } : {}),
        ...(detail.options?.quality !== undefined ? { quality: detail.options.quality } : {}),
        ...(detail.options?.count !== undefined
          ? { count: Math.min(4, Math.max(1, Math.round(detail.options.count))) }
          : {})
      }
      let nextImages = prev.images
      if (detail.referenceImage?.data && detail.referenceImage?.mimeType) {
        const refData = detail.referenceImage.data
        const alreadyAttached = nextImages.some((item) => item.data === refData)
        if (!alreadyAttached) {
          const bytes = imageByteLength(refData)
          const committed = sumImageBytes(nextImages)
          if (bytes > 0 && bytes <= MAX_IMAGE_DATA_BYTES && committed + bytes <= MAX_COMPOSER_IMAGE_BYTES) {
            nextImages = [
              ...nextImages,
              makeDraftImage(
                refData,
                detail.referenceImage.mimeType,
                bytes,
                detail.referenceImage.name || 'reference.png'
              )
            ]
          }
        }
      }
      return {
        ...prev,
        command: undefined,
        use: undefined,
        image: nextOptions,
        images: nextImages,
        text: detail.prompt && detail.prompt.trim() ? detail.prompt : prev.text
      }
    })
    if (referenceTooLarge) {
      useAppStore.getState().showToast(t('Image is too large to attach'), 'warning')
    }
    setHistoryIndex(-1)
    focusComposer()
  }, [defaultImageOptions, exitImageMode, focusComposer, patchDraft, readTargetDraft, setHistoryIndex, t])

  const setText = useCallback(
    (next: string | ((current: string) => string), targetKey = draftKeyRef.current) => {
      patchDraft(targetKey, (prev) => ({
        ...prev,
        text: typeof next === 'function' ? next(prev.text) : next
      }))
    },
    [patchDraft]
  )

  const setImages = useCallback(
    (
      next: ComposerDraftImage[] | ((current: ComposerDraftImage[]) => ComposerDraftImage[]),
      targetKey = draftKeyRef.current
    ) => {
      patchDraft(targetKey, (prev) => ({
        ...prev,
        images: typeof next === 'function' ? next(prev.images) : next
      }))
    },
    [patchDraft]
  )

  const setFiles = useCallback(
    (
      next: ComposerDraftFile[] | ((current: ComposerDraftFile[]) => ComposerDraftFile[]),
      targetKey = draftKeyRef.current
    ) => {
      patchDraft(targetKey, (prev) => {
        const current = prev.files ?? EMPTY_FILES
        return {
          ...prev,
          files: typeof next === 'function' ? next(current) : next
        }
      })
    },
    [patchDraft]
  )

  const setImageOption = useCallback(
    (patch: Partial<ComposerImageOptions>) => {
      patchDraft(draftKeyRef.current, (prev) =>
        prev.image ? { ...prev, image: { ...prev.image, ...patch } } : prev
      )
      const settingsPatch: { imageModel?: string; imageSize?: string; imageQuality?: string } = {}
      if (patch.model !== undefined) settingsPatch.imageModel = patch.model
      if (patch.size !== undefined) settingsPatch.imageSize = patch.size
      if (patch.quality !== undefined) settingsPatch.imageQuality = patch.quality
      if (Object.keys(settingsPatch).length > 0) {
        void useAppStore.getState().updateSettings(settingsPatch)
      }
    },
    [patchDraft]
  )

  /**
   * Older drafts and hand-pasted absolute paths arrive as `@"C:/..."` lines in
   * the textarea. Lift those into attachment chips the first time the draft is
   * shown; a relative `@path` mention stays text because it is part of the
   * message, not a file attachment.
   */
  useEffect(() => {
    if (!text.includes('@')) return
    const extracted = extractFilePathMentions(text)
    if (!extracted.files.length) return
    patchDraft(draftKey, (current) => current.text === text ? {
      ...current,
      text: extracted.text,
      files: mergeComposerFiles(current.files ?? EMPTY_FILES, extracted.files)
    } : current)
  }, [draftKey, text, patchDraft])

  const pendingBytesByKeyRef = useRef<Map<string, number>>(new Map())
  const pendingAddsByKeyRef = useRef<Map<string, number>>(new Map())
  const [addingKeys, setAddingKeys] = useState<Record<string, number>>({})
  const addingFiles = (addingKeys[clientKey] ?? 0) > 0
  const referenceLabel = t(addingFiles ? 'Adding files…' : 'Reference')

  const bumpPendingAdds = useCallback((lockKey: string, delta: number) => {
    const next = Math.max(0, (pendingAddsByKeyRef.current.get(lockKey) ?? 0) + delta)
    if (next === 0) pendingAddsByKeyRef.current.delete(lockKey)
    else pendingAddsByKeyRef.current.set(lockKey, next)
    setAddingKeys((prev) => {
      if (next === 0) {
        if (!(lockKey in prev)) return prev
        const copy = { ...prev }
        delete copy[lockKey]
        return copy
      }
      return { ...prev, [lockKey]: next }
    })
  }, [])

  // A prompt typed while the run is live is about the turn already on screen,
  // so it steers that turn: Pi reads it at its next step and the answer the
  // reader is watching is the answer that changes. There is no delivery choice
  // and no "for the next turn" queue — Enter always joins the running turn,
  // which is what an interjection means.
  const kind: QueueKind = 'steer'

  const [slash, setSlash] = useState<SlashMatch | null>(null)
  const [loadingSkillCommands, setLoadingSkillCommands] = useState(false)
  const [mention, setMention] = useState<MentionMatch | null>(null)
  const [mentionFiles, setMentionFiles] = useState<FileEntry[]>([])
  const [mentionIndex, setMentionIndex] = useState(0)
  // The `@` search for this query is still in flight. The list says so instead
  // of claiming no file matches before a search has even run.
  const [mentionSearching, setMentionSearching] = useState(false)
  // The search for this query failed; the next keystroke retries it.
  const [mentionFailed, setMentionFailed] = useState(false)
  // The search stopped at its limit, so the list is not the whole answer.
  const [mentionTruncated, setMentionTruncated] = useState(false)
  const [paletteIndex, setPaletteIndex] = useState(0)
  const [commandSelected, setCommandSelected] = useState(false)
  const [imageSelected, setImageSelected] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const blurTimerRef = useRef<number | null>(null)
  const skillLoadSeqRef = useRef(0)
  const mountedRef = useRef(true)

  const commandLabel = command
    ? command.source === 'app'
      ? appCommandName(command.name, language)
      : commandDisplayName(command)
    : ''
  const commandName = commandLabel ? `/${commandLabel}` : ''
  // The staged command's own definition decides what the argument line says:
  // one that takes no argument gets no invitation to type one.
  const stagedCommand = command ? findCommand(commands, command.name, language) : undefined
  const commandHasNonAscii = /[^\x20-\x7e]/.test(commandLabel)
  const CommandIcon = command ? commandIcon(command) : undefined
  // A use chip is the marketplace's reference: the same capsule the slash
  // command wears, labelled with the plugin's or skill's own name.
  const useLabel = composerUse?.name ?? ''
  const useSource = composerUse?.kind === 'skill' ? 'skill' : 'extension'
  const useHasNonAscii = /[^\x20-\x7e]/.test(useLabel)
  const UseIcon = composerUse ? commandIcon({ source: useSource, name: useLabel }) : undefined

  const reserveImageBytes = useCallback(
    (bytes: number, targetKey = draftKeyRef.current, lockKey = clientKeyRef.current): boolean => {
      const committed = sumImageBytes(readTargetDraft(targetKey).images)
      const pending = pendingBytesByKeyRef.current.get(lockKey) ?? 0
      if (!Number.isSafeInteger(bytes) || bytes <= 0 || committed + pending + bytes > MAX_COMPOSER_IMAGE_BYTES) {
        return false
      }
      pendingBytesByKeyRef.current.set(lockKey, pending + bytes)
      return true
    },
    [readTargetDraft]
  )

  const releaseReservedBytes = useCallback((bytes: number, lockKey = clientKeyRef.current): void => {
    const pending = Math.max(0, (pendingBytesByKeyRef.current.get(lockKey) ?? 0) - bytes)
    if (pending === 0) pendingBytesByKeyRef.current.delete(lockKey)
    else pendingBytesByKeyRef.current.set(lockKey, pending)
  }, [])

  const textareaRef = useRef<HTMLTextAreaElement>(null)
  // The browser has already applied an input event. Keep its caret through
  // the matching commit without walking the textarea's lines a second time.
  const nativeEdit = useRef<{ value: string; cursor: number } | null>(null)
  const composerA11yId = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const commandListId = `${composerA11yId}-command-list`
  const mentionListId = `${composerA11yId}-mention-list`
  const mentionListRef = useRef<HTMLDivElement>(null)
  // Enter repeats while it is held, and a double-click can land before React
  // has cleared the draft. Track locks per conversation identity so a send in
  // one session never blocks sending in another.
  // Where the caret goes after a mention has been spliced in. The text is
  // updated through the queue, so the position is only known inside the update.
  const mentionCaret = useRef<number | null>(null)

  const canCompose = status.phase === 'ready' || status.phase === 'starting'
  const canRestartPi =
    !canCompose &&
    !isStreaming &&
    status.phase !== 'starting' &&
    (status.phase === 'error' || Boolean(workspace) || slice.hasDialogue || Boolean(status.error)) &&
    (isMainSurface || Boolean(draftKey))
  const hasContent = composerHasDraftContent({
    command,
    use: composerUse,
    text,
    imagesCount: images.length,
    filesCount: files.length,
    sideQuotesCount: hasSideQuotes ? 1 : 0
  })
  // A goal of its own already fills the bar above the box — mode, state and the
  // controls that pause, edit or clear it — so the chip that only repeats "Goal
  // Mode" is redundant there. It comes back the moment the goal is cleared, and
  // it stays for every other task mode.
  // Task modes belong to the scoped conversation (`view.agentMode`), so each
  // parallel chat shows its own mode chip and prompt. A Goal Bar already names
  // Goal Mode above the box, so its redundant chip hides while the bar shows.
  const modeChip = agentMode === 'default' ? null : MODE_CHIPS[agentMode]
  const showModeChip = modeChip && !(agentMode === 'goal' && goalOnScreen)
  const modePrompt = MODE_COMPOSER_PROMPTS[agentMode]
  const inputPrompt = command
    ? t(stagedCommandPrompt(stagedCommand))
    : image
      ? t('Describe the image you want…')
      : canCompose
        ? cwdWait
          ? t('Waiting for another conversation in this folder…')
          : modePrompt
            ? t(modePrompt)
            : workspace
              ? t('Describe a task, or use @ to reference project files…')
              : t('Describe a task…')
        : status.phase === 'error'
          ? t('Pi unavailable')
          : !workspace
            ? t('Open a project folder to start')
            : t('Pi stopped')
  const ghostDescId = useId()
  const [ghostDismissed, setGhostDismissed] = useState(false)
  // Ghost text belongs to an untouched box only: the reader typing, attaching
  // something, opening a list or leaving the conversation ends it. Tab is the
  // one key that takes it, and only while no list is up to claim that key.
  const rawGhostSuggestion = visiblePromptPrediction({
    enabled: predictionEnabled,
    prediction,
    key: draftKey,
    emptyDraft: !hasContent,
    canCompose,
    runActive: isStreaming,
    listOpen: Boolean(slash || mention)
  })
  const ghostSuggestion = cwdWait || ghostDismissed ? '' : rawGhostSuggestion

  useEffect(() => {
    setGhostDismissed(false)
  }, [draftKey, prediction?.key, prediction?.text])

  const acceptSuggestion = useCallback(() => {
    const suggestion = ghostSuggestion
    if (!suggestion) return
    const targetKey = draftKeyRef.current
    // The ghost is drawn only over an empty box, but text can land between the
    // paint and the press; the helper keeps the reader's words in that case.
    setText((current) => acceptPromptPrediction(current, suggestion), targetKey)
    clearPromptPrediction()
    requestAnimationFrame(() => {
      const node = textareaRef.current
      if (!node) return
      node.focus()
      const end = node.value.length
      node.setSelectionRange(end, end)
    })
  }, [ghostSuggestion, setText, clearPromptPrediction])

  useEffect(() => {
    setSlash(null)
    setMention(null)
    setPaletteIndex(0)
    setCommandSelected(false)
    setImageSelected(false)
    setDiscardQueueOpen(false)
  }, [draftKey])

  useEffect(() => {
    const focus = (event: Event) => {
      const detail = (event as CustomEvent<{ target?: string } | undefined>).detail
      // Every surface has one composer, and each answers only its own request:
      // the side panel dispatches `target: 'side'` and the main view owns every
      // other request. Without this split one box would move the other's caret.
      if (isMainSurface ? detail?.target === 'side' : detail?.target !== 'side') return
      const node = textareaRef.current
      if (!node) return
      node.focus()
      const end = node.value.length
      node.setSelectionRange(end, end)
    }
    window.addEventListener('pi:focus-composer', focus)
    return () => window.removeEventListener('pi:focus-composer', focus)
  }, [isMainSurface])

  // A blocking question docks on this box instead of covering the app. The
  // slot above the input is handed to `ExtensionDialog` through the dock store,
  // which is how a root-level dialog finds the composer it belongs to; the side
  // panel publishes its own slot, so each box answers the question asked in it.
  // A surface that is not on screen publishes nothing, and the question stays a
  // modal there.
  const askDock = useRef<HTMLDivElement | null>(null)
  const askSurface: AskDockSurface = isMainSurface ? 'main' : 'side'
  useEffect(() => {
    const node = askDock.current
    if (!node) return
    setAskDockHost(askSurface, node)
    return () => releaseAskDockHost(askSurface, node)
  }, [askSurface])

  // `/image` and the Add menu's Image action both land here: the generator's
  // controls belong to the scoped composer, so they load in place instead of a
  // panel. `target` keeps a `/image` command on Main out of Side Chat and back.
  useEffect(() => {
    const onEnter = (event: Event) => {
      const detail = (event as CustomEvent<EnterImageModeDetail>).detail
      if (isMainSurface ? detail?.target === 'side' : detail?.target !== 'side') return
      setImageSelected(false)
      enterImageMode(detail)
    }
    window.addEventListener('pi:enter-image-mode', onEnter)
    return () => window.removeEventListener('pi:enter-image-mode', onEnter)
  }, [enterImageMode, isMainSurface])

  // Development aid: prefill the composer so screenshots can show the
  // command palette. Set by the main process via PI_DESKTOP_PREFILL.
  useEffect(() => {
    if (!isMainSurface) return
    const prefill = (window as unknown as { __piDesktopDev?: { prefill?: string } })
      .__piDesktopDev?.prefill
    if (!prefill) return
    setText(prefill)
    requestAnimationFrame(() => {
      const node = textareaRef.current
      if (!node) return
      const cursor = prefill.length
      node.focus()
      node.setSelectionRange(cursor, cursor)
      setSlash(detectSlash(prefill, cursor))
      setMention(detectMention(prefill, cursor))
    })
  }, [setText, isMainSurface])

  // An extension can prefill the editor through `set_editor_text`.
  useEffect(() => {
    if (composerText === undefined) return
    const key = draftKeyRef.current
    if (!key) {
      setFallbackDraft((prev) => ({ ...prev, text: composerText }))
    } else if (useAppStore.getState().drafts[key]?.text !== composerText) {
      updateDraft(key, { text: composerText })
    }
    clearComposerText(insertKey)
    requestAnimationFrame(() => {
      const node = textareaRef.current
      if (!node) return
      const cursor = composerText.length
      node.focus()
      node.setSelectionRange(cursor, cursor)
      node.scrollTop = node.scrollHeight
      setSlash(detectSlash(composerText, cursor))
      setMention(detectMention(composerText, cursor))
    })
  }, [composerText, clearComposerText, updateDraft, insertKey])

  // A tool card can hand a command or a path back to the composer, and a
  // branch puts the original prompt back so it can be tweaked and sent again.
  const insertSeq = useRef(0)
  useEffect(() => {
    if (!composerInsert || composerInsert.seq === insertSeq.current) return
    insertSeq.current = composerInsert.seq
    if (!draftKeyRef.current) {
      const addition = composerInsert.text
      const replace = composerInsert.mode === 'replace'
      setFallbackDraft((prev) => ({
        ...prev,
        text: replace ? addition : prev.text.trim() ? `${prev.text.trimEnd()}\n${addition}` : addition
      }))
    }
    requestAnimationFrame(() => {
      const node = textareaRef.current
      if (!node) return
      const cursor = node.value.length
      node.focus()
      node.setSelectionRange(cursor, cursor)
      node.scrollTop = node.scrollHeight
    })
  }, [composerInsert])

  const matching = useMemo(
    () => (slash ? filterCommands(commands, slash.query, language) : []),
    [commands, slash, language]
  )
  const skillCommands = useMemo(
    () => commands.filter((command) => command.source === 'skill'),
    [commands]
  )
  const pluginCommands = useMemo(
    () => commands.filter((command) => command.source === 'extension'),
    [commands]
  )

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (blurTimerRef.current !== null) {
        window.clearTimeout(blurTimerRef.current)
        blurTimerRef.current = null
      }
    }
  }, [])

  useEffect(() => {
    if (!canCompose) setDragOver(false)
  }, [canCompose])

  const loadSkillCommands = useCallback(() => {
    if (skillCommands.length > 0) {
      setLoadingSkillCommands(false)
      return
    }
    const seq = ++skillLoadSeqRef.current
    setLoadingSkillCommands(true)
    // Skill commands land on the scoped conversation's own command list, so a
    // side chat refreshes its thread and the main view refreshes the one on
    // screen (its default when no key is passed).
    void refreshSkillCommands(draftKeyOrNothing).finally(() => {
      if (mountedRef.current && skillLoadSeqRef.current === seq) {
        setLoadingSkillCommands(false)
      }
    })
  }, [skillCommands.length, refreshSkillCommands, draftKeyOrNothing])

  const slashOpen = slash !== null
  useEffect(() => {
    if (skillCommands.length > 0) {
      setLoadingSkillCommands(false)
      return
    }
    if (!slashOpen) return
    loadSkillCommands()
  }, [slashOpen, skillCommands.length, workspace?.path, loadSkillCommands])

  const textareaSizeRef = useRef<{
    height: number
    minHeight: number
    len: number
    newlines: number
    layout: number
    lines: number
    fontScale: number
    /** The stylesheet's max height, cached until the box is measured again. */
    cap: number
  }>({ height: 0, minHeight: 0, len: 0, newlines: 0, layout: -1, lines: 0, fontScale, cap: 0 })
  const [textareaLayoutVersion, setTextareaLayoutVersion] = useState(0)

  useEffect(() => {
    const node = textareaRef.current
    if (!node || typeof ResizeObserver === 'undefined') return
    let width = node.clientWidth
    let frame = 0
    const observer = new ResizeObserver(() => {
      const nextWidth = node.clientWidth
      if (nextWidth === width) return
      width = nextWidth
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        setTextareaLayoutVersion((version) => version + 1)
      })
    })
    observer.observe(node)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
    }
  }, [])

  useLayoutEffect(() => {
    const node = textareaRef.current
    if (!node) return
    const edit = nativeEdit.current
    nativeEdit.current = null
    // The store owns the draft. Write only external replacements (switches,
    // history, command arguments, send/restore). A controlled textarea also
    // rewrites defaultValue with the entire draft on every keystroke.
    const fromInput = edit?.value === text
    if (!fromInput && node.value !== text) node.value = text
    const prev = textareaSizeRef.current
    const layout = textareaLayoutVersion
    const sameBox = prev.layout === layout && prev.fontScale === fontScale
    // The stylesheet owns the limit, so the line count and the font scale stay
    // in one place. It is read again only when the box is measured again —
    // typing never asks for computed style.
    const cap = sameBox && prev.cap > 0 ? prev.cap : composerMaxHeight(node)
    const lines = sameBox ? prev.lines :
      Number.parseInt(getComputedStyle(node).getPropertyValue('--composer-lines'), 10)
    // The selection end cannot be before its start.
    const caretAtEnd = document.activeElement === node &&
      (fromInput ? edit.cursor : node.selectionStart) === text.length
    const newlines = countComposerBreaks(text, lines > 0 ? lines : Infinity)
    const minHeight = sameBox ? prev.minHeight : 0
    const size = { minHeight, len: text.length, newlines, layout, lines, fontScale, cap }
    // For a long paste or a delete inside it, collapsing to auto and then
    // restoring the cap would lay out every line twice on every edit.
    if (lines > 0 && newlines >= lines && Number.isFinite(cap)) {
      if (!sameBox || prev.height !== cap || prev.newlines < lines) {
        node.style.height = cap + 'px'
        node.style.overflowY = 'auto'
      }
      if (caretAtEnd) node.scrollTop = node.scrollHeight
      textareaSizeRef.current = { ...size, height: cap }
      return
    }
    // A single-line edit that stays within the empty placeholder minimum height
    // cannot shrink below `minHeight`, so skip collapsing `'auto'` on deletes.
    if (
      sameBox &&
      minHeight > 0 &&
      prev.height <= minHeight &&
      newlines === 0 &&
      text.length <= prev.len
    ) {
      textareaSizeRef.current = { ...size, height: prev.height }
      return
    }
    // Single-character additions that keep line breaks can only grow: skip the
    // collapsing `height = 'auto'` write so normal typing stays a single layout pass.
    const canOnlyGrow =
      prev.height > 0 &&
      sameBox &&
      text.length === prev.len + 1 &&
      newlines >= prev.newlines
    if (canOnlyGrow) {
      if (prev.height >= cap) {
        if (caretAtEnd) node.scrollTop = node.scrollHeight
        textareaSizeRef.current = { ...size, height: prev.height }
        return
      }
      const contentHeight = node.scrollHeight
      const nextHeight = Math.min(contentHeight, cap)
      if (nextHeight > prev.height) {
        node.style.height = `${nextHeight}px`
        node.style.overflowY = contentHeight > cap ? 'auto' : 'hidden'
      }
      if (contentHeight > cap && caretAtEnd) {
        node.scrollTop = contentHeight
      }
      textareaSizeRef.current = { ...size, height: Math.max(prev.height, nextHeight) }
      return
    }
    const previousScrollTop = node.scrollTop
    node.style.height = 'auto'
    const contentHeight = node.scrollHeight
    const nextHeight = Math.min(contentHeight, cap)
    node.style.height = `${nextHeight}px`
    node.style.overflowY = contentHeight > cap ? 'auto' : 'hidden'
    if (contentHeight > cap) {
      node.scrollTop = caretAtEnd ? contentHeight : previousScrollTop
    }
    textareaSizeRef.current = {
      ...size,
      height: nextHeight,
      minHeight: text.length === 0 ? nextHeight : minHeight
    }
  }, [draftKey, draft, text, fontScale, inputPrompt, textareaLayoutVersion])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return
      if (document.querySelector('[aria-modal="true"]')) return
      // Escape stops the chat whose input box holds the caret. The main view
      // leaves a side chat's run alone, and the side box only stops its own.
      const inSidePanel = Boolean(
        document.activeElement?.closest('[data-conversation-surface="side"]')
      )
      if (isMainSurface === inSidePanel) return
      if (event.key !== 'Escape' || !isStreaming) return
      // The palette uses Escape to close itself and handles the key before
      // it reaches the window, so the run is left alone.
      if (event.defaultPrevented) return
      event.preventDefault()
      stopCurrent()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [isStreaming, stopCurrent, isMainSurface])

  // Keep the highlighted command in view when the list changes.
  useEffect(() => {
    setPaletteIndex((index) => Math.min(index, Math.max(0, matching.length - 1)))
  }, [matching.length])

  useEffect(() => {
    // The `@` list walks like the `/` list: only the list scrolls, and the row
    // keeps a little air from the edge (see `lib/reveal-scroll.ts`).
    revealRow(mentionListRef.current?.querySelector<HTMLElement>(`[data-active='true']`) ?? null)
  }, [mentionIndex, mentionFiles])

  // The files that match the `@` in the composer. The search waits a moment,
  // so a fast typist does not walk the project over and over.
  useEffect(() => {
    if (!mention || !workspace?.path || mention.query.length > MAX_SEARCH_QUERY_LENGTH) {
      setMentionFiles([])
      setMentionIndex(0)
      setMentionSearching(false)
      setMentionFailed(false)
      setMentionTruncated(false)
      return
    }
    setMentionFiles([])
    setMentionIndex(0)
    setMentionSearching(true)
    setMentionFailed(false)
    setMentionTruncated(false)
    let cancelled = false
    let requestStarted = false
    const onResult = (result: { entries: FileEntry[]; truncated: boolean }) => {
      if (cancelled) return
      setMentionFiles(result.entries)
      setMentionIndex(0)
      setMentionSearching(false)
      setMentionTruncated(result.truncated)
    }
    const onFailure = () => {
      if (cancelled) return
      setMentionFiles([])
      setMentionSearching(false)
      setMentionTruncated(false)
      setMentionFailed(true)
    }
    const timer = window.setTimeout(() => {
      requestStarted = true
      // The main process scopes a file search by name and cancels the previous
      // one in the same scope, so the two composers searching at once must not
      // share it — otherwise one box's `@` wipes the other's list.
      if (isMainSurface) {
        void window.pi.fs.search(mention.query, 12, 'composer-mention').then(onResult).catch(onFailure)
      } else {
        void window.pi.fs.search(mention.query, 12, 'side-composer-mention').then(onResult).catch(onFailure)
      }
    }, 110)
    return () => {
      cancelled = true
      setMentionSearching(false)
      window.clearTimeout(timer)
      if (isMainSurface) {
        if (requestStarted) void window.pi.fs.search('', 0, 'composer-mention').catch(() => undefined)
        return
      }
      if (requestStarted) void window.pi.fs.search('', 0, 'side-composer-mention').catch(() => undefined)
    }
    // The caret moving inside the same token produces a new match object; the
    // search must follow the query, not the object, or a click would wipe the
    // list and reset the highlighted row.
  }, [mention?.query, workspace?.path, isMainSurface])

  const closePalette = useCallback(() => setSlash(null), [])

  /**
   * Splice a finished mention (`@path` plus a trailing space) into the composer.
   *
   * `at` is the `@` query the caret sits in: it is replaced, so a half-typed
   * query never survives next to the new path. Without one the mention lands at
   * the caret, with a space in front when the text runs into it.
   */
  const applyMention = useCallback(
    (
      addition: string,
      at?: MentionMatch | null,
      targetKey = draftKeyRef.current,
      targetClientKey = clientKeyRef.current
    ): void => {
      const activeAtApply = targetClientKey === clientKeyRef.current
      setText((current) => {
        const node = activeAtApply ? textareaRef.current : null
        const cursor = node?.selectionStart ?? current.length
        const active = at ?? detectMention(current, cursor)
        const from = active ? active.start : cursor
        const to = active ? active.cursor : cursor
        const gap = active || from === 0 || /\s/.test(current[from - 1]) ? '' : ' '
        if (activeAtApply) mentionCaret.current = from + gap.length + addition.length
        return `${current.slice(0, from)}${gap}${addition}${current.slice(to)}`
      }, targetKey)
      if (!activeAtApply) return
      setMention(null)
      requestAnimationFrame(() => {
        const target = textareaRef.current
        const wanted = mentionCaret.current
        if (!target || wanted === null) return
        mentionCaret.current = null
        const position = Math.min(wanted, target.value.length)
        target.focus()
        target.setSelectionRange(position, position)
      })
    },
    [setText]
  )

  /** The path of a file as the composer writes it: relative, with slashes. */
  const mentionToken = useCallback(
    (root: string, file: string): string => `@${relativePath(root, file).replace(/\\/g, '/')}`,
    []
  )

  /** Put the path of a picked file into the composer. */
  const insertMention = useCallback(
    (file: FileEntry) => {
      if (!mention) return
      setHistoryIndex(-1)
      applyMention(`${mentionToken(workspace?.path ?? '', file.path)} `, mention)
    },
    [applyMention, mention, mentionToken, setHistoryIndex, workspace?.path]
  )

  const insertCommand = useCallback(
    (command: PiCommand) => {
      if (!slash) return
      setHistoryIndex(-1)
      const targetKey = draftKeyRef.current
      const currentText = readTargetDraft(targetKey).text
      const node = textareaRef.current
      const cursor = node?.selectionStart ?? slash.cursor
      const suffix = currentText.slice(cursor).replace(/^\s/, '')
      if (command.source === 'app' && command.name === 'image') {
        setCommandSelected(false)
        setImageSelected(false)
        setMention(null)
        setSlash(null)
        if (suffix.trim().toLowerCase() === 'off') {
          patchDraft(targetKey, (prev) => ({ ...prev, command: undefined, image: undefined, text: '' }))
          focusComposer()
          return
        }
        patchDraft(targetKey, (prev) => ({
          ...prev,
          command: undefined,
          image: prev.image ?? defaultImageOptions(),
          text: suffix
        }))
        requestAnimationFrame(() => {
          const target = textareaRef.current
          if (!target) return
          target.focus()
          target.setSelectionRange(0, 0)
        })
        return
      }
      patchDraft(targetKey, (prev) => ({
        ...prev,
        command: { name: command.name, source: command.source },
        // One chip leads the box: choosing a slash command takes the spot a
        // marketplace use reference would hold.
        use: undefined,
        text: suffix
      }))
      setCommandSelected(false)
      setImageSelected(false)
      setMention(null)
      requestAnimationFrame(() => {
        const target = textareaRef.current
        if (!target) return
        target.focus()
        target.setSelectionRange(0, 0)
      })
      setSlash(null)
    },
    [slash, readTargetDraft, patchDraft, defaultImageOptions, focusComposer, setHistoryIndex]
  )

  const submit = useCallback(() => {
    const targetKey = draftKeyRef.current
    // A scoped box cannot send before its own session exists: an empty key is
    // the main conversation's, so the prompt would land in the wrong chat.
    if (!isMainSurface && !targetKey) return
    if (submitting) return
    if ((pendingAddsByKeyRef.current.get(clientKeyRef.current) ?? 0) > 0) return
    const currentDraft = readTargetDraft(targetKey)
    const hasTargetSideQuotes =
      !isMainSurface &&
      Boolean(targetKey && (useAppStore.getState().sideQuotes[targetKey]?.length ?? 0) > 0)
    if (
      !composerHasDraftContent({
        command: currentDraft.command,
        use: currentDraft.use,
        text: currentDraft.text,
        imagesCount: currentDraft.images.length,
        filesCount: currentDraft.files?.length ?? 0,
        sideQuotesCount: hasTargetSideQuotes ? 1 : 0
      })
    ) {
      return
    }
    const rawTrimmed = currentDraft.text.trim()
    const rawImageMatch = !currentDraft.command ? /^\/(?:image|图片)(?:\s+([\s\S]*))?$/iu.exec(rawTrimmed) : null
    const rawImageArg = rawImageMatch ? (rawImageMatch[1] ?? '').trim() : ''
    const startsImage =
      (currentDraft.command?.source === 'app' && currentDraft.command.name === 'image') ||
      Boolean(rawImageMatch)
    const effectiveText = rawImageMatch ? rawImageArg : currentDraft.text
    if (
      (startsImage && effectiveText.trim().toLowerCase() === 'off') ||
      (currentDraft.image && /^\/?(?:image\s+|图片\s+)?off$/iu.test(rawTrimmed))
    ) {
      patchDraft(targetKey, (prev) => ({ ...prev, command: undefined, image: undefined, text: '' }))
      setCommandSelected(false)
      setImageSelected(false)
      closePalette()
      setMention(null)
      focusComposer()
      return
    }
    const imageOptions = startsImage
      ? (currentDraft.image ?? defaultImageOptions())
      : currentDraft.image
    // `/image` on its own only loads the controls; the prompt comes next.
    if (startsImage && !effectiveText.trim() && !currentDraft.images.length) {
      patchDraft(targetKey, (prev) => ({ ...prev, command: undefined, image: imageOptions, text: '' }))
      setCommandSelected(false)
      setImageSelected(false)
      closePalette()
      setMention(null)
      focusComposer()
      return
    }
    const loneSlash = /^\/([^\s/]+)$/.exec(rawTrimmed)
    if (!currentDraft.command && rawTrimmed === '/') {
      useAppStore.getState().showToast(t('Choose a slash command before sending'), 'warning')
      return
    }
    if (!rawImageMatch && loneSlash && !findCommand(commands, loneSlash[1], language)) {
      useAppStore.getState().showToast(t('No command matches this slash command'), 'warning')
      return
    }
    const fileReferences = (currentDraft.files ?? EMPTY_FILES).map(composerFileToken)
    const visibleText = effectiveText
    const body = [...fileReferences, visibleText].filter((part) => part.trim()).join('\n')
    // A use chip contributes the invocation the marketplace promised: the
    // entry's command (a space, because its arguments follow it) or a sentence
    // naming a plugin that publishes none (its own paragraph).
    const useText = currentDraft.use && !startsImage
      ? composerUseText(currentDraft.use, language)
      : ''
    const rawDraftText = currentDraft.command && !startsImage
      ? `/${currentDraft.command.name}${body ? ` ${body}` : ''}`
      : useText
        ? `${useText}${body ? `${currentDraft.use?.command ? ' ' : '\n'}${body}` : ''}`
        : body
    const isCommandOrBash =
      rawDraftText.trimStart().startsWith('/') || rawDraftText.trimStart().startsWith('!')
    // A command other than `/image` keeps its own meaning even while the image
    // controls are on screen, and a use reference is a chat prompt rather than
    // an image one.
    const sendImage =
      ((currentDraft.command || currentDraft.use) && !startsImage) || isCommandOrBash
        ? undefined
        : imageOptions
    const draftText =
      sendImage && !rawDraftText.trim() && currentDraft.images.length > 0
        ? t('Create a refined variation based on the reference image.')
        : rawDraftText
    // An image prompt needs its own agent start: the options travel with the
    // run, and a steer would be folded into a run that already started.
    void submitComposerDraft(targetKey, {
      draft: currentDraft,
      text: draftText,
      kind: sendImage ? 'followUp' : kind,
      imageOptions,
      sendImage
    }).then((accepted) => {
      if (accepted && !targetKey) {
        patchDraft('', (prev) => prev === currentDraft ? composerDraftAfterSend(prev, draftText, imageOptions) : prev)
      }
    })
    setHistoryIndex(-1)
    setCommandSelected(false)
    setImageSelected(false)
    closePalette()
    setMention(null)
  }, [isMainSurface, kind, submitting, submitComposerDraft, commands, language, t, closePalette, patchDraft, readTargetDraft, setHistoryIndex, defaultImageOptions, focusComposer])

  const onKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
    // A held Enter repeats. The first one already sent the draft.
    if (event.repeat && event.key === 'Enter') {
      event.preventDefault()
      return
    }
    // Both lists scroll, so the page step is read from the list that is open:
    // Home/End and PageUp/PageDown move through it, Up/Down keep wrapping.
    const listRows = (id: string) =>
      document.getElementById(id)?.querySelector<HTMLElement>('[data-list-rows]') ?? null
    // The file list comes first: an `@` in the text means the user is
    // pointing at a file, not at a command.
    if (mention) {
      if (event.key === 'Escape') {
        event.preventDefault()
        setMention(null)
        return
      }
      if (event.key === 'Tab' && event.shiftKey) {
        // Shift+Tab leaves the box; it must not pick the highlighted file.
        // The list closes with it so a popover is not left behind over the
        // composer while the focus is somewhere else.
        setMention(null)
        return
      }
      if (mentionFiles.length > 0) {
        const moved = listSelectionAfter(
          event.key,
          mentionIndex,
          mentionFiles.length,
          listPageSize(listRows(mentionListId))
        )
        if (moved !== undefined) {
          event.preventDefault()
          setMentionIndex(moved)
          return
        }
        if (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey)) {
          event.preventDefault()
          insertMention(mentionFiles[mentionIndex])
          return
        }
      }
    }

    if (slash) {
      if (event.key === 'Escape') {
        event.preventDefault()
        closePalette()
        return
      }
      if (event.key === 'Tab' && event.shiftKey) {
        // The same rule one list over: Shift+Tab walks back out of the box
        // instead of inserting the command it happened to point at.
        closePalette()
        return
      }
      if (matching.length > 0) {
        const moved = listSelectionAfter(
          event.key,
          paletteIndex,
          matching.length,
          listPageSize(listRows(commandListId))
        )
        if (moved !== undefined) {
          event.preventDefault()
          setPaletteIndex(moved)
          return
        }
        if (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey)) {
          event.preventDefault()
          insertCommand(matching[paletteIndex])
          return
        }
      }
    }

    // Tab takes the ghost text. The lists above have already claimed their own
    // Tab (to insert the highlighted row), and Shift+Tab still leaves the box,
    // so the prediction never stands in for either of those gestures.
    if (
      ghostSuggestion &&
      event.key === 'Escape' &&
      !event.shiftKey &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey
    ) {
      event.preventDefault()
      event.stopPropagation()
      setGhostDismissed(true)
      clearPromptPrediction()
      return
    }
    if (
      ghostSuggestion &&
      event.key === 'Tab' &&
      !event.shiftKey &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey
    ) {
      event.preventDefault()
      acceptSuggestion()
      return
    }

    if (
      slash &&
      matching.length === 0 &&
      event.key === 'Enter' &&
      (!event.shiftKey || event.ctrlKey || event.metaKey)
    ) {
      event.preventDefault()
      return
    }

    if ((command || composerUse) && event.key === 'Backspace') {
      const input = event.currentTarget
      if (input.selectionStart === 0 && input.selectionEnd === 0) {
        event.preventDefault()
        if (commandSelected) {
          patchDraft(draftKeyRef.current, (prev) => (
            command ? { ...prev, command: undefined } : { ...prev, use: undefined }
          ))
          setCommandSelected(false)
          setSlash(null)
        } else {
          setCommandSelected(true)
        }
        return
      }
    } else if (commandSelected) {
      setCommandSelected(false)
    }

    if (image && !command && event.key === 'Backspace') {
      const input = event.currentTarget
      if (input.selectionStart === 0 && input.selectionEnd === 0) {
        event.preventDefault()
        if (imageSelected) {
          exitImageMode()
          setImageSelected(false)
        } else {
          setImageSelected(true)
        }
        return
      }
    } else if (imageSelected) {
      setImageSelected(false)
    }

    const isEnter = event.key === 'Enter'
    const isCtrlEnter = isEnter && (event.ctrlKey || event.metaKey)
    const isPlainEnter = isEnter && !event.shiftKey && !event.ctrlKey && !event.metaKey

    if (sendShortcut === 'ctrlEnter') {
      if (isCtrlEnter) {
        event.preventDefault()
        submit()
        return
      }
    } else {
      if (isPlainEnter) {
        event.preventDefault()
        submit()
        return
      }
      if (isCtrlEnter) {
        event.preventDefault()
        submit()
        return
      }
    }

    // Recall previous prompts with the arrow keys when empty or walking
    // recalled history from the first/last line.
    if (
      (event.key === 'ArrowUp' || event.key === 'ArrowDown') &&
      !event.shiftKey &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey
    ) {
      const input = event.currentTarget
      const step = promptHistoryStep({
        key: event.key,
        text,
        selectionStart: input.selectionStart ?? text.length,
        selectionEnd: input.selectionEnd ?? text.length,
        history,
        historyIndex
      })
      if (step) {
        event.preventDefault()
        setHistoryIndex(step.index)
        setText(step.text)
        requestAnimationFrame(() => {
          const node = textareaRef.current
          if (!node) return
          const end = step.text.length
          node.setSelectionRange(end, end)
        })
      }
    }
  }

  /** The base64 body of a file, read the way `addFiles` has always read a picture. */
  const readBase64 = (file: File): Promise<string> =>
    file.size > MAX_IMAGE_DATA_BYTES
      ? Promise.resolve('')
      : new Promise((resolve) => {
          try {
            const reader = new FileReader()
            reader.onload = () => resolve(String(reader.result ?? '').split(',')[1] ?? '')
            reader.onerror = () => resolve('')
            reader.onabort = () => resolve('')
            reader.readAsDataURL(file)
          } catch {
            resolve('')
          }
        })

  /**
   * Add a batch with `pasteMentions` on: a picture is written next to the
   * conversation first and then named in the message exactly the way a
   * hand-picked `@` mention is, while keeping the attachment it already was.
   *
   * The whole batch goes in with one splice, so two pictures in one paste can
   * never write over each other's reference. A picture the main process will
   * not take — a type outside its allowlist, a read-only folder — silently
   * stays the attachment it always was.
   */
  const addPicturesInPlace = async (
    items: File[],
    targetKey: string,
    lockKey: string,
    cwd: string
  ): Promise<void> => {
    const mentions: string[] = []
    const attachments: ComposerDraftFile[] = []
    let skippedOversizedImage = false
    for (const file of items) {
      if (!file.type.startsWith('image/')) {
        const filePath = window.pi.fs.pathForFile(file)
        if (filePath) attachments.push(makeComposerFile(filePath))
        continue
      }
      if (file.size > MAX_IMAGE_DATA_BYTES || !reserveImageBytes(file.size, targetKey, lockKey)) {
        const filePath = window.pi.fs.pathForFile(file)
        if (filePath) attachments.push(makeComposerFile(filePath))
        else skippedOversizedImage = true
        continue
      }
      const base64 = await readBase64(file)
      if (!base64) {
        releaseReservedBytes(file.size, lockKey)
        const filePath = window.pi.fs.pathForFile(file)
        if (filePath) attachments.push(makeComposerFile(filePath))
        continue
      }
      releaseReservedBytes(file.size, lockKey)
      setImages(
        (current) => [...current, makeDraftImage(base64, file.type, file.size, file.name || 'image')],
        targetKey
      )
      // A clipboard picture keeps its name, size and stamp, so the same one
      // pasted twice is recognised before a second copy ever reaches the disk —
      // unless the composer no longer carries the name the first paste put in.
      const signature = `${file.name}|${file.size}|${file.type}|${file.lastModified}`
      const targetDraft = readTargetDraft(targetKey)
      const earlier = targetDraft.pastedRefs?.[signature]
      if (earlier && targetDraft.text.includes(earlier)) continue
      let saved: { path: string; root: string } | null
      try {
        saved = await window.pi.fs.savePastedImage(base64, file.type, cwd)
      } catch {
        saved = null
      }
      if (!saved) continue
      const token = mentionToken(saved.root, saved.path)
      patchDraft(targetKey, (prev) => ({
        ...prev,
        pastedRefs: { ...(prev.pastedRefs ?? {}), [signature]: token }
      }))
      mentions.push(token)
    }
    // Anything that is not a picture is a file attachment, shown by its icon
    // and turned into a `@` token only when the message is sent.
    if (attachments.length) {
      setFiles((current) => mergeComposerFiles(current, attachments), targetKey)
    }
    if (mentions.length) applyMention(`${mentions.join(' ')} `, null, targetKey, lockKey)
    if (skippedOversizedImage) {
      useAppStore.getState().showToast(t('Image is too large to attach'), 'warning')
    }
  }

  const attachmentTargetKey = (): string => {
    const state = useAppStore.getState()
    // The default surface still falls back to the conversation the app displays;
    // a scoped one without a key must keep the attachment local instead of
    // dropping it into the main conversation's draft.
    return draftKeyRef.current || (isMainSurface ? draftKeyOf(state) : '')
  }

  const addWorkspaceFilePath = (filePath: string): void => {
    const targetKey = attachmentTargetKey()
    setFiles((current) => mergeComposerFiles(current, [makeComposerFile(filePath)]), targetKey)
  }

  const addFiles = async (files: FileList | null): Promise<void> => {
    if (!files) return
    const state = useAppStore.getState()
    const targetKey = attachmentTargetKey()
    const lockKey = clientKeyRef.current
    const cwd = state.threads[targetKey]?.status.cwd ?? state.workspace?.path ?? ''
    bumpPendingAdds(lockKey, 1)
    try {
      const items = Array.from(files)
      const inImageMode = Boolean(readTargetDraft(targetKey).image)
      // The switch decides whether a pasted picture is also named in the text,
      // and a batch without a picture does not go near the text at all.
      if (pasteMentions && !inImageMode && items.some((file) => file.type.startsWith('image/'))) {
        await addPicturesInPlace(items, targetKey, lockKey, cwd)
        return
      }
      const attachments: ComposerDraftFile[] = []
      let skippedOversizedImage = false
      for (const file of items) {
        if (file.type.startsWith('image/')) {
          if (file.size > MAX_IMAGE_DATA_BYTES || !reserveImageBytes(file.size, targetKey, lockKey)) {
            const filePath = window.pi.fs.pathForFile(file)
            if (filePath) attachments.push(makeComposerFile(filePath))
            else skippedOversizedImage = true
            continue
          }
          const base64 = await readBase64(file)
          releaseReservedBytes(file.size, lockKey)
          if (base64) {
            setImages(
              (current) => [...current, makeDraftImage(base64, file.type, file.size, file.name || 'image')],
              targetKey
            )
          } else {
            const filePath = window.pi.fs.pathForFile(file)
            if (filePath) attachments.push(makeComposerFile(filePath))
          }
          continue
        }
        const filePath = window.pi.fs.pathForFile(file)
        if (!filePath) continue
        attachments.push(makeComposerFile(filePath))
      }
      if (attachments.length) {
        setFiles((current) => mergeComposerFiles(current, attachments), targetKey)
      }
      if (skippedOversizedImage) {
        useAppStore.getState().showToast(t('Image is too large to attach'), 'warning')
      }
    } finally {
      bumpPendingAdds(lockKey, -1)
    }
  }

  const pickFiles = useCallback(async (options?: { imagesOnly?: boolean }) => {
    const imagesOnly = options?.imagesOnly === true
    const targetKey = draftKeyRef.current
    const lockKey = clientKeyRef.current
    bumpPendingAdds(lockKey, 1)
    let reservedBytes = 0
    try {
      const committedBytes = sumImageBytes(readTargetDraft(targetKey).images)
      const pendingBytes = pendingBytesByKeyRef.current.get(lockKey) ?? 0
      const remainingImageBytes = Math.max(0, MAX_COMPOSER_IMAGE_BYTES - committedBytes - pendingBytes)
      const picked = await window.pi.dialog.pickFiles(
        workspace?.path || status.cwd || undefined,
        remainingImageBytes,
        { imagesOnly }
      )
      const pickedImages: ComposerDraftImage[] = []
      const pickedFiles: ComposerDraftFile[] = []
      let skippedNonImage = false
      let skippedOversizedImage = false
      for (const item of picked) {
        if (item.kind === 'path') {
          if (imagesOnly) {
            if (isReferenceImagePath(item.path)) skippedOversizedImage = true
            else skippedNonImage = true
            continue
          }
          pickedFiles.push(makeComposerFile(item.path))
          continue
        }
        const byteSize = imageByteLength(item.data)
        if (byteSize > MAX_IMAGE_DATA_BYTES || !reserveImageBytes(byteSize, targetKey, lockKey)) {
          if (imagesOnly) {
            skippedOversizedImage = true
          } else if (item.path) {
            pickedFiles.push(makeComposerFile(item.path))
          } else {
            skippedOversizedImage = true
          }
          continue
        }
        reservedBytes += byteSize
        pickedImages.push(
          makeDraftImage(
            item.data,
            item.mimeType,
            byteSize,
            item.path ? relativePath(workspace?.path ?? '', item.path) : 'image'
          )
        )
      }
      if (pickedImages.length) setImages((current) => [...current, ...pickedImages], targetKey)
      if (pickedFiles.length) {
        setFiles((current) => mergeComposerFiles(current, pickedFiles), targetKey)
      }
      if (skippedOversizedImage) {
        useAppStore.getState().showToast(t('Image is too large to attach'), 'warning')
      } else if (skippedNonImage) {
        useAppStore.getState().showToast(t('Only image files can be added as references'), 'warning')
      }
    } catch {
      useAppStore.getState().showToast(t('Could not add files'), 'error')
    } finally {
      if (reservedBytes > 0) releaseReservedBytes(reservedBytes, lockKey)
      bumpPendingAdds(lockKey, -1)
    }
  }, [
    workspace?.path,
    status.cwd,
    bumpPendingAdds,
    readTargetDraft,
    reserveImageBytes,
    releaseReservedBytes,
    setImages,
    setFiles,
    t
  ])

  const insertMenuCommand = useCallback(
    (command: PiCommand) => {
      if (command.source === 'app' && command.name === 'image') {
        enterImageMode()
        return
      }
      setHistoryIndex(-1)
      const targetKey = draftKeyRef.current
      const currentDraft = readTargetDraft(targetKey)
      if (!currentDraft.text.trim()) {
        patchDraft(targetKey, (prev) => ({
          ...prev,
          command: { name: command.name, source: command.source },
          use: undefined,
          text: ''
        }))
        setCommandSelected(false)
        setImageSelected(false)
        setSlash(null)
        setMention(null)
        requestAnimationFrame(() => {
          const target = textareaRef.current
          if (!target) return
          target.focus()
          target.setSelectionRange(0, 0)
        })
        return
      }
      const prefix = currentDraft.text.trimEnd()
      const commandName = command.source === 'app' ? appCommandName(command.name, language) : command.name
      const next = `${prefix ? `${prefix}\n` : ''}/${commandName} `
      setText(next, targetKey)
      setSlash(null)
      setMention(null)
      requestAnimationFrame(() => {
        const target = textareaRef.current
        if (!target) return
        target.focus()
        target.setSelectionRange(next.length, next.length)
        target.scrollTop = target.scrollHeight
      })
    },
    [enterImageMode, language, readTargetDraft, patchDraft, setHistoryIndex, setText]
  )

  const commandListOpen = Boolean(slash && !mention)
  const mentionListOpen = Boolean(mention)
  const activeListId = commandListOpen ? commandListId : mentionListOpen ? mentionListId : undefined
  const activeOptionId = commandListOpen && matching.length > 0
    ? `${commandListId}-option-${paletteIndex}`
    : mentionListOpen && mentionFiles.length > 0
      ? `${mentionListId}-option-${mentionIndex}`
      : undefined

  // Only a follow-up is parked for the reader: Pi delivers it when this run
  // ends, so it has to be visible where it waits. An interjection is not
  // waiting — Pi holds it for the current turn's next step and the transcript
  // draws the reader's own bubble where it landed, so a second card above the
  // box would only look like a queue the message is stuck in. The store
  // narrows Pi's queue to the follow-ups this client queued, so a notice an
  // extension injected there never reaches this card.
  const pendingQueue = queue.followUp.map((value) => ({ kind: 'followUp' as const, text: value }))

  // If Pi dequeues the last follow-up while the confirmation dialog is open,
  // clear the flag so it does not reopen unprompted on the next queued prompt.
  useEffect(() => {
    if (pendingQueue.length === 0) setDiscardQueueOpen(false)
  }, [pendingQueue.length])

  /**
   * Take back or discard what is waiting in Pi's queue without stopping the
   * run. The queue belongs to this box's conversation, not to the view: the
   * side chat reuses this composer with its own session key.
   */
  const clearPendingQueue = useCallback(
    (restore: boolean) => {
      if (queueAction) return
      setQueueAction(restore ? 'recall' : 'discard')
      void clearQueue(restore, slice.sessionKey || undefined).finally(() => {
        setQueueAction(null)
        setDiscardQueueOpen(false)
      })
    },
    [clearQueue, queueAction, slice.sessionKey]
  )

  const openChangesInspector = useCallback(() => {
    window.dispatchEvent(
      new CustomEvent('pi:open-inspector', { detail: { tab: 'changes' } })
    )
  }, [])
  const toggleImageMode = useCallback(() => {
    if (image) exitImageMode()
    else enterImageMode()
  }, [image, exitImageMode, enterImageMode])

  return (
    <div className="composer-wrap">
      {/* The branch row above the box is only drawn while a chat is empty, so
          the reading it paints is refreshed from a watcher that lives for the
          whole conversation. It draws nothing itself. */}
      {isMainSurface ? <PullRequestWatcher /> : null}
      <div className="composer-stack">
        {slash && !mention ? (
          <CommandPalette
            id={commandListId}
            commands={matching}
            query={slash.query}
            activeIndex={paletteIndex}
            language={language}
            loading={loadingSkillCommands}
            onActiveChange={setPaletteIndex}
            onSelect={insertCommand}
          />
        ) : null}

        {mention ? (
          <FileMention
            id={mentionListId}
            listRef={mentionListRef}
            files={mentionFiles}
            root={workspace?.path}
            activeIndex={mentionIndex}
            searching={mentionSearching}
            failed={mentionFailed}
            truncated={mentionTruncated}
            noProject={!workspace?.path}
            queryTooLong={mention.query.length > MAX_SEARCH_QUERY_LENGTH}
            onActiveChange={setMentionIndex}
            onSelect={insertMention}
          />
        ) : null}

        {/* Picking a project or a branch changes the whole app's workspace and,
            with it, the main conversation. A side chat runs beside that
            conversation in the same project, so it hides both controls. */}
        {isMainSurface && !hasDialogue ? (
          <div className="composer__top-selectors">
            <ProjectSelector placement="top" align="left" />
            {workspace ? (
              <BranchMenu
                placement="top"
                align="left"
                onOpenChanges={openChangesInspector}
              />
            ) : null}
            <PullRequestChip />
          </div>
        ) : null}

        {/* Each conversation owns its own Goal Mode state and goal bar. */}
        <GoalBar key={draftKey || clientKey} />

        {/* An edit rewind is a main-conversation move on its own session tree. */}
        {isMainSurface && undoEdit ? (
          <div className="composer__rewind" role="status">
            <span className="composer__rewind-text">
              {t('Editing hid the messages after it')}
            </span>
            <button
              type="button"
              className="composer__rewind-undo"
              onClick={() => void undoRewind()}
            >
              {t('Undo edit')}
            </button>
          </div>
        ) : null}

        {/* The question dock. `ExtensionDialog` portals a blocking question in
            here, so it rests on the input box instead of covering the window:
            same column, same width, no scrim. Empty at rest, and `:empty` in
            the stylesheet keeps it from reserving a row. */}
        <div className="composer-ask" ref={askDock} />

        <div
          className="composer"
          data-streaming={isStreaming}
          data-has-content={hasContent}
          data-drag-over={dragOver ? 'true' : undefined}
          onDragEnter={(event) => {
            if (!canCompose || !hasDroppedFiles(event.dataTransfer)) return
            event.preventDefault()
            setDragOver(true)
          }}
          onDragOver={(event) => {
            if (!canCompose || !hasDroppedFiles(event.dataTransfer)) return
            event.preventDefault()
            event.dataTransfer.dropEffect = 'copy'
            if (!dragOver) setDragOver(true)
          }}
          onDragLeave={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
              setDragOver(false)
            }
          }}
          onDrop={(event) => {
            setDragOver(false)
            if (!canCompose) return
            const dropped = event.dataTransfer?.files
            if (dropped?.length) {
              event.preventDefault()
              void addFiles(dropped)
              return
            }
            const piFile = droppedPiFilePath(event.dataTransfer)
            if (!piFile) return
            event.preventDefault()
            addWorkspaceFilePath(piFile)
          }}
        >
          {pendingQueue.length > 0 ? (
            <div className="composer__queue">
              {pendingQueue.map((entry, index) => (
                <div className="composer__queue-item" data-kind={entry.kind} key={index}>
                  <span className="composer__queue-tag">{t('Queue')}</span>
                  <span className="composer__queue-text">{entry.text}</span>
                  {index === 0 ? (
                    <div className="composer__queue-actions">
                      <button
                        type="button"
                        className="composer__queue-action"
                        disabled={queueAction !== null}
                        aria-busy={queueAction === 'recall' || undefined}
                        onClick={() => clearPendingQueue(true)}
                        title={t(queueAction === 'recall' ? 'Recalling…' : 'Recall queued messages to editor')}
                        aria-label={t(queueAction === 'recall' ? 'Recalling…' : 'Recall queued messages to editor')}
                      >
                        <CornerDownLeft size={12} />
                      </button>
                      <button
                        type="button"
                        className="composer__queue-action"
                        data-tone="danger"
                        disabled={queueAction !== null}
                        aria-busy={queueAction === 'discard' || undefined}
                        onClick={() => setDiscardQueueOpen(true)}
                        title={t(queueAction === 'discard' ? 'Discarding…' : 'Clear queued messages')}
                        aria-label={t(queueAction === 'discard' ? 'Discarding…' : 'Clear queued messages')}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}

          {discardQueueOpen && pendingQueue.length > 0 ? (
            <ConfirmDialog
              title={t('Discard queued messages?')}
              body={t('They will not be sent and will not return to the editor.')}
              confirmLabel={queueAction === 'discard' ? 'Discarding…' : 'Discard'}
              confirmBusy={queueAction === 'discard'}
              confirmDisabled={queueAction === 'discard'}
              tone="danger"
              onCancel={() => {
                if (queueAction) return
                setDiscardQueueOpen(false)
              }}
              onConfirm={() => clearPendingQueue(false)}
            />
          ) : null}

          {images.length > 0 && !image ? (
            <div className="composer__attachments-row">
              <div className="composer__attachments">
                {images.map((image, index) => (
                  <span className="composer__attachment" key={image.id}>
                    <ImageButton
                      src={`data:${image.mimeType};base64,${image.data}`}
                      alt="attachment"
                      inline={{ data: image.data, mimeType: image.mimeType }}
                    />
                    <button
                      type="button"
                      className="composer__attachment-remove"
                      onClick={() => setImages((current) => current.filter((item) => item.id !== image.id))}
                      aria-label={`${t('Remove image')} ${index + 1}`}
                      title={`${t('Remove image')} ${index + 1}`}
                    >
                      <X size={10} />
                    </button>
                  </span>
                ))}
              </div>
            </div>
          ) : null}

          {files.length > 0 ? (
            <div className="composer__attachments-row">
              <div className="composer__attachments composer__attachments--files">
                {files.map((file) => (
                  <span className="composer__file" key={file.id} title={file.path}>
                    <FileIcon name={file.name} size={14} />
                    <span className="composer__file-name">{file.name}</span>
                    <button
                      type="button"
                      className="composer__file-remove"
                      onClick={() => setFiles((current) => current.filter((item) => item.id !== file.id))}
                      aria-label={`${t('Remove file')} ${file.name}`}
                      title={`${t('Remove file')} ${file.name}`}
                    >
                      <X size={10} />
                    </button>
                  </span>
                ))}
              </div>
            </div>
          ) : null}

          {image ? (
            <div className="composer__image-context" role="group" aria-label={t('Image generation')}>
              <div className="composer__image-refs">
                {images.map((attached, index) => (
                  <span className="composer__image-ref" key={attached.id}>
                    <ImageButton
                      src={`data:${attached.mimeType};base64,${attached.data}`}
                      alt={t('Reference image')}
                      inline={{ data: attached.data, mimeType: attached.mimeType }}
                    />
                    <button
                      type="button"
                      className="composer__image-ref-remove"
                      onClick={() => setImages((current) => current.filter((item) => item.id !== attached.id))}
                      aria-label={`${t('Remove image')} ${index + 1}`}
                      title={`${t('Remove image')} ${index + 1}`}
                    >
                      <X size={10} />
                    </button>
                  </span>
                ))}
                <button
                  type="button"
                  className="composer__image-ref-add"
                  onClick={() => void pickFiles({ imagesOnly: true })}
                  disabled={!canCompose || addingFiles}
                  aria-busy={addingFiles || undefined}
                  aria-label={referenceLabel}
                  title={referenceLabel}
                >
                  {addingFiles ? (
                    <Loader2 size={18} strokeWidth={1.6} className="spin" aria-hidden="true" />
                  ) : (
                    <Plus size={18} strokeWidth={1.6} aria-hidden="true" />
                  )}
                  <span>{referenceLabel}</span>
                </button>
              </div>
              {/* The mode chip is composer state, not typed text: it sits above
                  the input row with the reference tile so the textarea keeps
                  the full width (and the same five-line cap) as in a normal
                  prompt. Inline beside the text it stole a column and pushed a
                  long prompt into scrolling, clipping its first line. */}
              <span
                className="composer__image-badge"
                data-selected={imageSelected || undefined}
                role="group"
                aria-label={t('Image generation')}
                title={`${t('Image generation')} · ${t('Press Backspace twice to remove')}`}
                onMouseDown={(event) => {
                  event.preventDefault()
                  setImageSelected(false)
                  textareaRef.current?.focus()
                }}
              >
                <ImageModeGlyph />
                <span className="composer__image-badge-label">{t('Image generation')}</span>
                <button
                  type="button"
                  className="composer__chip-remove"
                  aria-label={t('Remove image generation mode')}
                  title={t('Remove')}
                  onMouseDown={(event) => event.stopPropagation()}
                  onClick={() => {
                    exitImageMode()
                    setImageSelected(false)
                    focusComposer()
                  }}
                >
                  <X size={11} aria-hidden="true" />
                </button>
              </span>
            </div>
          ) : null}

          <div className="composer__input-row">
            {command && CommandIcon ? (
              <span
                className="composer__command"
                data-source={command.source}
                data-selected={commandSelected}
                data-script={commandHasNonAscii ? 'cjk' : 'ascii'}
                role="group"
                aria-label={`${t('Command')}: ${commandName}`}
                title={`${commandName} · ${t('Press Backspace twice to remove')}`}
                onMouseDown={(event) => {
                  event.preventDefault()
                  setCommandSelected(false)
                  textareaRef.current?.focus()
                }}
              >
                <span className="composer__command-icon" aria-hidden="true">
                  <CommandIcon size={13} strokeWidth={2} />
                </span>
                <span className="composer__command-label">{commandLabel}</span>
                <button
                  type="button"
                  className="composer__chip-remove"
                  aria-label={t('Remove {name}').replace('{name}', () => commandName)}
                  title={t('Remove')}
                  onMouseDown={(event) => event.stopPropagation()}
                  onClick={() => {
                    patchDraft(draftKeyRef.current, (prev) => ({ ...prev, command: undefined }))
                    setCommandSelected(false)
                    setSlash(null)
                    focusComposer()
                  }}
                >
                  <X size={11} aria-hidden="true" />
                </button>
              </span>
            ) : composerUse && UseIcon ? (
              <span
                className="composer__command"
                data-source={useSource}
                data-selected={commandSelected}
                data-script={useHasNonAscii ? 'cjk' : 'ascii'}
                role="group"
                aria-label={`${t(composerUse.kind === 'skill' ? 'Skill' : 'Plugin')}: ${useLabel}`}
                title={`${useLabel} · ${t('Press Backspace twice to remove')}`}
                onMouseDown={(event) => {
                  event.preventDefault()
                  setCommandSelected(false)
                  textareaRef.current?.focus()
                }}
              >
                <span className="composer__command-icon" aria-hidden="true">
                  <UseIcon size={13} strokeWidth={2} />
                </span>
                <span className="composer__command-label">{useLabel}</span>
                <button
                  type="button"
                  className="composer__chip-remove"
                  aria-label={t('Remove {name}').replace('{name}', () => useLabel)}
                  title={t('Remove')}
                  onMouseDown={(event) => event.stopPropagation()}
                  onClick={() => {
                    patchDraft(draftKeyRef.current, (prev) => ({ ...prev, use: undefined }))
                    setCommandSelected(false)
                    setSlash(null)
                    focusComposer()
                  }}
                >
                  <X size={11} aria-hidden="true" />
                </button>
              </span>
            ) : null}

            {/* Ghost text: the model's guess at the next prompt, drawn over
                the empty first line in place of the placeholder. It is not the
                box's value — a click or a key press goes to the textarea. */}
            {ghostSuggestion ? (
              <>
                <span id={ghostDescId} className="sr-only">
                  {t('Suggested prompt: {text}. Press Tab to insert or Escape to dismiss.').replace('{text}', () => ghostSuggestion)}
                </span>
                <div className="composer__ghost" aria-hidden="true">
                  <span className="composer__ghost-text">{ghostSuggestion}</span>
                  <span className="composer__ghost-key">Tab</span>
                </div>
              </>
            ) : null}

            <textarea
            ref={textareaRef}
            className={
              command || composerUse
                ? 'composer__input composer__input--command'
                : 'composer__input'
            }
            rows={1}
            disabled={!canCompose}
            role="combobox"
            aria-autocomplete="list"
            aria-haspopup="listbox"
            aria-expanded={commandListOpen || mentionListOpen}
            aria-controls={activeListId}
            aria-activedescendant={activeOptionId}
            aria-describedby={ghostSuggestion ? ghostDescId : undefined}
            aria-label={inputPrompt}
            placeholder={ghostSuggestion ? '' : inputPrompt}
            onFocus={() => {
              if (blurTimerRef.current !== null) {
                window.clearTimeout(blurTimerRef.current)
                blurTimerRef.current = null
              }
              prewarmRuntime(draftKeyOrNothing)
            }}
            onCompositionStart={() => prewarmRuntime(draftKeyOrNothing, 'input')}
            onChange={(event) => {
              const value = event.target.value
              const cursor = event.target.selectionStart ?? value.length
              if (historyIndex !== -1) setHistoryIndex(-1)
              if (value) prewarmRuntime(draftKeyOrNothing, 'input')
              const recognized = command ? undefined : recognizeCommandInput(value, commands, language)
              if (recognized) {
                const argumentStart = value.length - recognized.argument.length
                const argumentCursor = Math.max(0, Math.min(recognized.argument.length, cursor - argumentStart))
                if (recognized.command.source === 'app' && recognized.command.name === 'image') {
                  const trimmedArg = recognized.argument.trim().toLowerCase()
                  // Pasting /image off into an already empty draft leaves
                  // the store unchanged, so there may be no commit to clear it.
                  if (trimmedArg === 'off') event.currentTarget.value = ''
                  patchDraft(draftKeyRef.current, (prev) => ({
                    ...prev,
                    command: undefined,
                    use: undefined,
                    image: trimmedArg === 'off' ? undefined : (prev.image ?? defaultImageOptions()),
                    text: trimmedArg === 'off' ? '' : recognized.argument
                  }))
                  setCommandSelected(false)
                  setImageSelected(false)
                  setSlash(null)
                  setMention(trimmedArg === 'off' ? null : detectMention(recognized.argument, argumentCursor))
                  setPaletteIndex(0)
                  requestAnimationFrame(() => {
                    const target = textareaRef.current
                    if (!target) return
                    const nextPos = trimmedArg === 'off' ? 0 : argumentCursor
                    target.setSelectionRange(nextPos, nextPos)
                  })
                  return
                }
                patchDraft(draftKeyRef.current, (prev) => ({
                  ...prev,
                  command: recognized.command,
                  use: undefined,
                  text: recognized.argument
                }))
                setCommandSelected(false)
                setImageSelected(false)
                setSlash(null)
                setMention(detectMention(recognized.argument, argumentCursor))
                setPaletteIndex(0)
                requestAnimationFrame(() => {
                  const target = textareaRef.current
                  if (!target) return
                  target.setSelectionRange(argumentCursor, argumentCursor)
                })
                return
              }
              nativeEdit.current = { value, cursor }
              setText(value)
              setCommandSelected(false)
              setImageSelected(false)
              setSlash(command ? null : detectSlash(value, cursor))
              setMention(detectMention(value, cursor))
              setPaletteIndex(0)
            }}
            onKeyDown={onKeyDown}
            onClick={(event) => {
              setCommandSelected(false)
              setImageSelected(false)
              const cursor = event.currentTarget.selectionStart ?? text.length
              setSlash(command ? null : detectSlash(text, cursor))
              setMention(detectMention(text, cursor))
            }}
            onBlur={() => {
              setCommandSelected(false)
              setImageSelected(false)
              // Let a click on a list item land before the list disappears.
              if (blurTimerRef.current !== null) {
                window.clearTimeout(blurTimerRef.current)
              }
              blurTimerRef.current = window.setTimeout(() => {
                blurTimerRef.current = null
                setSlash(null)
                setMention(null)
              }, 120)
            }}
            onPaste={(event) => {
              if (plainTextEditor) {
                const textOnly = event.clipboardData?.getData('text/plain')
                if (textOnly && !event.clipboardData?.files?.length) {
                  event.preventDefault()
                  document.execCommand('insertText', false, textOnly)
                  return
                }
              }
              const files = event.clipboardData?.files
              if (files && files.length) {
                event.preventDefault()
                void addFiles(files)
              }
            }}
          />
          </div>

          <div className="composer__bar" data-streaming={isStreaming} data-ready={canCompose}>
            <AddMenu
              ready={canCompose}
              busy={isStreaming}
              imageMode={Boolean(image)}
              skillCommands={skillCommands}
              loadingSkills={loadingSkillCommands}
              pluginCommands={pluginCommands}
              onOpenSkills={loadSkillCommands}
              onModeChange={setScopedAgentMode}
              onPickFiles={pickFiles}
              onInsertCommand={insertMenuCommand}
              onEnterImageMode={toggleImageMode}
            />
            <PermissionPicker />
            {/* The mode chip sits *after* the permission control: it only
                exists while a task mode is on, and in front of that control it
                pushed 完全访问 sideways the moment a mode was picked. The
                permission control keeps one position; the chip grows to its
                right. One chip for every mode. The chip names the mode, never
                a roster count: a naked number glued to "Swarm" read as a
                broken label, and the live worker count is the Swarm page's
                reading. While the team works the chip only changes ink. */}
            {showModeChip ? (
              <button
                type="button"
                className="composer__mode"
                data-tone={agentMode === 'swarm' && swarmPulse.working > 0 ? 'run' : undefined}
                title={isStreaming ? t('Stop the current run before changing modes') : t(modeChip.leave)}
                aria-label={t(modeChip.leave)}
                disabled={isStreaming || !canCompose}
                onClick={() => void setScopedAgentMode('default')}
              >
                {agentMode === 'goal' ? (
                  <GoalTargetIcon />
                ) : agentMode === 'plan' ? (
                  <ListChecks size={13} />
                ) : agentMode === 'swarm' ? (
                  <Network size={13} />
                ) : (
                  <Wrench size={13} />
                )}
                <span>{t(modeChip.label)}</span>
                <X size={11} />
              </button>
            ) : null}
            {image ? (
              <>
                <ImageModelPicker value={image.model} onChange={setImageOption} />
                <ImageParamsPicker image={image} onChange={setImageOption} />
              </>
            ) : null}

            <div className="composer__bar-spacer" />

            {/* Kept mounted when Pi is cold or restarting. Unmounting it on
                anything but `ready` is what made the model control vanish. */}
            {/* A scoped composer picks the model and the reasoning effort of its
                own conversation, and never writes the app default: a side chat
                keeps its own override (`rememberDefaults: false`). The default
                surface passes no key, so it keeps reading the conversation on
                screen exactly as before. */}
            <ModelPicker
              sessionKey={isMainSurface ? undefined : draftKey || undefined}
              rememberDefaults={isMainSurface ? undefined : false}
            />

            {(canRestartPi || restartingPi) ? (
              <button
                type="button"
                className="btn btn--sm composer__restart"
                // The press starts the retry; the control stays mounted and
                // disabled while it runs, so the keyboard keeps its place
                // instead of falling back to the page when it disappears.
                disabled={restartingPi}
                aria-busy={restartingPi || undefined}
                onClick={() => {
                  setRestartingPi(true)
                  void restartSession(draftKeyOrNothing).finally(() => setRestartingPi(false))
                }}
                aria-label={t(restartingPi ? 'Restarting…' : 'Try again')}
                title={t(restartingPi ? 'Restarting…' : 'Try again')}
              >
                <RotateCcw size={13} aria-hidden="true" />
                <span>{t(restartingPi ? 'Restarting…' : 'Try again')}</span>
              </button>
            ) : null}

            {isStreaming && (!hasContent || submitting) ? (
              <button
                type="button"
                className="btn composer__send composer__send--stop"
                data-aborting={aborting || undefined}
                disabled={aborting}
                onClick={stopCurrent}
                aria-label={aborting ? t('Stopping…') : t('Stop the current run (Esc)')}
                title={aborting ? t('Stopping…') : t('Stop the current run (Esc)')}
              >
                <Square size={12} fill="currentColor" strokeWidth={0} />
              </button>
            ) : (
              <button
                type="button"
                className="btn btn--primary composer__send"
                onClick={submit}
                disabled={!canCompose || addingFiles || submitting || !hasContent || (!isMainSurface && !draftKey)}
                aria-busy={addingFiles || submitting || undefined}
                aria-label={t(submitting ? 'Sending…' : addingFiles ? 'Adding files…' : 'Send message')}
                title={t(submitting ? 'Sending…' : addingFiles ? 'Adding files…' : 'Send message')}
              >
                {addingFiles || submitting ? <Loader2 size={15} className="spin" /> : <ArrowUp size={18} strokeWidth={2.6} />}
              </button>
            )}
          </div>
        </div>
        <UsageBar />
      </div>
    </div>
  )
})

/** Filled rounded photo mark for the inline image-mode chip, punched out in currentColor. */
function ImageModeGlyph() {
  return (
    <svg
      className="composer__image-badge-icon"
      width="15"
      height="15"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <path
        fill="currentColor"
        fillRule="evenodd"
        clipRule="evenodd"
        d="M4 2.25H12Q14.5 2.25 14.5 4.75V11.25Q14.5 13.75 12 13.75H4Q1.5 13.75 1.5 11.25V4.75Q1.5 2.25 4 2.25ZM5.35 4.55A1.2 1.2 0 1 0 5.35 6.95A1.2 1.2 0 1 0 5.35 4.55ZM3.45 12.15L12.55 12.15Q13 12.15 12.76 11.75L10.55 7.6Q10.18 6.95 9.72 7.52L7.35 10.4L6.45 9.52Q6 9.08 5.58 9.54L3.22 11.75Q2.92 12.15 3.45 12.15Z"
      />
    </svg>
  )
}

/** The image model, as a chip in the composer bar rather than a form row. */
function ImageModelPicker({
  value,
  onChange
}: {
  value: string
  onChange: (patch: Partial<ComposerImageOptions>) => void
}) {
  const t = useT()
  return (
    <Popover
      placement="top"
      align="left"
      width={300}
      className="composer__image-model"
      renderTrigger={({ open, toggle }) => (
        <button
          type="button"
          className="model-chip composer__image-chip composer__image-chip--model"
          data-active={open || undefined}
          aria-haspopup="menu"
          aria-expanded={open}
          title={t('Image model')}
          onClick={toggle}
        >
          <ImageIcon size={14} strokeWidth={1.75} aria-hidden="true" />
          <span className="model-chip__name">
            {value ? imageModelName(value) : t('Gateway default')}
          </span>
          <ChevronDown size={11} className="pill__caret" aria-hidden="true" />
        </button>
      )}
    >
      {(close) => (
        <div className="composer__image-model-list" role="menu" aria-label={t('Image model')}>
          <div className="popover__label">{t('Model')}</div>
          <button
            type="button"
            className="popover__item"
            role="menuitemradio"
            aria-checked={!value}
            onClick={() => { onChange({ model: '' }); close() }}
          >
            <span className="popover__item-text">{t('Gateway default')}</span>
            {!value ? <Check size={14} aria-hidden="true" /> : null}
          </button>
          {IMAGE_MODELS.map((id) => (
            <button
              key={id}
              type="button"
              className="popover__item"
              role="menuitemradio"
              aria-checked={value === id}
              onClick={() => { onChange({ model: id }); close() }}
            >
              <span className="popover__item-text">{imageModelName(id)}</span>
              {value === id ? <Check size={14} aria-hidden="true" /> : null}
            </button>
          ))}
        </div>
      )}
    </Popover>
  )
}

/** Ratio, quality and count behind one compact chip, in the reference layout. */
function ImageParamsPicker({
  image,
  onChange
}: {
  image: ComposerImageOptions
  onChange: (patch: Partial<ComposerImageOptions>) => void
}) {
  const t = useT()
  const ratio = imageRatioLabel(image.size)
  const quality = imageQualityLabel(image.quality, t)
  return (
    <Popover
      placement="top"
      align="left"
      width={480}
      className="image-params-popover"
      focusPanel
      renderTrigger={({ open, toggle }) => (
        <button
          type="button"
          className="model-chip composer__image-chip composer__image-chip--params"
          data-active={open || undefined}
          aria-haspopup="dialog"
          aria-expanded={open}
          title={t('Image size and quality')}
          onClick={toggle}
        >
          <span>{ratio === 'Auto' ? t('Auto') : ratio}</span>
          <span className="composer__image-chip-sep" aria-hidden="true" />
          <span>{quality}</span>
          {image.count > 1 ? (
            <>
              <span className="composer__image-chip-sep" aria-hidden="true" />
              <span>{image.count}</span>
            </>
          ) : null}
          <ChevronDown size={11} className="pill__caret" aria-hidden="true" />
        </button>
      )}
    >
      {() => (
        <div className="image-params" role="dialog" aria-label={t('Image size and quality')}>
          <div className="image-params__section">
            <div className="image-params__label">{t('Ratio')}</div>
            <div className="image-params__ratios">
              {IMAGE_RATIO_OPTIONS.map((option) => (
                <button
                  key={option.label}
                  type="button"
                  className="image-params__ratio"
                  data-active={option.value === image.size ? 'true' : undefined}
                  aria-pressed={option.value === image.size}
                  onClick={() => onChange({ size: option.value })}
                >
                  <span className="image-params__ratio-icon" data-shape={option.shape} aria-hidden="true">
                    {option.shape === 'auto' ? <Sparkles size={14} /> : null}
                  </span>
                  <span>{option.label === 'Auto' ? t('Auto') : option.label}</span>
                </button>
              ))}
            </div>
          </div>
          <div className="image-params__section">
            <div className="image-params__label">{t('Quality')}</div>
            <div className="image-params__segments">
              {IMAGE_QUALITIES.map((value) => (
                <button
                  key={value}
                  type="button"
                  data-active={value === image.quality ? 'true' : undefined}
                  aria-pressed={value === image.quality}
                  onClick={() => onChange({ quality: value })}
                >
                  {imageQualityLabel(value, t)}
                </button>
              ))}
            </div>
          </div>
          <div className="image-params__section">
            <div className="image-params__label">{t('Count')}</div>
            <div className="image-params__segments image-params__segments--count">
              {[1, 2, 3, 4].map((value) => (
                <button
                  key={value}
                  type="button"
                  data-active={value === image.count ? 'true' : undefined}
                  aria-pressed={value === image.count}
                  onClick={() => onChange({ count: value })}
                >
                  {value}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </Popover>
  )
}
