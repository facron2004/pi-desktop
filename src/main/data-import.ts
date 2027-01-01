import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, lstat, open, readFile, readdir, rename, rm, stat, writeFile, type FileHandle } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type {
  ImportFailure,
  ImportProgress,
  ImportRequest,
  ImportResult,
  ImportScanResult,
  ImportSessionInfo,
  ImportSkipReason,
  ImportSourceId,
  ImportSourceSummary
} from '@shared/types'
import {
  IMPORT_CONTENT_BYTES_LIMIT,
  IMPORT_MESSAGE_LIMIT,
  IMPORT_TEXT_CHARS_LIMIT
} from '@shared/import-limits'
import { encodeWorkspaceDir, readJsonlLines } from './sessions'
import { isBlockedWindowsExternalPath } from './workspace-files'

/**
 * Conversation import from other coding agents.
 *
 * Claude Code and Codex keep their transcripts as JSONL but with different
 * trees, duplicate records and tool traffic. This module reads them locally,
 * keeps only the user-visible conversation, and writes a new Pi v3 session
 * file — the format the sidebar lists and Pi can resume. The source store is
 * never written, and an import never overwrites an existing Pi session.
 *
 * The renderer only ever names a source and opaque ids from the last scan. A
 * path from the renderer is never accepted, and the scan itself is held in
 * memory here rather than being handed back as filesystem paths.
 */
export interface DataImportPaths {
  userData: string
  /** Pi's session root (`resolveSessionRoot()`), not the external chat folder. */
  sessionRoot: string
  /** The folder a projectless chat runs in. */
  projectlessRoot: string
  claudeRoot?: string
  codexRoot?: string
}

interface ImportLedgerEntry {
  source: ImportSourceId
  sourceId: string
  target: string
  importedAt: number
  bytes: number
}

interface ImportLedger {
  version: 1
  entries: Record<string, ImportLedgerEntry>
}

interface ScanFile {
  id: string
  file: string
  bytes: number
  modifiedAt: number
}

interface ScannedSession extends ScanFile {
  source: ImportSourceId
  title: string
  imported: boolean
}

interface PiContentText {
  type: 'text'
  text: string
}
interface PiContentThinking {
  type: 'thinking'
  thinking: string
}
interface PiContentImage {
  type: 'image'
  data: string
  mimeType: string
}
type PiContentBlock = PiContentText | PiContentThinking | PiContentImage

interface PiUsage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  totalTokens: number
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number }
}

interface PiUserMessage {
  role: 'user'
  timestamp: number
  content: string | PiContentBlock[]
}

interface PiAssistantMessage {
  role: 'assistant'
  timestamp: number
  content: PiContentBlock[]
  api: string
  provider: string
  model: string
  usage: PiUsage
  stopReason: string
}

type PiMessage = PiUserMessage | PiAssistantMessage

interface ConvertedSession {
  messages: PiMessage[]
  title: string
  cwd: string
  createdAt: number
  truncated: boolean
}

/** One source file bigger than this is refused rather than held in memory twice. */
const MAX_SOURCE_BYTES = 256 * 1024 * 1024
/** A single JSONL line over this is a base64 payload we are not going to parse. */
const MAX_SOURCE_LINE = 16 * 1024 * 1024
const MAX_MESSAGES = IMPORT_MESSAGE_LIMIT
const MAX_OUTPUT_BYTES = IMPORT_CONTENT_BYTES_LIMIT
const MAX_TEXT_CHARS = IMPORT_TEXT_CHARS_LIMIT
const MAX_IMAGE_BYTES = 1_500_000
const MAX_IMAGES = 8
const MAX_SCANNED_SESSIONS = 5_000
/** How many source sessions the page's list shows and the ledger scans. */
const MAX_KNOWN_SESSIONS = 400
/** Title hints cost two bounded reads; only the newest listed rows need one. */
const MAX_TITLE_HINTS = 60
const MAX_TITLE_HEAD = 96 * 1024
/** Codex puts its instructions and developer context before the first prompt. */
const MAX_CODEX_TITLE_HEAD = 768 * 1024
const MAX_TITLE_TAIL = 64 * 1024
const LEDGER_VERSION = 1
const LEDGER_MAX_ENTRIES = 20_000

const SOURCES: readonly ImportSourceId[] = ['claude-code', 'codex']

/** The scan is the only place a source path exists; runImport consumes its ids. */
const lastScan = new Map<string, ScannedSession>()
/** A title hint costs bounded reads; a repeated scan of an unchanged file is free. */
const titleHints = new Map<string, { signature: string; title: string }>()
let importRunning = false

export function importSourceRoot(source: ImportSourceId, paths: DataImportPaths): string {
  if (source === 'claude-code') {
    if (paths.claudeRoot?.trim()) return path.resolve(paths.claudeRoot.trim())
    const config = process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), '.claude')
    return path.join(config, 'projects')
  }
  if (paths.codexRoot?.trim()) return path.resolve(paths.codexRoot.trim())
  const home = process.env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex')
  return path.join(home, 'sessions')
}

function scanKey(source: ImportSourceId, id: string): string {
  return `${source}:${id}`
}

function parseRecord(line: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(line)
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function asNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function normalizeText(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function fallbackTitle(name: string, modifiedAt: number): string {
  const date = new Date(Number.isFinite(modifiedAt) ? modifiedAt : Date.now())
    .toISOString()
    .slice(0, 10)
  return `${name} · ${date}`
}

function cleanTitle(text: string): string {
  return normalizeText(text).slice(0, 80)
}

/** Command wrappers and injected context are not things the reader typed. */
function cleanUserText(raw: string): string {
  let text = raw.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
  text = text.trim()
  if (
    /^<(command-name|command-message|command-args|local-command-stdout|local-command-stderr|bash-input|bash-stdout|bash-stderr|task-notification)\b/i.test(
      text
    )
  ) {
    return ''
  }
  return text
}

const CONTEXT_MARKERS =
  /<\s*(codex_internal_context|environment_context|user_instructions|external_goal_objective|turn_aborted|user_shell_command)\b/i
const AGENTS_INSTRUCTIONS = /^\s*#\s*AGENTS\.md instructions\b/im

function hasContextMarker(text: string): boolean {
  return CONTEXT_MARKERS.test(text) || AGENTS_INSTRUCTIONS.test(text)
}

function zeroUsage(): PiUsage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
  }
}

