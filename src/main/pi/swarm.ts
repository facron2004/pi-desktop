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
 * and relays each worker's tool approvals to the lead conversation one dialog
 * at a time, the same way the subagent bridge does.
 */

import {
  SUBAGENT_EDITOR_CANCEL_STATUS_KEY,
  SUBAGENT_EDITOR_PENDING_STATUS_KEY
} from '@shared/types'
import { childRpcReader, swarmRpcProjection } from './child-rpc-reader'

export interface SwarmExtensionOptions {
  /** The permission extension a worker loads; also its readiness signal. */
  permissionExtensionPath?: string
  permissionTitle?: string
  /** The parent's explicit project-safety choice. */
  trustProject?: boolean
  /** Fallback CLI when `process.argv[1]` is not a runnable script. */
  fallbackInvocation?: { command: string; prefixArgs: string[] }
  workspaceToolsExtensionPath?: string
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
import { existsSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { Type } from 'typebox';

const MODEL_PATTERN = new RegExp(${JSON.stringify(MODEL_PATTERN.source)});
const THINKING_PATTERN = new RegExp(${JSON.stringify(THINKING_PATTERN.source)});
const MAX_WORKERS = 8;
const MAX_ACTIVE_TURNS = 4;
${childRpcReader}
${swarmRpcProjection}
const MAX_QUEUE_PER_WORKER = 8;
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
const PERMISSION_TITLE = ${JSON.stringify(permissionTitle)};
const FALLBACK_INVOCATION = ${JSON.stringify(fallbackInvocation)};

const WORKER_SYSTEM_PROMPT = 'You are a named worker in a swarm led by a desktop conversation. You stay alive across tasks: a follow-up from the lead refers to work you already did, so keep your own notes short and your context coherent. Work autonomously on the task you are given, inspect what you need, make the changes, verify them, and finish each turn with a concise factual report of what you did, what you changed and how you verified it. Never ask the user questions; report an external blocker explicitly instead. Do not delegate further.';

const workers = new Map();
let turnSequence = 0;
let uiQueue = Promise.resolve();
let uiRequestSequence = 0;
let activeTurns = 0;
// A ready worker occupies one place in FIFO order, regardless of its backlog.
const readyWorkers = new Set();
let lastPublishAt = 0;
let publishTimer;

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
    role: worker.role,
    status: worker.status,
    model: worker.model || worker.observedModel || undefined,
    thinking: worker.thinking || undefined,
    task: worker.pending ? worker.task : worker.queue[0]?.text ?? worker.task,
    output: bounded(worker.output, MAX_SNAPSHOT_OUTPUT_CHARS),
    outputTruncated: worker.output.length > MAX_SNAPSHOT_OUTPUT_CHARS,
    progressText: worker.status === 'working' ? bounded(worker.progressText, MAX_PROGRESS_TEXT_CHARS) : '',
    activity: worker.status === 'working' ? worker.activity : undefined,
    toolName: worker.status === 'working' ? [...worker.activeTools.values()].join(', ') : undefined,
    startedAt: worker.startedAt,
    finishedAt: worker.finishedAt,
    recycled: worker.recycled === true || undefined,
    queued: worker.queue.length || undefined,
    turns: worker.usage.turns,
    tokens: worker.usage.input + worker.usage.output + worker.usage.cacheRead + worker.usage.cacheWrite,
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
  if (!ctx) return;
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
  lastPublishAt = at;
  try {
    ctx.ui.setStatus(STATUS_KEY, JSON.stringify(snapshots()));
  } catch {
    // A closed lead session only costs the live panel view.
  }
}

function dispatchReadyWorkers() {
  while (activeTurns < MAX_ACTIVE_TURNS && readyWorkers.size) {
    const worker = readyWorkers.values().next().value;
    readyWorkers.delete(worker);
    activeTurns++;
    sendTurn(worker, worker.queue.shift());
  }
}

function scheduleWorker(worker) {
  if (worker.pending || !worker.queue.length) return;
  if (!worker.child) {
    // The ready signal will resume dispatch. Other submissions use the same
    // queue even while the replacement Pi process is booting.
    ensureWorker(worker, worker.ctx);
  } else if (worker.permissionReady) {
    readyWorkers.add(worker);
    dispatchReadyWorkers();
  }
}

function piInvocation(args) {
  const currentScript = process.argv[1];
  if (currentScript && existsSync(currentScript)) return { command: process.execPath, args: [currentScript, ...args] };
  return { command: FALLBACK_INVOCATION.command, args: [...FALLBACK_INVOCATION.prefixArgs, ...args] };
}

// Two tool calls can name the same cold worker at once; a second spawn while
// one is starting would orphan the first child, and both stdout streams would
// feed one worker state. Share the in-flight spawn instead.
function ensureWorker(worker, ctx) {
  if (worker.spawnPromise) return worker.spawnPromise;
  if (worker.child) return Promise.resolve(true);
  const spawned = spawnWorker(worker, ctx).finally(() => {
    if (worker.spawnPromise === spawned) worker.spawnPromise = undefined;
  });
  worker.spawnPromise = spawned;
  return spawned;
}

function killProcessTree(child, sync = false) {
  if (!child) return;
  try {
    if (process.platform === 'win32') {
      if (child.pid) {
        if (sync) {
          if (typeof execFileSync === 'function') {
            try {
              execFileSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000, stdio: 'ignore' });
              return;
            } catch {}
          }
          try { child.kill('SIGKILL'); } catch {}
          return;
        }
        if (typeof execFile === 'function') {
          execFile('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }, error => {
            if (error && child.exitCode === null && child.signalCode === null) {
              try { child.kill('SIGKILL'); } catch {}
            }
          });
          return;
        }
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
  readyWorkers.delete(worker);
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

function scheduleIdleRecycle(worker) {
  clearIdleTimer(worker);
  worker.idleTimer = setTimeout(() => {
    worker.idleTimer = undefined;
    if (worker.pending || worker.queue.length || !worker.child) return;
    // The record and its last output stay; only the context is released, so the
    // next task starts a fresh process with the same role and model.
    const child = detachWorkerProcess(worker);
    worker.recycled = true;
    killProcessTree(child);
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
  return { status: worker.status, text: workerText(worker) };
}

function resolveTurn(turn, result) {
  if (turn.timer) clearTimeout(turn.timer);
  turn.removeAbortListener?.();
  activeTurns--;
  // A bulk stop detaches every worker before the next slot is assigned.
  if (readyWorkers.size) queueMicrotask(dispatchReadyWorkers);
  turn.resolve(result);
}

function finishTurn(worker, ok, error) {
  const turn = worker.pending;
  if (!turn) return;
  worker.pending = null;
  worker.status = ok ? 'idle' : 'failed';
  worker.finishedAt = Date.now();
  worker.activity = '';
  worker.activeTools.clear();
  worker.errorMessage = ok ? '' : (error || 'The worker failed.');
  if (ok) worker.progressText = '';
  if (worker.child && !worker.queue.length) scheduleIdleRecycle(worker);
  publishStatus(true);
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

function spawnWorker(worker, ctx) {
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
  if (APPROVAL_EXTENSION_PATH) args.push('--extension', APPROVAL_EXTENSION_PATH);
  if (worker.model) args.push('--model', worker.model);
  if (worker.thinking) args.push('--thinking', worker.thinking);
  if (worker.tools.length > 0) args.push('--tools', worker.tools.join(','));
  let systemPrompt = WORKER_SYSTEM_PROMPT + '\\n\\nYour worker name is "' + worker.name + '".';
  if (worker.role) systemPrompt += '\\n\\nRole:\\n' + worker.role;
  args.push('--append-system-prompt', systemPrompt);

  const invocation = piInvocation(args);
  const stderrDecoder = new StringDecoder('utf8');

  let child;
  try {
    const childEnv = process.platform !== 'win32' && typeof process.pid === 'number' && process.pid > 1
      ? { ...(process.env || {}), PI_DESKTOP_WATCH_PARENT_PID: String(process.pid) }
      : undefined;
    child = spawn(invocation.command, invocation.args, {
      cwd: ctx.cwd,
      ...(childEnv ? { env: childEnv } : {}),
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

// Submission is synchronous. The promise follows this exact turn from
// acceptance through startup, capacity waits, execution and settlement.
function startTurn(worker, ctx, text, kind, onUpdate, signal) {
  if (!ctx) return { ok: false, error: 'The lead session is not available.' };
  if (signal?.aborted) return { ok: false, error: 'The task was cancelled before it started.' };
  if (worker.queue.length >= MAX_QUEUE_PER_WORKER) {
    return { ok: false, error: 'Worker "' + worker.name + '" has too many queued tasks.' };
  }
  // Register a first assignment only after validation and before starting Pi.
  // Concurrent calls to this name join its queue during the permission handshake.
  if (!workers.has(worker.name)) workers.set(worker.name, worker);
  clearIdleTimer(worker);
  worker.ctx = ctx;
  worker.cancelledReport = undefined;
  const turn = { text, kind, onUpdate };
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
      if (!worker.queue.length) {
        readyWorkers.delete(worker);
        if (!worker.pending && worker.permissionReady) scheduleIdleRecycle(worker);
      }
      const text = '[' + worker.name + '] The task was cancelled before it started.';
      if (!worker.pending && !worker.queue.length) worker.cancelledReport = text;
      turn.resolve({ status: 'stopped', text });
      publishStatus(true);
    };
    signal.addEventListener('abort', abort, { once: true });
    turn.removeAbortListener = () => signal.removeEventListener('abort', abort);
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
  const { text, kind, onUpdate } = turn;
  turn.onUpdate = undefined;
  turn.id = 'swarm-' + worker.name + '-' + (++turnSequence);
  turn.startedAt = Date.now();
  worker.pending = turn;
  worker.status = 'working';
  worker.startedAt = turn.startedAt;
  worker.task = text;
  worker.progressText = '';
  worker.activity = 'Starting';
  worker.finishedAt = undefined;
  worker.output = '';
  worker.errorMessage = '';
  worker.turnFailed = false;
  publishStatus(true);
  const prefix = kind === 'message' ? 'Message from the lead: ' : 'Task: ';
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
  if (onUpdate) {
    try {
      onUpdate({
        content: [{ type: 'text', text: 'Worker "' + worker.name + '" started.' }],
        details: { workers: snapshots() }
      });
    } catch {
      // Progress reporting must never detach a live worker.
    }
  }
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
        if (PERMISSION_TITLE && event.title === PERMISSION_TITLE) {
          let approval;
          try { approval = JSON.parse(event.message || ''); } catch {}
          if (!approval || typeof approval !== 'object' || Array.isArray(approval)) {
            respond({ type: 'extension_ui_response', id: event.id, confirmed: false });
            return;
          }
          approval.cwd = ctx.cwd;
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
    if (update.type === 'text_delta' && typeof update.delta === 'string') {
      worker.progressText = (worker.progressText + update.delta).slice(-MAX_PROGRESS_TEXT_CHARS);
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
    } else if (message.stopReason === 'error') {
      worker.turnFailed = true;
      worker.errorMessage = worker.errorMessage || 'The worker stopped with an error.';
    }
    publishStatus(false);
    return;
  }
  if (event.type === 'agent_settled') finishTurn(worker, !worker.turnFailed, worker.errorMessage);
}

function outputOf(worker) {
  if (worker.status === 'failed') {
    const detail = worker.errorMessage || worker.stderr.trim();
    return detail ? 'Worker ' + worker.name + ' failed: ' + detail : 'Worker ' + worker.name + ' failed.';
  }
  return worker.output || '(no output)';
}

function workerText(worker) {
  return '[' + worker.name + '] ' + worker.status + '\\n\\n' + outputOf(worker);
}

function requestedSettings(worker, input) {
  return {
    role: typeof input.role === 'string' && input.role.trim() ? input.role.trim().slice(0, 8000) : worker.role,
    model: validModel(input.model) || worker.model,
    thinking: validThinking(input.thinking) || worker.thinking,
    tools: Array.isArray(input.tools) ? normalizeTools(input.tools) : worker.tools
  };
}

function teamFull() {
  return { content: [{ type: 'text', text: 'The swarm already has ' + workers.size + ' workers, the maximum. Disband one before adding another.' }], details: { workers: snapshots() }, isError: true };
}

export default function (pi) {
  const workerSettings = {
    role: Type.Optional(Type.String({ description: 'What this worker owns: its responsibilities, constraints and definition of done.' })),
    model: Type.Optional(Type.String({ description: 'Model override for this worker, for example provider/model.' })),
    thinking: Type.Optional(Type.String({ description: 'Thinking level override for this worker.' })),
    tools: Type.Optional(Type.Array(Type.String(), { description: 'Tool allowlist for this worker. Omit to inherit the lead tools.' })),
    timeoutMs: Type.Optional(Type.Number({ description: 'Per-turn wall-clock timeout in milliseconds (1000-86400000, default 1800000).' }))
  };
  pi.registerTool({
    name: 'swarm_spawn',
    label: 'Spawn swarm worker',
    description: 'Create or update a named worker that stays alive across tasks. A worker keeps its context between turns, so a later follow-up can build on what it already did. Changing the role, model, thinking level or tools of a live worker restarts it, and the restarted worker starts with an empty context. Up to 8 workers may exist; at most 4 turns run at once.',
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
      const name = cleanName(input.name);
      if (!name) {
        return { content: [{ type: 'text', text: 'Worker names are short lowercase slugs: letters, digits and dashes only.' }], details: { workers: snapshots() }, isError: true };
      }
      let worker = workers.get(name);
      if (!worker && workers.size >= MAX_WORKERS) {
        return teamFull();
      }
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
      const readyText = 'Worker "' + name + '" is ready' + (worker.role ? ' — ' + worker.role.slice(0, 160) : '') + '. Keep its name for follow-up tasks.';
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

  pi.registerTool({
    name: 'swarm_task',
    label: 'Assign swarm task',
    description: 'Give a named worker one self-contained task. Supply create to start a new worker and assign its first task in one call. By default the call waits for the turn to finish and returns the worker report; wait=false dispatches it in the background for swarm_collect.',
    promptSnippet: 'Assign a task to a named worker',
    promptGuidelines: [
      'Group independent swarm_task calls in one response. Set create with a role for each new worker. Omit create on follow-ups. Wait for reports directly, or use wait=false to overlap your own work and collect once.',
      'Write each assignment as a complete briefing: goal, exact paths or data, constraints and definition of done. A worker keeps its past context but you must still name everything this turn needs.'
    ],
    defaultActive: true,
    parameters: Type.Object({
      name: Type.String({ description: 'A short lowercase worker name.' }),
      create: Type.Optional(Type.Object(workerSettings, { description: 'Start this worker if absent. Matching settings reuse its context. Change settings explicitly with swarm_spawn.' })),
      task: Type.String({ description: 'Complete briefing for this turn: goal, exact paths or data, constraints and definition of done.' }),
      wait: Type.Optional(Type.Boolean({ description: 'Wait for the turn to finish (default true). Set false for background dispatch.' }))
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    async execute(_id, input, signal, onUpdate, ctx) {
      const name = cleanName(input.name);
      if (!name || typeof input.task !== 'string' || !input.task.trim()) {
        return { content: [{ type: 'text', text: 'Provide a valid worker name and task text.' }], details: { workers: snapshots() }, isError: true };
      }
      let worker = workers.get(name);
      if (input.create && typeof input.create === 'object' && !Array.isArray(input.create)) {
        if (!worker && workers.size >= MAX_WORKERS) return teamFull();
        const current = worker ?? emptyWorker(name);
        const requested = requestedSettings(current, input.create);
        const timeout = input.create.timeoutMs === undefined ? current.timeoutMs : normalizeTimeout(input.create.timeoutMs);
        if (worker && (!sameSpawnConfig(worker, requested) || worker.timeoutMs !== timeout)) {
          return { content: [{ type: 'text', text: 'Worker "' + name + '" already has different settings. Use swarm_spawn to reconfigure it.' }], details: { workers: snapshots() }, isError: true };
        }
        if (!worker) worker = Object.assign(current, requested, { timeoutMs: timeout });
      }
      if (!worker) {
        return { content: [{ type: 'text', text: 'No worker named "' + name + '". Supply create or use swarm_spawn first. Running workers: ' + ([...workers.keys()].join(', ') || 'none') }], details: { workers: snapshots() }, isError: true };
      }
      const started = startTurn(worker, ctx, input.task.trim(), 'task', input.wait === false ? undefined : onUpdate, signal);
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
      if (!signal) {
        const reports = await collectAll;
        return { content: [{ type: 'text', text: reports.join('\\n\\n---\\n\\n') }], details: { workers: snapshots() } };
      }
      let onAbort;
      const cancelled = new Promise(resolve => {
        onAbort = () => resolve(null);
        signal.addEventListener('abort', onAbort, { once: true });
      });
      try {
        const reports = await Promise.race([collectAll, cancelled]);
        if (reports === null) {
          return { content: [{ type: 'text', text: 'Swarm collection was cancelled.' }], details: { workers: snapshots() }, isError: true };
        }
        return { content: [{ type: 'text', text: reports.join('\\n\\n---\\n\\n') }], details: { workers: snapshots() } };
      } finally {
        if (onAbort) signal.removeEventListener('abort', onAbort);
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
      const started = startTurn(worker, ctx, input.message.trim(), 'message', input.wait === false ? undefined : onUpdate, signal);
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
    description: 'List every worker with its status, last task and token usage.',
    promptSnippet: 'Inspect the worker team',
    defaultActive: true,
    parameters: Type.Object({}),
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async execute() {
      const list = snapshots();
      if (list.length === 0) {
        return { content: [{ type: 'text', text: 'The swarm has no workers yet. Create one with swarm_spawn.' }], details: { workers: [] } };
      }
      const lines = list.map(worker => '- ' + worker.name + ' · ' + worker.status
        + (worker.queued ? ' · queued: ' + worker.queued : '')
        + (worker.task ? ' · ' + worker.task.replace(/\\s+/g, ' ').slice(0, 80) : '')
        + (worker.tokens ? ' · ' + worker.tokens + ' tokens' : ''));
      return { content: [{ type: 'text', text: 'Workers (' + list.length + '):\\n' + lines.join('\\n') }], details: { workers: list } };
    }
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
        workers.delete(name);
        publishStatus(true, ctx);
        return { content: [{ type: 'text', text: 'Worker "' + name + '" was disbanded.' }], details: { workers: snapshots() } };
      }
      const names = [...workers.keys()];
      for (const worker of workers.values()) stopWorker(worker, 'stopped', false);
      workers.clear();
      publishStatus(true, ctx);
      return { content: [{ type: 'text', text: names.length ? 'Disbanded ' + names.length + ' worker(s): ' + names.join(', ') : 'The swarm had no workers.' }], details: { workers: [] } };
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
    for (const worker of workers.values()) killProcessTree(worker.child, true);
  };
  process.on('exit', stopOnExit);
  pi.on('session_shutdown', () => {
    process.removeListener('exit', stopOnExit);
    if (publishTimer) clearTimeout(publishTimer);
    // The roster describes worker processes that die with this one, so it is
    // retracted explicitly: a client that kept the last snapshot would show
    // workers as running with a duration that only grows.
    const ctx = currentContext();
    for (const worker of workers.values()) stopWorker(worker, 'stopped', false);
    workers.clear();
    publishStatus(true, ctx);
  });
}
`
}
