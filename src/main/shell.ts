import { existsSync } from 'node:fs'
import path from 'node:path'

export interface ShellSpec {
  file: string
  args: string[]
  label: string
}

/**
 * The Git for Windows layouts a reader can have, in the order they are worth
 * looking at.
 *
 * `%ProgramW6432%` is the real 64-bit Program Files even from a 32-bit process,
 * where `%ProgramFiles%` points at the (x86) folder; the per-user install the
 * Git installer offers without administrator rights lands under Local AppData.
 * Both `bin\bash.exe` and `usr\bin\bash.exe` are tried per root, and duplicate
 * roots are dropped, because on a 64-bit process the first two names agree.
 */
export function gitBashCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const seen = new Set<string>()
  const candidates: string[] = []
  const addRoot = (root: string | undefined): void => {
    const value = root?.trim()
    if (!value) return
    for (const parts of [['Git', 'bin', 'bash.exe'], ['Git', 'usr', 'bin', 'bash.exe']]) {
      const file = path.win32.join(value, ...parts)
      if (seen.has(file)) continue
      seen.add(file)
      candidates.push(file)
    }
  }
  addRoot(env.ProgramW6432)
  addRoot(env.ProgramFiles ?? env.PROGRAMFILES)
  addRoot(env['ProgramFiles(x86)'] ?? env['PROGRAMFILES(X86)'])
  addRoot(env.LOCALAPPDATA ? path.win32.join(env.LOCALAPPDATA, 'Programs') : undefined)
  return candidates
}

/**
 * The shell the user picked in Settings.
 *
 * The labels are what the terminal header shows; the executable is resolved
 * here because the renderer never touches the filesystem or the process list.
 * `exists` is the door a test uses to decide which install a machine has
 * without needing one.
 */
export function resolveShellSpec(
  value: string | undefined,
  platform: NodeJS.Platform = process.platform,
  exists: (file: string) => boolean = existsSync
): ShellSpec {
  if (platform !== 'win32') {
    const fallback = platform === 'darwin' ? '/bin/zsh' : '/bin/bash'
    const configured = process.env.SHELL?.trim()
    const file = configured || fallback
    const label = path.posix.basename(file) || 'Shell'
    return { file, args: [], label }
  }
  switch (value) {
    case 'cmd':
      return { file: process.env.ComSpec || 'cmd.exe', args: [], label: 'Command Prompt' }
    case 'gitbash': {
      // A bare `bash.exe` would be a PATH lookup, which can run WSL's bash or
      // nothing at all; it is the last door, only when no install was found.
      const found = gitBashCandidates().find((candidate) => exists(candidate))
      return { file: found ?? 'bash.exe', args: ['-i'], label: 'Git Bash' }
    }
    case 'wsl':
      return { file: 'wsl.exe', args: [], label: 'WSL' }
    default:
      return { file: 'powershell.exe', args: ['-NoLogo'], label: 'PowerShell' }
  }
}
