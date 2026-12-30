import { existsSync } from 'node:fs'
import path from 'node:path'

/**
 * Validated candidate Windows root directories from `environment`, falling back
 * to `C:\Windows`. Empty strings and unexpanded `%VAR%` placeholders (such as
 * `WINDIR='%SystemRoot%'` from an installer-damaged environment block) are
 * skipped before any path is joined.
 */
export function windowsRootCandidates(environment: NodeJS.ProcessEnv = process.env): string[] {
  const roots = [
    environment.SystemRoot,
    environment.SYSTEMROOT,
    environment.windir,
    environment.WINDIR,
    'C:\\Windows'
  ]
  const seen = new Set<string>()
  const result: string[] = []
  for (const root of roots) {
    const value = (root ?? '').trim()
    if (!value || value.includes('%')) continue
    const key = value.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    result.push(value)
  }
  return result
}

/**
 * The validated Windows root directory (e.g. `C:\Windows`), verified by the
 * presence of `probeRelativePath` (defaults to `System32`).
 */
export function windowsRootDirectory(
  environment: NodeJS.ProcessEnv = process.env,
  probeRelativePath = 'System32'
): string | undefined {
  for (const root of windowsRootCandidates(environment)) {
    if (existsSync(path.join(root, probeRelativePath))) return root
  }
  return undefined
}

/**
 * The Windows system directory (`System32`) where Windows system tools live.
 *
 * Every other Windows path in the app already treats `SystemRoot` as optional
 * (`process.env.SystemRoot || 'C:\\Windows'`); a machine whose environment
 * block has lost it — an installer rewriting that block, and `windir` left as
 * the literal `%SystemRoot%` — would otherwise fail before a single tool ran.
 * Candidates are accepted only when the requested tool is actually there, so a
 * literal `%SystemRoot%` is rejected instead of being joined into a path.
 */
export function windowsSystemDirectory(
  environment: NodeJS.ProcessEnv = process.env,
  toolName = 'icacls.exe'
): string | undefined {
  // The default is the same last resort the rest of the app uses, and it is
  // checked like the others: a Windows installed elsewhere simply finds nothing
  // here and the gate refuses to start, as it did before.
  for (const root of windowsRootCandidates(environment)) {
    const directory = path.join(root, 'System32')
    if (existsSync(path.join(directory, toolName))) return directory
  }
  return undefined
}
