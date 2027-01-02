/**
 * Builds the Pi extension that adds the Swarm tools.
 *
 * Subagents are one task per process: they are spawned, run their briefing and
 * exit. A swarm worker is a named process that stays alive across turns, so the
 * lead conversation can ask it a follow-up without paying for a fresh context
 * and without losing what the worker already learned.
 *
 * The extension keeps the worker pool in this process, publishes a compact
 * snapshot through the existing `setStatus` channel (the Swarm panel reads it),
 * and relays each tool approval to the lead's permission policy. The desktop
 * queues requests that need a human answer.
 */

import {
  SUBAGENT_EDITOR_CANCEL_STATUS_KEY,
  SUBAGENT_EDITOR_PENDING_STATUS_KEY
} from '@shared/types'
import type { AgentPreset } from './agents'
import type { SubagentDefaults } from './subagent'
import { TOOL_TYPES } from './tool-types'
import { childRpcReader, swarmRpcProjection } from './child-rpc-reader'
import { swarmGitSource } from './swarm-git'

export interface SwarmExtensionOptions {
  /** Settings model/thinking defaults when a worker/preset names neither. */
  defaults?: SubagentDefaults
  /** Named agent presets validated by the main process. */
  agents?: AgentPreset[]
  /** The permission extension a worker loads; also its readiness signal. */
  permissionExtensionPath?: string
  permissionTitle?: string
  /** The parent's explicit project-safety choice. */
  trustProject?: boolean
  /** Fallback CLI when `process.argv[1]` is not a runnable script. */
  fallbackInvocation?: { command: string; prefixArgs: string[] }
  workspaceToolsExtensionPath?: string
  workerContextPath?: string
  /** Available RAM below which new workers favor a smaller heap. */
  memoryPressureBytes?: number
}

const independentPrefix = 'Independent task: '

// Only shared backlog entries are self-contained. Keep Pi's session intact
// for named follow-ups, including the original tool calls and their replies.
// When a worker is launched with PI_DESKTOP_SWARM_OWNED_PATHS or
// PI_DESKTOP_SWARM_READ_ONLY, also enforce write/edit boundaries inside the
// worker's own tool_call hook before any mutation reaches disk.
export function swarmWorkerContextExtension(): string {
  return `export default function (pi) {
    pi.on('context', event => {
      const messages = event.messages;
      const index = messages.findLastIndex(message => message.role === 'user');
      if (index <= 0) return;
      const content = messages[index].content;
      const text = typeof content === 'string' ? content : content?.[0]?.text;
      if (typeof text === 'string' && text.startsWith(${JSON.stringify(independentPrefix)})) {
        return { messages: messages.slice(index) };
      }
    });
    const env = typeof process !== 'undefined' && process && process.env ? process.env : undefined;
    const readOnlyEnv = env && env.PI_DESKTOP_SWARM_READ_ONLY === '1';
    const rawOwned = env ? env.PI_DESKTOP_SWARM_OWNED_PATHS : '';
    if (env) {
      delete env.PI_DESKTOP_SWARM_READ_ONLY;
      delete env.PI_DESKTOP_SWARM_OWNED_PATHS;
    }
    let ownedPaths = [];
    if (typeof rawOwned === 'string' && rawOwned.trim()) {
      try {
        const parsed = JSON.parse(rawOwned);
        if (Array.isArray(parsed)) {
          ownedPaths = parsed.filter(entry => typeof entry === 'string' && entry.trim()).map(entry => entry.trim());
        }
      } catch {}
    }
    if (!readOnlyEnv && !ownedPaths.length) return;
    const fsMod = typeof process?.getBuiltinModule === 'function' ? process.getBuiltinModule('node:fs') : undefined;
    const pathMod = typeof process?.getBuiltinModule === 'function' ? process.getBuiltinModule('node:path') : undefined;
    const readOnlyTools = new Set(['read', 'grep', 'find', 'ls']);
    const isWin = typeof process !== 'undefined' && process.platform === 'win32';
    const fold = value => isWin ? value.toLowerCase() : value;
    const resolveReal = target => {
      if (!fsMod || !pathMod) return target;
      const missing = [];
      let current = target;
      while (!fsMod.lstatSync(current, { throwIfNoEntry: false })) {
        const parent = pathMod.dirname(current);
        if (parent === current) break;
        missing.unshift(pathMod.basename(current));
        current = parent;
      }
      const base = typeof fsMod.realpathSync.native === 'function' ? fsMod.realpathSync.native(current) : fsMod.realpathSync(current);
      return pathMod.join(base, ...missing);
    };
    const pathMatchesOwned = (cwd, rawTarget) => {
      if (typeof rawTarget !== 'string' || !rawTarget.trim()) return false;
      try {
        if (!pathMod) return false;
        const rootReal = fsMod
          ? (typeof fsMod.realpathSync.native === 'function' ? fsMod.realpathSync.native(cwd) : fsMod.realpathSync(cwd))
          : cwd;
        const abs = pathMod.resolve(cwd, rawTarget);
        const realTarget = resolveReal(abs);
        const relRaw = pathMod.relative(rootReal, realTarget);
        if (relRaw === '..' || relRaw.startsWith('..' + pathMod.sep) || pathMod.isAbsolute(relRaw)) return false;
        const rel = fold((pathMod.sep === '\\\\' ? relRaw.replaceAll('\\\\', '/') : relRaw).replace(/^\\.\\//, '').replace(/\\/+$/, ''));
        for (const entry of ownedPaths) {
          const norm = fold(entry.replaceAll('\\\\', '/').replace(/^\\.\\//, '').replace(/\\/+$/, ''));
          if (!norm || norm === '.') return true;
          if (rel === norm || rel.startsWith(norm + '/')) return true;
        }
        return false;
      } catch {
        return false;
      }
    };
    pi.on('tool_call', (event, ctx) => {
      if (readOnlyEnv && !readOnlyTools.has(event.toolName)) {
        return { block: true, reason: 'This worker is read-only and may only use read, grep, find, and ls.' };
      }
      if (ownedPaths.length && (event.toolName === 'write' || event.toolName === 'edit')) {
        const target = event.input && typeof event.input === 'object' ? event.input.path : '';
        if (!pathMatchesOwned(ctx.cwd, target)) {
          return {
            block: true,
            reason: 'Path "' + String(target || '') + '" is outside this worker\\'s ownedPaths (' + ownedPaths.join(', ') + '). Report overlapping edits to the lead instead of writing outside your assigned scope.'
          };
        }
      }
    });
  }`
}

const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*\/[A-Za-z0-9][A-Za-z0-9._:/-]*$/
const THINKING_PATTERN = /^(?:off|minimal|low|medium|high|xhigh|max)$/
const AGENT_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/
const MAX_AGENT_DESCRIPTION_CHARS = 500
const MAX_AGENT_PROMPT_CHARS = 32 * 1024
const MAX_AGENT_TOOLS = 32

function boundedPattern(value: string | undefined, pattern: RegExp): string {
  const text = typeof value === 'string' ? value.trim() : ''
  return pattern.test(text) ? text : ''
}

function sanitizeAgentPreset(preset: AgentPreset): AgentPreset | null {
  const name = typeof preset?.name === 'string' ? preset.name.trim().toLowerCase() : ''
  const description = typeof preset?.description === 'string'
    ? preset.description.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim()
    : ''
  const prompt = typeof preset?.prompt === 'string' ? preset.prompt.trim().slice(0, MAX_AGENT_PROMPT_CHARS) : ''
  if (!AGENT_NAME_PATTERN.test(name) || !description) return null
  const clean: AgentPreset = {
    name,
    description: description.slice(0, MAX_AGENT_DESCRIPTION_CHARS),
    prompt
  }
  const model = boundedPattern(preset.model, MODEL_PATTERN)
  if (model) clean.model = model
  const thinking = boundedPattern(preset.thinking, THINKING_PATTERN)
  if (thinking) clean.thinking = thinking
  if (Array.isArray(preset.tools) && preset.tools.length > 0) {
    const tools = preset.tools
      .filter((entry): entry is string => typeof entry === 'string')
      .map((entry) => entry.trim())
      .filter(Boolean)
      .slice(0, MAX_AGENT_TOOLS)
    if (tools.length > 0) clean.tools = tools
  }
  if (typeof preset.timeoutMs === 'number' && Number.isFinite(preset.timeoutMs) && preset.timeoutMs > 0) {
    clean.timeoutMs = preset.timeoutMs
  }
  return clean
}

