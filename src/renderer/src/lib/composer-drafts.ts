import { isSideSessionKey, SIDE_DRAFT_PREFIX, type ImageContent, type PiCommand } from '@shared/types'
import type { ComposerDraftFile } from './composer-files'
import { samePath } from './path'

/**
 * Does a remembered draft still belong to the project a New chat is opening in?
 *
 * A draft's thread keeps the folder it was started in, and the per-project
 * `lastDraftKeys` pointer is written by whichever conversation is saving — a
 * background run can save while another project is on screen. A pointer that
 * crossed projects would start the new chat (and its Pi) in the folder of the
 * conversation the reader left: that is how New chat under one project opened
 * another project's folder. An unstarted draft has no folder yet and belongs
 * wherever it is asked for; a project-less chat must not revive a project
 * folder either.
 */
export function draftBelongsToProject(
  draftCwd: string | undefined,
  projectPath: string | undefined
): boolean {
  if (!draftCwd) return true
  return projectPath ? samePath(draftCwd, projectPath) : false
}

export interface ComposerDraftImage extends ImageContent {
  id: string
  name: string
  bytes: number
  /** A blob URL is valid only for the renderer process that created it. */
  previewUrl?: string
}

export interface ComposerDraftCommand {
  name: string
  source: PiCommand['source']
}

/**
 * A plugin or skill the reader picked in the marketplace's Use action.
 *
 * It is the composer's chip, not its text: the reader types the prompt beside
 * it, and the send turns the chip into the command that invokes the entry —
 * or, for a plugin that publishes no command, into a sentence naming it. The
 * chip is what the card promised, so the composer never opens with a phrase
 * the reader did not write.
 */
export interface ComposerDraftUse {
  /** The entry's own name, without Pi's `skill:` namespace. */
  name: string
  kind: 'plugin' | 'skill'
  /** The command Pi publishes for this entry, when it publishes one. */
  command?: ComposerDraftCommand
}

/** The image generator's controls, kept with the draft that is using them. */
export interface ComposerImageOptions {
  model: string
  size: string
  quality: string
  count: number
}

export interface ComposerDraft {
  text: string
  images: ComposerDraftImage[]
  command?: ComposerDraftCommand
  /** A marketplace entry the message is meant to use, drawn as the box's chip. */
  use?: ComposerDraftUse
  files?: ComposerDraftFile[]
  pastedRefs?: Record<string, string>
  history?: string[]
  /** Present while the composer is generating images instead of chatting. */
  image?: ComposerImageOptions
}

export interface ComposerDraftSnapshot {
  drafts: Record<string, ComposerDraft>
  /** The new-chat identity to reopen for each project, never an old session. */
  lastDraftKeys: Record<string, string>
  /**
   * Live links from a promoted draft's session key to the draft key it came
   * from. Focusing the composer starts Pi, which writes a session file for a
   * draft chat while the reader is typing in it; the copy under the draft key is
   * what keeps that text reachable when the empty session never reaches the
   * index. `updateDraft` keeps the copy current through these links.
   */
  promotedDrafts?: Record<string, string>
}

export function composerDraftAfterSend(
  draft: ComposerDraft,
  text: string,
  image: ComposerImageOptions | undefined
): ComposerDraft {
  return {
    text: '',
    images: [],
    files: [],
    history: [text, ...(draft.history ?? []).filter((entry) => entry !== text)].slice(0, 50),
    image
  }
}

export function composerDraftHasContent(draft: ComposerDraft | undefined): boolean {
  return Boolean(draft && (
    draft.text.trim() || draft.command || draft.use || draft.images.length > 0 || (draft.files?.length ?? 0) > 0
  ))
}

/** Maximum number of sent-history-only sessions kept in browser storage. */
export const MAX_HISTORY_ONLY_DRAFTS = 40

function isHistoryOnlyDraft(draft: ComposerDraft): boolean {
  return (
    !composerDraftHasContent(draft) &&
    !draft.image &&
    (!draft.pastedRefs || Object.keys(draft.pastedRefs).length === 0)
  )
}

/**
 * Keep every draft that still holds unsent work, and cap sent-history-only
 * entries by insertion recency so localStorage stays bounded over long use.
 */
export function pruneComposerDrafts(
  drafts: Record<string, ComposerDraft>,
  maxHistoryOnly = MAX_HISTORY_ONLY_DRAFTS
): Record<string, ComposerDraft> {
  const entries = Object.entries(drafts)
  let historyOnlyCount = 0
  for (const [, draft] of entries) {
    if (isHistoryOnlyDraft(draft)) historyOnlyCount += 1
  }
  if (historyOnlyCount <= maxHistoryOnly) return drafts

  let toDrop = historyOnlyCount - maxHistoryOnly
  const pruned: Record<string, ComposerDraft> = {}
  for (const [key, draft] of entries) {
    if (toDrop > 0 && isHistoryOnlyDraft(draft)) {
      toDrop -= 1
      continue
    }
    pruned[key] = draft
  }
  return pruned
}

