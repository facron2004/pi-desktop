/**
 * Builds the Pi extension that adds the `computer` tool.
 *
 * The tool runs in the Pi process, not in Electron. It drives the desktop
 * through one PowerShell helper that stays warm for the life of the process:
 * the helper compiles its C# once, then answers newline-delimited JSON
 * requests on stdin. The per-call cost of the old shape was the helper's
 * whole start-up (PowerShell launch, `Add-Type` compiling the interop class)
 * paid again for every action; measured on a real desktop that was 1.2-1.6
 * seconds per call, and a warm round trip is 1-3 milliseconds.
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

export function computerUseExtension(): string {
  return `import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Type } from 'typebox';

const SCRIPT = ${JSON.stringify(HELPER_SCRIPT)};
const START_TIMEOUT_MS = 30000;
const REQUEST_TIMEOUT_MS = 20000;
const MAX_LINE_CHARS = 24 * 1024 * 1024;
// A helper nobody has asked anything for five minutes is stopped; the next
// agent start warms a new one while the model is still thinking. Without this
// a conversation that used the desktop once would hold a PowerShell process
// for as long as it stays open.
const IDLE_TIMEOUT_MS = 5 * 60 * 1000;

let frame;
let session;
let tail = Promise.resolve();
let requestSeq = 0;
let idleTimer;
let exitHooked = false;

function abortError() {
  return new Error('Computer Use was aborted');
}

function stopSession(current) {
  if (!current) return;
  if (session === current) session = undefined;
  const pending = Array.from(current.pending.values());
  current.pending.clear();
  for (const entry of pending) {
    clearTimeout(entry.timer);
    entry.reject(new Error('Computer Use helper stopped'));
  }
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
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message && message.ready === true) {
    if (message.ok === false) {
      const error = new Error(message.error || 'Computer Use helper failed to start');
      current.failReady(error);
      stopSession(current);
      return;
    }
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
    current.failReady(new Error('Computer Use helper produced an oversized reply'));
    stopSession(current);
    return;
  }
  let index;
  while ((index = current.buffer.indexOf('\\n')) >= 0) {
    const line = current.buffer.slice(0, index).trim();
    current.buffer = current.buffer.slice(index + 1);
    if (line) finishLine(current, line);
  }
}

function startHelper() {
  if (session) return session.ready;
  const dir = mkdtempSync(join(tmpdir(), 'pi-computer-'));
  const file = join(dir, 'computer.ps1');
  writeFileSync(file, SCRIPT, 'utf8');
  let child;
  try {
    child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', file], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env
    });
  } catch (error) {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
    return Promise.reject(error);
  }
  const current = {
    child,
    dir,
    buffer: '',
    stderr: '',
    pending: new Map(),
    closed: false,
    ready: undefined,
    readyNow: () => {},
    failReady: () => {}
  };
  session = current;
  current.ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('Computer Use helper did not start'));
      stopSession(current);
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
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => onOutput(current, chunk));
  child.stderr.on('data', (chunk) => {
    current.stderr = (current.stderr + chunk).slice(-16000);
  });
  child.on('error', (error) => {
    current.failReady(error);
    stopSession(current);
  });
  child.on('close', () => {
    if (current.closed) return;
    current.closed = true;
    const detail = current.stderr.trim();
    current.failReady(new Error(detail || 'Computer Use helper stopped'));
    if (session === current) session = undefined;
    const pending = Array.from(current.pending.values());
    current.pending.clear();
    for (const entry of pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error('Computer Use helper stopped'));
    }
    try { rmSync(current.dir, { recursive: true, force: true }); } catch {}
  });
  return current.ready;
}

function shutdown() {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = undefined;
  }
  const current = session;
  if (!current) return;
  session = undefined;
  try { current.child.stdin.end(); } catch {}
  stopSession(current);
}

function exchange(request) {
  const current = session;
  if (!current) return Promise.reject(new Error('Computer Use helper is not running'));
  const id = ++requestSeq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      current.pending.delete(id);
      reject(new Error('Computer Use timed out'));
      stopSession(current);
    }, REQUEST_TIMEOUT_MS);
    current.pending.set(id, { resolve, reject, timer });
    try {
      current.child.stdin.write(JSON.stringify(Object.assign({ id }, request)) + '\\n');
    } catch (error) {
      clearTimeout(timer);
      current.pending.delete(id);
      reject(error);
    }
  });
}

function desktop(request, signal) {
  if (process.platform !== 'win32') return Promise.reject(new Error('Computer Use currently supports Windows only'));
  const wire = tail.then(async () => {
    await startHelper();
    if (signal && signal.aborted) throw abortError();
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
  pi.on('session_shutdown', shutdown);
  if (!exitHooked) {
    exitHooked = true;
    process.once('exit', shutdown);
  }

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
 * The helper. PowerShell boots once, the interop class compiles once, and then
 * every request is a line in and a line out.
 *
 * A screenshot is captured straight into a 32-bit DIB under the screen DC with
 * one `StretchBlt` (COLORONCOLOR), then encoded to JPEG from those pixels. The
 * old shape allocated a full-size bitmap, copied into it, drew a bicubic
 * downscale, and PNG-encoded it: measured at this machine's 2560x1600 desktop,
 * capture is 40-50 ms and JPEG is 15 ms, against 380 ms for the PNG encoder
 * alone. JPEG at quality 95 keeps UI text readable and is a seventh of the
 * bytes, which also matters because the image travels back through Pi.
 */