export function swarmExtension(options: SwarmExtensionOptions = {}): string {
  const settingsModel = boundedPattern(options.defaults?.model, MODEL_PATTERN)
  const settingsThinking = boundedPattern(options.defaults?.thinking, THINKING_PATTERN)
  const sanitizedAgents: AgentPreset[] = []
  const seenAgentNames = new Set<string>()
  for (const entry of options.agents ?? []) {
    const preset = sanitizeAgentPreset(entry)
    if (!preset || seenAgentNames.has(preset.name)) continue
    seenAgentNames.add(preset.name)
    sanitizedAgents.push(preset)
  }
  const agentRoster = sanitizedAgents.length > 0
    ? ' Named agent presets are available via agent: '
      + sanitizedAgents
        .map((preset) => `${preset.name} — ${preset.description}`)
        .join('; ')
        .slice(0, 1200)
      + '.'
    : ''
  const permissionPath = options.permissionExtensionPath ?? ''
  const permissionTitle = options.permissionTitle ?? ''
  const trustProject = options.trustProject === true
  const fallbackInvocation = options.fallbackInvocation ?? { command: 'pi', prefixArgs: [] }
  const workspaceToolsPath = options.workspaceToolsExtensionPath ?? ''
  const spawnDescription =
    'Create or update a named worker that stays alive across tasks. Each name owns a separate Pi process. Workers run independently and handle follow-ups in order. Changing the role, agent, model, thinking level, tools, readOnly, mcp or ownedPaths of a live worker restarts it with an empty context.'
    + agentRoster
  const taskDescription =
    'Run independent assignments or a dependsOn DAG in parallel using tasks, or name one worker with name and task. Include create for new workers. By default the call waits for the turn to finish and returns the worker report; wait=false dispatches it in the background for swarm_collect.'
    + agentRoster
  return `import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
${TOOL_TYPES}

const MODEL_PATTERN = new RegExp(${JSON.stringify(MODEL_PATTERN.source)});
const THINKING_PATTERN = new RegExp(${JSON.stringify(THINKING_PATTERN.source)});
const SETTINGS_MODEL = ${JSON.stringify(settingsModel)};
const SETTINGS_THINKING = ${JSON.stringify(settingsThinking)};
const AGENTS = ${JSON.stringify(sanitizedAgents)};
const AGENT_NAMES = AGENTS.map(agent => agent.name);
const READ_ONLY_TOOLS = ['read', 'grep', 'find', 'ls'];
const READ_ONLY_TOOL_SET = new Set(READ_ONLY_TOOLS);
${childRpcReader}
${swarmRpcProjection}
function stripBridgeEnv(source) {
  const env = { ...(source || {}) };
  for (const key of Object.keys(env)) {
    if (/^PI_DESKTOP_(?:BROWSER|SCHEDULE)_BRIDGE_/i.test(key)) delete env[key];
  }
  return env;
}
${swarmGitSource}
const MAX_SNAPSHOT_OUTPUT_CHARS = 4000;
const MAX_PROGRESS_TEXT_CHARS = 2000;
const MAX_STDERR_CHARS = 32 * 1024;
const MAX_INLINE_SYSTEM_PROMPT_CHARS = 8 * 1024;
const MAX_ROLE_CHARS = 32 * 1024;
const MAX_RECENT_TOOLS = 6;
const MAX_FILES_CHANGED = 64;
const MAX_RETRIES = 2;
const RETRY_DELAY_MS = 250;
const GRACEFUL_STOP_MS = 1500;
const DEFAULT_MAX_TOOL_ERRORS = 6;
const PROGRESS_THROTTLE_MS = 400;
const IDLE_RECYCLE_MS = 10 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const MIN_IDLE_TIMEOUT_MS = 5000;
const MAX_OUTPUT_SCHEMA_BYTES = 8 * 1024;
const MAX_SCHEMA_DEPTH = 8;
const MAX_SCHEMA_PROPERTIES = 200;
const OUTPUT_SCHEMA_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);
const OUTPUT_SCHEMA_KEYWORDS = new Set([
  'type', 'required', 'properties', 'additionalProperties', 'items', 'enum', 'const',
  'minLength', 'maxLength', 'minimum', 'maximum', 'minItems', 'maxItems',
  '$schema', '$id', '$comment', 'title', 'description', 'default', 'examples',
  'deprecated', 'readOnly', 'writeOnly'
]);
const STATUS_KEY = 'pi-desktop-swarm';
const SWARM_EDITOR_PENDING_STATUS_KEY = ${JSON.stringify(SUBAGENT_EDITOR_PENDING_STATUS_KEY)};
const SWARM_EDITOR_CANCEL_STATUS_KEY = ${JSON.stringify(SUBAGENT_EDITOR_CANCEL_STATUS_KEY)};
const APPROVAL_EXTENSION_PATH = ${JSON.stringify(permissionPath)};
const WORKSPACE_TOOLS_EXTENSION_PATH = ${JSON.stringify(workspaceToolsPath)};
const WORKER_CONTEXT_PATH = ${JSON.stringify(options.workerContextPath ?? '')};
const MEMORY_PRESSURE_BYTES = ${JSON.stringify(options.memoryPressureBytes ?? 1536 * 1024 * 1024)};
const PERMISSION_TITLE = ${JSON.stringify(permissionTitle)};
const FALLBACK_INVOCATION = ${JSON.stringify(fallbackInvocation)};

const WORKER_SYSTEM_PROMPT = 'You are a named worker in a swarm led by a desktop conversation. You stay alive across tasks: a follow-up from the lead refers to work you already did, so keep your own notes short and your context coherent. Work autonomously on the task you are given, inspect what you need, make the changes, verify them, and finish each turn with a concise factual report of what you did, what you changed and how you verified it. Never ask the user questions; report an external blocker explicitly instead. Do not delegate further.';

const workers = new Map();
const promptFiles = new Set();
const gracefulStops = new Set();
let turnSequence = 0;
// A worker's name is reused across teams (and a recreated worker starts at
// zero usage), so the cumulative usage in a roster needs an identity that does
// not collide with an earlier instance of the same name.
let workerSequence = 0;
let promptFileSequence = 0;
let uiQueue = Promise.resolve();
let uiRequestSequence = 0;
const abortGroups = new WeakMap();
let lastPublishAt = 0;
let publishTimer;
let batchStatusTimer;
let submittingBatch = false;

function emptyUsage() {
  return { turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
}

function bounded(text, limit) {
  if (typeof text !== 'string') return '';
  return text.length <= limit ? text : text.slice(0, limit);
}

function cleanName(value) {
  const name = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return /^[a-z0-9][a-z0-9-]{0,31}$/.test(name) ? name : '';
}

function cleanStepId(value) {
  const id = typeof value === 'string' ? value.trim() : '';
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/.test(id) ? id : '';
}

function validModel(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return text && MODEL_PATTERN.test(text) ? text : '';
}

function validThinking(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return text && THINKING_PATTERN.test(text) ? text : '';
}

function normalizeTimeout(value, fallback = DEFAULT_TIMEOUT_MS) {
  const number = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : fallback;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, number));
}

function normalizeRetries(value, fallback = 0) {
  const number = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : fallback;
  return Math.min(MAX_RETRIES, Math.max(0, number));
}

function normalizeMaxTurns(value, fallback = 0) {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(500, Math.max(1, Math.round(value)));
}

function normalizeMaxCost(value, fallback = 0) {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return value;
}

function normalizeIdleTimeout(value, fallback = 0) {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_IDLE_TIMEOUT_MS, Math.round(value)));
}

function normalizeMaxToolErrors(value, fallback = DEFAULT_MAX_TOOL_ERRORS) {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(100, Math.max(1, Math.round(value)));
}

function normalizeTools(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter(entry => typeof entry === 'string')
    .map(entry => entry.trim())
    .filter(Boolean)
    .slice(0, 32);
}

function normalizeOwnedPaths(value) {
  if (value === undefined) return { paths: undefined, error: '' };
  if (!Array.isArray(value)) return { paths: undefined, error: 'ownedPaths must be an array of relative paths.' };
  const result = [];
  const seen = new Set();
  for (const raw of value) {
    if (typeof raw !== 'string') return { paths: undefined, error: 'Each ownedPaths entry must be a non-empty relative path.' };
    const trimmed = raw.trim().replaceAll('\\\\', '/').replace(/^(?:\\.\\/+)+/, '').replace(/\\/+$/, '');
    if (!trimmed) return { paths: undefined, error: 'Each ownedPaths entry must be a non-empty relative path.' };
    if (trimmed.startsWith('/') || /^[a-z]:/i.test(trimmed) || trimmed.includes('\\0')) {
      return { paths: undefined, error: 'ownedPaths entries must be relative to the workspace: ' + raw };
    }
    const parts = trimmed.split('/').filter(Boolean);
    if (parts.some(part => part === '..' || part === '.')) {
      return { paths: undefined, error: 'ownedPaths entries cannot traverse parent directories: ' + raw };
    }
    const clean = parts.join('/');
    const key = process.platform === 'win32' ? clean.toLowerCase() : clean;
    if (!seen.has(key)) {
      seen.add(key);
      result.push(clean);
    }
  }
  return { paths: result.slice(0, 64), error: '' };
}

function ownedPathsOverlap(left, right) {
  if (!left?.length || !right?.length) return '';
  const fold = value => process.platform === 'win32' ? value.toLowerCase() : value;
  for (const a of left) {
    const fa = fold(a);
    for (const b of right) {
      const fb = fold(b);
      if (fa === fb || fa === '.' || fb === '.' || fa.startsWith(fb + '/') || fb.startsWith(fa + '/')) {
        return a === b ? a : a + ' <-> ' + b;
      }
    }
  }
  return '';
}

function pathAllowedByOwned(cwd, ownedPaths, rawTarget) {
  if (!ownedPaths?.length) return true;
  if (typeof rawTarget !== 'string' || !rawTarget.trim()) return false;
  const fold = value => process.platform === 'win32' ? value.toLowerCase() : value;
  let relRaw = '';
  const sepIsBackslash = path?.sep === '\\\\' || (!path?.sep && process.platform === 'win32');
  if (typeof path?.resolve === 'function' && typeof path?.relative === 'function' && cwd) {
    try {
      const rootReal = typeof realpathSync === 'function'
        ? (typeof realpathSync.native === 'function' ? realpathSync.native(cwd) : realpathSync(cwd))
        : cwd;
      const abs = path.resolve(cwd, rawTarget);
      let resolvedTarget = abs;
      if (typeof realpathSync === 'function' && typeof lstatSync === 'function') {
        const missing = [];
        let cur = abs;
        while (!lstatSync(cur, { throwIfNoEntry: false })) {
          const parent = path.dirname(cur);
          if (parent === cur) break;
          missing.unshift(path.basename(cur));
          cur = parent;
        }
        const base = typeof realpathSync.native === 'function' ? realpathSync.native(cur) : realpathSync(cur);
        resolvedTarget = path.join(base, ...missing);
      }
      relRaw = path.relative(rootReal, resolvedTarget);
      if (relRaw === '..' || relRaw.startsWith('..' + path.sep) || path.isAbsolute(relRaw)) return false;
    } catch {
      return false;
    }
  } else {
    const cleaned = (sepIsBackslash ? rawTarget.trim().replaceAll('\\\\', '/') : rawTarget.trim()).replace(/^(?:\\.\\/+)+/, '').replace(/\\/+$/, '');
    if (!cleaned || cleaned.startsWith('/') || /^[a-z]:/i.test(cleaned) || cleaned.split('/').includes('..')) return false;
    relRaw = cleaned;
  }
  const rel = fold((sepIsBackslash ? relRaw.replaceAll('\\\\', '/') : relRaw).replace(/^(?:\\.\\/+)+/, '').replace(/\\/+$/, ''));
  for (const entry of ownedPaths) {
    const norm = fold(entry.replaceAll('\\\\', '/').replace(/^(?:\\.\\/+)+/, '').replace(/\\/+$/, ''));
    if (!norm || norm === '.') return true;
    if (rel === norm || rel.startsWith(norm + '/')) return true;
  }
  return false;
}

function normalizeRelativeFile(cwd, rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return '';
  let value = rawPath.trim();
  if (typeof path?.isAbsolute === 'function' && cwd && path.isAbsolute(value)) {
    const rel = path.relative(cwd, value);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) value = rel;
  }
  return value.replaceAll('\\\\', '/').replace(/^(?:\\.\\/+)+/, '').slice(0, 260);
}

function agentByName(requested) {
  const name = typeof requested === 'string' ? requested.trim().toLowerCase() : '';
  if (!name) return undefined;
  return AGENTS.find(agent => agent.name === name);
}

function sameStringList(a, b) {
  return a.length === b.length && a.every((entry, index) => entry === b[index]);
}

function sameSpawnConfig(a, b) {
  return a.role === b.role
    && a.agent === b.agent
    && a.agentPrompt === b.agentPrompt
    && a.model === b.model
    && a.thinking === b.thinking
    && a.readOnly === b.readOnly
    && a.mcp === b.mcp
    && sameStringList(a.tools, b.tools)
    && sameStringList(a.ownedPaths, b.ownedPaths);
}

/** Bounded zero-dependency JSON Schema validator matching subagent.ts. */
function parseOutputSchema(value) {
  if (value === undefined) return { schema: undefined, error: undefined };
  let candidate = value;
  if (typeof candidate === 'string') {
    const text = candidate.trim();
    if (!text) return { schema: undefined, error: 'outputSchema must contain JSON' };
    if (Buffer.byteLength(text, 'utf8') > MAX_OUTPUT_SCHEMA_BYTES) {
      return { schema: undefined, error: 'outputSchema exceeds the maximum size' };
    }
    try { candidate = JSON.parse(text); } catch {
      return { schema: undefined, error: 'outputSchema must contain valid JSON' };
    }
  }
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return { schema: undefined, error: 'outputSchema must be an object schema' };
  }
  try {
    const text = JSON.stringify(candidate);
    if (!text || Buffer.byteLength(text, 'utf8') > MAX_OUTPUT_SCHEMA_BYTES) {
      return { schema: undefined, error: 'outputSchema exceeds the maximum size' };
    }
    return { schema: candidate, error: undefined };
  } catch {
    return { schema: undefined, error: 'outputSchema must be JSON-serializable' };
  }
}

function outputSchemaDefinitionError(schema, where = 'outputSchema', depth = 0) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return where + ' must be an object schema';
  }
  if (depth > MAX_SCHEMA_DEPTH) return where + ' exceeds the maximum supported outputSchema depth';
  for (const keyword of Object.keys(schema)) {
    if (!OUTPUT_SCHEMA_KEYWORDS.has(keyword)) {
      return where + ' uses unsupported keyword "' + keyword + '"';
    }
  }
  if (schema.type !== undefined) {
    const types = typeof schema.type === 'string' ? [schema.type] : schema.type;
    if (!Array.isArray(types) || types.length === 0 || types.some(type => !OUTPUT_SCHEMA_TYPES.has(type))) {
      return where + '.type must contain supported JSON types';
    }
  }
  if (schema.required !== undefined && (!Array.isArray(schema.required) || schema.required.some(name => typeof name !== 'string'))) {
    return where + '.required must be an array of strings';
  }
  if (schema.properties !== undefined && (!schema.properties || typeof schema.properties !== 'object' || Array.isArray(schema.properties))) {
    return where + '.properties must be an object';
  }
  if (schema.properties) {
    const names = Object.keys(schema.properties);
    if (names.length > MAX_SCHEMA_PROPERTIES) return where + ' has too many outputSchema properties';
    for (const name of names) {
      const failure = outputSchemaDefinitionError(schema.properties[name], where + '.properties.' + name, depth + 1);
      if (failure) return failure;
    }
  }
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== 'boolean') {
    return where + '.additionalProperties must be a boolean';
  }
  if (schema.items !== undefined) {
    const failure = outputSchemaDefinitionError(schema.items, where + '.items', depth + 1);
    if (failure) return failure;
  }
  if (schema.enum !== undefined && (!Array.isArray(schema.enum) || schema.enum.length === 0)) {
    return where + '.enum must be a non-empty array';
  }
  for (const keyword of ['minLength', 'maxLength', 'minItems', 'maxItems']) {
    if (schema[keyword] !== undefined && (!Number.isInteger(schema[keyword]) || schema[keyword] < 0)) {
      return where + '.' + keyword + ' must be a non-negative integer';
    }
  }
  for (const keyword of ['minimum', 'maximum']) {
    if (schema[keyword] !== undefined && (typeof schema[keyword] !== 'number' || !Number.isFinite(schema[keyword]))) {
      return where + '.' + keyword + ' must be a finite number';
    }
  }
  for (const [minimum, maximum] of [['minLength', 'maxLength'], ['minItems', 'maxItems'], ['minimum', 'maximum']]) {
    if (schema[minimum] !== undefined && schema[maximum] !== undefined && schema[minimum] > schema[maximum]) {
      return where + '.' + minimum + ' cannot exceed ' + maximum;
    }
  }
  return '';
}

function parseJsonValue(text) {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function isSingleLineProse(text) {
  for (const character of text) {
    const code = character.charCodeAt(0);
    if (code === 10 || code === 13 || code === 0x2028 || code === 0x2029 ||
        code === 96 || character === '{' || character === '}' || character === '[' || character === ']') {
      return false;
    }
  }
  return true;
}

function jsonValueEnd(text, start) {
  const stack = [];
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const character = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character.charCodeAt(0) === 92) escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') { inString = true; continue; }
    if (character === '{' || character === '[') { stack.push(character); continue; }
    if (character === '}' || character === ']') {
      const opener = stack.pop();
      if (opener !== (character === '}' ? '{' : '[')) return -1;
      if (stack.length === 0) return index + 1;
    }
  }
  return -1;
}

function parseJsonOutput(text) {
  if (typeof text !== 'string') return { ok: false, error: 'no output' };
  const body = text.trim();
  const fence = body.match(/\\x60{3}(?:json)?\\s*([\\s\\S]*?)\\x60{3}/i);
  if (fence) {
    const before = body.slice(0, fence.index);
    const after = body.slice(fence.index + fence[0].length);
    if (!isSingleLineProse(before) || !isSingleLineProse(after)) {
      return { ok: false, error: 'expected a single JSON value with at most one line of surrounding prose' };
    }
    return parseJsonValue(fence[1].trim());
  }
  const direct = parseJsonValue(body);
  if (direct.ok) return direct;
  const objectStart = body.indexOf('{');
  const arrayStart = body.indexOf('[');
  const start = objectStart < 0 ? arrayStart : arrayStart < 0 ? objectStart : Math.min(objectStart, arrayStart);
  if (start < 0) return direct;
  const end = jsonValueEnd(body, start);
  if (end < 0 || !isSingleLineProse(body.slice(0, start)) || !isSingleLineProse(body.slice(end))) {
    return { ok: false, error: 'expected a single JSON value with at most one line of surrounding prose' };
  }
  return parseJsonValue(body.slice(start, end));
}

function jsonValueEqual(left, right) {
  if (left === right) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  if (Array.isArray(left)) {
    return left.length === right.length && left.every((entry, index) => jsonValueEqual(entry, right[index]));
  }
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return leftKeys.length === rightKeys.length
    && leftKeys.every(key => Object.prototype.hasOwnProperty.call(right, key) && jsonValueEqual(left[key], right[key]));
}

function schemaError(schema, value, at, depth) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return '';
  const where = at || 'value';
  if (depth > MAX_SCHEMA_DEPTH) return where + ' exceeds the maximum supported outputSchema depth';
  if (schema.const !== undefined && !jsonValueEqual(schema.const, value)) {
    return where + ' must equal ' + JSON.stringify(schema.const);
  }
  if (Array.isArray(schema.enum) && schema.enum.length > 0 && !schema.enum.some(entry => jsonValueEqual(entry, value))) {
    return where + ' must be one of ' + JSON.stringify(schema.enum);
  }
  const type = schema.type;
  if (typeof type === 'string') {
    const actual = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
    if (type === 'integer' ? !(actual === 'number' && Number.isInteger(value)) : actual !== type) {
      return where + ' must be ' + type + ' (got ' + actual + ')';
    }
  } else if (Array.isArray(type) && type.length > 0) {
    const actual = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
    const matches = type.some(entry => entry === 'integer'
      ? actual === 'number' && Number.isInteger(value)
      : entry === actual);
    if (!matches) return where + ' must be one of ' + JSON.stringify(type) + ' (got ' + actual + ')';
  }
  const stringLength = typeof value === 'string' ? Array.from(value).length : 0;
  if (typeof schema.minLength === 'number' && typeof value === 'string' && stringLength < schema.minLength) {
    return where + ' must be at least ' + schema.minLength + ' characters';
  }
  if (typeof schema.maxLength === 'number' && typeof value === 'string' && stringLength > schema.maxLength) {
    return where + ' must be at most ' + schema.maxLength + ' characters';
  }
  if (typeof schema.minimum === 'number' && typeof value === 'number' && value < schema.minimum) {
    return where + ' must be >= ' + schema.minimum;
  }
  if (typeof schema.maximum === 'number' && typeof value === 'number' && value > schema.maximum) {
    return where + ' must be <= ' + schema.maximum;
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) return where + ' must hold at least ' + schema.minItems + ' items';
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) return where + ' must hold at most ' + schema.maxItems + ' items';
    const itemSchema = schema.items;
    if (itemSchema && typeof itemSchema === 'object' && !Array.isArray(itemSchema)) {
      for (let index = 0; index < value.length; index++) {
        const failure = schemaError(itemSchema, value[index], where + '[' + index + ']', depth + 1);
        if (failure) return failure;
      }
    }
    return '';
  }
  if (value && typeof value === 'object') {
    const properties = schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties) ? schema.properties : {};
    const names = Object.keys(properties);
    if (names.length > MAX_SCHEMA_PROPERTIES) return where + ' has too many outputSchema properties';
    if (Array.isArray(schema.required)) {
      for (const name of schema.required) {
        if (typeof name !== 'string') continue;
        if (!Object.prototype.hasOwnProperty.call(value, name)) return where + ' is missing required property "' + name + '"';
      }
    }
    for (const name of names) {
      if (!Object.prototype.hasOwnProperty.call(value, name)) continue;
      const failure = schemaError(properties[name], value[name], where + '.' + name, depth + 1);
      if (failure) return failure;
    }
    if (schema.additionalProperties === false) {
      for (const name of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(properties, name)) return where + ' has an unexpected property "' + name + '"';
      }
    }
  }
  return '';
}

function checkOutputSchema(schema, output) {
  const parsed = parseJsonOutput(output);
  if (!parsed.ok) return { ok: false, error: 'the final answer is not JSON (' + parsed.error + ')' };
  const failure = schemaError(schema, parsed.value, '', 0);
  if (failure) return { ok: false, error: failure };
  return { ok: true, value: parsed.value };
}

function emptyWorker(name) {
  return {
    name,
    uid: name + ':' + (++workerSequence) + ':' + Date.now(),
    role: '',
    agent: '',
    agentPrompt: '',
    model: '',
    thinking: '',
    tools: [],
    readOnly: false,
    treeBase: undefined,
    mcp: false,
    ownedPaths: [],
    timeoutMs: DEFAULT_TIMEOUT_MS,
    maxTurns: 0,
    maxCostUsd: 0,
    idleTimeoutMs: 0,
    maxToolErrors: DEFAULT_MAX_TOOL_ERRORS,
    retries: 0,
    status: 'starting',
    child: null,
    promptFile: undefined,
    processAbort: undefined,
    stderr: '',
    permissionReady: false,
    permissionFailed: false,
    readyResolvers: [],
    pending: null,
    preparingTurn: false,
    queue: [],
    output: '',
    task: '',
    progressText: '',
    activity: '',
    activeTools: new Map(),
    activeToolEntries: new Map(),
    recentTools: [],
    filesChanged: new Set(),
    blockedBy: [],
    waitingApproval: false,
    pendingApprovalTool: '',
    pendingApprovalCount: 0,
    preApprovalActivity: '',
    lastActivityAt: undefined,
    contextTokens: undefined,
    consecutiveToolErrors: 0,
    handoff: undefined,
    contextLost: false,
    lastSettled: undefined,
    uncollectedSettled: [],
    usage: emptyUsage(),
    startedAt: undefined,
    finishedAt: undefined,
    errorMessage: '',
    turnFailed: false,
    recycled: false,
    idleTimer: undefined,
    spawnPromise: undefined,
    // The role/agent/model/thinking/tools/readOnly/mcp/ownedPaths the live
    // process was actually started with. The record above may already name
    // newer values (swarm_spawn updates it before the process is replaced), so
    // the diff for a restart compares against this, never against the record.
    spawnConfig: undefined,
    // The model Pi reported for a turn. It is a reading, not a spawn setting:
    // folding it into \`model\` would make the record disagree with the live
    // argv and a later swarm_spawn that names no model would look like a
    // configuration change.
    observedModel: '',
    activeEditorToken: undefined,
    ctx: undefined
  };
}

function snapshot(worker) {
  const conflict = worker.tree?.conflict === true || worker.tree?.resolving === true || Boolean(worker.tree?.conflictBase);
  return {
    name: worker.name,
    uid: worker.uid,
    branch: worker.tree?.branch,
    worktree: worker.tree?.cwd,
    commit: worker.tree?.commit,
    orchestrator: worker.team?.orchestrator?.branch,
    sharedFolder: worker.team?.sharedFolder,
    role: worker.role,
    status: worker.status,
    model: worker.model || worker.observedModel || undefined,
    thinking: worker.thinking || undefined,
    task: worker.pending ? worker.task : worker.queue[0]?.label ?? worker.queue[0]?.text ?? worker.task,
    output: bounded(worker.output, MAX_SNAPSHOT_OUTPUT_CHARS),
    outputTruncated: worker.output.length > MAX_SNAPSHOT_OUTPUT_CHARS,
    progressText: worker.status === 'working' ? worker.progressText.slice(-MAX_PROGRESS_TEXT_CHARS) : '',
    activity: worker.status === 'working' ? worker.activity : undefined,
    toolName: worker.status === 'working' ? [...worker.activeTools.values()].join(', ') : undefined,
    startedAt: worker.startedAt,
    finishedAt: worker.finishedAt,
    recycled: worker.recycled === true || undefined,
    queued: worker.queue.length || undefined,
    turns: worker.usage.turns,
    tokens: worker.usage.input + worker.usage.output + worker.usage.cacheRead + worker.usage.cacheWrite,
    // The split, so the conversation's usage card can fold a worker into its
    // own input/cache/output rows instead of printing a second total. It is
    // cumulative for this worker instance; a later snapshot replaces an
    // earlier one rather than adding to it.
    usage: {
      input: worker.usage.input,
      output: worker.usage.output,
      cacheRead: worker.usage.cacheRead,
      cacheWrite: worker.usage.cacheWrite,
      cost: worker.usage.cost
    },
    cost: worker.usage.cost,
    errorMessage: worker.errorMessage || undefined,
    waitingApproval: worker.waitingApproval === true || undefined,
    pendingApprovalTool: worker.waitingApproval && worker.pendingApprovalTool ? worker.pendingApprovalTool : undefined,
    lastActivityAt: worker.lastActivityAt,
    contextTokens: worker.contextTokens,
    recentTools: worker.recentTools.length ? worker.recentTools.map(entry => ({ ...entry })) : undefined,
    filesChanged: worker.filesChanged.size ? [...worker.filesChanged] : undefined,
    diffStat: worker.tree?.diffStat,
    unmerged: worker.tree?.unmerged === true || undefined,
    conflict: conflict || undefined,
    readOnly: worker.readOnly === true || undefined,
    ownedPaths: worker.ownedPaths.length ? worker.ownedPaths.slice() : undefined,
    blockedBy: worker.blockedBy.length ? worker.blockedBy.slice() : undefined
  };
}

function snapshots() {
  return [...workers.values()].map(snapshot);
}

function currentTeam() {
  for (const worker of workers.values()) {
    if (worker.team) return worker.team;
  }
  return undefined;
}

function statusDetails(extra) {
  const team = currentTeam();
  const summary = team ? teamSummary(team) : undefined;
  return {
    workers: snapshots(),
    ...(summary ? { team: summary } : {}),
    ...(extra || {})
  };
}

function currentContext() {
  for (const worker of workers.values()) {
    if (worker.ctx) return worker.ctx;
  }
  return undefined;
}

function publishStatus(force, ctx = currentContext()) {
  if (submittingBatch || !ctx) return;
  const at = Date.now();
  if (!force && at - lastPublishAt < PROGRESS_THROTTLE_MS) {
    if (!publishTimer) {
      publishTimer = setTimeout(() => {
        publishTimer = undefined;
        publishStatus(true);
      }, PROGRESS_THROTTLE_MS - Math.max(0, at - lastPublishAt));
    }
    return;
  }
  // A forced lifecycle update already includes every worker's latest state.
  if (publishTimer) clearTimeout(publishTimer);
  publishTimer = undefined;
  if (batchStatusTimer) clearTimeout(batchStatusTimer);
  batchStatusTimer = undefined;
  lastPublishAt = at;
  try {
    const team = currentTeam();
    const payload = team ? { workers: snapshots(), team: teamSummary(team) } : { workers: snapshots() };
    ctx.ui.setStatus(STATUS_KEY, JSON.stringify(payload));
  } catch {
    // A closed lead session only costs the live panel view.
  }
}

// Adjacent ready/settled events share one full roster. Prompts and their
// promises never wait on this timer, and the batch flushes before returning.
function publishTurnStatus(turn) {
  if (!turn?.batch) return publishStatus(true);
  if (submittingBatch || batchStatusTimer) return;
  batchStatusTimer = setTimeout(() => publishStatus(true), 16);
  batchStatusTimer.unref?.();
}

async function materializeConflictForLiveWorker(worker) {
  const { tree, team } = worker;
  if (!tree || !team || team.sharedFolder || !tree.conflictBase || tree.resolving) return;
  await trackGit(team, (async () => {
    const state = await inspectTree(tree, false);
    if (state.head !== tree.head) throw new Error('Worker branch changed outside Swarm: ' + tree.branch);
    const identity = await ensureIdentityArgs(team);
    try {
      await git(tree.path, '-c', 'commit.gpgsign=false', ...identity,
        'merge', '--no-commit', '--no-ff', '--no-verify', '--no-autostash', '--no-overwrite-ignore', tree.conflictBase);
    } catch (error) {
      if (error.code !== 1 || !await git(tree.path, 'ls-files', '-u')) throw error;
    }
    tree.resolving = true;
    tree.conflict = true;
  })());
}

function scheduleWorker(worker) {
  if (worker.pending || worker.preparingTurn || !worker.queue.length) return;
  const nextTurn = worker.queue[0];
  if (nextTurn.freshContext) {
    nextTurn.freshContext = false;
    nextTurn.attachHandoff = true;
    if (worker.child) recycleWorker(worker, true);
  }
  const needsSync = Boolean(nextTurn.sync && worker.tree && worker.team && !worker.team.sharedFolder);
  const needsConflict = Boolean(worker.child && worker.permissionReady && worker.tree?.conflictBase && !worker.tree.resolving);
  if (needsSync || needsConflict) {
    worker.preparingTurn = true;
    (async () => {
      try {
        if (needsSync) {
          nextTurn.sync = false;
          const synced = await syncTree(worker.team, worker.tree);
          if (!synced.synced) {
            if (!nextTurn.autoSync) throw new Error(synced.reason || 'Could not synchronize worker worktree.');
          }
        }
        if (needsConflict) {
          await materializeConflictForLiveWorker(worker);
        }
      } catch (error) {
        worker.preparingTurn = false;
        if (worker.queue[0] === nextTurn) {
          const failedTurn = worker.queue.shift();
          worker.status = 'failed';
          worker.finishedAt = Date.now();
          worker.errorMessage = error instanceof Error ? error.message : String(error);
          recordSettled(worker, failedTurn);
          const result = turnResult(worker, failedTurn);
          publishTurnStatus(failedTurn);
          resolveTurn(failedTurn, result);
        }
        if (workers.get(worker.name) === worker && worker.queue.length) {
          queueMicrotask(() => scheduleWorker(worker));
        }
        return;
      }
      worker.preparingTurn = false;
      if (workers.get(worker.name) === worker) scheduleWorker(worker);
    })();
    return;
  }
  if (!worker.child) {
    // The ready signal will resume dispatch. Other submissions use the same
    // queue even while the replacement Pi process is booting.
    ensureWorker(worker, worker.ctx);
  } else if (worker.permissionReady) {
    // Only turns sharing this Pi context need to wait for each other.
    sendTurn(worker, worker.queue.shift());
  }
}

// A V8 option is only safe on runtimes we have exercised directly. Never
// forward it via NODE_OPTIONS to the worker's tools or a custom executable.
function workerMemoryFlags() {
  const version = process.versions?.v8 || '';
  if (!version.startsWith('13.6.') && !version.startsWith('15.2.')) return [];
  if (process.env?.NODE_OPTIONS?.includes('memory-saver-mode')) return [];
  const available = process.availableMemory?.();
  return available > 0 && available < MEMORY_PRESSURE_BYTES ? ['--memory-saver-mode'] : [];
}

function piInvocation(args) {
  const currentScript = process.argv[1];
  if (currentScript && existsSync(currentScript)) return { command: process.execPath, args: [...workerMemoryFlags(), currentScript, ...args] };
  return { command: FALLBACK_INVOCATION.command, args: [...FALLBACK_INVOCATION.prefixArgs, ...args] };
}

function systemPromptArgument(systemPrompt) {
  if (systemPrompt.length <= MAX_INLINE_SYSTEM_PROMPT_CHARS ||
      typeof writeFileSync !== 'function' || typeof tmpdir !== 'function' || typeof path?.join !== 'function') {
    return { value: systemPrompt, file: undefined };
  }
  const id = typeof randomUUID === 'function' ? randomUUID() : (Date.now() + '-' + (++promptFileSequence));
  const file = path.join(tmpdir(), 'pi-swarm-prompt-' + id + '.txt');
  writeFileSync(file, systemPrompt, { encoding: 'utf8', mode: 0o600 });
  promptFiles.add(file);
  return { value: file, file };
}

function releasePromptFile(file) {
  if (!file) return;
  promptFiles.delete(file);
  try {
    if (typeof rmSync === 'function') rmSync(file, { force: true });
    else if (typeof unlinkSync === 'function') unlinkSync(file);
  } catch {}
}

function cleanupAllPromptFiles() {
  for (const file of [...promptFiles]) releasePromptFile(file);
}

// Two tool calls can name the same cold worker at once; a second spawn while
// one is starting would orphan the first child, and both stdout streams would
// feed one worker state. Share the in-flight spawn instead.
const startProcess = launchInCheckout;
function ensureWorker(worker, ctx) {
  if (worker.spawnPromise) return worker.spawnPromise;
  if (worker.child) return Promise.resolve(true);
  worker.status = 'starting';
  const spawned = startProcess(worker, ctx, () => worker.spawnPromise === spawned).catch(error => {
    if (worker.spawnPromise !== spawned) return false;
    worker.errorMessage = error.message;
    stopWorker(worker, 'failed');
    return false;
  }).finally(() => {
    if (worker.spawnPromise === spawned) worker.spawnPromise = undefined;
  });
  worker.spawnPromise = spawned;
  return spawned;
}

// taskkill scans the Windows process tree. A bulk stop should not start one
// competing scan per worker. Keep child handles until dispatch so exited
// processes are filtered out before their PIDs enter a command.
const windowsStops = new Set();
function flushWindowsStops(sync = false) {
  const live = child => child.exitCode == null && child.signalCode == null;
  const children = [...windowsStops].filter(live);
  windowsStops.clear();
  // Keep the command line within Windows limits even for very large teams.
  for (let i = 0; i < children.length; i += 256) {
    const batch = children.slice(i, i + 256).filter(live);
    if (!batch.length) continue;
    const args = batch.flatMap(child => ['/PID', String(child.pid)]);
    args.push('/T', '/F');
    const fallback = () => {
      for (const child of batch) {
        if (live(child)) try { child.kill('SIGKILL'); } catch {}
      }
    };
    try {
      if (sync) {
        execFileSync('taskkill.exe', args, { windowsHide: true, timeout: 5000, stdio: 'ignore' });
      } else {
        execFile('taskkill.exe', args, { windowsHide: true, timeout: 5000 }, error => {
          if (error) fallback();
        });
      }
    } catch { fallback(); }
  }
}

function killProcessTree(child) {
  if (!child) return;
  try {
    if (process.platform === 'win32') {
      if (child.pid) {
        if (!windowsStops.size) queueMicrotask(flushWindowsStops);
        windowsStops.add(child);
        return;
      }
      child.kill('SIGKILL');
      return;
    }
    if (child.pid) process.kill(-child.pid, 'SIGKILL');
    else child.kill('SIGKILL');
  } catch {
    try { child.kill('SIGKILL'); } catch {}
  }
}

function stopChildGracefully(child) {
  if (!child || child.exitCode != null || child.signalCode != null) return;
  const stdin = child.stdin;
  if (!stdin || !stdin.writable || stdin.destroyed) {
    killProcessTree(child);
    return;
  }
  const entry = { child, timer: undefined };
  const cleanup = () => {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = undefined;
    gracefulStops.delete(entry);
    child.removeListener?.('close', cleanup);
    child.removeListener?.('exit', cleanup);
  };
  gracefulStops.add(entry);
  child.once?.('close', cleanup);
  child.once?.('exit', cleanup);
  entry.timer = setTimeout(() => {
    cleanup();
    killProcessTree(child);
  }, GRACEFUL_STOP_MS);
  if (typeof entry.timer.unref === 'function') entry.timer.unref();
  try {
    stdin.write(JSON.stringify({ type: 'abort' }) + '\\n');
    stdin.end?.();
  } catch {
    cleanup();
    killProcessTree(child);
  }
}

function clearIdleTimer(worker) {
  if (worker.idleTimer) {
    clearTimeout(worker.idleTimer);
    worker.idleTimer = undefined;
  }
}

function clearTurnTimers(turn) {
  if (!turn) return;
  if (turn.timer) { clearTimeout(turn.timer); turn.timer = undefined; }
  if (turn.idleTimer) { clearTimeout(turn.idleTimer); turn.idleTimer = undefined; }
}

function armTurnTimers(worker, turn) {
  if (!turn || worker.pending !== turn || turn.paused) return;
  clearTurnTimers(turn);
  turn.timerStartedAt = Date.now();
  const remaining = Math.max(1, turn.remainingMs ?? worker.timeoutMs);
  turn.timer = setTimeout(() => {
    if (!worker.pending || worker.pending !== turn || turn.paused) return;
    turn.timedOut = true;
    worker.errorMessage = 'The worker timed out after ' + worker.timeoutMs + ' ms.';
    stopWorker(worker, 'failed');
  }, remaining);
  if (typeof turn.timer.unref === 'function') turn.timer.unref();
  armIdleWatchdog(worker, turn);
}

function armIdleWatchdog(worker, turn) {
  if (!turn || worker.pending !== turn || turn.paused || !worker.idleTimeoutMs) return;
  if (turn.idleTimer) { clearTimeout(turn.idleTimer); turn.idleTimer = undefined; }
  turn.idleTimer = setTimeout(() => {
    if (!worker.pending || worker.pending !== turn || turn.paused) return;
    turn.guardrailTripped = true;
    worker.errorMessage = 'The worker stalled with no activity for ' + worker.idleTimeoutMs + ' ms.';
    stopWorker(worker, 'failed');
  }, worker.idleTimeoutMs);
  if (typeof turn.idleTimer.unref === 'function') turn.idleTimer.unref();
}

function pauseTurnTimer(worker) {
  const turn = worker.pending;
  if (!turn || turn.paused) return;
  const elapsed = turn.timerStartedAt !== undefined ? Math.max(0, Date.now() - turn.timerStartedAt) : 0;
  turn.remainingMs = Math.max(1, (turn.remainingMs ?? worker.timeoutMs) - elapsed);
  turn.paused = true;
  clearTurnTimers(turn);
}

function resumeTurnTimer(worker) {
  const turn = worker.pending;
  if (!turn || !turn.paused) return;
  turn.paused = false;
  armTurnTimers(worker, turn);
}

function detachWorkerProcess(worker) {
  clearIdleTimer(worker);
  const child = worker.child;
  worker.child = null;
  releasePromptFile(worker.promptFile);
  worker.promptFile = undefined;
  worker.permissionReady = false;
  worker.spawnPromise = undefined;
  worker.spawnConfig = undefined;
  worker.waitingApproval = false;
  worker.pendingApprovalTool = '';
  worker.pendingApprovalCount = 0;
  worker.preApprovalActivity = '';
  const editorToken = worker.activeEditorToken;
  worker.activeEditorToken = undefined;
  if (editorToken && worker.ctx?.ui) {
    try { worker.ctx.ui.setStatus(SWARM_EDITOR_CANCEL_STATUS_KEY, editorToken); } catch {}
  }
  worker.processAbort?.abort();
  worker.processAbort = undefined;
  return child;
}

function recycleWorker(worker, force = false) {
  if (!worker.child) return;
  if (!force && (worker.pending || worker.queue.length)) return;
  // Keep settings and the latest report for status and collection.
  const child = detachWorkerProcess(worker);
  worker.recycled = true;
  if (worker.handoff || worker.usage.turns > 0) worker.contextLost = true;
  worker.contextTokens = undefined;
  worker.stderr = '';
  worker.progressText = '';
  killProcessTree(child);
}

function scheduleIdleRecycle(worker) {
  clearIdleTimer(worker);
  worker.idleTimer = setTimeout(() => {
    worker.idleTimer = undefined;
    if (worker.pending || worker.queue.length || !worker.child) return;
    recycleWorker(worker);
    publishStatus(true);
  }, IDLE_RECYCLE_MS);
  if (typeof worker.idleTimer.unref === 'function') worker.idleTimer.unref();
}

function settleReady(worker, ready) {
  const resolvers = worker.readyResolvers;
  worker.readyResolvers = [];
  for (const resolve of resolvers) resolve(ready);
}

function writeRecord(worker, record) {
  const child = worker.child;
  if (!child || !child.stdin || !child.stdin.writable || child.stdin.destroyed) return false;
  try {
    child.stdin.write(JSON.stringify(record) + '\\n');
    return true;
  } catch {
    return false;
  }
}

function pushUncollectedSettled(worker, entry) {
  if (!worker || !entry) return;
  if (!Array.isArray(worker.uncollectedSettled)) worker.uncollectedSettled = [];
  worker.uncollectedSettled.push(entry);
  if (worker.uncollectedSettled.length > 64) worker.uncollectedSettled.shift();
}

function recordSettled(worker, turn) {
  const status = turn?.timedOut ? 'timed_out'
    : worker.status === 'idle' ? 'completed'
    : worker.status === 'stopped' ? 'aborted'
    : worker.status;
  const entry = {
    ...(turn?.id ? { turnId: turn.id } : {}),
    name: worker.name,
    status,
    finishedAt: worker.finishedAt,
    ...(worker.output ? { output: bounded(worker.output, MAX_SNAPSHOT_OUTPUT_CHARS) } : {}),
    ...(worker.errorMessage ? { errorMessage: worker.errorMessage } : {})
  };
  if (turn) turn.settledRecord = entry;
  worker.lastSettled = entry;
  if (turn?.background) pushUncollectedSettled(worker, entry);
  return entry;
}

function turnResult(worker, turn) {
  return {
    status: turn?.timedOut ? 'timed_out' : worker.status,
    text: workerText(worker, turn),
    output: worker.output,
    turnId: turn?.id,
    settled: turn?.settledRecord
  };
}

function resolveTurn(turn, result) {
  clearTurnTimers(turn);
  turn.removeAbortListener?.();
  turn.resolve(result);
}

function canRetryTurn(worker, turn) {
  if (!turn || workers.get(worker.name) !== worker) return false;
  if (turn.attempts >= turn.maxAttempts) return false;
  if (turn.modelTurns > 0 || turn.sawTool) return false;
  if (turn.aborted || turn.timedOut || turn.guardrailTripped || turn.schemaFailed) return false;
  if (turn.signal?.aborted) return false;
  if (worker.tree?.conflictBase || worker.tree?.resolving) return false;
  return true;
}

function retryTurn(worker, turn) {
  clearTurnTimers(turn);
  worker.pending = null;
  worker.activity = 'Retrying';
  worker.errorMessage = '';
  worker.turnFailed = false;
  worker.activeTools.clear();
  worker.activeToolEntries.clear();
  if (worker.handoff || worker.usage.turns > 0) worker.contextLost = true;
  const child = detachWorkerProcess(worker);
  killProcessTree(child);
  if (worker.queue[0] !== turn) worker.queue.unshift(turn);
  publishTurnStatus(turn);
  const delay = RETRY_DELAY_MS * Math.max(1, turn.attempts);
  const timer = setTimeout(() => {
    if (turn.signal?.aborted || workers.get(worker.name) !== worker) return;
    scheduleWorker(worker);
  }, delay);
  if (typeof timer.unref === 'function') timer.unref();
}

function finishTurn(worker, ok, error) {
  const turn = worker.pending;
  if (!turn) return;
  if (!ok && canRetryTurn(worker, turn)) {
    retryTurn(worker, turn);
    return;
  }
  if (ok && turn.outputSchema) {
    const checked = checkOutputSchema(turn.outputSchema, worker.output);
    if (!checked.ok) {
      turn.schemaFailed = true;
      const schemaMsg = 'Worker answer did not match outputSchema: ' + checked.error +
        '\\n\\nRaw output:\\n' + (worker.output || '(no output)');
      completeTurn(worker, false, schemaMsg);
      return;
    }
  }
  if (ok && worker.tree) {
    if (turn.committing) return;
    turn.committing = true;
    clearTurnTimers(turn);
    worker.activity = 'Committing…';
    publishTurnStatus(turn);
    trackGit(worker.team, commitTurn(worker, turn)).then(() => {
      if (worker.pending === turn) completeTurn(worker, true);
    }, reason => {
      if (worker.pending !== turn) return;
      const detail = reason.message + '\\n' + worker.tree.branch + ' at ' + worker.tree.path +
        '\\n' + teamText(worker.team);
      if (worker.tree.conflictBase && worker.child) {
        // Keep the live process alive so follow-up swarm_message resolves the
        // conflict with full memory of its original edits.
        completeTurn(worker, false, detail);
        return;
      }
      worker.errorMessage = detail;
      stopWorker(worker, 'failed');
    });
    return;
  }
  if (!ok && worker.tree) {
    worker.errorMessage = error || 'The worker failed.';
    stopWorker(worker, 'failed');
    return;
  }
  completeTurn(worker, ok, error);
}

function completeTurn(worker, ok, error) {
  const turn = worker.pending;
  clearTurnTimers(turn);
  worker.pending = null;
  worker.status = ok ? 'idle' : 'failed';
  worker.finishedAt = Date.now();
  worker.lastActivityAt = worker.finishedAt;
  worker.activity = '';
  worker.activeTools.clear();
  worker.activeToolEntries.clear();
  worker.waitingApproval = false;
  worker.pendingApprovalTool = '';
  worker.pendingApprovalCount = 0;
  worker.preApprovalActivity = '';
  worker.errorMessage = ok ? '' : (error || 'The worker failed.');
  if (ok) worker.progressText = '';
  worker.handoff = {
    task: bounded(worker.task, 400),
    status: worker.status,
    output: bounded(worker.output, 1500),
    errorMessage: worker.errorMessage ? bounded(worker.errorMessage, 400) : '',
    commit: worker.tree?.commit,
    filesChanged: [...worker.filesChanged].slice(0, 20),
    at: worker.finishedAt
  };
  recordSettled(worker, turn);
  if (worker.child && !worker.queue.length) {
    if (turn.release) recycleWorker(worker);
    else scheduleIdleRecycle(worker);
  }
  publishTurnStatus(turn);
  resolveTurn(turn, turnResult(worker, turn));
  if (worker.queue.length) queueMicrotask(() => scheduleWorker(worker));
}

function settleQueue(worker, result) {
  for (const turn of worker.queue.splice(0)) {
    clearTurnTimers(turn);
    turn.removeAbortListener?.();
    if (result?.status === 'stopped') turn.aborted = true;
    if (turn.background) {
      const prevError = worker.errorMessage;
      if (result?.status === 'stopped' && !worker.errorMessage && result.text) {
        worker.errorMessage = result.text;
      }
      recordSettled(worker, turn);
      worker.errorMessage = prevError;
    }
    turn.resolve({
      ...result,
      turnId: turn.id,
      ...(turn.settledRecord ? { settled: turn.settledRecord } : {})
    });
  }
}

function stopWorker(worker, status, notify = true, graceful = false) {
  const hadPending = Boolean(worker.pending);
  const child = detachWorkerProcess(worker);
  worker.status = status;
  worker.finishedAt = Date.now();
  worker.lastActivityAt = worker.finishedAt;
  worker.activity = '';
  worker.activeTools.clear();
  worker.activeToolEntries.clear();
  if (worker.handoff || worker.usage.turns > 0) worker.contextLost = true;
  worker.contextTokens = undefined;
  if (graceful && hadPending) stopChildGracefully(child);
  else killProcessTree(child);
  settleReady(worker, false);
  const turn = worker.pending;
  worker.pending = null;
  if (turn) {
    clearTurnTimers(turn);
    if (status === 'stopped') turn.aborted = true;
    recordSettled(worker, turn);
  }
  const result = turnResult(worker, turn);
  settleQueue(worker, status === 'stopped'
    ? { status, text: '[' + worker.name + '] stopped before the task started.' }
    : result);
  if (turn) resolveTurn(turn, result);
  if (notify) publishStatus(true);
}

function onProcessExit(worker, child, message) {
  if (worker.child !== child) return;
  detachWorkerProcess(worker);
  if (worker.handoff || worker.usage.turns > 0) worker.contextLost = true;
  worker.contextTokens = undefined;
  settleReady(worker, false);
  if (worker.pending) {
    finishTurn(worker, false, message || worker.stderr.trim() || 'The worker process exited before the task settled.');
    return;
  }
  if (worker.queue.length) {
    const headTurn = worker.queue[0];
    headTurn.attempts += 1;
    if (canRetryTurn(worker, headTurn)) {
      retryTurn(worker, headTurn);
      return;
    }
  }
  worker.status = 'failed';
  worker.finishedAt = Date.now();
  worker.errorMessage = message || worker.stderr.trim() || 'The worker process exited.';
  settleQueue(worker, turnResult(worker));
  publishStatus(true);
}

function formatHandoffCapsule(handoff) {
  if (!handoff) return '';
  const lines = ['<prior-handoff>'];
  if (handoff.task) lines.push('Previous task: ' + handoff.task);
  if (handoff.status) lines.push('Outcome: ' + handoff.status);
  if (handoff.commit) lines.push('Last commit: ' + handoff.commit);
  if (handoff.filesChanged?.length) lines.push('Changed files: ' + handoff.filesChanged.join(', '));
  if (handoff.errorMessage) lines.push('Last error: ' + handoff.errorMessage);
  if (handoff.output) lines.push('Prior report excerpt:\\n' + handoff.output);
  lines.push('</prior-handoff>');
  return lines.join('\\n');
}

function spawnWorker(worker, ctx, cwd) {
  worker.ctx = ctx;
  worker.status = 'starting';
  worker.errorMessage = '';
  worker.stderr = '';
  worker.progressText = '';
  worker.activity = 'Starting';
  worker.recycled = false;
  worker.contextTokens = undefined;
  worker.waitingApproval = false;
  worker.pendingApprovalTool = '';
  worker.pendingApprovalCount = 0;
  worker.preApprovalActivity = '';
  worker.lastActivityAt = Date.now();
  worker.permissionReady = !APPROVAL_EXTENSION_PATH;
  worker.permissionFailed = false;
  clearIdleTimer(worker);
  publishStatus(true);

  const args = ['--mode', 'rpc', '--no-session', ${JSON.stringify(trustProject ? '--approve' : '--no-approve')}];
  if (!worker.mcp) args.push('--no-mcp');
  if (WORKSPACE_TOOLS_EXTENSION_PATH) args.push('--extension', WORKSPACE_TOOLS_EXTENSION_PATH);
  if (WORKER_CONTEXT_PATH) args.push('--extension', WORKER_CONTEXT_PATH);
  if (APPROVAL_EXTENSION_PATH) args.push('--extension', APPROVAL_EXTENSION_PATH);
  if (worker.model) args.push('--model', worker.model);
  if (worker.thinking) args.push('--thinking', worker.thinking);
  if (worker.tools.length > 0) args.push('--tools', worker.tools.join(','));
  let systemPrompt = WORKER_SYSTEM_PROMPT + '\\n\\nYour worker name is "' + worker.name + '".';
  if (worker.readOnly) {
    systemPrompt += ' You are a read-only verifier/reviewer worker. Inspect files and report findings without creating, editing, or deleting any files.';
  } else if (worker.team?.sharedFolder) {
    systemPrompt += ' You work directly in a shared folder with other workers. Use relative paths and edit only your assigned files. Preserve existing and concurrent edits. Report overlapping work to the lead before changing it. Do not initialize Git. Verify your changes and report the paths changed.';
  } else {
    systemPrompt += ' Work only in your own Git worktree using relative paths. Do not switch branches, commit, merge or push. Swarm commits your successful changes and merges them into the orchestrator. Keep generated artifacts and credentials out of the change.';
    systemPrompt += worker.tree?.resolving
      ? ' Swarm prepared a conflict in your worktree. Resolve the conflicting files here, stage the resolved paths with git add and verify the result before reporting success.'
      : ' Leave staging to Swarm.';
  }
  if (worker.ownedPaths.length) {
    systemPrompt += ' You may only edit or write files within these owned paths: ' + worker.ownedPaths.join(', ') + '.';
  }
  if (worker.agentPrompt) systemPrompt += '\\n\\n' + worker.agentPrompt;
  if (worker.role) systemPrompt += '\\n\\nRole:\\n' + worker.role;
  const promptArg = systemPromptArgument(systemPrompt);
  args.push('--append-system-prompt', promptArg.value);

  const invocation = piInvocation(args);
  const stderrDecoder = new StringDecoder('utf8');

  let child;
  try {
    const childEnv = stripBridgeEnv(process.env);
    if (worker.readOnly) childEnv.PI_DESKTOP_SWARM_READ_ONLY = '1';
    else delete childEnv.PI_DESKTOP_SWARM_READ_ONLY;
    if (worker.ownedPaths.length) childEnv.PI_DESKTOP_SWARM_OWNED_PATHS = JSON.stringify(worker.ownedPaths);
    else delete childEnv.PI_DESKTOP_SWARM_OWNED_PATHS;
    if (process.platform !== 'win32' && typeof process.pid === 'number' && process.pid > 1) {
      childEnv.PI_DESKTOP_WATCH_PARENT_PID = String(process.pid);
    }
    child = spawn(invocation.command, invocation.args, {
      cwd,
      env: childEnv,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true
    });
  } catch (error) {
    releasePromptFile(promptArg.file);
    worker.status = 'failed';
    worker.errorMessage = error instanceof Error ? error.message : String(error);
    settleQueue(worker, turnResult(worker));
    publishStatus(true);
    return Promise.resolve(false);
  }
  worker.child = child;
  worker.promptFile = promptArg.file;
  // Captured once the process exists: these are the values its argv and
  // system prompt were built from, and the only values a live worker runs.
  worker.spawnConfig = {
    role: worker.role,
    agent: worker.agent,
    agentPrompt: worker.agentPrompt,
    model: worker.model,
    thinking: worker.thinking,
    readOnly: worker.readOnly,
    mcp: worker.mcp,
    tools: worker.tools.slice(),
    ownedPaths: worker.ownedPaths.slice()
  };
  worker.processAbort = new AbortController();
  worker.startedAt = Date.now();
  worker.lastActivityAt = worker.startedAt;
  worker.finishedAt = undefined;
  const reader = createChildRpcReader(event => {
    if (worker.child === child) handleEvent(worker, event, ctx);
  }, () => {
    if (worker.child !== child) return;
    worker.errorMessage = 'A worker RPC record exceeded the 64 MB limit.';
    stopWorker(worker, 'failed');
  }, projectSwarmHeader);
  child.stdout.on('data', chunk => {
    if (worker.child !== child) return;
    if (worker.pending && !worker.pending.committing) {
      worker.lastActivityAt = Date.now();
      armIdleWatchdog(worker, worker.pending);
    }
    reader.write(chunk);
  });
  child.stderr.on('data', chunk => {
    if (worker.child === child) worker.stderr = bounded(worker.stderr + stderrDecoder.write(chunk), MAX_STDERR_CHARS);
  });
  child.stderr.on('end', () => {
    if (worker.child === child) worker.stderr = bounded(worker.stderr + stderrDecoder.end(), MAX_STDERR_CHARS);
  });
  child.stdin.on('error', () => {});
  child.on('error', error => {
    onProcessExit(worker, child, error instanceof Error ? error.message : String(error));
  });
  child.on('close', () => onProcessExit(worker, child, ''));

  return new Promise(resolve => {
    if (worker.permissionReady) {
      workerReady(worker);
      resolve(true);
      return;
    }
    const timer = setTimeout(() => {
      if (worker.permissionReady || worker.child !== child) return;
      worker.permissionFailed = true;
      worker.errorMessage = 'Pi did not load its tool approval controls.';
      stopWorker(worker, 'failed');
      settleReady(worker, false);
      resolve(false);
    }, 30_000);
    if (typeof timer.unref === 'function') timer.unref();
    worker.readyResolvers.push(ok => {
      clearTimeout(timer);
      resolve(ok);
    });
  });
}

function workerReady(worker) {
  worker.permissionReady = true;
  worker.status = 'idle';
  worker.activity = '';
  worker.lastActivityAt = Date.now();
  settleReady(worker, true);
  if (!worker.queue.length) scheduleIdleRecycle(worker);
  scheduleWorker(worker);
  if (!worker.pending) publishStatus(true);
}

// A lead may pass the same signal to every assignment. Keep one listener
// until its last live turn settles, including background dispatches.
function watchAbort(signal, cancel) {
  let group = abortGroups.get(signal);
  if (!group) {
    const callbacks = new Set();
    const abort = () => {
      abortGroups.delete(signal);
      const outer = submittingBatch;
      submittingBatch = true;
      try {
        for (const callback of callbacks) callback();
      } finally {
        callbacks.clear();
        submittingBatch = outer;
        publishStatus(true);
      }
    };
    group = { callbacks, abort };
    abortGroups.set(signal, group);
    signal.addEventListener('abort', abort, { once: true });
  }
  group.callbacks.add(cancel);
  return () => {
    group.callbacks.delete(cancel);
    if (!group.callbacks.size && abortGroups.get(signal) === group) {
      signal.removeEventListener('abort', group.abort);
      abortGroups.delete(signal);
    }
  };
}

// Submission is synchronous. The promise follows this exact turn from
// acceptance through startup, any same-worker queue and settlement.
function startTurn(worker, ctx, text, kind, onStart, signal, options = {}) {
  if (integrating) return { ok: false, error: 'Wait for Swarm integration to finish.' };
  if (!ctx) return { ok: false, error: 'The lead session is not available.' };
  if (signal?.aborted) return { ok: false, error: 'The task was cancelled before it started.' };
  // Register a first assignment only after validation and before starting Pi.
  // Concurrent calls to this name join its queue during the permission handshake.
  if (!workers.has(worker.name)) workers.set(worker.name, worker);
  clearIdleTimer(worker);
  worker.ctx = ctx;
  worker.cancelledReport = undefined;
  const turnId = 'swarm-' + worker.name + '-' + (++turnSequence);
  const turn = {
    id: turnId,
    text,
    kind,
    onStart,
    signal,
    label: options.label,
    batch: options.batch,
    background: options.background === true,
    group: options.group,
    release: options.release,
    sync: options.sync === true,
    autoSync: options.autoSync === true,
    freshContext: options.freshContext === true,
    attachHandoff: false,
    outputSchema: options.outputSchema,
    attempts: 0,
    maxAttempts: 1 + normalizeRetries(options.retries, worker.retries),
    modelTurns: 0,
    sawTool: false,
    remainingMs: worker.timeoutMs,
    paused: false
  };
  turn.promise = new Promise(resolve => { turn.resolve = resolve; });
  worker.queue.push(turn);
  if (signal) {
    const abort = () => {
      if (worker.pending === turn) {
        stopWorker(worker, 'stopped');
        return;
      }
      const index = worker.queue.indexOf(turn);
      if (index < 0) return;
      worker.queue.splice(index, 1);
      if (!worker.queue.length && !worker.pending && worker.permissionReady) scheduleIdleRecycle(worker);
      const cancelText = '[' + worker.name + '] The task was cancelled before it started.';
      if (!worker.pending && !worker.queue.length) worker.cancelledReport = cancelText;
      turn.aborted = true;
      turn.settledRecord = { turnId: turn.id, name: worker.name, status: 'aborted', finishedAt: Date.now(), errorMessage: cancelText };
      worker.lastSettled = turn.settledRecord;
      if (turn.background) pushUncollectedSettled(worker, turn.settledRecord);
      turn.resolve({ status: 'stopped', text: cancelText, turnId: turn.id, settled: turn.settledRecord });
      publishStatus(true);
    };
    turn.removeAbortListener = watchAbort(signal, abort);
  }
  if (worker.queue.length === 1) scheduleWorker(worker);
  // Synchronous spawn and stdin failures are already known at submission.
  if (!worker.pending && !worker.queue.length && worker.status === 'failed') {
    return { ok: false, error: workerText(worker, turn) };
  }
  if (worker.queue.length) publishStatus(false);
  return { ok: true, turnId, promise: turn.promise };
}

function sendTurn(worker, turn) {
  const { text, kind, onStart } = turn;
  turn.onStart = undefined;
  turn.attempts += 1;
  turn.modelTurns = 0;
  turn.sawTool = false;
  turn.startedAt = Date.now();
  turn.remainingMs = worker.timeoutMs;
  turn.paused = false;
  worker.pending = turn;
  worker.status = 'working';
  worker.startedAt = turn.startedAt;
  worker.lastActivityAt = turn.startedAt;
  worker.task = turn.label ?? text;
  worker.progressText = '';
  worker.activity = 'Starting';
  worker.finishedAt = undefined;
  worker.output = '';
  worker.errorMessage = '';
  worker.turnFailed = false;
  worker.consecutiveToolErrors = 0;
  const prefix = kind === 'message' ? 'Message from the lead: '
    : kind === 'backlog' && WORKER_CONTEXT_PATH ? ${JSON.stringify(independentPrefix)} : 'Task: ';
  const preamble = [];
  if ((kind === 'message' || turn.attachHandoff) && worker.contextLost && worker.handoff) {
    preamble.push(formatHandoffCapsule(worker.handoff));
    worker.contextLost = false;
    turn.contextRefreshed = true;
  } else if (kind !== 'message') {
    worker.contextLost = false;
  }
  if (worker.tree?.resolving) {
    preamble.push('[Swarm conflict resolution] Swarm materialized the merge conflict in your worktree. Resolve the conflicting files here, stage the resolved paths with git add and verify the result before reporting success.');
  }
  if (turn.outputSchema) {
    preamble.push('Your final answer must be a single JSON value conforming to this JSON Schema. Output only the JSON value with no extra prose or fences:\\n' + JSON.stringify(turn.outputSchema));
  }
  const message = (preamble.length ? preamble.join('\\n\\n') + '\\n\\n' : '') + prefix + text;
  if (!writeRecord(worker, { type: 'prompt', id: turn.id, message })) {
    finishTurn(worker, false, 'The worker process is not accepting input.');
    return;
  }
  armTurnTimers(worker, turn);
  publishTurnStatus(turn);
  try {
    onStart?.(worker);
  } catch {
    // Progress reporting must never detach a live worker.
  }
}

function reportStart(input, onUpdate) {
  if (input.wait === false || !onUpdate) return undefined;
  return worker => onUpdate({
    content: [{ type: 'text', text: 'Worker "' + worker.name + '" started.' }],
    details: statusDetails()
  });
}

function finalAssistantText(message) {
  if (!message || !Array.isArray(message.content)) return '';
  const parts = [];
  for (const part of message.content) {
    if (part && part.type === 'text' && typeof part.text === 'string') parts.push(part.text);
  }
  return parts.join('');
}

function summarizeToolArgs(args) {
  if (!args || typeof args !== 'object') return '';
  for (const key of ['path', 'command', 'pattern', 'query', 'url']) {
    if (typeof args[key] === 'string' && args[key].trim()) {
      return args[key].replace(/\\s+/g, ' ').trim().slice(0, 80);
    }
  }
  return '';
}

function forwardDialog(worker, event, ctx) {
  const processAbort = worker.processAbort;
  if (!processAbort) return;
  const signal = processAbort.signal;
  const toolApproval = event.method === 'confirm' && PERMISSION_TITLE && event.title === PERMISSION_TITLE;
  const respond = record => {
    if (!signal.aborted) writeRecord(worker, record);
  };
  const run = async () => {
    if (signal.aborted) return;
    if (!ctx || !ctx.ui) {
      respond({ type: 'extension_ui_response', id: event.id, confirmed: false, cancelled: true });
      return;
    }
    let pendingToolName = event.method;
    let approvalPayload;
    if (toolApproval) {
      try { approvalPayload = JSON.parse(event.message || ''); } catch {}
      if (!approvalPayload || typeof approvalPayload !== 'object' || Array.isArray(approvalPayload)) {
        respond({ type: 'extension_ui_response', id: event.id, confirmed: false });
        return;
      }
      const workerCwd = worker.tree?.cwd ?? worker.team?.sharedFolder ?? ctx.cwd;
      if (worker.readOnly && !READ_ONLY_TOOL_SET.has(approvalPayload.toolName)) {
        respond({ type: 'extension_ui_response', id: event.id, confirmed: false });
        return;
      }
      if (worker.ownedPaths.length && (approvalPayload.toolName === 'write' || approvalPayload.toolName === 'edit')) {
        const targetPath = approvalPayload.input && typeof approvalPayload.input === 'object' ? approvalPayload.input.path : '';
        if (!pathAllowedByOwned(workerCwd, worker.ownedPaths, targetPath)) {
          respond({ type: 'extension_ui_response', id: event.id, confirmed: false });
          return;
        }
      }
      approvalPayload.cwd = workerCwd;
      approvalPayload.workerName = worker.name;
      pendingToolName = typeof approvalPayload.toolName === 'string' && approvalPayload.toolName ? approvalPayload.toolName : 'confirm';
    }
    if (worker.pendingApprovalCount === 0) worker.preApprovalActivity = worker.activity;
    worker.pendingApprovalCount += 1;
    worker.waitingApproval = true;
    worker.pendingApprovalTool = pendingToolName;
    worker.activity = 'Waiting for approval';
    pauseTurnTimer(worker);
    publishStatus(true, ctx);
    try {
      let value;
      const options = { signal, ...(event.timeout ? { timeout: event.timeout } : {}) };
      if (event.method === 'confirm') {
        if (toolApproval) {
          value = await ctx.ui.confirm(PERMISSION_TITLE, JSON.stringify(approvalPayload), options);
        } else {
          value = await ctx.ui.confirm(event.title || '', event.message || '', options);
        }
        respond({ type: 'extension_ui_response', id: event.id, confirmed: Boolean(value), ...(value === undefined ? { cancelled: true } : {}) });
        return;
      }
      if (event.method === 'select') {
        value = await ctx.ui.select(event.title || '', Array.isArray(event.options) ? event.options : [], options);
      } else if (event.method === 'input') {
        value = await ctx.ui.input(event.title || '', event.placeholder || '', options);
      } else {
        const token = 'swarm-editor-' + (++uiRequestSequence);
        worker.activeEditorToken = token;
        try {
          ctx.ui.setStatus(SWARM_EDITOR_PENDING_STATUS_KEY, token);
          value = await new Promise((resolve, reject) => {
            if (signal.aborted) { resolve(undefined); return; }
            const onAbort = () => resolve(undefined);
            signal.addEventListener('abort', onAbort, { once: true });
            Promise.resolve(ctx.ui.editor(event.title || '', event.prefill || '')).then(
              result => { signal.removeEventListener('abort', onAbort); resolve(result); },
              error => { signal.removeEventListener('abort', onAbort); reject(error); }
            );
          });
        } finally {
          try { ctx.ui.setStatus(SWARM_EDITOR_PENDING_STATUS_KEY, undefined); } catch {}
          if (worker.activeEditorToken === token) worker.activeEditorToken = undefined;
        }
      }
      if (value === undefined) respond({ type: 'extension_ui_response', id: event.id, cancelled: true });
      else respond({ type: 'extension_ui_response', id: event.id, value });
    } catch {
      respond({ type: 'extension_ui_response', id: event.id, confirmed: false, cancelled: true });
    } finally {
      if (worker.processAbort !== processAbort) return;
      worker.pendingApprovalCount = Math.max(0, worker.pendingApprovalCount - 1);
      if (worker.pendingApprovalCount === 0) {
        worker.waitingApproval = false;
        worker.pendingApprovalTool = '';
        if (worker.activity === 'Waiting for approval') {
          worker.activity = worker.preApprovalActivity || (worker.activeTools.size ? 'Running a tool' : 'Working');
        }
        worker.preApprovalActivity = '';
        worker.lastActivityAt = Date.now();
        resumeTurnTimer(worker);
        publishStatus(true, ctx);
      }
    }
  };
  // The runtime evaluates permissions by request ID. A pending human
  // decision must not block another worker's automatically allowed read.
  // Ordinary dialogs still share the editor's single pending token.
  if (toolApproval) {
    queueMicrotask(run);
    return;
  }
  const queued = uiQueue.then(run, run);
  uiQueue = queued.then(() => {}, () => {});
}

/** A turn ends the same way the desktop app's own process ends one: on agent_settled. */
function handleEvent(worker, event, ctx) {
  if (event.type === 'extension_ui_request') {
    if (event.method === 'setStatus') {
      if (event.statusKey === PERMISSION_TITLE && event.statusText === 'ready') {
        if (!worker.permissionReady) workerReady(worker);
      }
      return;
    }
    if (['select', 'confirm', 'input', 'editor'].includes(event.method)) {
      forwardDialog(worker, event, ctx);
    }
    return;
  }
  const turn = worker.pending;
  if (turn?.committing) return;
  if (turn) {
    worker.lastActivityAt = Date.now();
    armIdleWatchdog(worker, turn);
  }
  if (event.type === 'response' && turn && event.id === turn.id) {
    if (!event.success) finishTurn(worker, false, String(event.error || 'Pi rejected the worker prompt'));
    return;
  }
  if (event.type === 'message_start' && event.message && event.message.role === 'assistant') {
    worker.progressText = '';
    worker.activity = 'Working';
    publishStatus(false);
    return;
  }
  if (event.type === 'message_update') {
    const update = event.assistantMessageEvent;
    if (!update) return;
    if (update.type === 'thinking_start') {
      worker.activity = 'Thinking';
      publishStatus(false);
      return;
    }
    if (update.type === 'text_start') {
      worker.activity = 'Responding';
      publishStatus(false);
      return;
    }
    if (update.type === 'text_delta' && typeof update.delta === 'string' && update.delta) {
      // Keep one extra window between snapshots. Trimming on every token
      // flattens and copies the whole visible tail for every active worker.
      if (update.delta.length >= MAX_PROGRESS_TEXT_CHARS) {
        worker.progressText = update.delta.slice(-MAX_PROGRESS_TEXT_CHARS);
      } else {
        worker.progressText += update.delta;
        if (worker.progressText.length >= 2 * MAX_PROGRESS_TEXT_CHARS) {
          worker.progressText = worker.progressText.slice(-MAX_PROGRESS_TEXT_CHARS);
        }
      }
      publishStatus(false);
    }
    return;
  }
  if (event.type === 'tool_execution_start') {
    if (turn) turn.sawTool = true;
    const toolName = event.toolName || 'tool';
    if (event.toolCallId) worker.activeTools.set(event.toolCallId, toolName);
    const summary = summarizeToolArgs(event.args);
    const entry = {
      name: toolName,
      ...(summary ? { summary } : {}),
      status: 'running',
      at: Date.now()
    };
    worker.recentTools.push(entry);
    if (worker.recentTools.length > MAX_RECENT_TOOLS) worker.recentTools.shift();
    if (event.toolCallId) {
      const rawPath = event.args && typeof event.args === 'object' && typeof event.args.path === 'string' ? event.args.path : '';
      worker.activeToolEntries.set(event.toolCallId, { name: toolName, path: rawPath, entry });
    }
    worker.activity = 'Running a tool';
    publishStatus(false);
    return;
  }
  if (event.type === 'tool_execution_end') {
    if (turn) turn.sawTool = true;
    const isError = event.isError === true;
    if (event.toolCallId) {
      worker.activeTools.delete(event.toolCallId);
      const tracked = worker.activeToolEntries.get(event.toolCallId);
      worker.activeToolEntries.delete(event.toolCallId);
      if (tracked?.entry) tracked.entry.status = isError ? 'error' : 'ok';
      if (!isError && tracked && (tracked.name === 'write' || tracked.name === 'edit') && tracked.path) {
        const cwd = worker.tree?.cwd ?? worker.team?.sharedFolder ?? worker.ctx?.cwd;
        const rel = normalizeRelativeFile(cwd, tracked.path);
        if (rel && worker.filesChanged.size < MAX_FILES_CHANGED) worker.filesChanged.add(rel);
      }
    }
    worker.activity = worker.activeTools.size ? 'Running a tool' : 'Working';
    if (isError) {
      worker.consecutiveToolErrors += 1;
      if (turn && worker.maxToolErrors > 0 && worker.consecutiveToolErrors >= worker.maxToolErrors) {
        turn.guardrailTripped = true;
        worker.errorMessage = 'Worker stopped after ' + worker.consecutiveToolErrors + ' consecutive failing tool calls.';
        stopWorker(worker, 'failed');
        return;
      }
    } else {
      worker.consecutiveToolErrors = 0;
    }
    publishStatus(false);
    return;
  }
  if (event.type === 'message_end' && event.message && event.message.role === 'assistant') {
    const message = event.message;
    const text = finalAssistantText(message);
    if (text.trim()) worker.output = text;
    worker.usage.turns += 1;
    if (turn) turn.modelTurns += 1;
    const usage = message.usage;
    if (usage) {
      worker.usage.input += usage.input || 0;
      worker.usage.output += usage.output || 0;
      worker.usage.cacheRead += usage.cacheRead || 0;
      worker.usage.cacheWrite += usage.cacheWrite || 0;
      worker.usage.cost += usage.cost && typeof usage.cost.total === 'number' ? usage.cost.total : 0;
      if (typeof usage.totalTokens === 'number' && Number.isFinite(usage.totalTokens)) {
        worker.contextTokens = usage.totalTokens;
      }
    }
    if (typeof message.model === 'string') worker.observedModel = message.model;
    if (typeof message.errorMessage === 'string' && message.errorMessage) {
      worker.turnFailed = true;
      worker.errorMessage = bounded(message.errorMessage, 2000);
    } else if (message.stopReason === 'error' || message.stopReason === 'aborted') {
      worker.turnFailed = true;
      worker.errorMessage = worker.errorMessage || 'The worker stopped with an error.';
    }
    if (turn && worker.maxCostUsd > 0 && worker.usage.cost >= worker.maxCostUsd) {
      turn.guardrailTripped = true;
      worker.errorMessage = 'Worker exceeded maxCostUsd budget ($' + worker.maxCostUsd + ').';
      stopWorker(worker, 'failed');
      return;
    }
    if (turn && worker.maxTurns > 0 &&
        (turn.modelTurns > worker.maxTurns || (turn.modelTurns >= worker.maxTurns && message.stopReason === 'toolUse'))) {
      turn.guardrailTripped = true;
      worker.errorMessage = 'Worker exceeded maxTurns limit (' + worker.maxTurns + ').';
      stopWorker(worker, 'failed');
      return;
    }
    publishStatus(false);
    return;
  }
  if (event.type === 'agent_settled') {
    const aborted = event.aborted === true || event.crashed === true;
    finishTurn(worker, !worker.turnFailed && !aborted, worker.errorMessage || (aborted ? 'The worker turn was aborted.' : ''));
  }
}

function outputOf(worker) {
  if (worker.status === 'failed') {
    const detail = worker.errorMessage || worker.stderr.trim();
    return detail ? 'Worker ' + worker.name + ' failed: ' + detail : 'Worker ' + worker.name + ' failed.';
  }
  return worker.output || '(no output)';
}

function workerText(worker, turn) {
  const commit = worker.tree?.commit;
  const info = commit && worker.status === 'idle'
    ? '\\n' + worker.tree.branch + ' ' + commit + ' merged into ' + worker.team.orchestrator.branch + '. Use swarm_status for review.' : '';
  const direct = worker.team?.sharedFolder ? '\\nShared folder. Edits apply directly.' : '';
  const refreshed = turn?.contextRefreshed ? '\\n[Context was refreshed; prior handoff attached]' : '';
  return '[' + worker.name + '] ' + worker.status + '\\n\\n' + outputOf(worker) + info + direct + refreshed;
}

function leadDefaultModel(ctx) {
  if (!ctx?.model || typeof ctx.model.provider !== 'string' || typeof ctx.model.id !== 'string') return '';
  return validModel(ctx.model.provider + '/' + ctx.model.id);
}

function leadDefaultThinking(ctx) {
  return validThinking(ctx?.thinkingLevel);
}

function resolveWorkerSettings(worker, input, ctx) {
  const agentSpecified = input.agent !== undefined;
  let preset;
  if (agentSpecified) {
    const requested = typeof input.agent === 'string' ? input.agent.trim() : '';
    preset = agentByName(requested);
    if (!preset) {
      return {
        error: 'Unknown swarm agent preset "' + requested + '". Available agents: ' + (AGENT_NAMES.join(', ') || 'none')
      };
    }
  }
  if (input.base !== undefined && input.base !== 'start' && input.base !== 'orchestrator') {
    return { error: 'base must be "start" or "orchestrator".' };
  }
  const owned = normalizeOwnedPaths(input.ownedPaths);
  if (owned.error) return { error: owned.error };

  const readOnly = input.readOnly !== undefined ? input.readOnly === true : worker.readOnly;
  let tools;
  if (Array.isArray(input.tools)) {
    tools = normalizeTools(input.tools);
  } else if (preset && Array.isArray(preset.tools) && preset.tools.length > 0) {
    tools = preset.tools.slice();
  } else {
    tools = worker.tools.slice();
  }
  if (readOnly) {
    if (tools.length === 0) {
      tools = READ_ONLY_TOOLS.slice();
    } else {
      const invalid = tools.filter(tool => !READ_ONLY_TOOL_SET.has(tool));
      if (invalid.length) {
        return { error: 'Read-only workers may only use read-only tools (' + READ_ONLY_TOOLS.join(', ') + '); rejected: ' + invalid.join(', ') };
      }
    }
  }
  const explicitModel = validModel(input.model);
  const explicitThinking = validThinking(input.thinking);
  const model = explicitModel
    || (agentSpecified ? (preset.model || '') : worker.model)
    || SETTINGS_MODEL
    || leadDefaultModel(ctx);
  const thinking = explicitThinking
    || (agentSpecified ? (preset.thinking || '') : worker.thinking)
    || SETTINGS_THINKING
    || leadDefaultThinking(ctx);
  const role = typeof input.role === 'string' && input.role.trim()
    ? input.role.trim().slice(0, MAX_ROLE_CHARS)
    : worker.role;
  const timeoutMs = input.timeoutMs !== undefined
    ? normalizeTimeout(input.timeoutMs)
    : (agentSpecified && preset.timeoutMs ? normalizeTimeout(preset.timeoutMs) : worker.timeoutMs);
  return {
    settings: {
      role,
      agent: agentSpecified ? preset.name : worker.agent,
      agentPrompt: agentSpecified ? (preset.prompt || '') : worker.agentPrompt,
      model,
      thinking,
      tools,
      readOnly,
      treeBase: input.base !== undefined ? input.base : worker.treeBase,
      mcp: input.mcp !== undefined ? input.mcp === true : worker.mcp,
      ownedPaths: owned.paths !== undefined ? owned.paths : worker.ownedPaths.slice(),
      timeoutMs,
      maxTurns: normalizeMaxTurns(input.maxTurns, worker.maxTurns),
      maxCostUsd: normalizeMaxCost(input.maxCostUsd, worker.maxCostUsd),
      idleTimeoutMs: normalizeIdleTimeout(input.idleTimeoutMs, worker.idleTimeoutMs),
      maxToolErrors: normalizeMaxToolErrors(input.maxToolErrors, worker.maxToolErrors),
      retries: input.retries !== undefined ? normalizeRetries(input.retries, worker.retries) : worker.retries
    }
  };
}

function applyWorkerSettings(worker, settings) {
  worker.role = settings.role;
  worker.agent = settings.agent;
  worker.agentPrompt = settings.agentPrompt;
  worker.model = settings.model;
  worker.thinking = settings.thinking;
  worker.tools = settings.tools;
  worker.readOnly = settings.readOnly;
  if (worker.tree) worker.tree.readOnly = settings.readOnly === true ? true : undefined;
  worker.treeBase = settings.treeBase;
  worker.mcp = settings.mcp;
  worker.ownedPaths = settings.ownedPaths;
  worker.timeoutMs = settings.timeoutMs;
  worker.maxTurns = settings.maxTurns;
  worker.maxCostUsd = settings.maxCostUsd;
  worker.idleTimeoutMs = settings.idleTimeoutMs;
  worker.maxToolErrors = settings.maxToolErrors;
  worker.retries = settings.retries;
}

function taskError(text) {
  return { content: [{ type: 'text', text }], details: statusDetails(), isError: true };
}

// Resolve the entire submission before starting any process. An invalid
// sibling must not cause a partial launch that the lead could retry.
function prepareTask(input, ctx) {
  const name = cleanName(input?.name);
  if (!name || typeof input.task !== 'string' || !input.task.trim()) {
    return { error: 'Provide a valid worker name and task text.' };
  }
  const taskOwned = normalizeOwnedPaths(input.ownedPaths);
  if (taskOwned.error) return { error: taskOwned.error };
  const parsedSchema = parseOutputSchema(input.outputSchema);
  if (parsedSchema.error) return { error: 'Invalid outputSchema: ' + parsedSchema.error };
  if (parsedSchema.schema !== undefined) {
    const defErr = outputSchemaDefinitionError(parsedSchema.schema);
    if (defErr) return { error: 'Invalid outputSchema: ' + defErr };
  }
  let worker = workers.get(name);
  let created = false;
  if (input.create !== undefined) {
    if (!input.create || typeof input.create !== 'object' || Array.isArray(input.create)) {
      return { error: 'Provide worker settings in create.' };
    }
    const current = worker ?? emptyWorker(name);
    const mergedCreate = taskOwned.paths !== undefined && input.create.ownedPaths === undefined
      ? { ...input.create, ownedPaths: taskOwned.paths }
      : input.create;
    const resolved = resolveWorkerSettings(current, mergedCreate, ctx);
    if (resolved.error) return { error: resolved.error };
    const requested = resolved.settings;
    if (worker && (!sameSpawnConfig(worker, requested) || worker.timeoutMs !== requested.timeoutMs ||
        worker.maxTurns !== requested.maxTurns || worker.maxCostUsd !== requested.maxCostUsd ||
        worker.idleTimeoutMs !== requested.idleTimeoutMs || worker.maxToolErrors !== requested.maxToolErrors ||
        worker.treeBase !== requested.treeBase || worker.retries !== requested.retries)) {
      return { error: 'Worker "' + name + '" already has different settings. Use swarm_spawn to reconfigure it.' };
    }
    if (!worker) {
      worker = current;
      applyWorkerSettings(worker, requested);
      created = true;
    }
  }
  if (!worker) return { error: 'No worker named "' + name + '". Supply create or use swarm_spawn first. Running workers: ' + ([...workers.keys()].join(', ') || 'none') };
  if (taskOwned.paths !== undefined && !sameStringList(worker.ownedPaths, taskOwned.paths)) {
    return { error: created
      ? 'Worker "' + name + '" received conflicting ownedPaths in task and create.'
      : 'Worker "' + name + '" already has different ownedPaths. Use swarm_spawn to reconfigure it.' };
  }
  return {
    worker,
    created,
    task: input.task.trim(),
    sync: input.sync === true,
    freshContext: input.freshContext === true,
    outputSchema: parsedSchema.schema,
    retries: input.retries,
    ownedPaths: worker.ownedPaths
  };
}

// The lead opts in for short, related jobs whose results fit one reply.
// Use global job numbers: neither completion order nor a separator in a
// report can associate an answer with another assignment.
function groupedBriefing(backlog, offset, first, count) {
  const jobs = Array.from({ length: count }, (_, i) => ({
    id: first + i + 1, task: backlog[first + i - offset].trim()
  }));
  return 'Complete each independent job below. Issue independent tool calls together when possible. ' +
    'Return only a JSON array with one object per job, using its exact numeric id and either a non-empty "report" string or an "error" string. ' +
    'Do not claim a job you did not verify. Jobs: ' + JSON.stringify(jobs);
}

function splitGroupReports(output, name, first, count) {
  const prefix = '[' + name + '] idle\\n\\n';
  const body = output.trim();
  const fenced = /^\\x60{3}(?:json)?\\s*([\\s\\S]*?)\\s*\\x60{3}$/i.exec(body);
  let rows;
  try { rows = JSON.parse(fenced ? fenced[1] : body); } catch {}
  const byId = new Map();
  if (Array.isArray(rows)) {
    for (const row of rows) {
      const id = row?.id;
      if (!Number.isSafeInteger(id) || id <= first || id > first + count) continue;
      byId.set(id, byId.has(id) ? null : row);
    }
  }
  return Array.from({ length: count }, (_, i) => {
    const id = first + i + 1;
    const row = byId.get(id);
    if (typeof row?.report === 'string' && row.report.trim() && row.error === undefined) {
      return { status: 'completed', text: prefix + row.report };
    }
    const error = typeof row?.error === 'string' && row.error.trim() ? row.error
      : 'Missing, duplicate or invalid report for job ' + id + '. Check the work before retrying.';
    return { status: 'failed', text: '[' + name + '] failed\\n\\n' + error };
  });
}

function validateDag(entries, jobs) {
  const idToIndex = new Map();
  const nameToIndex = new Map();
  const stepIds = [];
  let hasDeps = false;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const rawId = entry.id !== undefined ? cleanStepId(entry.id) : jobs[i].worker.name;
    if (!rawId) return { error: 'Invalid task id on entry ' + i + '.' };
    if (idToIndex.has(rawId)) return { error: 'Duplicate task id in batch: ' + rawId };
    idToIndex.set(rawId, i);
    nameToIndex.set(jobs[i].worker.name, i);
    stepIds.push(rawId);
  }
  const deps = [];
  for (let i = 0; i < entries.length; i++) {
    const rawDeps = entries[i].dependsOn;
    if (rawDeps === undefined) {
      deps.push([]);
      continue;
    }
    if (!Array.isArray(rawDeps) || rawDeps.some(dep => typeof dep !== 'string' || !dep.trim())) {
      return { error: 'dependsOn must be an array of task ids.' };
    }
    const indices = [];
    const seen = new Set();
    for (const rawDep of rawDeps) {
      const targetId = rawDep.trim();
      const target = idToIndex.get(targetId)
        ?? idToIndex.get(targetId.toLowerCase())
        ?? nameToIndex.get(targetId.toLowerCase());
      if (target === undefined) return { error: 'Unknown dependsOn id "' + targetId + '" on task "' + stepIds[i] + '".' };
      if (target === i) return { error: 'Task "' + stepIds[i] + '" cannot depend on itself.' };
      if (!seen.has(target)) {
        seen.add(target);
        indices.push(target);
      }
    }
    if (indices.length) hasDeps = true;
    deps.push(indices);
  }
  // Cycle detection (3-color DFS) + transitive ancestor bitsets/sets for overlap checks.
  const color = new Array(entries.length).fill(0);
  const ancestors = Array.from({ length: entries.length }, () => new Set());
  const visit = node => {
    color[node] = 1;
    for (const dep of deps[node]) {
      if (color[dep] === 1) return true;
      if (color[dep] === 0 && visit(dep)) return true;
      ancestors[node].add(dep);
      for (const grand of ancestors[dep]) ancestors[node].add(grand);
    }
    color[node] = 2;
    return false;
  };
  for (let i = 0; i < entries.length; i++) {
    if (color[i] === 0 && visit(i)) return { error: 'Cyclic dependsOn dependency detected in swarm_task batch.' };
  }
  return { hasDeps, stepIds, deps, ancestors };
}

async function runTaskBatch(input, ctx, signal, onUpdate) {
  if (!Array.isArray(input.tasks) || !input.tasks.length ||
      input.name !== undefined || input.task !== undefined || input.create !== undefined) {
    return taskError('Provide at least one assignment. Put name, create and task inside each entry.');
  }
  if (!ctx || signal?.aborted) return taskError('The batch was cancelled before it started.');
  const backlog = input.backlog ?? [];
  if (!Array.isArray(backlog) || backlog.some(task => typeof task !== 'string' || !task.trim())) {
    return taskError('Every backlog entry needs a non-empty independent task.');
  }
  if (backlog.length && input.wait === false) {
    return taskError('Use wait=true for a shared backlog so every task returns its own report. Background collection keeps only the latest report per worker.');
  }
  const groupSize = input.groupSize === undefined ? 1 : input.groupSize;
  if (!Number.isSafeInteger(groupSize) || groupSize < 1 || (groupSize > 1 && !backlog.length)) {
    return taskError('Use a positive integer groupSize and provide backlog entries to group.');
  }
  const concurrency = input.concurrency;
  if (concurrency !== undefined && (!Number.isSafeInteger(concurrency) || concurrency < 1)) {
    return taskError('concurrency must be a positive integer.');
  }
  if (concurrency !== undefined && input.wait === false) {
    return taskError('Use wait=true when concurrency is set.');
  }
  const batchSchema = parseOutputSchema(input.outputSchema);
  if (batchSchema.error) return taskError('Invalid outputSchema: ' + batchSchema.error);
  if (batchSchema.schema !== undefined) {
    const defErr = outputSchemaDefinitionError(batchSchema.schema);
    if (defErr) return taskError('Invalid outputSchema: ' + defErr);
  }
  const names = new Set();
  const jobs = [];
  for (const entry of input.tasks) {
    const job = prepareTask(entry, ctx);
    if (job.error) return taskError(job.error);
    const name = job.worker.name;
    if (names.has(name)) return taskError('Use each worker name once per batch: ' + name);
    names.add(name);
    if (job.outputSchema === undefined && batchSchema.schema !== undefined) job.outputSchema = batchSchema.schema;
    if (job.retries === undefined && input.retries !== undefined) job.retries = input.retries;
    jobs.push(job);
  }
  const dag = validateDag(input.tasks, jobs);
  if (dag.error) return taskError(dag.error);
  if (dag.hasDeps && input.wait === false) {
    return taskError('Use wait=true when tasks specify dependsOn.');
  }
  // Reject overlapping ownedPaths between concurrent (non-serialized) tasks before spawning any process.
  for (let i = 0; i < jobs.length; i++) {
    if (!jobs[i].ownedPaths?.length) continue;
    for (let j = i + 1; j < jobs.length; j++) {
      if (!jobs[j].ownedPaths?.length) continue;
      if (dag.ancestors[i].has(j) || dag.ancestors[j].has(i)) continue;
      const overlap = ownedPathsOverlap(jobs[i].ownedPaths, jobs[j].ownedPaths);
      if (overlap) {
        return taskError('Overlapping ownedPaths between concurrent workers "' + jobs[i].worker.name +
          '" and "' + jobs[j].worker.name + '": ' + overlap + '. Serialize them with dependsOn or assign disjoint paths.');
      }
    }
  }

  // Submit every ready turn synchronously, including cold workers, before waiting
  // for any one handshake. No roster is sent for a half-submitted group.
  const background = input.wait === false;
  const states = Array.from({ length: jobs.length + backlog.length }, () => ({ status: 'queued' }));
  const reports = new Array(states.length);
  let next = jobs.length;
  // Plan enough groups for all workers. Distribute the remainder across
  // groups so e.g. four checks on three members become 2 + 1 + 1.
  let groupsLeft = Math.max(Math.min(jobs.length, backlog.length), Math.ceil(backlog.length / groupSize));
  let claimed;
  let finishClaiming;
  let stopWatching;
  // A named follow-up may already own this worker. Leave unclaimed jobs
  // available to peers and stop waiting as soon as the last job is taken.
  function waitForHandoff(turn) {
    if (!claimed) {
      claimed = new Promise(resolve => { finishClaiming = resolve; });
      if (signal) stopWatching = watchAbort(signal, finishClaiming);
    }
    return Promise.race([turn.promise, claimed]);
  }
  let progressTimer;
  function progress() {
    progressTimer = undefined;
    if (!onUpdate || background || signal?.aborted) return;
    try {
      onUpdate({ content: [{ type: 'text', text: 'Swarm workers: ' + [...names].join(', ') }],
        details: statusDetails({ assignments: states.slice() }) });
    } catch {}
  }
  // The roster already carries worker lifecycle events. Collapse bursts of
  // sibling starts and finishes into one additional tool progress record.
  function scheduleProgress() {
    if (submittingBatch || progressTimer || !onUpdate || background || signal?.aborted) return;
    progressTimer = setTimeout(progress, PROGRESS_THROTTLE_MS);
    progressTimer.unref?.();
  }

  // Optional batch concurrency semaphore. When concurrency is omitted, zero
  // gating is introduced so high-width batches launch synchronously together.
  let activeSlots = 0;
  const slotWaiters = [];
  function acquireSlot() {
    if (concurrency === undefined) return undefined;
    if (activeSlots < concurrency) {
      activeSlots += 1;
      return undefined;
    }
    return new Promise(resolve => slotWaiters.push(resolve));
  }
  function releaseSlot() {
    if (concurrency === undefined) return;
    const wake = slotWaiters.shift();
    if (wake) wake();
    else activeSlots = Math.max(0, activeSlots - 1);
  }

  // Per-task completion signals for DAG dependency resolution.
  const depResolvers = Array.from({ length: jobs.length }, () => undefined);
  const depPromises = Array.from({ length: jobs.length }, (_, i) => new Promise(resolve => { depResolvers[i] = resolve; }));

  // Only explicitly interchangeable tasks may move between workers. Each
  // lane claims its next index synchronously, after its own result settles.
  // Never replay work on another worker after a failure or a stop.
  async function runLane(job, index) {
    const { worker } = job;
    let task = job.task;
    const myDeps = dag.deps[index];
    if (myDeps.length) {
      const remainingDeps = new Set(myDeps.map(depIdx => dag.stepIds[depIdx]));
      if (!workers.has(worker.name)) {
        worker.status = 'idle';
        worker.ctx = ctx;
        worker.task = task;
        workers.set(worker.name, worker);
      }
      worker.blockedBy = [...remainingDeps];
      states[index] = { status: 'queued', name: worker.name };
      let failedDep = '';
      await Promise.all(myDeps.map(async depIdx => {
        const depOutcome = await depPromises[depIdx];
        remainingDeps.delete(dag.stepIds[depIdx]);
        worker.blockedBy = [...remainingDeps];
        if (depOutcome !== 'completed' && !failedDep) failedDep = dag.stepIds[depIdx];
      }));
      worker.blockedBy = [];
      const disbanded = workers.get(worker.name) !== worker;
      if (failedDep || signal?.aborted || disbanded) {
        const reason = disbanded
          ? '[' + worker.name + '] The worker was disbanded before the task started.'
          : signal?.aborted
            ? '[' + worker.name + '] The task was cancelled before it started.'
            : '[' + worker.name + '] skipped because prerequisite "' + failedDep + '" did not succeed.';
        const finishedAt = Date.now();
        if (!disbanded && !worker.pending && !worker.queue.length) {
          worker.status = 'stopped';
          worker.finishedAt = finishedAt;
          worker.errorMessage = reason;
        }
        states[index] = { status: 'aborted', name: worker.name, finishedAt };
        reports[index] = reason;
        depResolvers[index]('aborted');
        publishTurnStatus({ batch: true });
        scheduleProgress();
        return;
      }
    }
    const waitSlot = acquireSlot();
    if (waitSlot) {
      await waitSlot;
      if (signal?.aborted) {
        releaseSlot();
        states[index] = { status: 'aborted', name: worker.name, finishedAt: Date.now() };
        reports[index] = '[' + worker.name + '] The task was cancelled before it started.';
        depResolvers[index]('aborted');
        return;
      }
    }
    try {
      let count = 1;
      let width = groupSize;
      const initialIndex = index;
      while (true) {
        const end = index + count;
        const label = count > 1 ? backlog.slice(index - jobs.length, end - jobs.length).join(' · ') : undefined;
        for (let i = index; i < end; i++) states[i] = { status: 'queued', name: worker.name };
        const kind = index < jobs.length ? 'task' : 'backlog';
        const isFirst = index === initialIndex;
        let child;
        const autoSync = isFirst && myDeps.length > 0 && worker.treeBase !== 'start' && Boolean(worker.tree);
        const started = startTurn(worker, ctx, task, kind, background ? undefined : () => {
          child = worker.child;
          for (let i = index; i < end; i++) {
            states[i] = { ...states[i], status: 'running', startedAt: worker.startedAt };
          }
          scheduleProgress();
        }, signal, {
          batch: true,
          background,
          label,
          group: count > 1,
          release: input.keepAlive === false && !backlog.length,
          sync: isFirst ? (job.sync || autoSync) : false,
          autoSync: isFirst ? (!job.sync && autoSync) : false,
          freshContext: isFirst ? job.freshContext : false,
          outputSchema: isFirst ? job.outputSchema : undefined,
          retries: isFirst ? job.retries : input.retries
        });
        if (started.ok && started.turnId) {
          for (let i = index; i < end; i++) states[i] = { ...states[i], turnId: started.turnId };
        }
        const result = !started.ok ? { status: 'failed', text: '[' + worker.name + '] ' + started.error }
          : background ? { status: 'dispatched', text: 'Dispatched to "' + worker.name + '".' }
            : await started.promise;
        const status = result.status === 'idle' ? 'completed' : result.status === 'stopped' ? 'aborted' : result.status;
        const parts = count > 1 && status === 'completed'
          ? splitGroupReports(result.output, worker.name, index, count) : undefined;
        const finishedAt = Date.now();
        for (let i = index; i < end; i++) {
          const part = parts?.[i - index];
          states[i] = { ...states[i], status: part?.status ?? status, finishedAt };
          reports[i] = count > 1 && status === 'aborted'
            ? '[' + worker.name + '] stopped during job group.' : part?.text ?? result.text;
          // If a model cannot report groups reliably, only unclaimed jobs
          // switch to individual turns. Never resubmit an attempted job.
          if (part?.status === 'failed') width = 1;
        }
        if (isFirst) depResolvers[initialIndex](status);
        scheduleProgress();
        if (workers.get(worker.name) !== worker || !child || worker.child !== child) return;
        if (status !== 'completed' || next >= states.length || signal?.aborted) {
          if (backlog.length && input.keepAlive === false && started.ok) {
            recycleWorker(worker);
            publishTurnStatus({ batch: true });
          }
          return;
        }
        while (worker.pending || worker.queue.length) {
          await waitForHandoff(worker.queue[worker.queue.length - 1] ?? worker.pending);
          if (signal?.aborted || next >= states.length || worker.child !== child ||
              workers.get(worker.name) !== worker || worker.status === 'failed') return;
        }
        index = next;
        count = Math.min(width, Math.ceil((states.length - next) / groupsLeft));
        if (groupsLeft > 1) groupsLeft--;
        next += count;
        if (next === states.length) finishClaiming?.();
        task = count === 1 ? backlog[index - jobs.length].trim()
          : groupedBriefing(backlog, jobs.length, index, count);
      }
    } finally {
      releaseSlot();
    }
  }
  let pending;
  submittingBatch = true;
  try {
    pending = jobs.map(runLane);
  } finally {
    submittingBatch = false;
    publishStatus(true, ctx);
  }
  progress();
  await Promise.all(pending);
  stopWatching?.();
  if (batchStatusTimer) publishStatus(true, ctx);
  if (progressTimer) clearTimeout(progressTimer);
  for (let index = next; index < states.length; index++) {
    states[index] = { status: 'aborted', finishedAt: Date.now() };
    reports[index] = 'Backlog task ' + (index - jobs.length + 1) + ' did not start. No worker remained available.';
  }
  // Keep each report once in content. Offsets let the child view isolate
  // reports even if a worker writes the separator in its own answer.
  let text = '';
  const assignments = states.map((state, index) => {
    if (index) text += '\\n\\n---\\n\\n';
    const start = text.length;
    text += reports[index];
    return { ...state, start, end: text.length };
  });
  return { content: [{ type: 'text', text }], details: statusDetails({ assignments }),
    isError: states.some(state => state.status === 'failed' || state.status === 'aborted' || state.status === 'timed_out') };
}

function workerTail(worker) {
  return worker.queue.length > 0 ? worker.queue[worker.queue.length - 1] : worker.pending;
}

function settledEntryFor(worker, result) {
  if (result?.settled) return result.settled;
  if (worker.lastSettled) return worker.lastSettled;
  const status = worker.status === 'idle' ? 'completed' : worker.status === 'stopped' ? 'aborted' : worker.status;
  return {
    name: worker.name,
    status,
    finishedAt: worker.finishedAt,
    ...(worker.output ? { output: bounded(worker.output, MAX_SNAPSHOT_OUTPUT_CHARS) } : {}),
    ...(worker.errorMessage ? { errorMessage: worker.errorMessage } : {})
  };
}

function drainSettledFor(worker, result) {
  const drained = Array.isArray(worker.uncollectedSettled) ? worker.uncollectedSettled.splice(0) : [];
  const fallback = result?.settled;
  if (fallback && !drained.some(entry => (fallback.turnId ? entry.turnId === fallback.turnId : entry === fallback))) {
    drained.push(fallback);
  }
  return drained.length ? drained : [settledEntryFor(worker, result)];
}

function runningSummaryLine(runningWorkers) {
  if (!runningWorkers.length) return '';
  const labels = runningWorkers.map(worker =>
    worker.name + ' (' + (worker.waitingApproval ? 'waiting approval' : worker.status) +
    (worker.queue.length ? ', +' + worker.queue.length + ' queued' : '') + ')');
  return '\\n\\nStill running: ' + labels.join(', ');
}

export default function (pi) {
  const OutputSchemaParam = Type.Optional(Type.Any({
    description: 'JSON Schema (type, required, properties, items, enum, const, length/number bounds) that the worker final answer must conform to.'
  }));
  const workerSettings = {
    role: Type.Optional(Type.String({ description: 'What this worker owns: its responsibilities, constraints and definition of done.' })),
    agent: Type.Optional(Type.String({ description: 'Named agent preset to seed role, model, thinking, tools and timeout.' })),
    model: Type.Optional(Type.String({ description: 'Model override for this worker, for example provider/model.' })),
    thinking: Type.Optional(Type.String({ description: 'Thinking level override for this worker.' })),
    tools: Type.Optional(Type.Array(Type.String(), { description: 'Tool allowlist for this worker. Omit for the normal worker development tools.' })),
    readOnly: Type.Optional(Type.Boolean({ description: 'Restrict this worker to read-only inspection (read, grep, find, ls) with no file writes or Git commits.' })),
    base: Type.Optional(Type.Union([Type.Literal('start'), Type.Literal('orchestrator')], {
      description: 'Git worktree base for new workers: "orchestrator" (default, includes merged waves) or "start" (original base commit).'
    })),
    mcp: Type.Optional(Type.Boolean({ description: 'Allow MCP servers inside this worker (default false to avoid N-way stdio fan-out).' })),
    ownedPaths: Type.Optional(Type.Array(Type.String(), {
      description: 'Relative paths or directories this worker is allowed to edit/write. Enforced by hook and overlap-checked across concurrent workers.'
    })),
    timeoutMs: Type.Optional(Type.Number({ description: 'Per-turn wall-clock timeout in milliseconds (1000-86400000, default 1800000). Paused while waiting for human approval.' })),
    maxTurns: Type.Optional(Type.Integer({ minimum: 0, description: 'Maximum model turns per assigned task before stopping (0 = unlimited).' })),
    maxCostUsd: Type.Optional(Type.Number({ minimum: 0, description: 'Maximum cumulative USD cost for this worker before stopping (0 = unlimited).' })),
    idleTimeoutMs: Type.Optional(Type.Number({ minimum: 0, description: 'Stop if no stream event arrives for this many milliseconds while working (0 = disabled).' })),
    maxToolErrors: Type.Optional(Type.Integer({ minimum: 0, description: 'Stop after this many consecutive failing tool calls (default 6; 0 disables).' })),
    retries: Type.Optional(Type.Integer({ minimum: 0, maximum: 2, description: 'Retries (0-2) when startup fails before reaching the model or running any tool.' }))
  };
  pi.registerTool({
    name: 'swarm_spawn',
    label: 'Spawn swarm worker',
    description: ${JSON.stringify(spawnDescription)},
    promptSnippet: 'Create a named worker that stays alive across tasks',
    promptGuidelines: [
      'Use swarm_spawn for prewarming or explicit reconfiguration. When the assignment is ready, use swarm_task with create to start work directly.',
      'Give every worker a short lowercase name. Reuse the same name for follow-up work so the worker keeps its context instead of starting over.',
      'Group independent swarm_spawn calls in one response so the required workers start together.'
    ],
    defaultActive: true,
    parameters: Type.Object({
      name: Type.String({ description: 'Short lowercase worker name (letters, digits, dashes).' }),
      ...workerSettings
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    async execute(_id, input, _signal, _onUpdate, ctx) {
      if (integrating) return taskError('Wait for Swarm integration to finish.');
      const name = cleanName(input.name);
      if (!name) {
        return { content: [{ type: 'text', text: 'Worker names are short lowercase slugs: letters, digits and dashes only.' }], details: statusDetails(), isError: true };
      }
      const existing = workers.get(name);
      if (existing && (existing.pending || existing.queue.length)) {
        return { content: [{ type: 'text', text: 'Worker "' + name + '" is working. Wait for its turn or use swarm_collect first.' }], details: statusDetails(), isError: true };
      }
      const candidate = existing ?? emptyWorker(name);
      const resolved = resolveWorkerSettings(candidate, input, ctx);
      if (resolved.error) return taskError(resolved.error);
      const worker = candidate;
      if (!existing) workers.set(name, worker);
      worker.ctx = ctx;
      const requested = resolved.settings;
      const configChanged = Boolean(worker.spawnConfig) && !sameSpawnConfig(worker.spawnConfig, requested);
      applyWorkerSettings(worker, requested);
      if (configChanged) {
        // Detach before yielding so a simultaneous task cannot run on the
        // old process. Release any callers still waiting for its handshake.
        const child = detachWorkerProcess(worker);
        settleReady(worker, false);
        killProcessTree(child);
      }
      const ready = await ensureWorker(worker, ctx);
      const restarted = ready && configChanged;
      if (restarted) {
        worker.recycled = true;
        publishStatus(true);
      }
      if (!ready) {
        return { content: [{ type: 'text', text: 'Worker "' + name + '" could not start: ' + (worker.errorMessage || 'unknown error') }], details: statusDetails(), isError: true };
      }
      const readyText = 'Worker "' + name + '" is ready' + (worker.role ? ' — ' + worker.role.slice(0, 160) : '') + '. Keep its name for follow-up tasks.' +
        (worker.team?.sharedFolder ? ' ' + sharedFolderNotice : '');
      return {
        content: [{
          type: 'text',
          text: restarted
            ? 'Worker "' + name + '" was restarted for its new settings; the context it had built up is gone. ' + readyText
            : readyText
        }],
        details: statusDetails()
      };
    }
  });

  const assignment = {
    id: Type.Optional(Type.String({ description: 'Optional step id within tasks for dependsOn references (defaults to worker name).' })),
    name: Type.String({ description: 'A short lowercase worker name.' }),
    create: Type.Optional(Type.Object(workerSettings, { description: 'Create if absent. Matching settings reuse context.' })),
    task: Type.String({ description: 'Complete briefing with goal, paths, constraints and definition of done.' }),
    dependsOn: Type.Optional(Type.Array(Type.String(), { description: 'Task ids or worker names in this batch that must complete before this task runs.' })),
    sync: Type.Optional(Type.Boolean({ description: 'Fast-forward a clean Git worktree to the latest orchestrator HEAD before starting.' })),
    freshContext: Type.Optional(Type.Boolean({ description: 'Restart the worker process with a fresh context and prior handoff capsule while keeping its worktree.' })),
    ownedPaths: Type.Optional(Type.Array(Type.String(), { description: 'Relative paths this worker may write/edit.' })),
    outputSchema: OutputSchemaParam,
    retries: Type.Optional(Type.Integer({ minimum: 0, maximum: 2, description: 'Pre-model startup retries (0-2) for this task.' }))
  };
  pi.registerTool({
    name: 'swarm_task',
    label: 'Assign swarm task',
    description: ${JSON.stringify(taskDescription)},
    promptSnippet: 'Assign a task to a named worker',
    promptGuidelines: [
      'Send independent assignments or multi-wave dependsOn DAGs as one swarm_task with a tasks array. Use distinct worker names and set create with a role (or agent preset) for each new worker. Omit create on follow-ups.',
      'When more independent tasks can be handled by any of these workers, include them in backlog. Each free worker takes the next self-contained task without bringing earlier jobs into its model request. Keep role-specific work in tasks.',
      'For many short, related read-only checks, use groupSize=4 to handle several backlog items in one model turn with separate reports. Leave it out for large outputs, unrelated contexts or changes.',
      'Use keepAlive=false for standalone assignments or batches with no planned follow-ups. This releases each idle process after its last assignment and keeps its report. Omit it when you need the worker context later.',
      'Write each assignment as a complete briefing: goal, exact paths or data, constraints and definition of done. A worker keeps its past context but you must still name everything this turn needs.'
    ],
    defaultActive: true,
    parameters: Type.Object({
      name: Type.Optional(assignment.name),
      create: assignment.create,
      task: Type.Optional(assignment.task),
      sync: assignment.sync,
      freshContext: assignment.freshContext,
      ownedPaths: assignment.ownedPaths,
      outputSchema: OutputSchemaParam,
      retries: assignment.retries,
      tasks: Type.Optional(Type.Array(Type.Object(assignment), { minItems: 1,
        description: 'Independent tasks or dependsOn DAG to run together, one per worker. Omit top-level name, create and task when using tasks.' })),
      backlog: Type.Optional(Type.Array(Type.String(), {
        description: 'Extra independent briefings suitable for ANY worker in tasks. Use with tasks and wait=true. Reports follow input order.' })),
      groupSize: Type.Optional(Type.Number({ description: 'Short backlog checks to share a worker turn and context (default 1). Named tasks always run separately.' })),
      concurrency: Type.Optional(Type.Integer({ minimum: 1, description: 'Optional maximum concurrent workers for this batch.' })),
      keepAlive: Type.Optional(Type.Boolean({ description: 'Keep worker context for follow-ups (default true). Set false to free idle processes after the last assignment. Reports remain collectable.' })),
      wait: Type.Optional(Type.Boolean({ description: 'Wait for the turn to finish (default true). Set false for background dispatch.' }))
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    async execute(_id, input, signal, onUpdate, ctx) {
      if (input.tasks !== undefined || input.backlog !== undefined || input.groupSize !== undefined || input.concurrency !== undefined) {
        return runTaskBatch(input, ctx, signal, onUpdate);
      }
      const prepared = prepareTask(input, ctx);
      if (prepared.error) return taskError(prepared.error);
      const { worker, task } = prepared;
      const name = worker.name;
      const started = startTurn(worker, ctx, task, 'task', reportStart(input, onUpdate), signal, {
        background: input.wait === false,
        release: input.keepAlive === false,
        sync: prepared.sync,
        freshContext: prepared.freshContext,
        outputSchema: prepared.outputSchema,
        retries: prepared.retries
      });
      if (!started.ok) {
        return { content: [{ type: 'text', text: started.error }], details: statusDetails(), isError: true };
      }
      if (input.wait === false) {
        return {
          content: [{ type: 'text', text: 'Dispatched to "' + name + '". Use swarm_collect when you need the report.' }],
          details: statusDetails({ turnId: started.turnId })
        };
      }
      const finished = await started.promise;
      return {
        content: [{ type: 'text', text: finished.text }],
        details: statusDetails({ turnId: started.turnId }),
        isError: finished.status !== 'idle'
      };
    }
  });

  pi.registerTool({
    name: 'swarm_collect',
    label: 'Collect swarm results',
    description: 'Wait for the running turns of named workers (or every worker) and return their reports. Use waitMode="any" to return as soon as the first worker settles without blocking on slower siblings.',
    promptSnippet: 'Collect the reports of running workers',
    parameters: Type.Object({
      names: Type.Optional(Type.Array(Type.String(), { description: 'Workers to collect. Omit for every worker.' })),
      waitMode: Type.Optional(Type.Union([Type.Literal('all'), Type.Literal('any')], {
        description: '"all" (default) waits for every target worker; "any" returns as soon as any target settles.'
      })),
      timeoutMs: Type.Optional(Type.Number({ description: 'Optional poll cap in milliseconds; returns settled reports and lists still-running siblings on expiry.' }))
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    defaultActive: true,
    async execute(_id, input, signal, _onUpdate, _ctx) {
      if (signal?.aborted) {
        return { content: [{ type: 'text', text: 'Swarm collection was cancelled.' }], details: statusDetails(), isError: true };
      }
      const waitMode = input.waitMode === 'any' ? 'any' : 'all';
      const pollTimeout = input.timeoutMs !== undefined ? normalizeTimeout(input.timeoutMs) : undefined;
      const requested = Array.isArray(input.names) ? [...new Set(input.names.map(cleanName).filter(Boolean))] : [];
      const targets = requested.length
        ? requested.map(name => workers.get(name)).filter(Boolean)
        : [...workers.values()];
      if (targets.length === 0) {
        return { content: [{ type: 'text', text: 'The swarm has no workers.' }], details: statusDetails() };
      }

      if (waitMode === 'any') {
        const alreadySettled = targets.filter(worker => !workerTail(worker));
        const running = targets.filter(worker => Boolean(workerTail(worker)));
        if (alreadySettled.length > 0) {
          if (batchStatusTimer) publishStatus(true);
          const reports = alreadySettled.map(worker => worker.cancelledReport ?? workerText(worker));
          const settled = alreadySettled.flatMap(worker => drainSettledFor(worker));
          const pendingNames = running.map(worker => worker.name);
          return {
            content: [{ type: 'text', text: reports.join('\\n\\n---\\n\\n') + runningSummaryLine(running) }],
            details: statusDetails({ settled, ...(pendingNames.length ? { pending: pendingNames } : {}) }),
            isError: alreadySettled.some(worker => worker.status === 'failed' || worker.status === 'stopped') || undefined
          };
        }
        let removeAbortListener;
        let timer;
        const racers = running.map(worker => {
          const tail = workerTail(worker);
          return tail.promise.then(result => ({ kind: 'settled', worker, result }));
        });
        if (signal) {
          racers.push(new Promise(resolve => {
            removeAbortListener = watchAbort(signal, () => resolve({ kind: 'cancelled' }));
          }));
        }
        if (pollTimeout !== undefined) {
          racers.push(new Promise(resolve => {
            timer = setTimeout(() => resolve({ kind: 'timeout' }), pollTimeout);
            if (typeof timer.unref === 'function') timer.unref();
          }));
        }
        try {
          const winner = await Promise.race(racers);
          if (winner.kind === 'cancelled') {
            return { content: [{ type: 'text', text: 'Swarm collection was cancelled.' }], details: statusDetails(), isError: true };
          }
          if (batchStatusTimer) publishStatus(true);
          if (winner.kind === 'timeout') {
            const stillRunning = targets.filter(worker => Boolean(workerTail(worker)));
            const pendingNames = stillRunning.map(worker => worker.name);
            return {
              content: [{ type: 'text', text: 'No worker settled within ' + pollTimeout + ' ms.' + runningSummaryLine(stillRunning) }],
              details: statusDetails({ settled: [], ...(pendingNames.length ? { pending: pendingNames } : {}) })
            };
          }
          const doneWorker = winner.worker;
          const stillRunning = targets.filter(worker => worker !== doneWorker && Boolean(workerTail(worker)));
          const settled = drainSettledFor(doneWorker, winner.result);
          const pendingNames = stillRunning.map(worker => worker.name);
          return {
            content: [{ type: 'text', text: winner.result.text + runningSummaryLine(stillRunning) }],
            details: statusDetails({ settled, ...(pendingNames.length ? { pending: pendingNames } : {}) }),
            isError: (doneWorker.status === 'failed' || doneWorker.status === 'stopped') || undefined
          };
        } finally {
          if (timer) clearTimeout(timer);
          removeAbortListener?.();
        }
      }

      const resultsByWorker = new Map();
      let closed = false;
      const collectAll = Promise.all(targets.map(worker => {
        const tail = workerTail(worker);
        if (!tail) {
          const text = worker.cancelledReport ?? workerText(worker);
          resultsByWorker.set(worker, { text });
          return text;
        }
        return tail.promise.then(result => {
          if (!closed) resultsByWorker.set(worker, { text: result.text, result });
          return result.text;
        });
      }));
      let removeAbortListener;
      let timer;
      const races = [collectAll.then(reports => ({ kind: 'done', reports }))];
      if (signal) {
        races.push(new Promise(resolve => {
          removeAbortListener = watchAbort(signal, () => resolve({ kind: 'cancelled' }));
        }));
      }
      if (pollTimeout !== undefined) {
        races.push(new Promise(resolve => {
          timer = setTimeout(() => resolve({ kind: 'timeout' }), pollTimeout);
          if (typeof timer.unref === 'function') timer.unref();
        }));
      }
      try {
        const outcome = await (races.length > 1 ? Promise.race(races) : races[0]);
        closed = true;
        if (outcome.kind === 'cancelled') {
          return { content: [{ type: 'text', text: 'Swarm collection was cancelled.' }], details: statusDetails(), isError: true };
        }
        if (batchStatusTimer) publishStatus(true);
        if (outcome.kind === 'timeout') {
          const doneReports = [];
          const settled = [];
          const stillRunning = [];
          for (const worker of targets) {
            const entry = resultsByWorker.get(worker);
            if (entry) {
              doneReports.push(entry.text);
              settled.push(...drainSettledFor(worker, entry.result));
            } else {
              if (worker.uncollectedSettled?.length) {
                settled.push(...worker.uncollectedSettled.splice(0));
              }
              stillRunning.push(worker);
            }
          }
          const pendingNames = stillRunning.map(worker => worker.name);
          const body = doneReports.length
            ? doneReports.join('\\n\\n---\\n\\n') + runningSummaryLine(stillRunning)
            : 'No worker settled within ' + pollTimeout + ' ms.' + runningSummaryLine(stillRunning);
          return {
            content: [{ type: 'text', text: body }],
            details: statusDetails({ settled, ...(pendingNames.length ? { pending: pendingNames } : {}) }),
            isError: settled.some(entry => entry.status === 'failed' || entry.status === 'aborted' || entry.status === 'timed_out') || undefined
          };
        }
        const settled = targets.flatMap(worker => drainSettledFor(worker, resultsByWorker.get(worker)?.result));
        return {
          content: [{ type: 'text', text: outcome.reports.join('\\n\\n---\\n\\n') }],
          details: statusDetails({ settled }),
          isError: targets.some(worker => worker.status === 'failed' || worker.status === 'stopped') || undefined
        };
      } finally {
        closed = true;
        if (timer) clearTimeout(timer);
        removeAbortListener?.();
      }
    }
  });

  pi.registerTool({
    name: 'swarm_message',
    label: 'Message swarm worker',
    description: 'Send a follow-up to a named worker without treating it as a new task. The worker keeps the context of its previous turns (or receives a compact handoff summary if its process was recycled).',
    promptSnippet: 'Send a follow-up to a worker',
    defaultActive: true,
    parameters: Type.Object({
      name: Type.String({ description: 'Worker name created with swarm_spawn or swarm_task.' }),
      message: Type.String({ description: 'The follow-up: a correction, extra detail, or the next step of the same piece of work.' }),
      sync: Type.Optional(Type.Boolean({ description: 'Fast-forward a clean Git worktree to the latest orchestrator HEAD before running.' })),
      freshContext: Type.Optional(Type.Boolean({ description: 'Restart the worker process with a fresh context and prior handoff capsule while keeping its worktree.' })),
      wait: Type.Optional(Type.Boolean({ description: 'Wait for the reply (default true).' }))
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    async execute(_id, input, signal, onUpdate, ctx) {
      const name = cleanName(input.name);
      const worker = name ? workers.get(name) : undefined;
      if (!worker) {
        return { content: [{ type: 'text', text: 'No worker named "' + String(input.name) + '".' }], details: statusDetails(), isError: true };
      }
      if (typeof input.message !== 'string' || !input.message.trim()) {
        return { content: [{ type: 'text', text: 'Provide the message text.' }], details: statusDetails(), isError: true };
      }
      const started = startTurn(worker, ctx, input.message.trim(), 'message', reportStart(input, onUpdate), signal, {
        background: input.wait === false,
        sync: input.sync === true,
        freshContext: input.freshContext === true
      });
      if (!started.ok) {
        return { content: [{ type: 'text', text: started.error }], details: statusDetails(), isError: true };
      }
      if (input.wait === false) {
        return {
          content: [{ type: 'text', text: 'Message queued for "' + name + '".' }],
          details: statusDetails({ turnId: started.turnId })
        };
      }
      const finished = await started.promise;
      return {
        content: [{ type: 'text', text: finished.text }],
        details: statusDetails({ turnId: started.turnId }),
        isError: finished.status !== 'idle'
      };
    }
  });

  pi.registerTool({
    name: 'swarm_status',
    label: 'Swarm status',
    description: 'List the team and its working folder. In a Git checkout use diffOffset=0 to review the combined patch, then follow each returned offset.',
    promptSnippet: 'Inspect the worker team',
    defaultActive: true,
    parameters: Type.Object({ diffOffset: Type.Optional(Type.Integer({ minimum: 0 })) }),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async execute(_id, input) {
      const list = snapshots();
      if (list.length === 0) {
        return { content: [{ type: 'text', text: 'The swarm has no workers yet. Create one with swarm_spawn.' }], details: statusDetails({ workers: [] }) };
      }
      const lines = list.map(worker => '- ' + worker.name + ' · ' + worker.status
        + (worker.waitingApproval ? ' · waiting approval' + (worker.pendingApprovalTool ? ' (' + worker.pendingApprovalTool + ')' : '') : '')
        + (worker.readOnly ? ' · read-only' : '')
        + (worker.conflict ? ' · conflict' : '')
        + (worker.branch ? ' · ' + worker.branch + ' at ' + worker.worktree : '')
        + (worker.commit ? ' · ' + worker.commit : '')
        + (worker.queued ? ' · queued: ' + worker.queued : '')
        + (worker.task ? ' · ' + worker.task.replace(/\\s+/g, ' ').slice(0, 80) : '')
        + (worker.tokens ? ' · ' + worker.tokens + ' tokens' : ''));
      const team = await teamPromise?.catch(() => undefined);
      let info = '';
      if (team) {
        try {
          info = '\\n' + (list.some(w => w.status === 'working' || w.queued) ? teamText(team) : await reviewTeam(team, input?.diffOffset));
        } catch (error) {
          info = '\\n' + teamText(team) + '\\n' + error.message;
        }
      }
      return { content: [{ type: 'text', text: 'Workers (' + list.length + '):\\n' + lines.join('\\n') + info }], details: statusDetails({ workers: list }) };
    }
  });

  pi.registerTool({
    name: 'swarm_revert',
    label: 'Revert swarm worker',
    description: 'Git teams only. Cleanly revert commits merged into the orchestrator by one named worker without discarding other workers\\' changes.',
    promptSnippet: 'Revert one worker\\'s merged commits on the orchestrator',
    defaultActive: true,
    parameters: Type.Object({
      name: Type.String({ description: 'Worker name whose merged orchestrator commits should be reverted.' })
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    async execute(_id, input, signal) {
      if (integrating) return taskError('Wait for Swarm integration to finish.');
      const name = cleanName(input.name);
      if (!name) return taskError('Provide a valid worker name to revert.');
      const activeWorker = workers.get(name);
      if (activeWorker && (activeWorker.pending || activeWorker.queue.length)) {
        return taskError('Worker "' + name + '" is still running. Wait for it or stop it before reverting its commits.');
      }
      if (!teamPromise) return taskError('No active Git Swarm team.');
      try {
        const team = await teamPromise;
        const result = await revertWorker(team, name, signal);
        publishStatus(true);
        return {
          content: [{ type: 'text', text: result.message }],
          details: statusDetails({ reverted: result.reverted, head: result.orchestratorHead })
        };
      } catch (error) {
        return taskError(error instanceof Error ? error.message : String(error));
      }
    }
  });

  pi.registerTool({
    name: 'swarm_integrate',
    label: 'Check and integrate Swarm changes',
    description: 'Git teams only. Review the destination and orchestrator diff in swarm_status first. Run project checks in the orchestrator worktree and fast-forward the original local destination only if every check passes and both commits are unchanged. Does not push.',
    promptSnippet: 'Verify the reviewed orchestrator commit and integrate into the destination shown by swarm_status',
    defaultActive: true,
    parameters: Type.Object({
      head: Type.String({ description: 'Full reviewed orchestrator commit ID from swarm_status.' }),
      checks: Type.Array(Type.String(), { minItems: 1, description: 'Select applicable predefined verification commands or validated package.json scripts (e.g. npm run <script>). No shell expressions or inline scripts.' })
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    async execute(_id, input, signal) {
      const result = await integrate(input, signal);
      const team = currentTeam();
      if (team && result?.details) result.details.team = teamSummary(team);
      publishStatus(true);
      return result;
    }
  });

  async function disbandWorkerByName(name, ctx) {
    const worker = workers.get(name);
    if (!worker) return { error: 'No worker named "' + name + '".' };
    const prevStatus = worker.status;
    stopWorker(worker, 'stopped', false);
    const retiredEntry = {
      ...snapshot(worker),
      ...(prevStatus === 'failed' ? { lastStatus: 'failed' } : {})
    };
    workers.delete(name);
    let note = '';
    if (worker.tree && worker.team && !worker.team.sharedFolder) {
      const retiredTree = await retireWorkerTree(worker.team, worker.tree);
      if (retiredTree.warning) note += ' ' + retiredTree.warning;
      else if (retiredTree.retainedPath) note += ' Preserved at ' + retiredTree.retainedPath + '.';
    }
    publishStatus(true, ctx);
    return {
      text: 'Worker "' + name + '" was disbanded.' + note,
      retired: [retiredEntry]
    };
  }

  async function disbandAllWorkers(ctx) {
    const names = [...workers.keys()];
    const retired = [];
    for (const worker of workers.values()) {
      const prevStatus = worker.status;
      stopWorker(worker, 'stopped', false);
      retired.push({
        ...snapshot(worker),
        ...(prevStatus === 'failed' ? { lastStatus: 'failed' } : {})
      });
    }
    workers.clear();
    publishStatus(true, ctx);
    const kept = await closeTeam();
    return {
      text: (names.length ? 'Disbanded ' + names.length + ' worker(s): ' + names.join(', ') : 'The swarm had no workers.') + kept,
      retired
    };
  }

  pi.registerTool({
    name: 'swarm_disband',
    label: 'Disband swarm worker',
    description: 'Stop one worker, or the whole team, and release its process.',
    promptSnippet: 'End a worker or the whole team',
    defaultActive: true,
    parameters: Type.Object({
      name: Type.Optional(Type.String({ description: 'Worker to disband. Omit for every worker.' }))
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    async execute(_id, input, _signal, _onUpdate, ctx) {
      if (integrating) return taskError('Wait for Swarm integration to finish.');
      const name = cleanName(input.name);
      if (input.name !== undefined && !name) {
        return { content: [{ type: 'text', text: 'Provide a valid worker name or omit it to disband the whole team.' }], details: statusDetails(), isError: true };
      }
      if (name) {
        const res = await disbandWorkerByName(name, ctx);
        if (res.error) return { content: [{ type: 'text', text: res.error }], details: statusDetails(), isError: true };
        return { content: [{ type: 'text', text: res.text }], details: statusDetails({ retired: res.retired }) };
      }
      const res = await disbandAllWorkers(ctx);
      return { content: [{ type: 'text', text: res.text }], details: statusDetails({ workers: [], retired: res.retired }) };
    }
  });

  // The lead turn is blocked inside swarm_task, so the panel stops a worker the
  // same way it stops a subagent task: an extension command reaches Pi while
  // the session is streaming.
  pi.registerCommand('desktop-swarm-stop', {
    description: 'Stop one swarm worker by name, or all active workers with *',
    handler: async (value, ctx) => {
      if (value?.trim() === '*') {
        for (const worker of workers.values()) {
          if (worker.status === 'working' || worker.status === 'starting' || worker.queue.length) {
            stopWorker(worker, 'stopped', false, true);
          }
        }
        publishStatus(true, ctx);
        return;
      }
      const name = cleanName(value);
      if (!name) throw new Error('Usage: /desktop-swarm-stop <worker>');
      const worker = workers.get(name);
      if (!worker) throw new Error('No swarm worker named ' + name);
      stopWorker(worker, 'stopped', true, true);
    }
  });

  pi.registerCommand('desktop-swarm-disband', {
    description: 'Disband one idle/failed swarm worker by name, or the whole team when omitted',
    handler: async (value, ctx) => {
      if (integrating) throw new Error('Wait for Swarm integration to finish.');
      const trimmed = (value || '').trim();
      if (!trimmed) {
        await disbandAllWorkers(ctx);
        return;
      }
      const name = cleanName(trimmed);
      if (!name) throw new Error('Usage: /desktop-swarm-disband <worker>');
      const worker = workers.get(name);
      if (!worker) throw new Error('No swarm worker named ' + name);
      if (worker.pending || worker.queue.length || worker.blockedBy.length) {
        throw new Error('Stop worker "' + name + '" before disbanding it.');
      }
      const res = await disbandWorkerByName(name, ctx);
      if (res.error) throw new Error(res.error);
    }
  });

  pi.registerCommand('desktop-swarm-steer', {
    description: 'Forward a steering message to a currently running swarm worker without affecting siblings',
    handler: async (value, ctx) => {
      const text = (value || '').trim();
      const space = text.search(/\\s/);
      if (space < 0) throw new Error('Usage: /desktop-swarm-steer <worker> <message>');
      const name = cleanName(text.slice(0, space));
      const message = text.slice(space + 1).trim();
      if (!name || !message) throw new Error('Usage: /desktop-swarm-steer <worker> <message>');
      const worker = workers.get(name);
      if (!worker) throw new Error('No swarm worker named ' + name);
      if (!worker.child || !worker.pending || worker.pending.committing) {
        throw new Error('Worker "' + name + '" is not currently running a turn.');
      }
      if (!writeRecord(worker, { type: 'steer', message })) {
        throw new Error('Worker "' + name + '" is not accepting input.');
      }
      worker.lastActivityAt = Date.now();
      armIdleWatchdog(worker, worker.pending);
      publishStatus(true, ctx);
    }
  });

  pi.registerCommand('desktop-swarm-sync', {
    description: 'Republish the live Swarm roster and team status snapshot',
    handler: async (_value, ctx) => {
      for (const worker of workers.values()) worker.ctx = ctx;
      publishStatus(true, ctx);
    }
  });

  pi.on('session_start', (_event, ctx) => {
    if (!workers.size) return;
    for (const worker of workers.values()) worker.ctx = ctx;
    publishStatus(true, ctx);
  });

  const stopOnExit = () => {
    for (const entry of [...gracefulStops]) {
      if (entry.timer) clearTimeout(entry.timer);
      killProcessTree(entry.child);
    }
    gracefulStops.clear();
    for (const worker of workers.values()) killProcessTree(worker.child);
    flushWindowsStops(true);
    cleanupAllPromptFiles();
  };
  process.on('exit', stopOnExit);
  pi.on('session_shutdown', async () => {
    process.removeListener('exit', stopOnExit);
    if (publishTimer) clearTimeout(publishTimer);
    if (batchStatusTimer) clearTimeout(batchStatusTimer);
    // The roster describes worker processes that die with this one, so it is
    // retracted explicitly: a client that kept the last snapshot would show
    // workers as running with a duration that only grows.
    const ctx = currentContext();
    for (const entry of [...gracefulStops]) {
      if (entry.timer) clearTimeout(entry.timer);
      killProcessTree(entry.child);
    }
    gracefulStops.clear();
    for (const worker of workers.values()) stopWorker(worker, 'stopped', false);
    // A shared folder has no asynchronous worktree cleanup. Pi can exit
    // immediately after this handler, while an async taskkill still owns
    // live handles. Use the exit path here too. Normal stops stay async.
    flushWindowsStops(true);
    cleanupAllPromptFiles();
    workers.clear();
    publishStatus(true, ctx);
    await closeTeam();
  });
}
`
}
