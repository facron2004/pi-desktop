import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { windowsRootDirectory } from '../windows-system'
import { TOOL_TYPES } from './tool-types'

/**
 * Builds the Pi extension that adds the `computer` tool.
 *
 * The tool runs in the Pi process, not in Electron. It drives the desktop
 * through one persistent Windows interop helper that answers newline-delimited
 * JSON requests on stdin. On the first launch the C# interop class is compiled
 * once with .NET Framework's `csc.exe` into a content-addressed standalone
 * `win-desktop-<hash>.exe` (~190 ms startup vs ~1.9–7.5 s for PowerShell +
 * `Add-Type`); while no cached binary exists yet (or if compilation is
 * unavailable) it falls back seamlessly to the PowerShell `Add-Type` helper.
 *
 * Coordinates are pixels of the latest screenshot: the helper owns the
 * virtual-screen origin and the scale, and the model must not copy window
 * bounds into a click.
 */
/**
 * The helper source, exported for the performance instrument, which runs it
 * the old way — one process per call — to measure what the warm helper
 * removes on the same machine.
 */
export function computerUseHelperScript(): string {
  return HELPER_SCRIPT
}

/** Where Electron stores the cached precompiled Computer Use helper binary. */
export function computerUseCacheDir(userData: string): string {
  return path.join(userData, 'computer-use')
}

function defaultComputerUseCacheDir(): string {
  const fromEnv = process.env.PI_DESKTOP_COMPUTER_CACHE_DIR?.trim()
  return fromEnv ? path.resolve(fromEnv) : path.join(os.tmpdir(), 'pi-desktop-computer-use')
}

