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
import { TOOL_TYPES } from './tool-types'
import { childRpcReader, swarmRpcProjection } from './child-rpc-reader'
import { swarmGitSource } from './swarm-git'

export interface SwarmExtensionOptions {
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
  }`
}

const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*\/[A-Za-z0-9][A-Za-z0-9._:/-]*$/
const THINKING_PATTERN = /^(?:off|minimal|low|medium|high|xhigh|max)$/

export function swarmExtension(options: SwarmExtensionOptions = {}): string {
  const permissionPath = options.permissionExtensionPath ?? ''
  const permissionTitle = options.permissionTitle ?? ''
  const trustProject = options.trustProject === true
  const fallbackInvocation = options.fallbackInvocation ?? { command: 'pi', prefixArgs: [] }
  const workspaceToolsPath = options.workspaceToolsExtensionPath ?? ''
  return `import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
${TOOL_TYPES}

const MODEL_PATTERN = new RegExp(${JSON.stringify(MODEL_PATTERN.source)});
const THINKING_PATTERN = new RegExp(${JSON.stringify(THINKING_PATTERN.source)});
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
const PROGRESS_THROTTLE_MS = 400;
const IDLE_RECYCLE_MS = 10 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000;
const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000;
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
let turnSequence = 0;
// A worker's name is reused across teams (and a recreated worker starts at
// zero usage), so the cumulative usage in a roster needs an identity that does
// not collide with an earlier instance of the same name.
let workerSequence = 0;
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

function validModel(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return text && MODEL_PATTERN.test(text) ? text : '';
}

function validThinking(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return text && THINKING_PATTERN.test(text) ? text : '';
}

function normalizeTimeout(value) {
  const number = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, number));
}

function normalizeTools(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter(entry => typeof entry === 'string')
    .map(entry => entry.trim())
    .filter(Boolean)
    .slice(0, 32);
}

function sameSpawnConfig(a, b) {
  return a.role === b.role
    && a.model === b.model
    && a.thinking === b.thinking
    && a.tools.length === b.tools.length
    && a.tools.every((tool, index) => tool === b.tools[index]);
}

function emptyWorker(name) {
  return {
    name,
    uid: name + ':' + (++workerSequence) + ':' + Date.now(),
    role: '',
    model: '',
    thinking: '',
    tools: [],
    timeoutMs: DEFAULT_TIMEOUT_MS,
    status: 'starting',
    child: null,
    processAbort: undefined,
    stderr: '',
    permissionReady: false,
    permissionFailed: false,
    readyResolvers: [],
    pending: null,
    queue: [],
    output: '',
    task: '',
    progressText: '',
    activity: '',
    activeTools: new Map(),
    usage: emptyUsage(),
    startedAt: undefined,
    finishedAt: undefined,
    errorMessage: '',
    turnFailed: false,
    recycled: false,
    idleTimer: undefined,
    spawnPromise: undefined,
    // The role/model/thinking/tools the live process was actually started
    // with. The record above may already name newer values (swarm_spawn
    // updates it before the process is replaced), so the diff for a restart
    // compares against this, never against the record itself.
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
    errorMessage: worker.errorMessage || undefined
  };
}

