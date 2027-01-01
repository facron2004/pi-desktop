import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { UpdateOutcome } from '@shared/types'
import { isReleaseVersion } from './update-notes'

/** Where the update attempt is recorded inside the userData folder. */
export const UPDATE_ATTEMPT_FILE = 'update-attempt.json'
/** Largest attempt record accepted from disk. */
export const MAX_UPDATE_ATTEMPT_BYTES = 4 * 1024
/** An attempt older than this cannot be the update that just launched. */
export const UPDATE_ATTEMPT_STALE_MS = 30 * 60_000

/** The attempt the previous launch made to install a newer release. */
export interface UpdateAttempt {
  fromVersion: string
  targetVersion: string
  startedAt: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Read the record bounded to its cap; malformed bytes are no record. */
function readAttemptText(userDataDir: string): string | null {
  if (typeof userDataDir !== 'string' || !userDataDir) return null
  try {
    const file = path.join(userDataDir, UPDATE_ATTEMPT_FILE)
    const stats = statSync(file)
    if (!stats.isFile() || stats.size > MAX_UPDATE_ATTEMPT_BYTES) return null
    const bytes = readFileSync(file)
    if (bytes.length > MAX_UPDATE_ATTEMPT_BYTES) return null
    return bytes.toString('utf8')
  } catch {
    return null
  }
}

/**
 * Remember that this launch is about to hand over to the installer for
 * `targetVersion`. Written atomically before the installer is launched, so a
 * launch that comes back as the old or the new version can tell what happened.
 */
export function recordUpdateAttempt(
  userDataDir: string,
  fromVersion: string,
  targetVersion: string,
  startedAt = Date.now()
): void {
  try {
    if (typeof userDataDir !== 'string' || !userDataDir) return
    if (!isReleaseVersion(fromVersion) || !isReleaseVersion(targetVersion)) return
    if (typeof startedAt !== 'number' || !Number.isFinite(startedAt)) return
    mkdirSync(userDataDir, { recursive: true })
    const file = path.join(userDataDir, UPDATE_ATTEMPT_FILE)
    const temporary = `${file}.${randomUUID()}.tmp`
    try {
      writeFileSync(temporary, JSON.stringify({ fromVersion, targetVersion, startedAt }), {
        encoding: 'utf8',
        mode: 0o600
      })
      renameSync(temporary, file)
    } catch (error) {
      try {
        rmSync(temporary, { force: true })
      } catch {
        /* the temporary file may not exist */
      }
      throw error
    }
  } catch (error) {
    console.error('[pi-desktop] failed to record the update attempt:', error)
  }
}

/** Remove the attempt record; a missing record is not an error. */
export function clearUpdateAttempt(userDataDir: string): void {
  if (typeof userDataDir !== 'string' || !userDataDir) return
  try {
    rmSync(path.join(userDataDir, UPDATE_ATTEMPT_FILE), { force: true })
  } catch (error) {
    console.error('[pi-desktop] failed to clear the update attempt:', error)
  }
}

/**
 * The recorded attempt, or null when there is none or it is unusable.
 *
 * A corrupt, oversized or malformed file is ignored. An attempt older than
 * `UPDATE_ATTEMPT_STALE_MS` cannot belong to the launch that just happened, so
 * it is removed and reported as no attempt.
 */
export function readUpdateAttempt(userDataDir: string, now = Date.now()): UpdateAttempt | null {
  try {
    const raw = readAttemptText(userDataDir)
    if (raw === null) return null
    const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/, ''))
    if (!isRecord(parsed)) return null
    if (!isReleaseVersion(parsed.fromVersion) || !isReleaseVersion(parsed.targetVersion)) return null
    if (typeof parsed.startedAt !== 'number' || !Number.isFinite(parsed.startedAt)) return null
    const attempt: UpdateAttempt = {
      fromVersion: parsed.fromVersion,
      targetVersion: parsed.targetVersion,
      startedAt: parsed.startedAt
    }
    if (typeof now === 'number' && Number.isFinite(now) && now - attempt.startedAt > UPDATE_ATTEMPT_STALE_MS) {
      clearUpdateAttempt(userDataDir)
      return null
    }
    return attempt
  } catch {
    return null
  }
}

/**
 * Read and remove the attempt the previous launch recorded, once.
 *
 * The file is always removed, whether it was fresh, stale, corrupt or named
 * unrelated versions — an outcome belongs to one launch only. The running
 * version decides the verdict: the target means the update landed (`updated`),
 * the source means the app came back unchanged (`failed`), and any other
 * version is none of this attempt's business.
 */
export function consumeUpdateAttempt(
  userDataDir: string,
  runningVersion: string,
  now = Date.now()
): UpdateOutcome | null {
  try {
    const attempt = readUpdateAttempt(userDataDir, now)
    if (!attempt || !isReleaseVersion(runningVersion)) return null
    if (runningVersion === attempt.targetVersion) {
      return { kind: 'updated', version: runningVersion }
    }
    if (runningVersion === attempt.fromVersion) {
      return {
        kind: 'failed',
        fromVersion: attempt.fromVersion,
        targetVersion: attempt.targetVersion
      }
    }
    return null
  } catch {
    return null
  } finally {
    clearUpdateAttempt(userDataDir)
  }
}