function contentBytes(content: unknown): number {
  try {
    return JSON.stringify(content).length
  } catch {
    return MAX_OUTPUT_BYTES + 1
  }
}

// ---------------------------------------------------------------------------
// The ledger
// ---------------------------------------------------------------------------

function ledgerPath(userData: string): string {
  return path.join(path.resolve(userData), 'data-imports.json')
}

function emptyLedger(): ImportLedger {
  return { version: LEDGER_VERSION, entries: {} }
}

async function readLedger(userData: string): Promise<ImportLedger> {
  try {
    const raw = JSON.parse(await readFile(ledgerPath(userData), 'utf8')) as unknown
    const record = asRecord(raw)
    const entries = asRecord(record?.entries)
    if (!record || record.version !== LEDGER_VERSION || !entries) return emptyLedger()
    const ledger = emptyLedger()
    for (const [key, value] of Object.entries(entries)) {
      const entry = asRecord(value)
      if (
        !entry ||
        (entry.source !== 'claude-code' && entry.source !== 'codex') ||
        typeof entry.sourceId !== 'string' ||
        typeof entry.target !== 'string' ||
        !path.isAbsolute(entry.target)
      ) {
        continue
      }
      ledger.entries[key] = {
        source: entry.source,
        sourceId: entry.sourceId,
        target: entry.target,
        importedAt: asNumber(entry.importedAt),
        bytes: asNumber(entry.bytes)
      }
    }
    return ledger
  } catch {
    // A missing or unreadable ledger means nothing has been recorded; it must
    // not make the import fail. The file is replaced atomically on the next
    // successful write.
    return emptyLedger()
  }
}

async function writeLedger(userData: string, ledger: ImportLedger): Promise<void> {
  const entries = Object.entries(ledger.entries)
  if (entries.length > LEDGER_MAX_ENTRIES) {
    entries
      .sort((left, right) => left[1].importedAt - right[1].importedAt)
      .slice(0, entries.length - LEDGER_MAX_ENTRIES)
      .forEach(([key]) => delete ledger.entries[key])
  }
  const directory = path.resolve(userData)
  const target = ledgerPath(directory)
  await mkdir(directory, { recursive: true })
  const temporary = `${target}.${process.pid}.tmp`
  await writeFile(temporary, `${JSON.stringify(ledger)}\n`, 'utf8')
  await rename(temporary, target)
}

async function fileExists(target: string): Promise<boolean> {
  try {
    return (await lstat(target)).isFile()
  } catch {
    return false
  }
}

async function isDirectory(target: string): Promise<boolean> {
  try {
    // `stat` follows a directory link: a project opened through a junction is
    // still the project the session ran in, and the app's own workspace check
    // accepts it. The storage walk is where links are deliberately not followed.
    return (await stat(target)).isDirectory()
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

const SCAN_CONCURRENCY = 16
const STAT_BATCH_SIZE = 512

interface CandidateScanFile {
  id: string
  file: string
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  let cursor = 0
  const count = Math.min(concurrency, items.length)
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (cursor < items.length) {
        const index = cursor++
        results[index] = await worker(items[index], index)
      }
    })
  )
  return results
}

async function statScanCandidates(candidates: readonly CandidateScanFile[]): Promise<ScanFile[]> {
  const files: ScanFile[] = []
  for (let offset = 0; offset < candidates.length && files.length < MAX_SCANNED_SESSIONS; offset += STAT_BATCH_SIZE) {
    const batch = candidates.slice(offset, offset + STAT_BATCH_SIZE)
    const results = await mapWithConcurrency(batch, SCAN_CONCURRENCY, async (candidate): Promise<ScanFile | null> => {
      try {
        const stats = await lstat(candidate.file)
        if (!stats.isFile() || stats.size === 0) return null
        return {
          id: candidate.id,
          file: candidate.file,
          bytes: stats.size,
          modifiedAt: stats.mtimeMs
        }
      } catch {
        return null
      }
    })
    for (const item of results) {
      if (!item) continue
      files.push(item)
      if (files.length >= MAX_SCANNED_SESSIONS) break
    }
  }
  return files
}

async function listClaudeSessions(root: string): Promise<ScanFile[]> {
  let projects
  try {
    projects = await readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
  const projectDirs = projects
    .filter((project) => project.isDirectory() && !project.isSymbolicLink())
    .map((project) => path.join(root, project.name))

  const perProject = await mapWithConcurrency(projectDirs, SCAN_CONCURRENCY, async (projectDir): Promise<CandidateScanFile[]> => {
    let entries
    try {
      entries = await readdir(projectDir, { withFileTypes: true })
    } catch {
      return []
    }
    const found: CandidateScanFile[] = []
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue
      // Subagent traffic is a separate transcript, not part of the conversation.
      if (entry.name.startsWith('agent-')) continue
      found.push({
        id: entry.name.slice(0, -'.jsonl'.length),
        file: path.join(projectDir, entry.name)
      })
    }
    return found
  })

  const candidates: CandidateScanFile[] = []
  for (const list of perProject) {
    for (const item of list) candidates.push(item)
  }
  return statScanCandidates(candidates)
}

async function listCodexSessions(root: string): Promise<ScanFile[]> {
  const walk = async (directory: string, depth: number): Promise<CandidateScanFile[]> => {
    if (depth > 5) return []
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch {
      return []
    }
    const chunks = await mapWithConcurrency(entries, SCAN_CONCURRENCY, async (entry): Promise<CandidateScanFile[]> => {
      if (entry.isSymbolicLink()) return []
      const full = path.join(directory, entry.name)
      if (entry.isDirectory()) return walk(full, depth + 1)
      if (!entry.isFile() || !entry.name.startsWith('rollout-') || !entry.name.endsWith('.jsonl')) {
        return []
      }
      return [{ id: entry.name.slice(0, -'.jsonl'.length), file: full }]
    })
    const candidates: CandidateScanFile[] = []
    for (const chunk of chunks) {
      for (const item of chunk) candidates.push(item)
    }
    return candidates
  }
  const candidates = await walk(root, 0)
  return statScanCandidates(candidates)
}

