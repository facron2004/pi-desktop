/**
 * Everything the phone keeps between launches.
 *
 * A mobile browser can be killed at any moment — the OS reclaims a backgrounded
 * tab, the user closes the app, the network is gone when it reopens. The token,
 * the drafts, what the reader has already seen and the last conversation on
 * screen therefore have to survive a cold start, and they are small and
 * bounded. Nothing here throws: a full or disabled localStorage must degrade
 * to "the app works but forgets", never to a blank page.
 */
import type { ThreadItem } from '@renderer/lib/thread'
import { parseRoute, type Route } from './route'

const PREFIX = 'pi-remote.'

export const STORAGE_KEYS = {
  token: `${PREFIX}token`,
  deviceName: `${PREFIX}device-name`,
  drafts: `${PREFIX}drafts.v1`,
  seen: `${PREFIX}seen.v1`,
  transcript: `${PREFIX}transcript.v1`,
  route: `${PREFIX}route.v1`,
  installHint: `${PREFIX}install-hint.v1`
} as const

/** Beyond this many conversations the cached transcripts are dropped oldest-first. */
const MAX_CACHED_TRANSCRIPTS = 3
/** One conversation's cache is bounded so a long build log cannot fill the quota. */
const MAX_TRANSCRIPT_CHARS = 180_000
const MAX_DRAFT_CHARS = 20_000
const MAX_DRAFT_ENTRIES = 40

type DraftMap = Record<string, string>
type SeenMap = Record<string, number>

interface TranscriptEntry {
  key: string
  savedAt: number
  items: ThreadItem[]
}

type TranscriptCache = Record<string, TranscriptEntry>

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return fallback
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // Quota, private mode, a disabled store: forgetting is the graceful failure.
    forget(key)
  }
}

function readText(key: string): string {
  try {
    return localStorage.getItem(key) ?? ''
  } catch {
    return ''
  }
}

function writeText(key: string, value: string): void {
  try {
    localStorage.setItem(key, value)
  } catch {
    forget(key)
  }
}

function forget(key: string): void {
  try {
    localStorage.removeItem(key)
  } catch {
    /* nothing left to do */
  }
}

export function readToken(): string {
  return readText(STORAGE_KEYS.token)
}

export function writeToken(token: string): void {
  writeText(STORAGE_KEYS.token, token)
}

export function clearToken(): void {
  forget(STORAGE_KEYS.token)
}

export function readDeviceName(): string {
  return readText(STORAGE_KEYS.deviceName)
}

export function writeDeviceName(name: string): void {
  writeText(STORAGE_KEYS.deviceName, name)
}

export function loadDrafts(): DraftMap {
  const stored = readJson<DraftMap>(STORAGE_KEYS.drafts, {})
  const drafts: DraftMap = {}
  for (const [key, value] of Object.entries(stored)) {
    if (typeof value === 'string' && value) drafts[key] = value.slice(0, MAX_DRAFT_CHARS)
  }
  return drafts
}

export function saveDrafts(drafts: DraftMap): void {
  const entries = Object.entries(drafts).filter(([, value]) => value.trim().length > 0)
  // Newest entries last: trimming from the front keeps the conversations the
  // reader touched most recently.
  const trimmed = entries.slice(Math.max(0, entries.length - MAX_DRAFT_ENTRIES))
  writeJson(STORAGE_KEYS.drafts, Object.fromEntries(trimmed.map(([key, value]) => [key, value.slice(0, MAX_DRAFT_CHARS)])))
}

export function loadSeen(): SeenMap {
  return readJson<SeenMap>(STORAGE_KEYS.seen, {})
}

export function saveSeen(seen: SeenMap): void {
  writeJson(STORAGE_KEYS.seen, seen)
}

/**
 * How long a transcript may wait in memory before it is written.
 *
 * The cache used to be written once per animation frame, and writing it means
 * parsing the whole record, re-serializing the conversation and copying the
 * result into `localStorage` — measured at 0.65 ms for a 47 KB transcript and
 * 2.13 ms at 113 KB, every frame, on a phone. The store is the truth and this
 * is only what an offline launch reads, so a burst of frames now costs at most
 * one write, and the last text is at most this long behind when the tab dies.
 */
const TRANSCRIPT_WRITE_DELAY_MS = 800

/** Transcripts waiting for the next write, newest state per conversation. */
const pendingTranscripts = new Map<string, ThreadItem[]>()
type TranscriptTimer = ReturnType<typeof globalThis.setTimeout>
let transcriptFlushTimer: TranscriptTimer | null = null
let lifecycleArmed = false