const CSC_RELATIVE_PATHS = [
  path.join('Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
  path.join('Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe')
]

export function findCscCompiler(environment: NodeJS.ProcessEnv = process.env): string | undefined {
  if (process.platform !== 'win32') return undefined
  for (const relative of CSC_RELATIVE_PATHS) {
    const root = windowsRootDirectory(environment, relative)
    if (root) return path.join(root, relative)
  }
  return undefined
}

const precompileInFlight = new Map<string, Promise<string | null>>()

/**
 * Compile the standalone `win-desktop-<hash>.exe` helper into `cacheDir` once.
 * Returns the cached executable path if present or compiled, or `null` when
 * running off Windows or when `csc.exe` cannot compile it.
 */
export async function precompileComputerUseHelper(cacheDir?: string): Promise<string | null> {
  if (process.platform !== 'win32') return null
  const dir = cacheDir ? path.resolve(cacheDir) : defaultComputerUseCacheDir()
  const exePath = path.join(dir, COMPUTER_HELPER_EXE_NAME)
  if (existsSync(exePath)) return exePath

  const existing = precompileInFlight.get(exePath)
  if (existing) return existing

  const task = new Promise<string | null>((resolve) => {
    const csc = findCscCompiler()
    if (!csc) {
      resolve(null)
      return
    }
    const stamp = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    const csFile = path.join(dir, `win-desktop-${stamp}.cs`)
    const tmpExe = path.join(dir, `win-desktop-${stamp}.tmp.exe`)
    try {
      mkdirSync(dir, { recursive: true })
      writeFileSync(csFile, STANDALONE_CSHARP, 'utf8')
    } catch {
      resolve(null)
      return
    }
    execFile(
      csc,
      [
        '/nologo',
        '/target:exe',
        '/optimize+',
        '/platform:anycpu',
        '/r:System.Drawing.dll',
        '/r:System.Web.dll',
        '/r:System.Web.Extensions.dll',
        '/r:System.Windows.Forms.dll',
        `/out:${tmpExe}`,
        csFile
      ],
      { windowsHide: true, timeout: 30_000 },
      (error) => {
        try { unlinkSync(csFile) } catch { /* best-effort cleanup */ }
        if (error) {
          try { unlinkSync(tmpExe) } catch { /* best-effort cleanup */ }
          resolve(null)
          return
        }
        try {
          if (!existsSync(exePath)) renameSync(tmpExe, exePath)
          else unlinkSync(tmpExe)
          resolve(existsSync(exePath) ? exePath : null)
        } catch {
          try { unlinkSync(tmpExe) } catch { /* best-effort cleanup */ }
          resolve(existsSync(exePath) ? exePath : null)
        }
      }
    )
  }).finally(() => {
    precompileInFlight.delete(exePath)
  })

  precompileInFlight.set(exePath, task)
  return task
}

export function computerUseExtension(): string {
  return `import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
${TOOL_TYPES}

const SCRIPT = ${JSON.stringify(HELPER_SCRIPT)};
const STANDALONE_SOURCE = ${JSON.stringify(STANDALONE_CSHARP)};
const HELPER_EXE_NAME = ${JSON.stringify(COMPUTER_HELPER_EXE_NAME)};
const START_TIMEOUT_MS = 30000;
const REQUEST_TIMEOUT_MS = 20000;
const MAX_LINE_CHARS = 24 * 1024 * 1024;
// A helper nobody has asked anything for five minutes is stopped; the next
// agent start warms a new one while the model is still thinking. Without this
// a conversation that used the desktop once would hold a helper process
// for as long as it stays open.
const IDLE_TIMEOUT_MS = 5 * 60 * 1000;

let frame;
let session;
let tail = Promise.resolve();
let requestSeq = 0;
let generation = 0;
let idleTimer;
let exeBroken = false;
let compileChild = null;

function cachedExePath() {
  if (process.platform !== 'win32') return null;
  const envDir = process.env.PI_DESKTOP_COMPUTER_CACHE_DIR;
  const cacheDir = envDir && envDir.trim() ? resolve(envDir.trim()) : join(tmpdir(), 'pi-desktop-computer-use');
  return join(cacheDir, HELPER_EXE_NAME);
}

function findCscPath() {
  const roots = [process.env.SystemRoot, process.env.SYSTEMROOT, process.env.windir, process.env.WINDIR, 'C:\\\\Windows'];
  const relatives = [
    join('Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    join('Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe')
  ];
  for (const root of roots) {
    const value = (root || '').trim();
    if (!value || value.includes('%')) continue;
    for (const relative of relatives) {
      const candidate = join(value, relative);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function warmCompiledExe() {
  if (compileChild || exeBroken || process.platform !== 'win32') return;
  const exePath = cachedExePath();
  if (!exePath || existsSync(exePath)) return;
  const csc = findCscPath();
  if (!csc) return;
  const cacheDir = dirname(exePath);
  const stamp = process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
  const csFile = join(cacheDir, 'win-desktop-' + stamp + '.cs');
  const tmpExe = join(cacheDir, 'win-desktop-' + stamp + '.tmp.exe');
  try {
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(csFile, STANDALONE_SOURCE, 'utf8');
  } catch {
    return;
  }
  const child = execFile(
    csc,
    [
      '/nologo',
      '/target:exe',
      '/optimize+',
      '/platform:anycpu',
      '/r:System.Drawing.dll',
      '/r:System.Web.dll',
      '/r:System.Web.Extensions.dll',
      '/r:System.Windows.Forms.dll',
      '/out:' + tmpExe,
      csFile
    ],
    { windowsHide: true, timeout: 30000 },
    (error) => {
      if (compileChild === child) compileChild = null;
      try { unlinkSync(csFile); } catch {}
      if (error) {
        try { unlinkSync(tmpExe); } catch {}
        return;
      }
      try {
        if (!existsSync(exePath)) renameSync(tmpExe, exePath);
        else unlinkSync(tmpExe);
      } catch {
        try { unlinkSync(tmpExe); } catch {}
      }
    }
  );
  compileChild = child;
}

function abortError() {
  return new Error('Computer Use was aborted');
}

function retireSession(current, error) {
  if (session === current) {
    session = undefined;
    clearTimeout(idleTimer);
    idleTimer = undefined;
  }
  current.failReady(error);
  for (const entry of current.pending.values()) {
    clearTimeout(entry.timer);
    entry.reject(error);
  }
  current.pending.clear();
}

function stopSession(current, error = new Error('Computer Use helper stopped')) {
  current.stopped = true;
  if (session !== current) return;
  retireSession(current, error);
  try { current.child.kill(); } catch {}
}

function armIdle() {
  if (idleTimer) clearTimeout(idleTimer);
  const target = session;
  idleTimer = setTimeout(() => {
    idleTimer = undefined;
    if (session === target) shutdown();
  }, IDLE_TIMEOUT_MS);
  if (idleTimer.unref) idleTimer.unref();
}

function finishLine(current, line) {
  if (session !== current) return;
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message && message.ready === true) {
    if (message.ok === false) {
      const error = new Error(message.error || 'Computer Use helper failed to start');
      stopSession(current, error);
      return;
    }
    current.readySeen = true;
    current.readyNow();
    armIdle();
    return;
  }
  if (!message || typeof message.id !== 'number') return;
  const entry = current.pending.get(message.id);
  if (!entry) return;
  current.pending.delete(message.id);
  clearTimeout(entry.timer);
  entry.resolve(message);
  armIdle();
}

function onOutput(current, chunk) {
  current.buffer += chunk;
  if (current.buffer.length > MAX_LINE_CHARS) {
    stopSession(current, new Error('Computer Use helper produced an oversized reply'));
    return;
  }
  let index;
  while ((index = current.buffer.indexOf('\\n')) >= 0) {
    const line = current.buffer.slice(0, index).trim();
    current.buffer = current.buffer.slice(index + 1);
    if (line) finishLine(current, line);
  }
}

function launchSession(exePath) {
  let dir = null;
  let child;
  try {
    if (exePath) {
      child = spawn(exePath, [], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: process.env
      });
    } else {
      dir = mkdtempSync(join(tmpdir(), 'pi-computer-'));
      const file = join(dir, 'computer.ps1');
      writeFileSync(file, SCRIPT, 'utf8');
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', file], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: process.env
      });
    }
  } catch (error) {
    if (dir) {
      try { rmSync(dir, { recursive: true, force: true }); } catch {}
    }
    if (exePath) {
      exeBroken = true;
      try { unlinkSync(exePath); } catch {}
      return launchSession(null);
    }
    throw error;
  }
  const current = {
    child,
    dir,
    exePath,
    readySeen: false,
    stopped: false,
    handedOff: false,
    buffer: '',
    stderr: '',
    pending: new Map(),
    ready: undefined,
    readyNow: () => {},
    failReady: () => {}
  };
  session = current;
  current.ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      stopSession(current, new Error('Computer Use helper did not start'));
    }, START_TIMEOUT_MS);
    current.readyNow = () => {
      clearTimeout(timer);
      resolve();
    };
    current.failReady = (error) => {
      clearTimeout(timer);
      reject(error);
    };
  });
  // A prewarm nobody awaits yet must not surface as an unhandled rejection:
  // every caller gets the same promise, and the tool reports the failure.
  current.ready.catch(() => {});
  const onExit = () => stopSession(current);
  process.once('exit', onExit);
  const handleFailure = (error) => {
    if (session === current && current.exePath && !current.readySeen && !current.stopped) {
      // Cached binary failed before coming ready (e.g. corrupt or blocked):
      // transparently fall back to PowerShell so this call still succeeds.
      exeBroken = true;
      const brokenExe = current.exePath;
      current.exePath = null;
      current.stopped = true;
      current.handedOff = true;
      session = undefined;
      try { current.child.kill(); } catch {}
      try { unlinkSync(brokenExe); } catch {}
      try {
        const fallback = launchSession(null);
        fallback.ready.then(current.readyNow, current.failReady);
      } catch (fallbackError) {
        current.failReady(fallbackError);
      }
      return;
    }
    stopSession(current, error);
  };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => onOutput(current, chunk));
  child.stderr.on('data', (chunk) => {
    current.stderr = (current.stderr + chunk).slice(-16000);
  });
  child.stdin.on('error', (error) => handleFailure(error));
  child.on('error', (error) => handleFailure(error));
  child.once('close', () => {
    process.removeListener('exit', onExit);
    const detail = current.stderr.trim();
    if (session === current && current.exePath && !current.readySeen && !current.stopped) {
      handleFailure(new Error(detail || 'Computer Use helper stopped'));
    } else if (!current.handedOff) {
      retireSession(current, new Error(detail || 'Computer Use helper stopped'));
    }
    if (current.dir) {
      try { rmSync(current.dir, { recursive: true, force: true }); } catch {}
    }
  });
  return current;
}

async function startHelper() {
  if (session) return session.ready;
  const exePath = cachedExePath();
  const useExe = !exeBroken && Boolean(exePath) && existsSync(exePath);
  if (!useExe) warmCompiledExe();
  return launchSession(useExe ? exePath : null).ready;
}

function shutdown() {
  generation += 1;
  if (compileChild) {
    try { compileChild.kill(); } catch {}
    compileChild = null;
  }
  if (session) stopSession(session);
}

function exchange(request) {
  const current = session;
  if (!current) return Promise.reject(new Error('Computer Use helper is not running'));
  const id = ++requestSeq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      stopSession(current, new Error('Computer Use timed out'));
    }, REQUEST_TIMEOUT_MS);
    current.pending.set(id, { resolve, reject, timer });
    try {
      // A numeric JSON line is the window-list request. The helper can parse
      // its id without deserializing a general command.
      const line = request.action === 'list_windows' ? String(id) : JSON.stringify({ id, ...request });
      current.child.stdin.write(line + '\\n');
    } catch (error) {
      stopSession(current, error);
    }
  });
}

function desktop(request, signal) {
  if (process.platform !== 'win32') return Promise.reject(new Error('Computer Use currently supports Windows only'));
  const queuedGeneration = generation;
  const wire = tail.then(async () => {
    if (signal?.aborted || queuedGeneration !== generation) throw abortError();
    await (session?.ready ?? startHelper());
    if (signal?.aborted || queuedGeneration !== generation) throw abortError();
    return exchange(request);
  });
  // The queue follows the wire, not the caller: an aborted call still lets
  // the helper finish (and its reply be discarded by id) before the next
  // request is written, so actions can never execute out of order.
  tail = wire.catch(() => {});
  if (!signal) return wire;
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      reject(abortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    wire.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
    if (signal.aborted) onAbort();
  });
}

function prewarm() {
  if (session) return;
  startHelper().catch(() => {});
}

/** The helper is this tool's engine, so it lives exactly while the tool is active. */
function syncActiveTools(pi) {
  if (process.platform !== 'win32') return;
  let active = false;
  try {
    active = typeof pi.getActiveTools === 'function' && pi.getActiveTools().indexOf('computer') >= 0;
  } catch {
    active = false;
  }
  if (active) prewarm();
  else shutdown();
}

function fail(action, message) {
  return { content: [{ type: 'text', text: message }], details: { action }, isError: true };
}

function toScreen(x, y) {
  if (!frame) throw new Error('Call screenshot before using coordinates');
  if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
    throw new Error('x and y must be pixels in the latest screenshot');
  }
  const ix = Math.round(x);
  const iy = Math.round(y);
  if (ix < 0 || iy < 0 || ix >= frame.width || iy >= frame.height) {
    throw new Error('Coordinates are outside the latest screenshot (' + frame.width + 'x' + frame.height + ')');
  }
  return {
    x: Math.round(frame.originX + ix / frame.scale),
    y: Math.round(frame.originY + iy / frame.scale)
  };
}

export default function (pi) {
  pi.on('session_start', () => syncActiveTools(pi));
  pi.on('agent_start', () => syncActiveTools(pi));
  pi.on('before_agent_start', () => syncActiveTools(pi));
  pi.on('session_shutdown', () => {
    frame = undefined;
    shutdown();
  });

  pi.registerTool({
    name: 'computer',
    label: 'Computer',
    description: 'Observe and operate the Windows desktop. screenshot returns an image; x and y for later actions are pixels in that image, origin top-left, and are invalid until a screenshot exists. list_windows names visible windows but its bounds are not click coordinates. click takes x, y, optional button left|right|middle and clicks 1-3. move takes x, y. type pastes text. key takes a combo such as enter, ctrl+l or alt+tab. scroll takes x, y, direction up|down|left|right and optional amount. Screenshot again after an action before deciding the next one. Main agent only.',
    defaultActive: false,
    annotations: { destructiveHint: true, readOnlyHint: false, openWorldHint: true },
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal('screenshot'),
        Type.Literal('list_windows'),
        Type.Literal('click'),
        Type.Literal('move'),
        Type.Literal('type'),
        Type.Literal('key'),
        Type.Literal('scroll')
      ]),
      x: Type.Optional(Type.Number()),
      y: Type.Optional(Type.Number()),
      button: Type.Optional(Type.Union([Type.Literal('left'), Type.Literal('right'), Type.Literal('middle')])),
      clicks: Type.Optional(Type.Integer({ minimum: 1, maximum: 3 })),
      text: Type.Optional(Type.String()),
      key: Type.Optional(Type.String()),
      direction: Type.Optional(Type.Union([
        Type.Literal('up'),
        Type.Literal('down'),
        Type.Literal('left'),
        Type.Literal('right')
      ])),
      amount: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 }))
    }),
    async execute(_id, params, signal) {
      const action = params.action;
      try {
        const request = { action };
        if (action === 'click' || action === 'move' || action === 'scroll') {
          const point = toScreen(params.x, params.y);
          request.x = point.x;
          request.y = point.y;
        }
        if (action === 'click') {
          request.button = params.button || 'left';
          request.clicks = params.clicks || 1;
        }
        if (action === 'type') {
          if (typeof params.text !== 'string' || !params.text) throw new Error('type requires text');
          if (params.text.length > 8000) throw new Error('text is too long');
          request.text = params.text;
        }
        if (action === 'key') {
          if (typeof params.key !== 'string' || !params.key.trim()) throw new Error('key requires a combo such as enter or ctrl+l');
          request.key = params.key.trim();
        }
        if (action === 'scroll') {
          request.direction = params.direction || 'down';
          request.amount = params.amount || 3;
        }
        const payload = await desktop(request, signal);
        if (!payload || payload.ok === false) return fail(action, (payload && payload.error) || 'Computer Use failed');
        if (action === 'screenshot') {
          frame = {
            width: payload.width,
            height: payload.height,
            scale: payload.scale > 0 ? payload.scale : 1,
            originX: payload.originX,
            originY: payload.originY
          };
          const mimeType = typeof payload.mimeType === 'string' ? payload.mimeType : 'image/jpeg';
          const text = 'Screenshot ' + payload.width + 'x' + payload.height + '. Coordinates are pixels in this image, origin top-left.';
          return {
            content: [
              { type: 'text', text },
              { type: 'image', data: payload.image, mimeType }
            ],
            details: {
              action,
              width: payload.width,
              height: payload.height,
              scale: frame.scale,
              originX: frame.originX,
              originY: frame.originY,
              image: { data: payload.image, mimeType }
            }
          };
        }
        if (action === 'list_windows') {
          const windows = Array.isArray(payload.windows) ? payload.windows : payload.windows ? [payload.windows] : [];
          const lines = windows.map((window) => window.title + ' (' + window.width + 'x' + window.height + ' at ' + window.x + ',' + window.y + ')');
          return {
            content: [{ type: 'text', text: lines.length ? lines.join('\\n') : 'No visible windows' }],
            details: { action, windows }
          };
        }
        return {
          content: [{ type: 'text', text: payload.summary || action }],
          details: { action, x: request.x, y: request.y }
        };
      } catch (error) {
        const message = error && error.message ? error.message : String(error);
        return fail(action, message);
      }
    }
  });
}
`
}

/**
 * The Windows interop C# class shared by the precompiled `win-desktop.exe`
 * helper and the PowerShell `Add-Type` fallback.
 *
 * A screenshot is captured straight into a 32-bit DIB under the screen DC with
 * one `StretchBlt` (COLORONCOLOR), then encoded to JPEG from those pixels.
 * Quality 95 preserves text legibility while keeping the image small.
 */
const HELPER_CSHARP = `using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
public class WinDesktop {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll", ExactSpelling=true)] public static extern int GetWindowTextW(IntPtr hWnd, IntPtr lpString, int nMaxCount);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll")] public static extern IntPtr GetDC(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);
  [DllImport("gdi32.dll")] public static extern IntPtr CreateCompatibleDC(IntPtr hdc);
  [DllImport("gdi32.dll")] public static extern IntPtr CreateDIBSection(IntPtr hdc, ref BITMAPINFO bmi, uint usage, out IntPtr bits, IntPtr section, uint offset);
  [DllImport("gdi32.dll")] public static extern IntPtr SelectObject(IntPtr hdc, IntPtr obj);
  [DllImport("gdi32.dll")] public static extern bool DeleteObject(IntPtr obj);
  [DllImport("gdi32.dll")] public static extern bool DeleteDC(IntPtr hdc);
  [DllImport("gdi32.dll")] public static extern bool StretchBlt(IntPtr dest, int x, int y, int w, int h, IntPtr src, int sx, int sy, int sw, int sh, uint rop);
  [DllImport("gdi32.dll")] public static extern int SetStretchBltMode(IntPtr hdc, int mode);
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct BITMAPINFOHEADER {
    public uint biSize; public int biWidth; public int biHeight; public ushort biPlanes; public ushort biBitCount;
    public uint biCompression; public uint biSizeImage; public int biXPelsPerMeter; public int biYPelsPerMeter; public uint biClrUsed; public uint biClrImportant;
  }
  [StructLayout(LayoutKind.Sequential)] public struct BITMAPINFO { public BITMAPINFOHEADER bmiHeader; public uint bmiColors; }
  public class WinWindow {
    public long handle; public uint pid; public string title;
    public int x; public int y; public int width; public int height;
  }
  static IntPtr memDc, dib, oldDib, dibBits;
  static int dibWidth, dibHeight;
  public static void EnableDpi() {
    try { SetProcessDpiAwarenessContext(new IntPtr(-4)); }
    catch { try { SetProcessDPIAware(); } catch { } }
  }
  public static int[] Virtual() {
    return new int[] { GetSystemMetrics(76), GetSystemMetrics(77), GetSystemMetrics(78), GetSystemMetrics(79) };
  }
  public static List<WinWindow> List() {
    var rows = new List<WinWindow>();
    var caption = new char[512];
    var pin = GCHandle.Alloc(caption, GCHandleType.Pinned);
    IntPtr buffer = pin.AddrOfPinnedObject();
    EnumProc callback = (h, l) => {
      if (!IsWindowVisible(h)) return true;
      int length = GetWindowTextW(h, buffer, caption.Length);
      if (length == 0) return true;
      var title = new string(caption, 0, length);
      if (string.IsNullOrWhiteSpace(title)) return true;
      RECT r;
      if (!GetWindowRect(h, out r)) return true;
      int w = r.Right - r.Left;
      int hgt = r.Bottom - r.Top;
      if (w < 40 || hgt < 40) return true;
      uint pid;
      GetWindowThreadProcessId(h, out pid);
      if (title.Length > 200) title = title.Substring(0, 200);
      rows.Add(new WinWindow { handle = h.ToInt64(), pid = pid, title = title, x = r.Left, y = r.Top, width = w, height = hgt });
      return rows.Count < 80;
    };
    try {
      EnumWindows(callback, IntPtr.Zero);
    } finally {
      pin.Free();
    }
    return rows;
  }
  public static void Move(int x, int y) { SetCursorPos(x, y); }
  public static void Click(int x, int y, string button, int clicks) {
    SetCursorPos(x, y);
    uint down = 0x0002, up = 0x0004;
    if (button == "right") { down = 0x0008; up = 0x0010; }
    else if (button == "middle") { down = 0x0020; up = 0x0040; }
    if (clicks < 1) clicks = 1;
    if (clicks > 3) clicks = 3;
    for (int i = 0; i < clicks; i++) {
      mouse_event(down, 0, 0, 0, UIntPtr.Zero);
      mouse_event(up, 0, 0, 0, UIntPtr.Zero);
      if (i + 1 < clicks) System.Threading.Thread.Sleep(50);
    }
  }
  public static void Wheel(int x, int y, int delta, bool horizontal) {
    SetCursorPos(x, y);
    uint flags = horizontal ? 0x1000u : 0x0800u;
    mouse_event(flags, 0, 0, unchecked((uint)delta), UIntPtr.Zero);
  }
  public static void KeyDown(byte vk) { keybd_event(vk, 0, 0, UIntPtr.Zero); }
  public static void KeyUp(byte vk) { keybd_event(vk, 0, 2, UIntPtr.Zero); }
  public static int VirtualKey(string name) {
    if (name.Length == 1) {
      char c = char.ToUpperInvariant(name[0]);
      if (c >= 'A' && c <= 'Z') return c;
      if (c >= '0' && c <= '9') return c;
    }
    switch (name) {
      case "enter": case "return": return 0x0D;
      case "tab": return 0x09;
      case "escape": case "esc": return 0x1B;
      case "backspace": case "back": return 0x08;
      case "delete": case "del": return 0x2E;
      case "up": return 0x26;
      case "down": return 0x28;
      case "left": return 0x25;
      case "right": return 0x27;
      case "home": return 0x24;
      case "end": return 0x23;
      case "pageup": return 0x21;
      case "pagedown": return 0x22;
      case "space": return 0x20;
      case "ctrl": case "control": return 0x11;
      case "alt": return 0x12;
      case "shift": return 0x10;
      case "win": case "meta": return 0x5B;
      case "f1": return 0x70; case "f2": return 0x71; case "f3": return 0x72; case "f4": return 0x73;
      case "f5": return 0x74; case "f6": return 0x75; case "f7": return 0x76; case "f8": return 0x77;
      case "f9": return 0x78; case "f10": return 0x79; case "f11": return 0x7A; case "f12": return 0x7B;
      default: return -1;
    }
  }
  static void ReleaseCapture() {
    if (memDc != IntPtr.Zero) {
      if (oldDib != IntPtr.Zero) SelectObject(memDc, oldDib);
      DeleteDC(memDc);
    }
    if (dib != IntPtr.Zero) DeleteObject(dib);
    memDc = dib = oldDib = dibBits = IntPtr.Zero;
  }
  static void EnsureCapture(IntPtr screenDc, int w, int h) {
    if (dib != IntPtr.Zero && w == dibWidth && h == dibHeight) return;
    ReleaseCapture();
    memDc = CreateCompatibleDC(screenDc);
    if (memDc == IntPtr.Zero) throw new Exception("Could not create the capture context");
    var bmi = new BITMAPINFO();
    bmi.bmiHeader.biSize = (uint)Marshal.SizeOf(typeof(BITMAPINFOHEADER));
    bmi.bmiHeader.biWidth = w;
    bmi.bmiHeader.biHeight = -h;
    bmi.bmiHeader.biPlanes = 1;
    bmi.bmiHeader.biBitCount = 32;
    bmi.bmiHeader.biCompression = 0;
    dib = CreateDIBSection(screenDc, ref bmi, 0, out dibBits, IntPtr.Zero, 0);
    if (dib == IntPtr.Zero) throw new Exception("Could not create the capture surface");
    oldDib = SelectObject(memDc, dib);
    if (oldDib == IntPtr.Zero) throw new Exception("Could not select the capture surface");
    dibWidth = w;
    dibHeight = h;
  }
  public static void Grab(int sx, int sy, int sw, int sh, int dw, int dh) {
    IntPtr screenDc = GetDC(IntPtr.Zero);
    if (screenDc == IntPtr.Zero) throw new Exception("Could not capture the screen");
    try {
      EnsureCapture(screenDc, dw, dh);
      SetStretchBltMode(memDc, 3);
      if (!StretchBlt(memDc, 0, 0, dw, dh, screenDc, sx, sy, sw, sh, 0x00CC0020)) {
        throw new Exception("Could not capture the screen");
      }
    } catch {
      ReleaseCapture();
      throw;
    } finally {
      ReleaseDC(IntPtr.Zero, screenDc);
    }
  }
  public static byte[] Jpeg(int quality) {
    using (var bitmap = new Bitmap(dibWidth, dibHeight, dibWidth * 4, System.Drawing.Imaging.PixelFormat.Format32bppRgb, dibBits))
    using (var stream = new MemoryStream()) {
      ImageCodecInfo jpeg = null;
      foreach (var item in ImageCodecInfo.GetImageEncoders()) {
        if (item.FormatID == ImageFormat.Jpeg.Guid) jpeg = item;
      }
      if (jpeg == null) throw new Exception("No JPEG encoder is available");
      using (var parameters = new EncoderParameters(1))
      using (var qualityParameter = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)quality)) {
        parameters.Param[0] = qualityParameter;
        bitmap.Save(stream, jpeg, parameters);
      }
      return stream.ToArray();
    }
  }

  public class Request {
    public long id;
    public string action, button, text, key, direction;
    public int x, y, clicks, amount;
  }

  static object Execute(Request request) {
    long id = request.id;
    string action = request.action;
    string summary;
    switch (action) {
      case "screenshot":
        int[] bounds = Virtual();
        double scale = bounds[2] > 1280 ? 1280.0 / bounds[2] : 1.0;
        int width = Math.Max(1, (int)Math.Round(bounds[2] * scale));
        int height = Math.Max(1, (int)Math.Round(bounds[3] * scale));
        Grab(bounds[0], bounds[1], bounds[2], bounds[3], width, height);
        return new {
          ok = true, id, width, height, scale, originX = bounds[0], originY = bounds[1],
          mimeType = "image/jpeg", image = Convert.ToBase64String(Jpeg(95))
        };
      case "move":
        Move(request.x, request.y);
        summary = "Moved";
        break;
      case "click":
        Click(request.x, request.y, request.button, request.clicks);
        summary = "Clicked";
        break;
      case "scroll":
        Scroll(request);
        summary = "Scrolled " + request.direction;
        break;
      case "type":
        Paste(request.text);
        summary = "Typed";
        break;
      case "key":
        PressKey(request.key);
        summary = "Pressed " + request.key;
        break;
      default:
        throw new ArgumentException("Unknown computer action: " + action);
    }
    return new { ok = true, id, summary };
  }

  static void Scroll(Request request) {
    int delta = 120 * Math.Max(1, Math.Min(20, request.amount));
    switch (request.direction) {
      case "up": Wheel(request.x, request.y, delta, false); break;
      case "down": Wheel(request.x, request.y, -delta, false); break;
      case "right": Wheel(request.x, request.y, delta, true); break;
      case "left": Wheel(request.x, request.y, -delta, true); break;
      default: throw new ArgumentException("Unknown scroll direction: " + request.direction);
    }
  }

  static void PressKey(string key) {
    var keys = new List<byte>();
    foreach (string part in key.Split('+')) {
      string name = part.Trim().ToLowerInvariant();
      if (name.Length == 0) continue;
      int code = VirtualKey(name);
      if (code < 0) throw new ArgumentException("Unknown key: " + name);
      keys.Add((byte)code);
    }
    if (keys.Count == 0) throw new ArgumentException("key is empty");
    foreach (byte code in keys) KeyDown(code);
    for (int i = keys.Count - 1; i >= 0; i--) KeyUp(keys[i]);
  }

  static void Paste(string text) {
    string backup = null;
    try {
      if (Clipboard.ContainsText()) backup = Clipboard.GetText();
    } catch {}
    Clipboard.SetText(text);
    try {
      Thread.Sleep(40);
      PressKey("ctrl+v");
      Thread.Sleep(40);
    } finally {
      try {
        if (backup != null) Clipboard.SetText(backup);
        else Clipboard.Clear();
      } catch {}
    }
  }

  // Write the fixed reply shape without reflecting over each window. Use the
  // framework's string encoder because titles can contain arbitrary text.
  static string ListReply(long id) {
    var reply = new StringBuilder(1024);
    reply.Append("{\\"ok\\":true,\\"id\\":").Append(id).Append(",\\"windows\\":[");
    var windows = List();
    for (int i = 0; i < windows.Count; i++) {
      var window = windows[i];
      if (i > 0) reply.Append(',');
      reply.Append("{\\"handle\\":").Append(window.handle)
        .Append(",\\"pid\\":").Append(window.pid)
        .Append(",\\"title\\":").Append(System.Web.HttpUtility.JavaScriptStringEncode(window.title, true))
        .Append(",\\"x\\":").Append(window.x).Append(",\\"y\\":").Append(window.y)
        .Append(",\\"width\\":").Append(window.width).Append(",\\"height\\":").Append(window.height)
        .Append('}');
    }
    return reply.Append("]}").ToString();
  }

  public static void Run() {
    EnableDpi();
    var thread = Thread.CurrentThread;
    var originalPriority = thread.Priority;
    thread.CurrentCulture = CultureInfo.InvariantCulture;
    // Keep window reads responsive when the helper wakes up under CPU load.
    // Screenshots and input actions use the helper's original priority.
    thread.Priority = ThreadPriority.Highest;
    var json = new JavaScriptSerializer { MaxJsonLength = 24 * 1024 * 1024 };
    Console.WriteLine(json.Serialize(new { ok = true, ready = true }));
    string line;
    while ((line = Console.ReadLine()) != null) {
      if (string.IsNullOrWhiteSpace(line)) continue;
      long id = 0;
      bool loweredPriority = false;
      try {
        string reply;
        if (long.TryParse(line, NumberStyles.None, CultureInfo.InvariantCulture, out id)) {
          reply = ListReply(id);
        } else {
          var request = json.Deserialize<Request>(line);
          id = request.id;
          if (request.action == "list_windows") {
            reply = ListReply(id);
          } else {
            thread.Priority = originalPriority;
            loweredPriority = true;
            reply = json.Serialize(Execute(request));
          }
        }
        Console.WriteLine(reply);
      } catch (Exception error) {
        Console.WriteLine(json.Serialize(new { ok = false, id, error = error.Message }));
      } finally {
        if (loweredPriority) thread.Priority = ThreadPriority.Highest;
      }
    }
  }
}`

const STANDALONE_CSHARP = `${HELPER_CSHARP}
public class WinDesktopProgram {
  [STAThread]
  public static void Main() {
    Console.OutputEncoding = new UTF8Encoding(false);
    Console.InputEncoding = new UTF8Encoding(false);
    WinDesktop.Run();
  }
}
`

const COMPUTER_HELPER_HASH = createHash('sha256').update(STANDALONE_CSHARP).digest('hex').slice(0, 16)
export const COMPUTER_HELPER_EXE_NAME = `win-desktop-${COMPUTER_HELPER_HASH}.exe`

const HELPER_SCRIPT = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
Add-Type -ReferencedAssemblies System.Drawing,System.Web,System.Web.Extensions,System.Windows.Forms -TypeDefinition @"
${HELPER_CSHARP}
"@
[WinDesktop]::Run()
`