/** Read a bounded byte window from an open handle without loading the rest of a 100 MB file. */
async function readHandleWindow(handle: FileHandle, start: number, length: number): Promise<string> {
  if (length <= 0) return ''
  try {
    // A file read may answer fewer bytes than were asked for (a network drive, a
    // filter driver); the window is a range, so keep reading until it is filled
    // or the file ends. One `read` used to leave the tail of a title window gone.
    const buffer = Buffer.alloc(length)
    let filled = 0
    while (filled < length) {
      const { bytesRead } = await handle.read(buffer, filled, length - filled, start + filled)
      if (bytesRead === 0) break
      filled += bytesRead
    }
    return buffer.subarray(0, filled).toString('utf8')
  } catch {
    return ''
  }
}

function claudePromptText(record: Record<string, unknown>): string {
  const message = asRecord(record.message)
  if (!message) return ''
  const raw = message.content
  if (typeof raw === 'string') return cleanUserText(raw)
  if (!Array.isArray(raw)) return ''
  for (const block of raw) {
    const typed = asRecord(block)
    if (typed?.type === 'text' && typeof typed.text === 'string') {
      const text = cleanUserText(typed.text)
      if (text) return text
    }
  }
  return ''
}

function codexJoinText(content: unknown, kinds: readonly string[]): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const raw of content) {
    const block = asRecord(raw)
    if (!block || typeof block.text !== 'string') continue
    if (kinds.length && !kinds.includes(String(block.type))) continue
    parts.push(block.text)
  }
  const joined = parts.join('\n\n')
  // The input layer marks an attached image with a literal `<image …>` tag; it
  // is a carrier, not words the reader typed.
  return kinds.includes('input_text') ? joined.replace(/<image\b[^>]*>/gi, '').trim() : joined
}

function codexReasoningText(payload: Record<string, unknown>): string {
  const summary = payload.summary
  if (typeof summary === 'string') return summary.trim()
  if (!Array.isArray(summary)) return ''
  const parts: string[] = []
  for (const raw of summary) {
    const block = asRecord(raw)
    if (block?.type === 'summary_text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n\n').trim()
}

async function readTitleHint(
  file: string,
  source: ImportSourceId,
  modifiedAt: number,
  bytes: number
): Promise<string> {
  const fallback = fallbackTitle(source === 'claude-code' ? 'Claude Code' : 'Codex', modifiedAt)
  const signature = `${bytes}:${modifiedAt}`
  const cached = titleHints.get(file)
  if (cached?.signature === signature) return cached.title
  const size = bytes
  const headBytes = source === 'claude-code' ? MAX_TITLE_HEAD : MAX_CODEX_TITLE_HEAD
  const windows: Array<{ start: number; length: number; first: boolean }> = [
    { start: 0, length: Math.min(headBytes, size), first: true }
  ]
  if (size > headBytes) {
    windows.push({ start: Math.max(0, size - MAX_TITLE_TAIL), length: MAX_TITLE_TAIL, first: false })
  }
  let metadataTitle = ''
  let firstPrompt = ''
  let firstAssistant = ''
  let handle: FileHandle | undefined
  try {
    handle = await open(file, 'r')
  } catch {
    handle = undefined
  }
  if (handle) {
    try {
      for (const window of windows) {
        // Codex titles never use metadataTitle; once the head window yielded a
        // prompt, the tail window cannot change the chosen title.
        if (!window.first && source === 'codex' && firstPrompt) break
        const text = await readHandleWindow(handle, window.start, window.length)
        for (const line of text.split('\n')) {
          if (!line.trim()) continue
          const record = parseRecord(line)
          if (!record) continue
          if (source === 'claude-code') {
            const type = typeof record.type === 'string' ? record.type : ''
            if (type === 'custom-title' && typeof record.customTitle === 'string') {
              metadataTitle = record.customTitle
            } else if (type === 'ai-title' && typeof record.aiTitle === 'string') {
              metadataTitle = record.aiTitle
            } else if (type === 'summary' && typeof record.summary === 'string' && !metadataTitle) {
              metadataTitle = record.summary
            }
            if (window.first && !firstPrompt && type === 'user' && record.isMeta !== true) {
              firstPrompt = claudePromptText(record)
            }
          } else {
            const payload = asRecord(record.payload)
            if (!payload) continue
            if (record.type === 'event_msg') {
              if (payload.type === 'item_completed') {
                const item = asRecord(payload.item)
                if (item?.type === 'UserMessage' && !firstPrompt) {
                  firstPrompt = codexJoinText(item.content, ['text', 'input_text'])
                }
              } else if (payload.type === 'user_message' && typeof payload.message === 'string' && !firstPrompt) {
                firstPrompt = payload.message
              }
            } else if (
              record.type === 'response_item' &&
              payload.type === 'message' &&
              payload.role === 'user' &&
              !firstPrompt
            ) {
              const text = codexJoinText(payload.content, ['input_text'])
              if (text && !hasContextMarker(text)) firstPrompt = text
            } else if (
              record.type === 'response_item' &&
              payload.type === 'message' &&
              payload.role === 'assistant' &&
              !firstAssistant
            ) {
              firstAssistant = codexJoinText(payload.content, ['output_text'])
            }
          }
        }
      }
    } finally {
      await handle.close().catch(() => {})
    }
  }
  const title = cleanTitle(metadataTitle || firstPrompt || firstAssistant) || fallback
  if (titleHints.size > 2_000) titleHints.clear()
  titleHints.set(file, { signature, title })
  return title
}

// ---------------------------------------------------------------------------
// Claude Code conversion
// ---------------------------------------------------------------------------

interface ClaudeNode {
  parent: string | null
}

function claudeTimestamp(record: Record<string, unknown>, fallback: number): number {
  const message = asRecord(record.message)
  const nested = asNumber(message?.timestamp)
  if (nested > 0) return nested
  const parsed = typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : NaN
  return Number.isFinite(parsed) ? parsed : fallback
}

function claudeImage(block: Record<string, unknown>, state: { truncated: boolean }): PiContentImage | null {
  const source = asRecord(block.source)
  if (!source || source.type !== 'base64') return null
  const data = typeof source.data === 'string' ? source.data : ''
  if (!data) return null
  if (data.length * 0.75 > MAX_IMAGE_BYTES) {
    state.truncated = true
    return null
  }
  const mimeType = typeof source.media_type === 'string' ? source.media_type : 'image/png'
  return { type: 'image', data, mimeType }
}

function claudeUserMessage(
  record: Record<string, unknown>,
  fallbackTimestamp: number,
  state: { truncated: boolean }
): PiUserMessage | null {
  if (record.isMeta === true) return null
  const message = asRecord(record.message)
  if (!message) return null
  const raw = message.content
  let text = ''
  const images: PiContentImage[] = []
  if (typeof raw === 'string') {
    text = cleanUserText(raw)
  } else if (Array.isArray(raw)) {
    const pieces: string[] = []
    for (const block of raw) {
      const typed = asRecord(block)
      if (!typed) continue
      if (typed.type === 'text' && typeof typed.text === 'string') {
        const clean = cleanUserText(typed.text)
        if (clean) pieces.push(clean)
      } else if (typed.type === 'image') {
        if (images.length >= MAX_IMAGES) {
          state.truncated = true
          continue
        }
        const image = claudeImage(typed, state)
        if (image) images.push(image)
      }
    }
    text = pieces.join('\n\n')
  }
  if (!text && images.length === 0) return null
  if (text.length > MAX_TEXT_CHARS) {
    text = text.slice(0, MAX_TEXT_CHARS)
    state.truncated = true
  }
  const content: string | PiContentBlock[] = images.length
    ? [...(text ? [{ type: 'text' as const, text }] : []), ...images]
    : text
  return { role: 'user', timestamp: claudeTimestamp(record, fallbackTimestamp), content }
}

function claudeUsage(value: unknown): PiUsage {
  const usage = asRecord(value)
  const input = asNumber(usage?.input_tokens)
  const output = asNumber(usage?.output_tokens)
  const cacheRead = asNumber(usage?.cache_read_input_tokens)
  const cacheWrite = asNumber(usage?.cache_creation_input_tokens)
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: input + output + cacheRead + cacheWrite,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
  }
}