/**
 * Write what is waiting before the page goes away.
 *
 * A backgrounded tab stops painting, so the last frame's items would otherwise
 * wait for a timer the OS may never run.
 */
function armTranscriptLifecycle(): void {
  if (lifecycleArmed || typeof document === 'undefined') return
  lifecycleArmed = true
  const flush = () => flushTranscriptCache()
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flush()
  })
  if (typeof window !== 'undefined') window.addEventListener('pagehide', flush)
}

function scheduleTranscriptFlush(): void {
  armTranscriptLifecycle()
  if (transcriptFlushTimer !== null) return
  const timer = globalThis.setTimeout(() => {
    transcriptFlushTimer = null
    flushTranscriptCache()
  }, TRANSCRIPT_WRITE_DELAY_MS)
  // A held timer must not keep a headless run alive (the perf gate's node
  // process); a browser timer is a number and has no `unref`.
  ;(timer as unknown as { unref?: () => void }).unref?.()
  transcriptFlushTimer = timer
}

/**
 * Write every transcript waiting in memory, once.
 *
 * Exported for the lifecycle listeners above and for the perf gate: it is the
 * one door the cache is written through, so a burst of `cacheTranscript` calls
 * costs one parse, one serialization and one `setItem`.
 */
export function flushTranscriptCache(): void {
  if (transcriptFlushTimer !== null) {
    globalThis.clearTimeout(transcriptFlushTimer)
    transcriptFlushTimer = null
  }
  if (pendingTranscripts.size === 0) return
  const waiting = [...pendingTranscripts]
  pendingTranscripts.clear()
  const cache = readJson<TranscriptCache>(STORAGE_KEYS.transcript, {})
  let changed = false
  for (const [key, items] of waiting) {
    if (items.length === 0) continue
    let serialized: string
    try {
      serialized = JSON.stringify(items)
    } catch {
      continue
    }
    if (serialized.length > MAX_TRANSCRIPT_CHARS) continue
    cache[key] = { key, savedAt: Date.now(), items }
    changed = true
  }
  if (!changed) return
  const keys = Object.keys(cache).sort((left, right) => cache[left].savedAt - cache[right].savedAt)
  for (const stale of keys.slice(0, Math.max(0, keys.length - MAX_CACHED_TRANSCRIPTS))) {
    delete cache[stale]
  }
  writeJson(STORAGE_KEYS.transcript, cache)
}

/** The last transcript on screen, so an offline launch still shows something. */
export function loadCachedTranscript(key: string): ThreadItem[] | null {
  // A conversation that has not been flushed yet is fresher than the record.
  const waiting = pendingTranscripts.get(key)
  if (waiting) return waiting.length > 0 ? waiting : null
  const cache = readJson<TranscriptCache>(STORAGE_KEYS.transcript, {})
  const entry = cache[key]
  return Array.isArray(entry?.items) && entry.items.length > 0 ? entry.items : null
}

/**
 * Remember the transcript a burst of frames produced.
 *
 * The call is cheap on purpose: it records the reference and arms the timer.
 * The expensive half (serializing and writing) happens in
 * `flushTranscriptCache`, once per burst instead of once per frame.
 */
export function cacheTranscript(key: string, items: ThreadItem[]): void {
  if (items.length === 0) return
  pendingTranscripts.set(key, items)
  scheduleTranscriptFlush()
}

export function dropCachedTranscript(key: string): void {
  pendingTranscripts.delete(key)
  const cache = readJson<TranscriptCache>(STORAGE_KEYS.transcript, {})
  if (!(key in cache)) return
  delete cache[key]
  writeJson(STORAGE_KEYS.transcript, cache)
}

/** Where the app was, so a launch from the home screen returns there. */
export function readLastRoute(): Route | null {
  const raw = readText(STORAGE_KEYS.route)
  if (!raw) return null
  const route = parseRoute(raw)
  return route.view === 'pair' ? null : route
}

export function writeLastRoute(route: Route): void {
  if (route.view === 'pair') return
  writeText(STORAGE_KEYS.route, routeToHash(route))
}

function routeToHash(route: Route): string {
  if (route.view === 'project') return `#/p/${encodeURIComponent(route.workspaceId)}`
  if (route.view === 'conversation') {
    return `#/p/${encodeURIComponent(route.workspaceId)}/s/${encodeURIComponent(route.sessionId)}`
  }
  return '#/'
}

export function readInstallHintDismissed(): boolean {
  return readText(STORAGE_KEYS.installHint) === 'dismissed'
}

export function dismissInstallHint(): void {
  writeText(STORAGE_KEYS.installHint, 'dismissed')
}