const HELPER_SCRIPT = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
function Write-Result($value) {
  $json = $value | ConvertTo-Json -Compress -Depth 6
  [Console]::Out.WriteLine($json)
}
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
public class WinDesktop {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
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
  [DllImport("gdi32.dll")] public static extern bool SetBrushOrgEx(IntPtr hdc, int x, int y, out POINT pt);
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
  public struct POINT { public int x; public int y; }
  [StructLayout(LayoutKind.Sequential)] public struct BITMAPINFOHEADER {
    public uint biSize; public int biWidth; public int biHeight; public ushort biPlanes; public ushort biBitCount;
    public uint biCompression; public uint biSizeImage; public int biXPelsPerMeter; public int biYPelsPerMeter; public uint biClrUsed; public uint biClrImportant;
  }
  [StructLayout(LayoutKind.Sequential)] public struct BITMAPINFO { public BITMAPINFOHEADER bmiHeader; public uint bmiColors; }
  public class WinWindow {
    public long handle; public uint pid; public string title;
    public int x; public int y; public int width; public int height;
  }
  static EnumProc callback;
  static IntPtr screenDc, memDc, dib, oldDib, dibBits;
  static int dibWidth, dibHeight;
  static Stopwatch watch = new Stopwatch();
  public static void EnableDpi() {
    try { SetProcessDpiAwarenessContext(new IntPtr(-4)); }
    catch { try { SetProcessDPIAware(); } catch { } }
  }
  public static int[] Virtual() {
    return new int[] { GetSystemMetrics(76), GetSystemMetrics(77), GetSystemMetrics(78), GetSystemMetrics(79) };
  }
  public static List<WinWindow> List() {
    var rows = new List<WinWindow>();
    callback = (h, l) => {
      if (!IsWindowVisible(h)) return true;
      var sb = new StringBuilder(512);
      GetWindowText(h, sb, sb.Capacity);
      var title = sb.ToString();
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
    EnumWindows(callback, IntPtr.Zero);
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
  static void EnsureCapture(int w, int h) {
    if (screenDc == IntPtr.Zero) screenDc = GetDC(IntPtr.Zero);
    if (dib != IntPtr.Zero && w == dibWidth && h == dibHeight) return;
    if (memDc != IntPtr.Zero) {
      SelectObject(memDc, oldDib);
      if (dib != IntPtr.Zero) DeleteObject(dib);
      DeleteDC(memDc);
    }
    memDc = CreateCompatibleDC(screenDc);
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
    dibWidth = w;
    dibHeight = h;
  }
  public static double Grab(int sx, int sy, int sw, int sh, int dw, int dh) {
    EnsureCapture(dw, dh);
    watch.Restart();
    SetStretchBltMode(memDc, 3);
    POINT origin;
    SetBrushOrgEx(memDc, 0, 0, out origin);
    bool ok = StretchBlt(memDc, 0, 0, dw, dh, screenDc, sx, sy, sw, sh, 0x00CC0020);
    watch.Stop();
    if (!ok) throw new Exception("Could not capture the screen");
    return watch.Elapsed.TotalMilliseconds;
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
}
"@
[WinDesktop]::EnableDpi()
Write-Result ([ordered]@{ ok = $true; ready = $true })
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  $id = 0
  try {
    $req = $line | ConvertFrom-Json
    $id = [int]$req.id
    $action = [string]$req.action
    $watch = [System.Diagnostics.Stopwatch]::StartNew()
    if ($action -eq 'ping') {
      Write-Result ([ordered]@{ ok = $true; id = $id; action = $action; summary = 'pong'; ms = [Math]::Round($watch.Elapsed.TotalMilliseconds, 2) })
      continue
    }
    if ($action -eq 'list_windows') {
      $windows = @([WinDesktop]::List() | ForEach-Object {
        [ordered]@{ handle = $_.handle; pid = $_.pid; title = $_.title; x = $_.x; y = $_.y; width = $_.width; height = $_.height }
      })
      Write-Result ([ordered]@{ ok = $true; id = $id; action = $action; windows = $windows; ms = [Math]::Round($watch.Elapsed.TotalMilliseconds, 2) })
      continue
    }
    if ($action -eq 'screenshot') {
      $v = [WinDesktop]::Virtual()
      $max = 1280
      $scale = 1.0
      if ($v[2] -gt $max -and $v[2] -gt 0) { $scale = $max / $v[2] }
      $width = [Math]::Max(1, [int][Math]::Round($v[2] * $scale))
      $height = [Math]::Max(1, [int][Math]::Round($v[3] * $scale))
      $grabMs = [WinDesktop]::Grab($v[0], $v[1], $v[2], $v[3], $width, $height)
      $encode = [System.Diagnostics.Stopwatch]::StartNew()
      $bytes = [WinDesktop]::Jpeg(95)
      $encodeMs = $encode.Elapsed.TotalMilliseconds
      $image = [Convert]::ToBase64String($bytes)
      Write-Result ([ordered]@{
        ok = $true; id = $id; action = $action; width = $width; height = $height; scale = $scale
        originX = $v[0]; originY = $v[1]; mimeType = 'image/jpeg'; image = $image
        grabMs = [Math]::Round($grabMs, 1); encodeMs = [Math]::Round($encodeMs, 1)
        ms = [Math]::Round($watch.Elapsed.TotalMilliseconds, 1)
      })
      continue
    }
    if ($action -eq 'move') {
      [WinDesktop]::Move([int]$req.x, [int]$req.y)
      Write-Result ([ordered]@{ ok = $true; id = $id; action = $action; summary = 'Moved'; ms = [Math]::Round($watch.Elapsed.TotalMilliseconds, 2) })
      continue
    }
    if ($action -eq 'click') {
      $button = if ($req.button) { [string]$req.button } else { 'left' }
      $clicks = if ($req.clicks) { [int]$req.clicks } else { 1 }
      [WinDesktop]::Click([int]$req.x, [int]$req.y, $button, $clicks)
      Write-Result ([ordered]@{ ok = $true; id = $id; action = $action; summary = 'Clicked'; ms = [Math]::Round($watch.Elapsed.TotalMilliseconds, 2) })
      continue
    }
    if ($action -eq 'scroll') {
      $direction = if ($req.direction) { [string]$req.direction } else { 'down' }
      $amount = if ($req.amount) { [int]$req.amount } else { 3 }
      if ($amount -lt 1) { $amount = 1 }
      if ($amount -gt 20) { $amount = 20 }
      $delta = 120 * $amount
      $horizontal = $false
      if ($direction -eq 'up') { }
      elseif ($direction -eq 'down') { $delta = -$delta }
      elseif ($direction -eq 'right') { $horizontal = $true }
      elseif ($direction -eq 'left') { $horizontal = $true; $delta = -$delta }
      else { throw "Unknown scroll direction: $direction" }
      [WinDesktop]::Wheel([int]$req.x, [int]$req.y, $delta, $horizontal)
      Write-Result ([ordered]@{ ok = $true; id = $id; action = $action; summary = "Scrolled $direction"; ms = [Math]::Round($watch.Elapsed.TotalMilliseconds, 2) })
      continue
    }
    if ($action -eq 'type') {
      Add-Type -AssemblyName System.Windows.Forms
      $text = [string]$req.text
      $had = $false
      $backup = ''
      try {
        if ([System.Windows.Forms.Clipboard]::ContainsText()) {
          $backup = [System.Windows.Forms.Clipboard]::GetText()
          $had = $true
        }
      } catch {}
      [System.Windows.Forms.Clipboard]::SetText($text)
      Start-Sleep -Milliseconds 40
      [WinDesktop]::KeyDown(0x11)
      [WinDesktop]::KeyDown(0x56)
      [WinDesktop]::KeyUp(0x56)
      [WinDesktop]::KeyUp(0x11)
      Start-Sleep -Milliseconds 40
      try {
        if ($had) { [System.Windows.Forms.Clipboard]::SetText($backup) }
        else { [System.Windows.Forms.Clipboard]::Clear() }
      } catch {}
      Write-Result ([ordered]@{ ok = $true; id = $id; action = $action; summary = 'Typed'; ms = [Math]::Round($watch.Elapsed.TotalMilliseconds, 2) })
      continue
    }
    if ($action -eq 'key') {
      $parts = @([string]$req.key -split '\\+' | ForEach-Object { $_.Trim().ToLower() } | Where-Object { $_ })
      if ($parts.Count -eq 0) { throw 'key is empty' }
      $vks = New-Object System.Collections.Generic.List[int]
      foreach ($part in $parts) {
        $vk = [WinDesktop]::VirtualKey($part)
        if ($vk -lt 0) { throw "Unknown key: $part" }
        $vks.Add($vk)
      }
      for ($i = 0; $i -lt $vks.Count - 1; $i++) { [WinDesktop]::KeyDown([byte]$vks[$i]) }
      [WinDesktop]::KeyDown([byte]$vks[$vks.Count - 1])
      [WinDesktop]::KeyUp([byte]$vks[$vks.Count - 1])
      for ($i = $vks.Count - 2; $i -ge 0; $i--) { [WinDesktop]::KeyUp([byte]$vks[$i]) }
      Write-Result ([ordered]@{ ok = $true; id = $id; action = $action; summary = ('Pressed ' + [string]$req.key); ms = [Math]::Round($watch.Elapsed.TotalMilliseconds, 2) })
      continue
    }
    throw "Unknown computer action: $action"
  } catch {
    Write-Result ([ordered]@{ ok = $false; id = $id; error = $_.Exception.Message })
  }
}
`