function claudeAssistantMessage(
  records: readonly Record<string, unknown>[],
  fallbackTimestamp: number,
  state: { truncated: boolean }
): PiAssistantMessage | null {
  const blocks: PiContentBlock[] = []
  let model = ''
  let usage = zeroUsage()
  let timestamp = 0
  for (const record of records) {
    const message = asRecord(record.message)
    if (!message) continue
    if (!timestamp) timestamp = claudeTimestamp(record, fallbackTimestamp)
    if (!model && typeof message.model === 'string') model = message.model
    if (message.usage) usage = claudeUsage(message.usage)
    const content = message.content
    const push = (block: PiContentBlock): void => {
      blocks.push(block)
    }
    if (typeof content === 'string') {
      if (content.trim()) {
        if (content.length > MAX_TEXT_CHARS) state.truncated = true
        push({ type: 'text', text: content.slice(0, MAX_TEXT_CHARS) })
      }
      continue
    }
    if (!Array.isArray(content)) continue
    for (const raw of content) {
      const block = asRecord(raw)
      if (!block) continue
      if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        let text = block.text
        if (text.length > MAX_TEXT_CHARS) {
          text = text.slice(0, MAX_TEXT_CHARS)
          state.truncated = true
        }
        push({ type: 'text', text })
      } else if (
        block.type === 'thinking' &&
        typeof block.thinking === 'string' &&
        block.thinking.trim() &&
        block.redacted !== true
      ) {
        let thinking = block.thinking
        if (thinking.length > MAX_TEXT_CHARS) {
          thinking = thinking.slice(0, MAX_TEXT_CHARS)
          state.truncated = true
        }
        push({ type: 'thinking', thinking })
      }
      // Tool calls, tool results and assistant images are deliberately not
      // carried: a Pi assistant message is text and thinking, and a tool call
      // without its execution would read as work that never ran.
    }
  }
  if (blocks.length === 0) return null
  return {
    role: 'assistant',
    timestamp: timestamp || fallbackTimestamp,
    content: blocks,
    api: 'anthropic-messages',
    provider: 'anthropic',
    model: model || 'claude',
    usage,
    stopReason: 'stop'
  }
}

