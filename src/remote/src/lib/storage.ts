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

/** The last transcript on screen, so an offline launch still shows something. */
export function loadCachedTranscript(key: string): ThreadItem[] | null {
  const cache = readJson<TranscriptCache>(STORAGE_KEYS.transcript, {})
  const entry = cache[key]
  return Array.isArray(entry?.items) && entry.items.length > 0 ? entry.items : null
}

export function cacheTranscript(key: string, items: ThreadItem[]): void {
  if (items.length === 0) return
  const cache = readJson<TranscriptCache>(STORAGE_KEYS.transcript, {})
  let serialized: string
  try {
    serialized = JSON.stringify(items)
  } catch {
    return
  }
  if (serialized.length > MAX_TRANSCRIPT_CHARS) return
  cache[key] = { key, savedAt: Date.now(), items }
  const keys = Object.keys(cache).sort((left, right) => cache[left].savedAt - cache[right].savedAt)
  for (const stale of keys.slice(0, Math.max(0, keys.length - MAX_CACHED_TRANSCRIPTS))) {
    delete cache[stale]
  }
  writeJson(STORAGE_KEYS.transcript, cache)
}

export function dropCachedTranscript(key: string): void {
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