function snapshots() {
  return [...workers.values()].map(snapshot);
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
    ctx.ui.setStatus(STATUS_KEY, JSON.stringify(snapshots()));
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

function scheduleWorker(worker) {
  if (worker.pending || !worker.queue.length) return;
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

function clearIdleTimer(worker) {
  if (worker.idleTimer) {
    clearTimeout(worker.idleTimer);
    worker.idleTimer = undefined;
  }
}

function detachWorkerProcess(worker) {
  clearIdleTimer(worker);
  const child = worker.child;
  worker.child = null;
  worker.permissionReady = false;
  worker.spawnPromise = undefined;
  worker.spawnConfig = undefined;
  const editorToken = worker.activeEditorToken;
  worker.activeEditorToken = undefined;
  if (editorToken && worker.ctx?.ui) {
    try { worker.ctx.ui.setStatus(SWARM_EDITOR_CANCEL_STATUS_KEY, editorToken); } catch {}
  }
  worker.processAbort?.abort();
  worker.processAbort = undefined;
  return child;
}

function recycleWorker(worker) {
  if (worker.pending || worker.queue.length || !worker.child) return;
  // Keep settings and the latest report for status and collection.
  const child = detachWorkerProcess(worker);
  worker.recycled = true;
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

function turnResult(worker) {
  return { status: worker.status, text: workerText(worker), output: worker.output };
}

function resolveTurn(turn, result) {
  if (turn.timer) clearTimeout(turn.timer);
  turn.removeAbortListener?.();
  turn.resolve(result);
}

function finishTurn(worker, ok, error) {
  const turn = worker.pending;
  if (!turn) return;
  if (ok && worker.tree) {
    if (turn.committing) return;
    turn.committing = true;
    worker.activity = 'Committing…';
    publishTurnStatus(turn);
    trackGit(worker.team, commitTurn(worker, turn)).then(() => {
      if (worker.pending === turn) completeTurn(worker, true);
    }, reason => {
      if (worker.pending !== turn) return;
      worker.errorMessage = reason.message + '\\n' + worker.tree.branch + ' at ' + worker.tree.path +
        '\\n' + teamText(worker.team);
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
  worker.pending = null;
  worker.status = ok ? 'idle' : 'failed';
  worker.finishedAt = Date.now();
  worker.activity = '';
  worker.activeTools.clear();
  worker.errorMessage = ok ? '' : (error || 'The worker failed.');
  if (ok) worker.progressText = '';
  if (worker.child && !worker.queue.length) {
    if (turn.release) recycleWorker(worker);
    else scheduleIdleRecycle(worker);
  }
  publishTurnStatus(turn);
  resolveTurn(turn, turnResult(worker));
  if (worker.queue.length) queueMicrotask(() => scheduleWorker(worker));
}

function settleQueue(worker, result) {
  for (const turn of worker.queue.splice(0)) {
    turn.removeAbortListener?.();
    turn.resolve(result);
  }
}

function stopWorker(worker, status, notify = true) {
  const child = detachWorkerProcess(worker);
  worker.status = status;
  worker.finishedAt = Date.now();
  worker.activity = '';
  worker.activeTools.clear();
  killProcessTree(child);
  settleReady(worker, false);
  const turn = worker.pending;
  worker.pending = null;
  const result = turnResult(worker);
  settleQueue(worker, status === 'stopped'
    ? { status, text: '[' + worker.name + '] stopped before the task started.' }
    : result);
  if (turn) resolveTurn(turn, result);
  if (notify) publishStatus(true);
}

function onProcessExit(worker, child, message) {
  if (worker.child !== child) return;
  detachWorkerProcess(worker);
  settleReady(worker, false);
  if (worker.pending) {
    finishTurn(worker, false, message || worker.stderr.trim() || 'The worker process exited before the task settled.');
    return;
  }
  worker.status = 'failed';
  worker.errorMessage = message || worker.stderr.trim() || 'The worker process exited.';
  settleQueue(worker, turnResult(worker));
  publishStatus(true);
}

function spawnWorker(worker, ctx, cwd) {
  worker.ctx = ctx;
  worker.status = 'starting';
  worker.errorMessage = '';
  worker.stderr = '';
  worker.progressText = '';
  worker.activity = 'Starting';
  worker.recycled = false;
  worker.permissionReady = !APPROVAL_EXTENSION_PATH;
  worker.permissionFailed = false;
  clearIdleTimer(worker);
  publishStatus(true);

  const args = ['--mode', 'rpc', '--no-session', ${JSON.stringify(trustProject ? '--approve' : '--no-approve')}];
  if (WORKSPACE_TOOLS_EXTENSION_PATH) args.push('--extension', WORKSPACE_TOOLS_EXTENSION_PATH);
  if (WORKER_CONTEXT_PATH) args.push('--extension', WORKER_CONTEXT_PATH);
  if (APPROVAL_EXTENSION_PATH) args.push('--extension', APPROVAL_EXTENSION_PATH);
  if (worker.model) args.push('--model', worker.model);
  if (worker.thinking) args.push('--thinking', worker.thinking);
  if (worker.tools.length > 0) args.push('--tools', worker.tools.join(','));
  let systemPrompt = WORKER_SYSTEM_PROMPT + '\\n\\nYour worker name is "' + worker.name + '".';
  if (worker.team?.sharedFolder) {
    systemPrompt += ' You work directly in a shared folder with other workers. Use relative paths and edit only your assigned files. Preserve existing and concurrent edits. Report overlapping work to the lead before changing it. Do not initialize Git. Verify your changes and report the paths changed.';
  } else {
    systemPrompt += ' Work only in your own Git worktree using relative paths. Do not switch branches, commit, merge or push. Swarm commits your successful changes and merges them into the orchestrator. Keep generated artifacts and credentials out of the change.';
    systemPrompt += worker.tree?.resolving
      ? ' Swarm prepared a conflict in your worktree. Resolve the conflicting files here, stage the resolved paths with git add and verify the result before reporting success.'
      : ' Leave staging to Swarm.';
  }
  if (worker.role) systemPrompt += '\\n\\nRole:\\n' + worker.role;
  args.push('--append-system-prompt', systemPrompt);

  const invocation = piInvocation(args);
  const stderrDecoder = new StringDecoder('utf8');

  let child;
  try {
    const childEnv = stripBridgeEnv(process.env);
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
    worker.status = 'failed';
    worker.errorMessage = error instanceof Error ? error.message : String(error);
    settleQueue(worker, turnResult(worker));
    publishStatus(true);
    return Promise.resolve(false);
  }
  worker.child = child;
  // Captured once the process exists: these are the values its argv and
  // system prompt were built from, and the only values a live worker runs.
  worker.spawnConfig = {
    role: worker.role,
    model: worker.model,
    thinking: worker.thinking,
    tools: worker.tools.slice()
  };
  worker.processAbort = new AbortController();
  worker.startedAt = Date.now();
  worker.finishedAt = undefined;
  const reader = createChildRpcReader(event => {
    if (worker.child === child) handleEvent(worker, event, ctx);
  }, () => {
    if (worker.child !== child) return;
    worker.errorMessage = 'A worker RPC record exceeded the 64 MB limit.';
    stopWorker(worker, 'failed');
  }, projectSwarmHeader);
  child.stdout.on('data', chunk => {
    if (worker.child === child) reader.write(chunk);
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
  const turn = { text, kind, onStart, label: options.label, batch: options.batch, group: options.group, release: options.release };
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
      const text = '[' + worker.name + '] The task was cancelled before it started.';
      if (!worker.pending && !worker.queue.length) worker.cancelledReport = text;
      turn.resolve({ status: 'stopped', text });
      publishStatus(true);
    };
    turn.removeAbortListener = watchAbort(signal, abort);
  }
  if (worker.queue.length === 1) scheduleWorker(worker);
  // Synchronous spawn and stdin failures are already known at submission.
  if (!worker.pending && !worker.queue.length && worker.status === 'failed') {
    return { ok: false, error: workerText(worker) };
  }
  if (worker.queue.length) publishStatus(false);
  return { ok: true, promise: turn.promise };
}

function sendTurn(worker, turn) {
  const { text, kind, onStart } = turn;
  turn.onStart = undefined;
  turn.id = 'swarm-' + worker.name + '-' + (++turnSequence);
  turn.startedAt = Date.now();
  worker.pending = turn;
  worker.status = 'working';
  worker.startedAt = turn.startedAt;
  worker.task = turn.label ?? text;
  worker.progressText = '';
  worker.activity = 'Starting';
  worker.finishedAt = undefined;
  worker.output = '';
  worker.errorMessage = '';
  worker.turnFailed = false;
  const prefix = kind === 'message' ? 'Message from the lead: '
    : kind === 'backlog' && WORKER_CONTEXT_PATH ? ${JSON.stringify(independentPrefix)} : 'Task: ';
  if (!writeRecord(worker, { type: 'prompt', id: turn.id, message: prefix + text })) {
    finishTurn(worker, false, 'The worker process is not accepting input.');
    return;
  }
  turn.timer = setTimeout(() => {
    if (!worker.pending || worker.pending !== turn) return;
    // The error is set before the turn is settled so the snapshot the
    // blocked tool call receives explains why the worker stopped.
    worker.errorMessage = 'The worker timed out after ' + worker.timeoutMs + ' ms.';
    stopWorker(worker, 'failed');
  }, worker.timeoutMs);
  if (typeof turn.timer.unref === 'function') turn.timer.unref();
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
    details: { workers: snapshots() }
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
    try {
      let value;
      const options = { signal, ...(event.timeout ? { timeout: event.timeout } : {}) };
      if (event.method === 'confirm') {
        if (toolApproval) {
          let approval;
          try { approval = JSON.parse(event.message || ''); } catch {}
          if (!approval || typeof approval !== 'object' || Array.isArray(approval)) {
            respond({ type: 'extension_ui_response', id: event.id, confirmed: false });
            return;
          }
          approval.cwd = worker.tree?.cwd ?? worker.team?.sharedFolder ?? ctx.cwd;
          value = await ctx.ui.confirm(PERMISSION_TITLE, JSON.stringify(approval), options);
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
    if (event.toolCallId) worker.activeTools.set(event.toolCallId, event.toolName || 'tool');
    worker.activity = 'Running a tool';
    publishStatus(false);
    return;
  }
  if (event.type === 'tool_execution_end') {
    if (event.toolCallId) worker.activeTools.delete(event.toolCallId);
    worker.activity = worker.activeTools.size ? 'Running a tool' : 'Working';
    publishStatus(false);
    return;
  }
  if (event.type === 'message_end' && event.message && event.message.role === 'assistant') {
    const message = event.message;
    const text = finalAssistantText(message);
    if (text.trim()) worker.output = text;
    worker.usage.turns += 1;
    const usage = message.usage;
    if (usage) {
      worker.usage.input += usage.input || 0;
      worker.usage.output += usage.output || 0;
      worker.usage.cacheRead += usage.cacheRead || 0;
      worker.usage.cacheWrite += usage.cacheWrite || 0;
      worker.usage.cost += usage.cost && typeof usage.cost.total === 'number' ? usage.cost.total : 0;
    }
    if (typeof message.model === 'string') worker.observedModel = message.model;
    if (typeof message.errorMessage === 'string' && message.errorMessage) {
      worker.turnFailed = true;
      worker.errorMessage = bounded(message.errorMessage, 2000);
    } else if (message.stopReason === 'error' || message.stopReason === 'aborted') {
      worker.turnFailed = true;
      worker.errorMessage = worker.errorMessage || 'The worker stopped with an error.';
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

function workerText(worker) {
  const commit = worker.tree?.commit;
  const info = commit && worker.status === 'idle'
    ? '\\n' + worker.tree.branch + ' ' + commit + ' merged into ' + worker.team.orchestrator.branch + '. Use swarm_status for review.' : '';
  const direct = worker.team?.sharedFolder ? '\\nShared folder. Edits apply directly.' : '';
  return '[' + worker.name + '] ' + worker.status + '\\n\\n' + outputOf(worker) + info + direct;
}

function requestedSettings(worker, input) {
  return {
    role: typeof input.role === 'string' && input.role.trim() ? input.role.trim().slice(0, 8000) : worker.role,
    model: validModel(input.model) || worker.model,
    thinking: validThinking(input.thinking) || worker.thinking,
    tools: Array.isArray(input.tools) ? normalizeTools(input.tools) : worker.tools
  };
}

function taskError(text) {
  return { content: [{ type: 'text', text }], details: { workers: snapshots() }, isError: true };
}

// Resolve the entire submission before starting any process. An invalid
// sibling must not cause a partial launch that the lead could retry.
function prepareTask(input) {
  const name = cleanName(input?.name);
  if (!name || typeof input.task !== 'string' || !input.task.trim()) {
    return { error: 'Provide a valid worker name and task text.' };
  }
  let worker = workers.get(name);
  if (input.create !== undefined) {
    if (!input.create || typeof input.create !== 'object' || Array.isArray(input.create)) {
      return { error: 'Provide worker settings in create.' };
    }
    const current = worker ?? emptyWorker(name);
    const requested = requestedSettings(current, input.create);
    const timeout = input.create.timeoutMs === undefined ? current.timeoutMs : normalizeTimeout(input.create.timeoutMs);
    if (worker && (!sameSpawnConfig(worker, requested) || worker.timeoutMs !== timeout)) {
      return { error: 'Worker "' + name + '" already has different settings. Use swarm_spawn to reconfigure it.' };
    }
    if (!worker) worker = Object.assign(current, requested, { timeoutMs: timeout });
  }
  if (!worker) return { error: 'No worker named "' + name + '". Supply create or use swarm_spawn first. Running workers: ' + ([...workers.keys()].join(', ') || 'none') };
  return { worker, task: input.task.trim() };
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
  const names = new Set();
  const jobs = [];
  for (const entry of input.tasks) {
    const job = prepareTask(entry);
    if (job.error) return taskError(job.error);
    const name = job.worker.name;
    if (names.has(name)) return taskError('Use each worker name once per batch: ' + name);
    names.add(name);
    jobs.push(job);
  }

  // Submit every turn synchronously, including cold workers, before waiting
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
        details: { workers: snapshots(), assignments: states.slice() } });
    } catch {}
  }
  // The roster already carries worker lifecycle events. Collapse bursts of
  // sibling starts and finishes into one additional tool progress record.
  function scheduleProgress() {
    if (submittingBatch || progressTimer || !onUpdate || background || signal?.aborted) return;
    progressTimer = setTimeout(progress, PROGRESS_THROTTLE_MS);
    progressTimer.unref?.();
  }
  // Only explicitly interchangeable tasks may move between workers. Each
  // lane claims its next index synchronously, after its own result settles.
  // Never replay work on another worker after a failure or a stop.
  async function runLane({ worker, task }, index) {
    let count = 1;
    let width = groupSize;
    while (true) {
      const end = index + count;
      const label = count > 1 ? backlog.slice(index - jobs.length, end - jobs.length).join(' · ') : undefined;
      for (let i = index; i < end; i++) states[i] = { status: 'queued', name: worker.name };
      const kind = index < jobs.length ? 'task' : 'backlog';
      let child;
      const started = startTurn(worker, ctx, task, kind, background ? undefined : () => {
        child = worker.child;
        for (let i = index; i < end; i++) {
          states[i] = { ...states[i], status: 'running', startedAt: worker.startedAt };
        }
        scheduleProgress();
      }, signal, { batch: true, label, group: count > 1, release: input.keepAlive === false && !backlog.length });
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
  return { content: [{ type: 'text', text }], details: { workers: snapshots(), assignments },
    isError: states.some(state => state.status === 'failed' || state.status === 'aborted') };
}

export default function (pi) {
  const workerSettings = {
    role: Type.Optional(Type.String({ description: 'What this worker owns: its responsibilities, constraints and definition of done.' })),
    model: Type.Optional(Type.String({ description: 'Model override for this worker, for example provider/model.' })),
    thinking: Type.Optional(Type.String({ description: 'Thinking level override for this worker.' })),
    tools: Type.Optional(Type.Array(Type.String(), { description: 'Tool allowlist for this worker. Omit for the normal worker development tools.' })),
    timeoutMs: Type.Optional(Type.Number({ description: 'Per-turn wall-clock timeout in milliseconds (1000-86400000, default 1800000).' }))
  };
  pi.registerTool({
    name: 'swarm_spawn',
    label: 'Spawn swarm worker',
    description: 'Create or update a named worker that stays alive across tasks. Each name owns a separate Pi process. Workers run independently and handle follow-ups in order. Changing the role, model, thinking level or tools of a live worker restarts it with an empty context.',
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
        return { content: [{ type: 'text', text: 'Worker names are short lowercase slugs: letters, digits and dashes only.' }], details: { workers: snapshots() }, isError: true };
      }
      let worker = workers.get(name);
      if (!worker) {
        worker = emptyWorker(name);
        workers.set(name, worker);
      }
      if (worker.pending || worker.queue.length) {
        return { content: [{ type: 'text', text: 'Worker "' + name + '" is working. Wait for its turn or use swarm_collect first.' }], details: { workers: snapshots() }, isError: true };
      }
      worker.ctx = ctx;
      const requested = requestedSettings(worker, input);
      // timeoutMs is read when a turn starts, so a new budget reaches the next
      // turn on the live process. Everything else was composed into that
      // process's argv and system prompt when it started.
      if (input.timeoutMs !== undefined) worker.timeoutMs = normalizeTimeout(input.timeoutMs);
      const configChanged = Boolean(worker.spawnConfig) && !sameSpawnConfig(worker.spawnConfig, requested);
      worker.role = requested.role;
      worker.model = requested.model;
      worker.thinking = requested.thinking;
      worker.tools = requested.tools;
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
        return { content: [{ type: 'text', text: 'Worker "' + name + '" could not start: ' + (worker.errorMessage || 'unknown error') }], details: { workers: snapshots() }, isError: true };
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
        details: { workers: snapshots() }
      };
    }
  });

  const assignment = {
    name: Type.String({ description: 'A short lowercase worker name.' }),
    create: Type.Optional(Type.Object(workerSettings, { description: 'Create if absent. Matching settings reuse context.' })),
    task: Type.String({ description: 'Complete briefing with goal, paths, constraints and definition of done.' })
  };
  pi.registerTool({
    name: 'swarm_task',
    label: 'Assign swarm task',
    description: 'Run independent assignments in parallel using tasks, or name one worker with name and task. Include create for new workers. By default the call waits for the turn to finish and returns the worker report; wait=false dispatches it in the background for swarm_collect.',
    promptSnippet: 'Assign a task to a named worker',
    promptGuidelines: [
      'Send independent assignments as one swarm_task with a tasks array. Use distinct worker names and set create with a role for each new worker. Omit create on follow-ups. Wait for reports directly, or use wait=false to review other results and collect once.',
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
      tasks: Type.Optional(Type.Array(Type.Object(assignment), { minItems: 1,
        description: 'Independent tasks to start together, one per worker. Omit top-level name, create and task when using tasks.' })),
      backlog: Type.Optional(Type.Array(Type.String(), {
        description: 'Extra independent briefings suitable for ANY worker in tasks. Use with tasks and wait=true. Reports follow input order.' })),
      groupSize: Type.Optional(Type.Number({ description: 'Short backlog checks to share a worker turn and context (default 1). Named tasks always run separately.' })),
      keepAlive: Type.Optional(Type.Boolean({ description: 'Keep worker context for follow-ups (default true). Set false to free idle processes after the last assignment. Reports remain collectable.' })),
      wait: Type.Optional(Type.Boolean({ description: 'Wait for the turn to finish (default true). Set false for background dispatch.' }))
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    async execute(_id, input, signal, onUpdate, ctx) {
      if (input.tasks !== undefined || input.backlog !== undefined || input.groupSize !== undefined) return runTaskBatch(input, ctx, signal, onUpdate);
      const prepared = prepareTask(input);
      if (prepared.error) return taskError(prepared.error);
      const { worker, task } = prepared;
      const name = worker.name;
      const started = startTurn(worker, ctx, task, 'task', reportStart(input, onUpdate), signal, { release: input.keepAlive === false });
      if (!started.ok) {
        return { content: [{ type: 'text', text: started.error }], details: { workers: snapshots() }, isError: true };
      }
      if (input.wait === false) {
        return { content: [{ type: 'text', text: 'Dispatched to "' + name + '". Use swarm_collect when you need the report.' }], details: { workers: snapshots() } };
      }
      const finished = await started.promise;
      return { content: [{ type: 'text', text: finished.text }], details: { workers: snapshots() }, isError: finished.status !== 'idle' };
    }
  });

  pi.registerTool({
    name: 'swarm_collect',
    label: 'Collect swarm results',
    description: 'Wait for the running turns of named workers (or every worker) and return their reports.',
    promptSnippet: 'Collect the reports of running workers',
    parameters: Type.Object({
      names: Type.Optional(Type.Array(Type.String(), { description: 'Workers to collect. Omit for every worker.' }))
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    defaultActive: true,
    async execute(_id, input, signal, _onUpdate, _ctx) {
      if (signal?.aborted) {
        return { content: [{ type: 'text', text: 'Swarm collection was cancelled.' }], details: { workers: snapshots() }, isError: true };
      }
      const requested = Array.isArray(input.names) ? input.names.map(cleanName).filter(Boolean) : [];
      const targets = requested.length
        ? requested.map(name => workers.get(name)).filter(Boolean)
        : [...workers.values()];
      if (targets.length === 0) {
        return { content: [{ type: 'text', text: 'The swarm has no workers.' }], details: { workers: snapshots() } };
      }
      const collectAll = Promise.all(targets.map(worker => {
        const tail = worker.queue.length > 0 ? worker.queue[worker.queue.length - 1].promise : worker.pending?.promise;
        return tail ? tail.then(result => result.text) : worker.cancelledReport ?? workerText(worker);
      }));
      let removeAbortListener;
      const cancelled = signal && new Promise(resolve => {
        removeAbortListener = watchAbort(signal, () => resolve(null));
      });
      try {
        const reports = await (cancelled ? Promise.race([collectAll, cancelled]) : collectAll);
        if (reports === null) {
          return { content: [{ type: 'text', text: 'Swarm collection was cancelled.' }], details: { workers: snapshots() }, isError: true };
        }
        if (batchStatusTimer) publishStatus(true);
        return { content: [{ type: 'text', text: reports.join('\\n\\n---\\n\\n') }], details: { workers: snapshots() },
          isError: targets.some(worker => worker.status === 'failed' || worker.status === 'stopped') || undefined };
      } finally {
        removeAbortListener?.();
      }
    }
  });

  pi.registerTool({
    name: 'swarm_message',
    label: 'Message swarm worker',
    description: 'Send a follow-up to a named worker without treating it as a new task. The worker keeps the context of its previous turns.',
    promptSnippet: 'Send a follow-up to a worker',
    defaultActive: true,
    parameters: Type.Object({
      name: Type.String({ description: 'Worker name created with swarm_spawn.' }),
      message: Type.String({ description: 'The follow-up: a correction, extra detail, or the next step of the same piece of work.' }),
      wait: Type.Optional(Type.Boolean({ description: 'Wait for the reply (default true).' }))
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    async execute(_id, input, signal, onUpdate, ctx) {
      const name = cleanName(input.name);
      const worker = name ? workers.get(name) : undefined;
      if (!worker) {
        return { content: [{ type: 'text', text: 'No worker named "' + String(input.name) + '".' }], details: { workers: snapshots() }, isError: true };
      }
      if (typeof input.message !== 'string' || !input.message.trim()) {
        return { content: [{ type: 'text', text: 'Provide the message text.' }], details: { workers: snapshots() }, isError: true };
      }
      const started = startTurn(worker, ctx, input.message.trim(), 'message', reportStart(input, onUpdate), signal);
      if (!started.ok) {
        return { content: [{ type: 'text', text: started.error }], details: { workers: snapshots() }, isError: true };
      }
      if (input.wait === false) {
        return { content: [{ type: 'text', text: 'Message queued for "' + name + '".' }], details: { workers: snapshots() } };
      }
      const finished = await started.promise;
      return { content: [{ type: 'text', text: finished.text }], details: { workers: snapshots() }, isError: finished.status !== 'idle' };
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
        return { content: [{ type: 'text', text: 'The swarm has no workers yet. Create one with swarm_spawn.' }], details: { workers: [] } };
      }
      const lines = list.map(worker => '- ' + worker.name + ' · ' + worker.status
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
      return { content: [{ type: 'text', text: 'Workers (' + list.length + '):\\n' + lines.join('\\n') + info }], details: { workers: list } };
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
      checks: Type.Array(Type.String({ enum: [...verificationCommands] }), { minItems: 1, description: 'Select the applicable project checks. No shell expressions or inline scripts.' })
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    async execute(_id, input, signal) { return integrate(input, signal); }
  });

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
        return { content: [{ type: 'text', text: 'Provide a valid worker name or omit it to disband the whole team.' }], details: { workers: snapshots() }, isError: true };
      }
      if (name) {
        const worker = workers.get(name);
        if (!worker) {
          return { content: [{ type: 'text', text: 'No worker named "' + name + '".' }], details: { workers: snapshots() }, isError: true };
        }
        stopWorker(worker, 'stopped', false);
        // This result is the last roster the worker can ever appear in. Its
        // final cumulative reading travels as a retired entry, because a
        // worker dispatched in the background may never be collected again
        // and its spend would otherwise leave no record the client can read.
        const retired = [snapshot(worker)];
        workers.delete(name);
        publishStatus(true, ctx);
        return { content: [{ type: 'text', text: 'Worker "' + name + '" was disbanded.' }], details: { workers: snapshots(), retired } };
      }
      const names = [...workers.keys()];
      for (const worker of workers.values()) stopWorker(worker, 'stopped', false);
      const retired = snapshots();
      workers.clear();
      publishStatus(true, ctx);
      const kept = await closeTeam();
      return { content: [{ type: 'text', text: (names.length ? 'Disbanded ' + names.length + ' worker(s): ' + names.join(', ') : 'The swarm had no workers.') + kept }], details: { workers: [], retired } };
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
            stopWorker(worker, 'stopped', false);
          }
        }
        publishStatus(true, ctx);
        return;
      }
      const name = cleanName(value);
      if (!name) throw new Error('Usage: /desktop-swarm-stop <worker>');
      const worker = workers.get(name);
      if (!worker) throw new Error('No swarm worker named ' + name);
      stopWorker(worker, 'stopped');
    }
  });

  const stopOnExit = () => {
    for (const worker of workers.values()) killProcessTree(worker.child);
    flushWindowsStops(true);
  };
  process.on('exit', stopOnExit);
  pi.on('session_shutdown', async () => {
    process.removeListener('exit', stopOnExit);
    if (publishTimer) clearTimeout(publishTimer);
    // The roster describes worker processes that die with this one, so it is
    // retracted explicitly: a client that kept the last snapshot would show
    // workers as running with a duration that only grows.
    const ctx = currentContext();
    for (const worker of workers.values()) stopWorker(worker, 'stopped', false);
    // A shared folder has no asynchronous worktree cleanup. Pi can exit
    // immediately after this handler, while an async taskkill still owns
    // live handles. Use the exit path here too. Normal stops stay async.
    flushWindowsStops(true);
    workers.clear();
    publishStatus(true, ctx);
    await closeTeam();
  });
}
`
}