async function convertClaude(
  file: string,
  paths: DataImportPaths
): Promise<ConvertedSession | null> {
  const stats = await lstat(file)
  if (stats.size > MAX_SOURCE_BYTES) {
    throw new Error('The session file is too large to import.')
  }
  const limit = stats.size + 1
  const nodes = new Map<string, ClaudeNode>()
  const parents = new Set<string>()
  let lastUuid = ''
  let metadataTitle = ''
  let firstPrompt = ''
  let cwd = ''
  let createdAt = 0
  let sourceTruncated = false
  const fallbackTimestamp = stats.mtimeMs

  for await (const line of readJsonlLines(file, limit)) {
    if (line.length > MAX_SOURCE_LINE) {
      // The record's content is not parseable within the budget, but the tree
      // still needs its uuid/parent so one huge tool result cannot sever the
      // active branch and drop every earlier message.
      sourceTruncated = true
      const uuid = /"uuid"\s*:\s*"([^"]+)"/.exec(line)?.[1]
      if (uuid && !nodes.has(uuid)) {
        const parent = /"parentUuid"\s*:\s*(?:"([^"]+)"|null)/.exec(line)?.[1] ?? null
        nodes.set(uuid, { parent })
        if (parent) parents.add(parent)
        lastUuid = uuid
      }
      continue
    }
    const record = parseRecord(line)
    if (!record || record.isSidechain === true) continue
    const type = typeof record.type === 'string' ? record.type : ''
    if (type === 'custom-title' && typeof record.customTitle === 'string') metadataTitle = record.customTitle
    else if (type === 'ai-title' && typeof record.aiTitle === 'string') metadataTitle = record.aiTitle
    else if (type === 'summary' && typeof record.summary === 'string' && !metadataTitle) metadataTitle = record.summary
    if (typeof record.cwd === 'string' && record.cwd.trim() && !cwd) cwd = record.cwd
    if (!createdAt) {
      const parsed = typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : NaN
      if (Number.isFinite(parsed)) createdAt = parsed
    }
    if (!firstPrompt && type === 'user' && record.isMeta !== true) {
      const prompt = claudePromptText(record)
      if (prompt) firstPrompt = prompt
    }
    const uuid = typeof record.uuid === 'string' ? record.uuid : ''
    if (!uuid || nodes.has(uuid)) continue
    const parent = typeof record.parentUuid === 'string' ? record.parentUuid : null
    nodes.set(uuid, { parent })
    if (parent) parents.add(parent)
    lastUuid = uuid
  }

  let leaf = ''
  for (const [uuid] of nodes) {
    if (!parents.has(uuid)) leaf = uuid
  }
  if (!leaf) leaf = lastUuid
  const chain: string[] = []
  const seen = new Set<string>()
  let cursor: string | null = leaf || null
  while (cursor && nodes.has(cursor) && !seen.has(cursor) && chain.length < 8_000) {
    seen.add(cursor)
    chain.push(cursor)
    cursor = nodes.get(cursor)?.parent ?? null
  }
  // The walk stopped before the root: the oldest part of the branch is not
  // carried, and the import must say so rather than look complete.
  if (cursor && nodes.has(cursor)) sourceTruncated = true
  chain.reverse()
  const chainSet = chain.length > 0 ? new Set(chain) : null

  const ordered: Record<string, unknown>[] = []
  const byUuid = new Map<string, Record<string, unknown>>()
  for await (const line of readJsonlLines(file, limit)) {
    if (line.length > MAX_SOURCE_LINE) {
      sourceTruncated = true
      continue
    }
    const record = parseRecord(line)
    if (!record || record.isSidechain === true) continue
    const type = record.type
    if (chainSet) {
      const uuid = typeof record.uuid === 'string' ? record.uuid : ''
      if (!uuid || !chainSet.has(uuid) || byUuid.has(uuid)) continue
      byUuid.set(uuid, record)
    } else if (type === 'user' || type === 'assistant') {
      // A file with no tree (only metadata) cannot have a branch; keep the
      // visible records in file order rather than importing nothing.
      ordered.push(record)
    }
  }
  if (chainSet) {
    for (const uuid of chain) {
      const record = byUuid.get(uuid)
      if (record) ordered.push(record)
    }
  }
  // The header names the folder the active branch actually ran in. A file can
  // carry records from several roots, and the first record in file order is
  // not necessarily the branch the reader sees.
  let chainCwd = ''
  let chainCreatedAt = 0
  for (const record of ordered) {
    if (!chainCwd && typeof record.cwd === 'string' && record.cwd.trim()) chainCwd = record.cwd
    if (!chainCreatedAt) {
      const parsed = typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : NaN
      if (Number.isFinite(parsed)) chainCreatedAt = parsed
    }
    if (chainCwd && chainCreatedAt) break
  }

  type Unit =
    | { kind: 'user'; record: Record<string, unknown> }
    | { kind: 'assistant'; id: string; records: Record<string, unknown>[] }
  const units: Unit[] = []
  const assistantIndex = new Map<string, number>()
  for (const record of ordered) {
    if (record.type === 'user') {
      units.push({ kind: 'user', record })
    } else if (record.type === 'assistant') {
      if (record.isApiErrorMessage === true || record.error) continue
      const message = asRecord(record.message)
      const id =
        typeof message?.id === 'string'
          ? message.id
          : typeof record.uuid === 'string'
            ? record.uuid
            : ''
      if (!id) continue
      const existing = assistantIndex.get(id)
      if (existing !== undefined) {
        const unit = units[existing]
        if (unit.kind === 'assistant') unit.records.push(record)
      } else {
        assistantIndex.set(id, units.length)
        units.push({ kind: 'assistant', id, records: [record] })
      }
    }
  }

  const messages: PiMessage[] = []
  const state = { truncated: sourceTruncated }
  let outputBytes = 0
  let lastTimestamp = createdAt || fallbackTimestamp
  for (const unit of units) {
    if (messages.length >= MAX_MESSAGES) {
      state.truncated = true
      break
    }
    const message =
      unit.kind === 'user'
        ? claudeUserMessage(unit.record, lastTimestamp, state)
        : claudeAssistantMessage(unit.records, lastTimestamp, state)
    if (!message) continue
    lastTimestamp = message.timestamp
    const bytes = contentBytes(message.content)
    if (outputBytes + bytes > MAX_OUTPUT_BYTES) {
      state.truncated = true
      // One oversized first message must not turn a valid conversation into
      // "no-conversation": keep it, and say the transcript was cut.
      if (messages.length === 0) messages.push(message)
      break
    }
    outputBytes += bytes
    messages.push(message)
  }

  if (messages.length === 0) return null
  const title =
    cleanTitle(metadataTitle || firstPrompt) ||
    fallbackTitle('Claude Code', chainCreatedAt || createdAt || stats.mtimeMs)
  const workingDirectory = await directoryOrProjectless(chainCwd || cwd, paths)
  return {
    messages,
    title,
    cwd: workingDirectory,
    createdAt: chainCreatedAt || createdAt || messages[0].timestamp,
    truncated: state.truncated
  }
}

// ---------------------------------------------------------------------------
// Codex conversion
// ---------------------------------------------------------------------------

function codexTimestamp(record: Record<string, unknown>, fallback: number): number {
  const parsed = typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : NaN
  return Number.isFinite(parsed) ? parsed : fallback
}

function codexHasImage(content: unknown): boolean {
  if (!Array.isArray(content)) return false
  return content.some((raw) => asRecord(raw)?.type === 'input_image')
}

function codexUsage(payload: Record<string, unknown>): PiUsage | null {
  const usage = asRecord(payload.usage) ?? asRecord(payload.last_token_usage)
  if (!usage) return null
  const cached = asNumber(usage.cached_input_tokens)
  const cacheWrite = asNumber(usage.cache_write_input_tokens)
  const input = Math.max(0, asNumber(usage.input_tokens) - cached - cacheWrite)
  const output = asNumber(usage.output_tokens)
  const total = asNumber(usage.total_tokens) || input + output + cached + cacheWrite
  return {
    input,
    output,
    cacheRead: cached,
    cacheWrite,
    totalTokens: total,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
  }
}

