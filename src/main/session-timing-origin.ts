import { app, BrowserWindow } from 'electron'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

const READER_DIR = 'local-storage-reader'
const READER_HTML = '<!doctype html><meta charset="utf-8"><title>Pi Desktop storage reader</title>'
const READ_TIMEOUT_MS = 4_000

/**
 * True when the renderer runs from the Vite dev server rather than `file://`.
 *
 * Chromium treats those as different origins, so this is the one launch mode
 * that cannot read the timing records the built app saved.
 */
export function rendererRunsFromDevOrigin(): boolean {
  return !app.isPackaged && Boolean(process.env.ELECTRON_RENDERER_URL)
}

/**
 * The entries the built app saved under `file://`, or `undefined` when the
 * reader could not be opened (so the caller retries on a later launch instead
 * of recording an empty origin as done).
 */
export async function readFileOriginTimingEntries(
  prefix: string
): Promise<Array<[string, string]> | undefined> {
  if (!rendererRunsFromDevOrigin()) return undefined
  const dir = path.join(app.getPath('userData'), READER_DIR)
  const page = path.join(dir, 'index.html')
  try {
    await mkdir(dir, { recursive: true })
    await writeFile(page, READER_HTML, 'utf8')
  } catch {
    return undefined
  }
  const window = new BrowserWindow({
    show: false,
    width: 1,
    height: 1,
    skipTaskbar: true,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false
    }
  })
  try {
    // A hidden page on any `file://` URL shares the origin's localStorage, so
    // this reads exactly what a `loadFile` run of the app saved.
    await window.loadFile(page)
    const read = window.webContents.executeJavaScript(`(() => {
      const entries = []
      for (let index = 0; index < localStorage.length; index += 1) {
        const key = localStorage.key(index)
        if (!key || !key.startsWith(${JSON.stringify(prefix)})) continue
        const value = localStorage.getItem(key)
        if (typeof value === 'string') entries.push([key, value])
      }
      return entries
    })()`)
    const entries = await Promise.race([
      read,
      new Promise<undefined>((resolve) => {
        const timer = setTimeout(() => resolve(undefined), READ_TIMEOUT_MS)
        ;(timer as unknown as { unref?: () => void }).unref?.()
      })
    ])
    if (!Array.isArray(entries)) return undefined
    const result: Array<[string, string]> = []
    for (const entry of entries) {
      if (!Array.isArray(entry) || entry.length !== 2) continue
      const [key, value] = entry
      if (typeof key === 'string' && key.startsWith(prefix) && typeof value === 'string') {
        result.push([key, value])
      }
    }
    return result
  } catch {
    // A reader that cannot open is "nothing to import", never a failed launch.
    return undefined
  } finally {
    if (!window.isDestroyed()) window.destroy()
  }
}
