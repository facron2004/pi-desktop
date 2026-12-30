import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { windowsRootDirectory } from './windows-system'

/**
 * The platform's colour emoji font, read once for the renderer.
 *
 * Chromium normally resolves emoji through the OS font registry, but on this
 * Windows image the registry entry for `Segoe UI Emoji` has an empty path even
 * though `seguiemj.ttf` is on disk. Loading the file through the FontFace API
 * bypasses that broken registry entry; the same lookup covers macOS and Linux,
 * where the renderer can use Apple Color Emoji or Noto Color Emoji.
 */
let cached: Uint8Array | null | undefined
let pending: Promise<Uint8Array | null> | undefined

export function emojiFontCandidates(
  platform: NodeJS.Platform = process.platform,
  environment: NodeJS.ProcessEnv = process.env
): string[] {
  if (platform === 'win32') {
    const fontRel = path.join('Fonts', 'seguiemj.ttf')
    const windir =
      windowsRootDirectory(environment, fontRel) ??
      windowsRootDirectory(environment) ??
      'C:\\Windows'
    const localAppData = environment.LOCALAPPDATA?.trim()
    return [
      path.join(windir, fontRel),
      ...(localAppData && !localAppData.includes('%')
        ? [path.join(localAppData, 'Microsoft', 'Windows', 'Fonts', 'seguiemj.ttf')]
        : [])
    ]
  }
  if (platform === 'darwin') {
    return [
      '/System/Library/Fonts/Apple Color Emoji.ttc',
      '/System/Library/Fonts/Supplemental/Apple Color Emoji.ttc',
      '/Library/Fonts/Apple Color Emoji.ttc'
    ]
  }
  return [
    '/usr/share/fonts/truetype/noto/NotoColorEmoji.ttf',
    '/usr/share/fonts/noto/NotoColorEmoji.ttf',
    '/usr/share/fonts/truetype/noto/NotoEmoji-Regular.ttf'
  ]
}

async function loadEmojiFont(): Promise<Uint8Array | null> {
  for (const file of emojiFontCandidates()) {
    try {
      const data = await readFile(file)
      cached = new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      return cached
    } catch {
      // A font can disappear between the check and the read; try the next.
    }
  }
  cached = null
  return null
}

/** Bytes of the emoji font, or null when this platform has none installed. */
export async function readEmojiFont(): Promise<Uint8Array | null> {
  if (cached !== undefined) return cached
  pending ??= loadEmojiFont().finally(() => {
    pending = undefined
  })
  return pending
}
