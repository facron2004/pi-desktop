import { app } from 'electron'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  HOOKS_FILE_NAME,
  normalizeHookRules,
  type HookConfig,
  type HookRule
} from '@shared/hooks'

/**
 * The hooks file.
 *
 * It sits beside `settings.json` in the user data folder because it belongs to
 * this installation, not to a project. The generated Pi extension reads the
 * same path from `PI_DESKTOP_HOOKS_FILE`.
 */

export function hooksFilePath(dir = app.getPath('userData')): string {
  return path.join(dir, HOOKS_FILE_NAME)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Read the rules a reader attached to Pi events.
 *
 * A missing file is an empty list, not an error. A file that exists but does
 * not parse is reported: the page can show it and offer a reset, while an
 * unusable list must never reach the extension.
 */
export async function readHooksFile(file = hooksFilePath()): Promise<HookConfig> {
  let raw: string
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { hooks: [] }
    return { hooks: [], error: error instanceof Error ? error.message : String(error) }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { hooks: [], error: 'The hooks file is not valid JSON.' }
  }
  // Accept a bare array as well: the file is small enough that a reader may
  // have edited it by hand without the wrapper.
  const candidate = isRecord(parsed) && Array.isArray(parsed.hooks)
    ? parsed.hooks
    : Array.isArray(parsed)
      ? parsed
      : []
  try {
    return { hooks: normalizeHookRules(candidate) }
  } catch (error) {
    return { hooks: [], error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Validate and write the list atomically.
 *
 * The temporary file keeps a crash or a full disk from leaving half a hooks
 * file behind, and 0600 is the same privacy the other user-data files use.
 */
export async function writeHooksFile(file: string, input: unknown): Promise<HookRule[]> {
  const hooks = normalizeHookRules(input)
  await mkdir(path.dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  const body = `${JSON.stringify({ version: 1, hooks }, null, 2)}\n`
  try {
    await writeFile(temporary, body, { encoding: 'utf8', mode: 0o600 })
    await rename(temporary, file)
  } catch (error) {
    await unlink(temporary).catch(() => {})
    throw error
  }
  return hooks
}