function addUsage(target: PiUsage, addition: PiUsage): PiUsage {
  target.input += addition.input
  target.output += addition.output
  target.cacheRead += addition.cacheRead
  target.cacheWrite += addition.cacheWrite
  target.totalTokens += addition.totalTokens
  return target
}

function codexImages(content: unknown, state: { truncated: boolean }): PiContentImage[] {
  if (!Array.isArray(content)) return []
  const images: PiContentImage[] = []
  for (const raw of content) {
    if (images.length >= MAX_IMAGES) break
    const block = asRecord(raw)
    if (!block || block.type !== 'input_image') continue
    const url = typeof block.image_url === 'string' ? block.image_url : ''
    const match = /^data:([^;,]+);base64,(.+)$/s.exec(url)
    if (!match) continue
    if (match[2].length * 0.75 > MAX_IMAGE_BYTES) {
      state.truncated = true
      continue
    }
    images.push({ type: 'image', data: match[2], mimeType: match[1] })
  }
  return images
}

async function convertCodex(
  file: string,
  paths: DataImportPaths
): Promise<ConvertedSession | null> {
  const stats = await lstat(file)
  if (stats.size > MAX_SOURCE_BYTES) {
    throw new Error('The session file is too large to import.')
  }
  const limit = stats.size + 1
  let meta: Record<string, unknown> | null = null
  const prompts = new Set<string>()
  let promptTitle = ''
  let createdAt = 0

  // Pass 1: the real prompts are carried by the UI layer (`item_completed`),
  // while `response_item` user records are mostly injected context. Collect the
  // prompt texts first so the transcript pass can tell them apart.
  for await (const line of readJsonlLines(file, limit)) {
    if (line.length > MAX_SOURCE_LINE) continue
    const record = parseRecord(line)
    const payload = asRecord(record?.payload)
    if (!record || !payload) continue
    if (record.type === 'session_meta') {
      meta = payload
      if (typeof payload.timestamp === 'string') {
        const parsed = Date.parse(payload.timestamp)
        if (Number.isFinite(parsed)) createdAt = parsed
      }
      continue
    }
    if (record.type !== 'event_msg') continue
    if (payload.type === 'item_completed') {
      const item = asRecord(payload.item)
      if (item?.type === 'UserMessage') {
        const text = codexJoinText(item.content, ['text', 'input_text']).trim()
        if (text) {
          const normalized = normalizeText(text)
          prompts.add(normalized)
          if (!promptTitle) promptTitle = text
        }
      }
    } else if (payload.type === 'user_message' && typeof payload.message === 'string') {
      const text = payload.message.trim()
      if (text) {
        const normalized = normalizeText(text)
        prompts.add(normalized)
        if (!promptTitle) promptTitle = text
      }
    }
  }

  let model = ''
  const provider = typeof meta?.model_provider === 'string' ? meta.model_provider : 'openai'
  let firstAssistant = ''
  let lastTimestamp = createdAt || stats.mtimeMs
  let pendingThinking: string[] = []
  let pendingThinkingAt = 0
  const messages: PiMessage[] = []
  const state = { truncated: false }
  let outputBytes = 0
  let full = false
  // A ref object keeps TypeScript from narrowing this to null: the assistant
  // is assigned from `emitAssistant`, a closure it cannot follow.
  const lastAssistant: { current: PiAssistantMessage | null } = { current: null }
  let pendingUsage: PiUsage | null = null

  const pushMessage = (message: PiMessage): boolean => {
    const bytes = contentBytes(message.content)
    if (messages.length >= MAX_MESSAGES) {
      state.truncated = true
      full = true
      return false
    }
    if (outputBytes + bytes > MAX_OUTPUT_BYTES) {
      state.truncated = true
      // A single oversized first message is still the conversation; write it
      // cut down rather than reporting the session as empty.
      if (messages.length === 0) {
        messages.push(message)
        full = true
        return true
      }
      full = true
      return false
    }
    outputBytes += bytes
    messages.push(message)
    return true
  }

  const emitAssistant = (text: string, timestamp: number): void => {
    const content: PiContentBlock[] = []
    for (const thinking of pendingThinking) content.push({ type: 'thinking', thinking })
    if (text) content.push({ type: 'text', text })
    pendingThinking = []
    if (!content.length) return
    const message: PiAssistantMessage = {
      role: 'assistant',
      timestamp,
      content,
      api: 'openai-responses',
      provider,
      model: model || 'gpt',
      usage: pendingUsage ?? zeroUsage(),
      stopReason: 'stop'
    }
    pendingUsage = null
    if (pushMessage(message)) lastAssistant.current = message
  }

  for await (const line of readJsonlLines(file, limit)) {
    if (full) break
    if (line.length > MAX_SOURCE_LINE) continue
    const record = parseRecord(line)
    const payload = asRecord(record?.payload)
    if (!record || !payload) continue
    if (record.type === 'turn_context') {
      if (typeof payload.model === 'string' && payload.model.trim()) model = payload.model
      continue
    }
    if (record.type === 'token_usage_record') {
      // Codex writes one per request, after the response it measured. Attach it
      // to the assistant message it belongs to; a record that arrives before
      // any answer waits for the next one.
      const usage = codexUsage(payload)
      if (usage) {
        if (lastAssistant.current) addUsage(lastAssistant.current.usage, usage)
        else pendingUsage = addUsage(pendingUsage ?? zeroUsage(), usage)
      }
      continue
    }
    if (record.type !== 'response_item') continue
    if (payload.type === 'reasoning') {
      const summary = codexReasoningText(payload)
      if (summary) {
        pendingThinking.push(summary.slice(0, MAX_TEXT_CHARS))
        pendingThinkingAt = codexTimestamp(record, lastTimestamp)
      }
      continue
    }
    if (payload.type !== 'message') continue
    const role = typeof payload.role === 'string' ? payload.role : ''
    const timestamp = codexTimestamp(record, lastTimestamp)
    lastTimestamp = timestamp
    if (role === 'developer') continue
    if (role === 'assistant') {
      const text = codexJoinText(payload.content, ['output_text']).trim()
      if (!text) continue
      if (!firstAssistant) firstAssistant = text
      const clipped = text.length > MAX_TEXT_CHARS ? text.slice(0, MAX_TEXT_CHARS) : text
      if (text.length > MAX_TEXT_CHARS) state.truncated = true
      emitAssistant(clipped, timestamp)
      continue
    }
    if (role !== 'user') continue
    const text = codexJoinText(payload.content, ['input_text']).trim()
    const images = codexImages(payload.content, state)
    const hasImage = codexHasImage(payload.content)
    const normalized = normalizeText(text)
    // The UI's UserMessage text does not always match the response layer's
    // wrapper (an image prompt carries `<image>` markers here), so an image
    // block is itself evidence of a real prompt. The image may still be too
    // large to carry; the text is the part that must not be lost.
    const realPrompt =
      prompts.size === 0
        ? !hasContextMarker(text)
        : prompts.has(normalized) || (hasImage && !hasContextMarker(text))
    if (!realPrompt) continue
    if (!text && images.length === 0) continue
    if (pendingThinking.length) emitAssistant('', timestamp)
    const clipped = text.length > MAX_TEXT_CHARS ? text.slice(0, MAX_TEXT_CHARS) : text
    if (text.length > MAX_TEXT_CHARS) state.truncated = true
    const content: string | PiContentBlock[] = images.length
      ? [...(clipped ? [{ type: 'text' as const, text: clipped }] : []), ...images]
      : clipped
    pushMessage({ role: 'user', timestamp, content })
    lastAssistant.current = null
  }
  if (!full && pendingThinking.length) emitAssistant('', pendingThinkingAt || lastTimestamp)

  if (messages.length === 0) return null
  const title =
    cleanTitle(promptTitle || firstAssistant) ||
    fallbackTitle('Codex', createdAt || stats.mtimeMs)
  const metaCwd = typeof meta?.cwd === 'string' ? meta.cwd : ''
  const workingDirectory = await directoryOrProjectless(metaCwd, paths)
  return {
    messages,
    title,
    cwd: workingDirectory,
    createdAt: createdAt || messages[0].timestamp,
    truncated: state.truncated
  }
}

