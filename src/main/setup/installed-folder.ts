import { lstatSync, readFileSync } from 'node:fs'
import path from 'node:path'

export const APP_EXE = 'Pi Desktop.exe'
export const MARKER = 'install.json'

export interface Marker {
  version: string
  installDir: string
  installedAt: number
}

export function readMarker(directory: string): Marker | null {
  const file = path.join(directory, MARKER)
  try {
    if (!lstatSync(file).isFile()) return null
    const value = JSON.parse(readFileSync(file, 'utf8')) as Partial<Marker>
    if (typeof value.version === 'string' && value.version.trim() &&
        typeof value.installDir === 'string' && path.isAbsolute(value.installDir)) {
      return { version: value.version, installDir: value.installDir, installedAt: Number(value.installedAt) || 0 }
    }
  } catch {
    /* missing or invalid install record */
  }
  return null
}

/** A current install records its destination. NSIS installs carry their own uninstaller. */
export function isInstalledFolder(directory: string): boolean {
  const target = path.resolve(directory)
  if (path.parse(target).root === target) return false
  try {
    if (!lstatSync(target).isDirectory()) return false
    if (!lstatSync(path.join(target, APP_EXE)).isFile()) return false
    const marker = readMarker(target)
    if (marker) return path.relative(target, marker.installDir) === ''
    return lstatSync(path.join(target, 'Uninstall Pi Desktop.exe')).isFile()
  } catch {
    return false
  }
}
