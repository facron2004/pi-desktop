import { realpathSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/**
 * A path inside the OS temp folder is scratch, not a project.
 *
 * Pi's own runtime folders, an upstream test suite run without an isolated
 * session directory, and any harness that spawns `pi` in a `mkdtemp` folder all
 * leave sessions there — with a `faux` provider, `hello`/`seed` prompts, or a
 * `pi-runtime-*` name. Treating every distinct session cwd as a project turned
 * each fixture into a sidebar row and a "project" the reader never opened, and
 * opening one of those rows registered it in settings. The OS deletes this
 * folder on its own schedule, so nothing in it is a place a reader works.
 *
 * The temp root is compared in every spelling it may appear as: the configured
 * folder, `TEMP`/`TMP`, and each one's `realpath` — macOS hands out
 * `/var/folders/...`, which links to `/private/var/...`, and a recorded cwd may
 * carry either. A root that is a drive root, or that contains the home folder
 * or the launch folder, is not a temp folder a rule can trust (a shell or CI
 * that exports `TEMP` as the workspace would otherwise empty the library);
 * such a root is dropped and, with no trusted root left, the rule fails open.
 */
interface ScratchRoot {
  key: string
  /** `key` plus a separator, so a sibling whose name merely starts alike cannot match. */
  prefix: string
}

let scratchRoots: readonly ScratchRoot[] | undefined

/** Windows paths compare without case and with either separator. */
function fold(value: string): string {
  const normal = process.platform === 'win32' ? value.replace(/\//g, '\\') : value
  return process.platform === 'win32' ? normal.toLowerCase() : normal
}

/**
 * The comparable form of a path. A recorded cwd is absolute and normalised, so
 * only a spelling that carries `..` pays for a resolve — a prefix test cannot
 * see through one.
 */
function keyOf(value: string): string {
  const trimmed = value.trim()
  return fold(trimmed.includes('..') ? path.resolve(trimmed) : trimmed)
}

function isBelow(root: string, target: string): boolean {
  const relative = path.relative(root, target)
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

/** A root the rule must not trust: a filesystem root, or one that contains home or the launch folder. */
function unsafeRoot(root: string): boolean {
  if (path.parse(root).root === root) return true
  const key = fold(path.resolve(root))
  const home = os.homedir()
  if (home) {
    const homeKey = fold(path.resolve(home))
    if (key === homeKey || isBelow(key, homeKey)) return true
  }
  const cwdKey = fold(path.resolve(process.cwd()))
  return key === cwdKey || isBelow(key, cwdKey)
}

function tempRoots(): readonly ScratchRoot[] {
  if (scratchRoots) return scratchRoots
  const candidates = new Set<string>()
  const add = (value: string | undefined): void => {
    if (!value || !value.trim()) return
    const resolved = path.resolve(value)
    candidates.add(resolved)
    try {
      candidates.add(realpathSync(resolved))
    } catch {
      /* a temp folder that cannot be resolved still keeps its configured name */
    }
  }
  add(os.tmpdir())
  add(process.env.TEMP)
  add(process.env.TMP)
  const roots: ScratchRoot[] = []
  for (const candidate of candidates) {
    if (unsafeRoot(candidate)) continue
    const key = fold(candidate)
    roots.push({ key, prefix: key.endsWith(path.sep) ? key : `${key}${path.sep}` })
  }
  scratchRoots = roots
  return scratchRoots
}

/**
 * Is this working directory (or session cwd) something the OS temp folder owns?
 *
 * Returns false for an empty value and for a path that merely shares a name
 * prefix with the temp folder (`…-not-a-child`).
 */
export function isScratchSessionCwd(cwd: string): boolean {
  if (typeof cwd !== 'string' || !cwd.trim()) return false
  const key = keyOf(cwd)
  for (const root of tempRoots()) {
    if (key === root.key || key.startsWith(root.prefix)) return true
  }
  return false
}