async function directoryOrProjectless(cwd: string, paths: DataImportPaths): Promise<string> {
  const requested = cwd.trim()
  // A UNC share, an alternate data stream or a device name must not reach
  // `isDirectory`: resolving one can stat a share that never answers. The
  // shape is judged before the call, and such a session lands in the
  // projectless folder like any other folder this machine does not have.
  const blocked = requested !== '' &&
    process.platform === 'win32' &&
    isBlockedWindowsExternalPath(requested)
  if (requested && !blocked && path.isAbsolute(requested) && (await isDirectory(requested))) {
    return path.resolve(requested)
  }
  // A session from another machine names a folder that does not exist here.
  // Pi needs an existing cwd, and the projectless folder is the one folder the
  // app already uses for a conversation that belongs to no project.
  await mkdir(paths.projectlessRoot, { recursive: true }).catch(() => {})
  return path.resolve(paths.projectlessRoot)
}

// ---------------------------------------------------------------------------
// Writing the Pi session
// ---------------------------------------------------------------------------

function iso(timestamp: number): string {
  const value = new Date(Number.isFinite(timestamp) ? timestamp : Date.now())
  return value.toISOString()
}

function newEntryId(used: Set<string>): string {
  for (let attempt = 0; attempt < 32; attempt++) {
    const id = randomBytes(4).toString('hex')
    if (!used.has(id)) {
      used.add(id)
      return id
    }
  }
  const fallback = randomUUID().replace(/-/g, '').slice(0, 8)
  used.add(fallback)
  return fallback
}

async function uniqueTarget(folder: string, stamp: string, headerId: string): Promise<string> {
  const base = `${stamp}_${headerId}`
  for (let suffix = 0; suffix < 100; suffix++) {
    const file = path.join(folder, suffix === 0 ? `${base}.jsonl` : `${base}-${suffix}.jsonl`)
    if (!(await fileExists(file))) return file
  }
  // One file per header UUID; reaching this means the folder has a hundred
  // copies of it, which is not a real session folder.
  throw new Error('Could not find a free session file name.')
}

async function writePiSession(
  session: ConvertedSession,
  source: ImportSourceId,
  sourceId: string,
  paths: DataImportPaths,
  beforeCommit?: (target: string, bytes: number) => Promise<void>
): Promise<{ file: string; bytes: number }> {
  if (session.messages.length === 0) throw new Error('No visible conversation.')
  const headerId = randomUUID()
  const firstTimestamp = session.messages[0].timestamp
  const used = new Set<string>()
  const lines: string[] = [
    JSON.stringify({
      type: 'session',
      version: 3,
      id: headerId,
      timestamp: iso(firstTimestamp),
      cwd: session.cwd
    })
  ]
  let parentId: string | null = null
  for (const message of session.messages) {
    const id = newEntryId(used)
    if (message.role === 'user') {
      lines.push(
        JSON.stringify({
          type: 'message',
          id,
          parentId,
          timestamp: iso(message.timestamp),
          message: {
            role: 'user',
            content: message.content,
            timestamp: message.timestamp
          }
        })
      )
    } else {
      lines.push(
        JSON.stringify({
          type: 'message',
          id,
          parentId,
          timestamp: iso(message.timestamp),
          message: {
            role: 'assistant',
            content: message.content,
            api: message.api,
            provider: message.provider,
            model: message.model,
            usage: message.usage,
            stopReason: message.stopReason,
            timestamp: message.timestamp
          }
        })
      )
    }
    parentId = id
  }
  if (session.title) {
    const id = newEntryId(used)
    lines.push(
      JSON.stringify({
        type: 'session_info',
        id,
        parentId,
        timestamp: iso(firstTimestamp),
        name: session.title
      })
    )
    parentId = id
  }
  lines.push(
    JSON.stringify({
      type: 'custom',
      id: newEntryId(used),
      parentId,
      timestamp: iso(Date.now()),
      customType: 'pi-desktop-import',
      data: { source, sourceId, truncated: session.truncated }
    })
  )
  const document = `${lines.join('\n')}\n`

  const folder = path.join(paths.sessionRoot, encodeWorkspaceDir(session.cwd))
  await mkdir(folder, { recursive: true })
  const stamp = iso(firstTimestamp).replace(/[:.]/g, '-')
  const target = await uniqueTarget(folder, stamp, headerId)
  const temporary = `${target}.${process.pid}.tmp`
  const bytes = Buffer.byteLength(document, 'utf8')
  try {
    await writeFile(temporary, document, 'utf8')
    // The ledger is written before the final rename. If it cannot be written,
    // the temporary is removed and no orphan conversation is left behind; a
    // crash between the two writes leaves a ledger row pointing at a missing
    // file, which the next scan treats as not imported and safely retries.
    if (beforeCommit) await beforeCommit(target, bytes)
    await rename(temporary, target)
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {})
    throw error
  }
  return { file: target, bytes }
}