export type DraftSaveResult = 'saved' | 'partial' | 'partial-drafts' | 'failed'

export const COMPOSER_DRAFTS_STORAGE_KEY = 'pi-desktop.composer-drafts.v1'

type DraftStorage = Pick<Storage, 'getItem' | 'setItem'>

const EMPTY_SNAPSHOT: ComposerDraftSnapshot = { drafts: {}, lastDraftKeys: {} }
const snapshotCache = new WeakMap<DraftStorage, { raw: string; snapshot: ComposerDraftSnapshot }>()

function browserStorage(): DraftStorage | undefined {
  if (typeof localStorage !== 'undefined') return localStorage
  if (typeof window !== 'undefined') return window.localStorage
  return undefined
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function strings(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : undefined
}

function persistedCommand(value: unknown): ComposerDraftCommand | undefined {
  const source = record(value)
  return source && typeof source.name === 'string' && typeof source.source === 'string'
    ? { name: source.name, source: source.source as PiCommand['source'] }
    : undefined
}

function persistedUse(value: unknown): ComposerDraftUse | undefined {
  const source = record(value)
  if (!source || typeof source.name !== 'string') return undefined
  if (source.kind !== 'plugin' && source.kind !== 'skill') return undefined
  const command = persistedCommand(source.command)
  return { name: source.name, kind: source.kind, ...(command ? { command } : {}) }
}

function persistedDraft(value: unknown): ComposerDraft | undefined {
  const source = record(value)
  if (!source || typeof source.text !== 'string') return undefined
  const images = Array.isArray(source.images)
    ? source.images.flatMap((entry) => {
        const image = record(entry)
        if (
          !image || image.type !== 'image' ||
          typeof image.id !== 'string' || typeof image.name !== 'string' ||
          typeof image.data !== 'string' || typeof image.mimeType !== 'string' ||
          typeof image.bytes !== 'number' || !Number.isFinite(image.bytes)
        ) return []
        return [{
          id: image.id,
          type: 'image' as const,
          name: image.name,
          bytes: Math.max(0, image.bytes),
          data: image.data,
          mimeType: image.mimeType
        }]
      })
    : []
  const files = Array.isArray(source.files)
    ? source.files.flatMap((entry) => {
        const file = record(entry)
        if (!file || typeof file.id !== 'string' || typeof file.path !== 'string' || typeof file.name !== 'string') return []
        return [{ id: file.id, path: file.path, name: file.name }]
      })
    : undefined
  const pastedSource = record(source.pastedRefs)
  const pastedRefs = pastedSource
    ? Object.fromEntries(Object.entries(pastedSource).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
    : undefined
  const command = persistedCommand(source.command)
  const use = persistedUse(source.use)
  const imageSource = record(source.image)
  const image = imageSource &&
    typeof imageSource.model === 'string' &&
    typeof imageSource.size === 'string' &&
    typeof imageSource.quality === 'string' &&
    typeof imageSource.count === 'number' && Number.isFinite(imageSource.count)
    ? {
        model: imageSource.model,
        size: imageSource.size,
        quality: imageSource.quality,
        count: Math.min(4, Math.max(1, Math.round(imageSource.count)))
      }
    : undefined
  return {
    text: source.text,
    images,
    ...(command ? { command } : {}),
    ...(use ? { use } : {}),
    ...(files ? { files } : {}),
    ...(pastedRefs ? { pastedRefs } : {}),
    ...(strings(source.history) ? { history: strings(source.history) } : {}),
    ...(image ? { image } : {})
  }
}

/** Read only the versioned shape; malformed entries are ignored, not trusted. */
export function loadComposerDrafts(storage = browserStorage()): ComposerDraftSnapshot {
  if (!storage) return EMPTY_SNAPSHOT
  try {
    const raw = storage.getItem(COMPOSER_DRAFTS_STORAGE_KEY)
    if (!raw) return EMPTY_SNAPSHOT
    const cached = snapshotCache.get(storage)
    if (cached && cached.raw === raw) {
      const links = cached.snapshot.promotedDrafts ?? {}
      return {
        drafts: { ...cached.snapshot.drafts },
        lastDraftKeys: { ...cached.snapshot.lastDraftKeys },
        ...(Object.keys(links).length > 0 ? { promotedDrafts: { ...links } } : {})
      }
    }
    const parsed = record(JSON.parse(raw))
    if (!parsed || parsed.version !== 1) return EMPTY_SNAPSHOT
    const draftSource = record(parsed.drafts) ?? {}
    const drafts: Record<string, ComposerDraft> = {}
    for (const [key, value] of Object.entries(draftSource)) {
      const draft = persistedDraft(value)
      if (key && draft) drafts[key] = draft
    }
    const lastSource = record(parsed.lastDraftKeys) ?? {}
    const lastDraftKeys = Object.fromEntries(
      Object.entries(lastSource).filter((entry): entry is [string, string] =>
        typeof entry[1] === 'string' &&
        entry[1].startsWith('draft:') &&
        !entry[1].startsWith(SIDE_DRAFT_PREFIX) &&
        !isSideSessionKey(entry[1])
      )
    )
    const promotedDrafts = Object.fromEntries(
      Object.entries(record(parsed.promotedDrafts) ?? {}).filter(
        (entry): entry is [string, string] =>
          typeof entry[1] === 'string' &&
          entry[1].startsWith('draft:') &&
          !entry[1].startsWith(SIDE_DRAFT_PREFIX) &&
          !isSideSessionKey(entry[1]) &&
          entry[1] in drafts &&
          !entry[0].startsWith('draft:')
      )
    )
    const snapshot = { drafts, lastDraftKeys, promotedDrafts }
    snapshotCache.set(storage, { raw, snapshot })
    return {
      drafts: { ...drafts },
      lastDraftKeys: { ...lastDraftKeys },
      ...(Object.keys(promotedDrafts).length > 0 ? { promotedDrafts: { ...promotedDrafts } } : {})
    }
  } catch {
    return EMPTY_SNAPSHOT
  }
}

/**
 * Save the whole draft map and each project's new-chat pointer. Under quota
 * pressure, try dropping sent history before removing unsent attachments.
 */
export function saveComposerDrafts(
  snapshot: ComposerDraftSnapshot,
  storage = browserStorage()
): DraftSaveResult {
  if (!storage) return 'failed'
  const bounded = pruneComposerDrafts(snapshot.drafts)
  const drafts: Record<string, ComposerDraft> = Object.fromEntries(
    Object.entries(bounded).map(([key, draft]) => [key, {
      ...draft,
      images: draft.images.map(({ previewUrl: _previewUrl, ...image }) => image)
    }])
  )
  const sanitizedLastDraftKeys = Object.fromEntries(
    Object.entries(snapshot.lastDraftKeys).filter(
      (entry): entry is [string, string] =>
        typeof entry[1] === 'string' &&
        entry[1].startsWith('draft:') &&
        !entry[1].startsWith(SIDE_DRAFT_PREFIX) &&
        !isSideSessionKey(entry[1])
    )
  )
  const sanitizedPromotedDrafts = Object.fromEntries(
    Object.entries(snapshot.promotedDrafts ?? {}).filter(
      (entry): entry is [string, string] =>
        typeof entry[1] === 'string' &&
        entry[1].startsWith('draft:') &&
        !entry[1].startsWith(SIDE_DRAFT_PREFIX) &&
        !isSideSessionKey(entry[1]) &&
        !entry[0].startsWith('draft:')
    )
  )
  const write = (nextDrafts: Record<string, ComposerDraft>): boolean => {
    const serialized = JSON.stringify({
      version: 1,
      drafts: nextDrafts,
      lastDraftKeys: sanitizedLastDraftKeys,
      promotedDrafts: sanitizedPromotedDrafts
    })
    const cached = snapshotCache.get(storage)
    if (cached && cached.raw === serialized) return true
    try {
      storage.setItem(COMPOSER_DRAFTS_STORAGE_KEY, serialized)
      snapshotCache.set(storage, {
        raw: serialized,
        snapshot: {
          drafts: nextDrafts,
          lastDraftKeys: { ...sanitizedLastDraftKeys },
          promotedDrafts: { ...sanitizedPromotedDrafts }
        }
      })
      return true
    } catch {
      return false
    }
  }
  if (write(drafts)) return 'saved'

  const writeWithoutHistory = (nextDrafts: Record<string, ComposerDraft>): boolean => {
    const active: Record<string, ComposerDraft> = {}
    let trimmed = false
    for (const [key, draft] of Object.entries(nextDrafts)) {
      if (isHistoryOnlyDraft(draft)) {
        trimmed = true
        continue
      }
      const { history, ...withoutHistory } = draft
      trimmed ||= history !== undefined
      active[key] = withoutHistory
    }
    return trimmed && write(active)
  }
  if (writeWithoutHistory(drafts)) return 'partial'

  const savedDrafts = loadComposerDrafts(storage).drafts
  const savedImages = new Map<string, ComposerDraftImage>()
  for (const draft of Object.values(savedDrafts)) {
    for (const image of draft.images) savedImages.set(image.id, image)
  }
  const keepSavedImages = (images: ComposerDraftImage[]) => images.filter(image => {
    const saved = savedImages.get(image.id)
    return saved?.data === image.data && saved?.mimeType === image.mimeType
  })
  if (savedImages.size > 0) {
    let kept = 0
    let removed = 0
    const partial = Object.fromEntries(Object.entries(drafts).map(([key, draft]) => {
      const images = keepSavedImages(draft.images)
      kept += images.length
      removed += draft.images.length - images.length
      return [key, { ...draft, images }]
    }))
    if (kept && removed && (write(partial) || writeWithoutHistory(partial))) return 'partial'
  }

  const textOnly = Object.fromEntries(Object.entries(drafts).map(([key, draft]) => [
    key, { ...draft, images: [] }
  ]))
  if (write(textOnly) || writeWithoutHistory(textOnly)) return 'partial'

  // Even without images, a large draft can put the whole snapshot over quota.
  // Preserve the last saved versions and commit only the updates that fit.
  let recoverable = Object.fromEntries(
    Object.entries(savedDrafts).filter(([key]) => Object.hasOwn(drafts, key))
  )
  let savedUpdate = false
  for (const [key, draft] of Object.entries(drafts)) {
    const previous = recoverable[key]
    if (previous?.text === draft.text && JSON.stringify(previous) === JSON.stringify(draft)) continue

    const { history, ...withoutHistory } = draft
    const candidates = [draft]
    if (history !== undefined) candidates.push(withoutHistory)
    const savedAttachments = keepSavedImages(draft.images)
    if (savedAttachments.length > 0 && savedAttachments.length < draft.images.length) {
      candidates.push({ ...withoutHistory, images: savedAttachments })
    }
    if (draft.images.length > 0) candidates.push({ ...withoutHistory, images: [] })
    for (const candidate of candidates) {
      const next = { ...recoverable, [key]: candidate }
      if (!write(next)) continue
      recoverable = next
      savedUpdate = true
      break
    }
  }
  return savedUpdate || write(recoverable) ? 'partial-drafts' : 'failed'
}

export function forgetLastDraftKey(
  snapshot: ComposerDraftSnapshot,
  draftKey: string
): ComposerDraftSnapshot {
  const lastDraftKeys = Object.fromEntries(
    Object.entries(snapshot.lastDraftKeys).filter(([, key]) => key !== draftKey)
  )
  return { ...snapshot, lastDraftKeys }
}

/**
 * The snapshot after the promoted draft was sent or cleared.
 *
 * The rescue copy exists for unsent work only: once the draft is empty the
 * session speaks for itself, and a restart must not resurrect a message that was
 * already sent. Drops the copy, the link and the new-chat pointer together.
 */
export function clearedPromotedDraftSnapshot(
  snapshot: ComposerDraftSnapshot,
  key: string,
  workspaceKey: string
): ComposerDraftSnapshot {
  const promotedDrafts = snapshot.promotedDrafts ?? {}
  const mirrorKey = promotedDrafts[key]
  if (!mirrorKey) return snapshot
  const drafts = { ...snapshot.drafts }
  delete drafts[mirrorKey]
  const nextLinks = { ...promotedDrafts }
  delete nextLinks[key]
  const lastDraftKeys = { ...snapshot.lastDraftKeys }
  if (lastDraftKeys[workspaceKey] === mirrorKey) delete lastDraftKeys[workspaceKey]
  return { drafts, lastDraftKeys, promotedDrafts: nextLinks }
}

/**
 * The snapshot after a draft chat was given a session file.
 *
 * Focusing the composer starts Pi, which writes a session file for the draft
 * chat and promotes the draft to that key. The empty session never reaches the
 * session index, so the copy under the draft key is what a launch can reopen;
 * `updateDraft` keeps that copy current through the link recorded here. The
 * new-chat pointer only accepts `draft:` keys, which is why the copy stays under
 * the old id.
 */
export function promotedDraftSnapshot(
  snapshot: ComposerDraftSnapshot,
  from: string,
  to: string,
  workspaceKey: string
): ComposerDraftSnapshot {
  const promoted = snapshot.drafts[to]
  const promotedDrafts = { ...(snapshot.promotedDrafts ?? {}), [to]: from }
  const lastDraftKeys = { ...snapshot.lastDraftKeys, [workspaceKey]: from }
  if (!composerDraftHasContent(promoted)) {
    // Nothing has been typed yet: the link waits for the first keystroke, which
    // mirrors it under the draft key. The pointer already names that draft, so a
    // launch reopens it instead of a brand-new one.
    return { drafts: snapshot.drafts, lastDraftKeys, promotedDrafts }
  }
  return {
    drafts: { ...snapshot.drafts, [from]: promoted },
    lastDraftKeys,
    promotedDrafts
  }
}
