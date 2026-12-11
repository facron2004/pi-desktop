/**
 * Reading a theme file.
 *
 * The Appearance page can export and copy a theme as JSON; this is the other
 * half — one function that decides whether a pasted or chosen file is a theme
 * this app can paint. It returns a patch rather than writing settings, so the
 * parser stays plain data and the page owns the one write.
 */
import type { AppSettings } from '@shared/types'
import { CUSTOM_THEME_ID, DEFAULT_THEME_ID, findThemePreset } from '@shared/theme-presets'

export type ThemeImportPatch = Partial<Pick<AppSettings,
  'theme' | 'themePreset' | 'accentColor' | 'customBg' | 'customFg' | 'themeTone' | 'fontFamily'
>>

export type ThemeImportResult =
  | { ok: true; patch: ThemeImportPatch }
  | { ok: false; error: 'json' | 'shape' }

const HEX_COLOR = /^#[0-9a-f]{6}$/i
const THEMES = new Set(['dark', 'light', 'system'])
const TONES = new Set(['neutral', 'contrast'])

/**
 * Turn a theme JSON into the settings it names.
 *
 * Only fields the app understands are read, and every value is checked against
 * the choices the Appearance page offers. A JSON with nothing usable in it is a
 * shape error, not a silent no-op. `default` clears the colors like the Default
 * row does; colors without a preset make a custom theme, the same rule the
 * color pickers follow.
 */
export function parseThemeJson(text: string): ThemeImportResult {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, error: 'json' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'shape' }
  }
  const source = parsed as Record<string, unknown>
  const patch: ThemeImportPatch = {}
  let fields = 0
  let presetNamed = false
  let defaultNamed = false

  if (typeof source.theme === 'string' && THEMES.has(source.theme)) {
    patch.theme = source.theme as NonNullable<AppSettings['theme']>
    fields += 1
  }

  if (typeof source.themePreset === 'string') {
    const id = source.themePreset.trim()
    if (id === DEFAULT_THEME_ID) {
      // The Default row clears the preset and the colors it wrote.
      patch.themePreset = undefined
      patch.accentColor = undefined
      patch.customBg = undefined
      patch.customFg = undefined
      fields += 1
      presetNamed = true
      defaultNamed = true
    } else if (id === CUSTOM_THEME_ID || findThemePreset(id)) {
      patch.themePreset = id
      fields += 1
      presetNamed = true
    }
  }

  let namedColor = false
  for (const key of ['accentColor', 'customBg', 'customFg'] as const) {
    // The Default row clears the colours a previous theme wrote, so importing
    // `default` does the same even when the exported file carried them.
    if (defaultNamed) break
    const raw = source[key]
    if (typeof raw === 'string' && HEX_COLOR.test(raw.trim())) {
      patch[key] = raw.trim().toUpperCase()
      fields += 1
      namedColor = true
    }
  }

  if (typeof source.themeTone === 'string' && TONES.has(source.themeTone)) {
    patch.themeTone = source.themeTone
    fields += 1
  }

  if (typeof source.fontFamily === 'string') {
    const family = source.fontFamily.replace(/[\r\n\t]/g, '').trim()
    if (family && family.length <= 120) {
      patch.fontFamily = family
      fields += 1
    }
  }

  if (fields === 0) return { ok: false, error: 'shape' }
  if (!presetNamed && namedColor) patch.themePreset = CUSTOM_THEME_ID
  return { ok: true, patch }
}