// ---------------------------------------------------------------------------
// Scan and run
// ---------------------------------------------------------------------------

export async function scanImportSources(paths: DataImportPaths): Promise<ImportScanResult> {
  const ledger = await readLedger(paths.userData)
  // Build the next scan beside the last one and swap it in only after the walk
  // finished: a refresh that throws keeps the scan the page is showing, whose
  // ids must stay importable. Clearing first made every kept id "unreadable"
  // on the next import.
  const nextScan = new Map<string, ScannedSession>()
  const sources: ImportSourceSummary[] = []
  const sessions: ImportSessionInfo[] = []
  let truncated = false

  const perSource = await Promise.all(
    SOURCES.map(async (source) => {
      const root = importSourceRoot(source, paths)
      const exists = await isDirectory(root)
      const files = exists
        ? source === 'claude-code'
          ? await listClaudeSessions(root)
          : await listCodexSessions(root)
        : []
      files.sort((left, right) => right.modifiedAt - left.modifiedAt)
      const scanned = await mapWithConcurrency(files, SCAN_CONCURRENCY, async (file, index): Promise<ScannedSession> => {
        const key = scanKey(source, file.id)
        const record = ledger.entries[key]
        const isImported = Boolean(record && (await fileExists(record.target)))
        // The title costs bounded reads; the list is capped, and the older
        // tail only needs a stable label.
        const title =
          index < MAX_TITLE_HINTS
            ? await readTitleHint(file.file, source, file.modifiedAt, file.bytes)
            : fallbackTitle(source === 'claude-code' ? 'Claude Code' : 'Codex', file.modifiedAt)
        return { ...file, source, title, imported: isImported }
      })
      return { source, root, exists, scanned }
    })
  )

  for (const { source, root, exists, scanned } of perSource) {
    let bytes = 0
    let imported = 0
    let latestAt: number | null = null
    for (const entry of scanned) {
      nextScan.set(scanKey(source, entry.id), entry)
      bytes += entry.bytes
      latestAt = latestAt === null ? entry.modifiedAt : Math.max(latestAt, entry.modifiedAt)
      if (entry.imported) imported += 1
    }
    if (scanned.length > MAX_KNOWN_SESSIONS) truncated = true
    for (const entry of scanned.slice(0, MAX_KNOWN_SESSIONS)) {
      sessions.push({
        source,
        id: entry.id,
        title: entry.title,
        bytes: entry.bytes,
        modifiedAt: entry.modifiedAt,
        imported: entry.imported
      })
    }
    sources.push({
      id: source,
      path: root,
      exists,
      sessions: scanned.length,
      bytes,
      imported,
      latestAt
    })
  }

  lastScan.clear()
  for (const [key, entry] of nextScan) lastScan.set(key, entry)
  return { sources, sessions, truncated }
}

const REASON_FOR_EMPTY: ImportSkipReason = 'no-conversation'

export async function runImport(
  request: ImportRequest,
  paths: DataImportPaths,
  onProgress?: (progress: ImportProgress) => void
): Promise<ImportResult> {
  if (importRunning) throw new Error('An import is already running.')
  const source = request?.source
  if (source !== 'claude-code' && source !== 'codex') throw new Error('Unknown import source.')
  if (request.sessionIds !== undefined && !Array.isArray(request.sessionIds)) {
    throw new Error('The import request is invalid.')
  }

  importRunning = true
  try {
    if (lastScan.size === 0) await scanImportSources(paths)
    const requested = request.sessionIds === undefined ? null : new Set(request.sessionIds)
    const selected = [...lastScan.values()].filter(
      (entry) => entry.source === source && (requested === null || requested.has(entry.id))
    )
    const missing =
      requested === null
        ? []
        : [...requested].filter(
            (id) => ![...lastScan.values()].some((entry) => entry.source === source && entry.id === id)
          )

    const ledger = await readLedger(paths.userData)
    const failures: ImportFailure[] = missing.map((id) => ({
      id,
      reason: 'unreadable',
      detail: 'The session was not found in the scan.'
    }))
    const files: string[] = []
    let imported = 0
    let skipped = 0
    let truncated = 0

    const total = selected.length + missing.length
    let done = 0
    const report = (title: string): void => {
      done += 1
      onProgress?.({ source, done, total, title })
    }
    for (const failure of failures) report(failure.id)

    for (const entry of selected) {
      const key = scanKey(source, entry.id)
      const recorded = ledger.entries[key]
      try {
        if (recorded && (await fileExists(recorded.target))) {
          skipped += 1
          report(entry.title)
          continue
        }
        const converted =
          source === 'claude-code'
            ? await convertClaude(entry.file, paths)
            : await convertCodex(entry.file, paths)
        if (!converted || converted.messages.length === 0) {
          failures.push({ id: entry.id, title: entry.title, reason: REASON_FOR_EMPTY })
          report(entry.title)
          continue
        }
        const written = await writePiSession(converted, source, entry.id, paths, async (target, bytes) => {
          ledger.entries[key] = {
            source,
            sourceId: entry.id,
            target,
            importedAt: Date.now(),
            bytes
          }
          await writeLedger(paths.userData, ledger)
        })
        imported += 1
        if (converted.truncated) truncated += 1
        files.push(written.file)
      } catch (error) {
        failures.push({
          id: entry.id,
          title: entry.title,
          reason: 'unreadable',
          detail: error instanceof Error ? error.message : String(error)
        })
      }
      report(entry.title)
    }

    return { imported, skipped, truncated, failed: failures, files }
  } finally {
    importRunning = false
  }
}

/** Test-only: forget the in-memory scan between fixtures. */
export function resetImportScanForTests(): void {
  lastScan.clear()
  titleHints.clear()
  importRunning = false
}
