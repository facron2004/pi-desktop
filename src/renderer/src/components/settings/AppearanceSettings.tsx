import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Check, ChevronDown, ChevronRight, Copy, Download, Search, Upload, X } from 'lucide-react'
import {
  ACCENT_PRESETS,
  CUSTOM_THEME_ID,
  DEFAULT_THEME_ID,
  THEME_PRESETS,
  TONE_PRESETS,
  findThemePreset,
  presetPalette
} from '@shared/theme-presets'
import {
  FONT_SIZE_MAX_PX,
  FONT_SIZE_MIN_PX,
  fontScaleFromPx,
  fontScaleToPx
} from '@shared/font-scale'
import { useT } from '../../lib/i18n'
import { errorText } from '../../lib/ipc-error'
import { useIsDark } from '../../lib/theme'
import type { ThemeImportPatch } from '../../lib/theme-import'
import { useAppStore } from '../../store/useAppStore'
import { ColorField } from '../ColorPicker'
import { handleListboxTriggerKeyDown, Popover } from '../Popover'
import { Switch } from '../Switch'
import { SettingsSelect, type SettingsSelectOption } from './SettingsShared'
import { ThemeBrandMark } from './ThemeBrandMark'
import { ThemeImportDialog } from './ThemeImportDialog'

/** One accent as a solid chip, for the accent menu. */
function AccentSwatch({ color }: { color: string }) {
  return (
    <span
      className="appearance-swatch appearance-swatch--solid"
      style={{ background: color }}
      aria-hidden="true"
    />
  )
}

/** A pill's shape, shared by the three menus so they cannot drift apart. */
function MenuRow({
  label,
  selected,
  onPick,
  swatch,
  role = 'option'
}: {
  label: string
  selected: boolean
  onPick: () => void
  swatch?: ReactNode
  role?: 'option'
}) {
  return (
    <button
      type="button"
      role={role}
      aria-selected={selected}
      className="popover__item appearance-menu__item"
      data-selected={selected}
      onClick={onPick}
    >
      {swatch}
      <span className="popover__item-text">{label}</span>
      {selected ? <Check size={14} /> : null}
    </button>
  )
}

// Every label is an English key so `t()` can translate it; the English UI
// must never fall back to the Chinese names that used to live here.
const FONT_DISPLAY_NAMES: Record<string, string> = {
  system: 'System default',
  sans: 'Modern Sans',
  chinese: 'Chinese First',
  mono: 'Monospace Code',
  serif: 'Classic Serif',
  stepcode: 'StepCode (Geist)',
  'Microsoft YaHei': 'Microsoft YaHei',
  'Microsoft YaHei UI': 'Microsoft YaHei UI',
  SimSun: 'SimSun',
  NSimSun: 'NSimSun',
  SimHei: 'SimHei',
  KaiTi: 'KaiTi',
  FangSong: 'FangSong',
  DengXian: 'DengXian',
  'PingFang SC': 'PingFang SC',
  'PingFang SC Regular': 'PingFang SC Regular',
  'PingFang SC Medium': 'PingFang SC Medium',
  'PingFang SC Bold': 'PingFang SC Bold',
  'Hiragino Sans GB': 'Hiragino Sans GB',
  'Segoe UI': 'Segoe UI',
  'Cascadia Code': 'Cascadia Code',
  Consolas: 'Consolas',
  'JetBrains Mono': 'JetBrains Mono',
  'Fira Code': 'Fira Code',
  'Source Code Pro': 'Source Code Pro',
  Arial: 'Arial',
  'Helvetica Neue': 'Helvetica Neue',
  Inter: 'Inter',
  Roboto: 'Roboto'
}

function normalizeCssColor(value: string): string | null {
  if (!value) return null
  const shortHex = /^#([0-9a-f]{3})$/i.exec(value)
  if (shortHex) {
    return `#${shortHex[1]
      .split('')
      .map((char) => char + char)
      .join('')}`.toUpperCase()
  }
  if (/^#[0-9a-f]{6}$/i.test(value)) return value.toUpperCase()
  const rgb = /^rgba?\(\s*(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})/i.exec(value)
  if (!rgb) return null
  const hex = (part: string) => Math.min(255, Number(part)).toString(16).padStart(2, '0')
  return `#${hex(rgb[1])}${hex(rgb[2])}${hex(rgb[3])}`.toUpperCase()
}

const POPULAR_FONT_FAMILIES = [
  'Microsoft YaHei',
  'PingFang SC',
  'PingFang SC Regular',
  'PingFang SC Medium',
  'PingFang SC Bold',
  'Segoe UI',
  'Cascadia Code',
  'Consolas',
  'JetBrains Mono',
  'Fira Code',
  'DengXian',
  'SimHei',
  'KaiTi',
  'Arial',
  'Inter'
]

const ADVANCED_HIT_LABELS = [
  'Text size',
  'Diff layout',
  'Terminal font size',
  'Desktop notifications',
  'In-progress animation',
  'Reduce motion'
] as const

export function AppearanceSettings({
  revealHit
}: { revealHit?: { text: string; seq: number } } = {}) {
  const settings = useAppStore((state) => state.settings)
  const updateSettings = useAppStore((state) => state.updateSettings)
  const showToast = useAppStore((state) => state.showToast)
  const t = useT()
  const isDark = useIsDark()

  const [showAdvanced, setShowAdvanced] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  // The mode cards stay on the saved theme until the file answers. The pressed
  // card says so, and another theme write waits so the two cannot overwrite.
  const [pendingMode, setPendingMode] = useState<'system' | 'light' | 'dark' | null>(null)
  const [resetting, setResetting] = useState(false)
  // Text size, diff layout, the terminal size and the two switches share one
  // write. The pressed control says so; another one waits.
  const [savingKey, setSavingKey] = useState<string | null>(null)
  // The size is typed as pixels, so the field keeps a draft until it is
  // committed: typing "1" on the way to "15" must not paint a 1px app.
  const [fontSizeDraft, setFontSizeDraft] = useState(() =>
    String(fontScaleToPx(settings.fontScale))
  )
  const [fontSizeEditing, setFontSizeEditing] = useState(false)

  // Follow the saved scale whenever the reader is not typing — a reset, a
  // larger/smaller step from the launcher, or a write that failed and left the
  // setting where it was.
  useEffect(() => {
    if (!fontSizeEditing) setFontSizeDraft(String(fontScaleToPx(settings.fontScale)))
  }, [fontSizeEditing, savingKey, settings.fontScale])

  // Searching for a setting tucked inside Advanced must expand that section so
  // SettingsScreen's label lookup can scroll to and highlight the matched row.
  useEffect(() => {
    if (!revealHit?.text) return
    const needle = revealHit.text.trim()
    if (ADVANCED_HIT_LABELS.some((label) => label === needle || t(label) === needle)) {
      setShowAdvanced(true)
    }
  }, [revealHit, t])
  const [systemFonts, setSystemFonts] = useState<string[]>([])
  const [fontsLoading, setFontsLoading] = useState(true)
  const [fontQuery, setFontQuery] = useState('')
  const fontSearchRef = useRef<HTMLInputElement>(null)
  const [defaultColors, setDefaultColors] = useState(() => ({
    accent: isDark ? '#4C9AFF' : '#292929',
    bg: isDark ? '#16181D' : '#FFFFFF',
    fg: isDark ? '#F2F4F8' : '#242424'
  }))

  // The appearance page shows what is painted, so the "no custom theme" row
  // has to follow the live tokens when the theme (or the system theme) flips.
  useEffect(() => {
    // Read the values that are actually painted instead of assuming a preset.
    const rootStyle = window.getComputedStyle(document.documentElement)
    setDefaultColors({
      accent:
        normalizeCssColor(rootStyle.getPropertyValue('--accent').trim()) ??
        (isDark ? '#4C9AFF' : '#292929'),
      bg:
        normalizeCssColor(rootStyle.getPropertyValue('--surface-canvas').trim()) ??
        (isDark ? '#16181D' : '#FFFFFF'),
      fg:
        normalizeCssColor(rootStyle.getPropertyValue('--text-primary').trim()) ??
        (isDark ? '#F2F4F8' : '#242424')
    })
  }, [isDark, settings.accentColor, settings.customBg, settings.customFg, settings.themePreset])

  useEffect(() => {
    let active = true
    window.pi.app
      .getSystemFonts()
      .then((fonts) => {
        if (active && Array.isArray(fonts) && fonts.length > 0) {
          setSystemFonts(fonts)
        }
      })
      .catch(() => {})
      .finally(() => {
        if (active) setFontsLoading(false)
      })
    return () => {
      active = false
    }
  }, [])

  const currentPresetObj = findThemePreset(settings.themePreset)

  const effectiveAccent =
    settings.accentColor ?? currentPresetObj?.accent ?? defaultColors.accent

  const effectiveBg =
    settings.customBg ??
    (currentPresetObj ? presetPalette(currentPresetObj, isDark).bg : defaultColors.bg)

  const effectiveFg =
    settings.customFg ??
    (currentPresetObj ? presetPalette(currentPresetObj, isDark).fg : defaultColors.fg)

  const matchedAccentPreset = ACCENT_PRESETS.find(
    (p) => p.value.toLowerCase() === effectiveAccent.toLowerCase()
  )

  const progressAnimation = settings.progressAnimation === 'matrix' ? 'matrix' : 'dots'
  const toneValue = settings.themeTone === 'contrast' ? 'contrast' : 'neutral'
  const matchedTone = TONE_PRESETS.find((tone) => tone.id === toneValue)
  const currentFontVal = settings.fontFamily ?? 'system'
  const currentFontLabel = t(
    FONT_DISPLAY_NAMES[currentFontVal] ?? (currentFontVal === 'system' ? 'System default' : currentFontVal)
  )

  const themeIsCustom = settings.themePreset === CUSTOM_THEME_ID
  const themeLabel = currentPresetObj
    ? t(currentPresetObj.name)
    : themeIsCustom
      ? t('Custom')
      : t('Default')
  // Which menu row is ticked: `default` and `custom` are not presets.
  const themeMenuValue =
    currentPresetObj?.id ?? (themeIsCustom ? CUSTOM_THEME_ID : DEFAULT_THEME_ID)
  const accentLabel = matchedAccentPreset
    ? t(matchedAccentPreset.label)
    : settings.accentColor || currentPresetObj
      ? t('Custom')
      : t('Default')

  // Every row of the theme menu wears the mark of the product it is named
  // after, tinted with that theme's accent: two palettes side by side can no
  // longer read as two anonymous colour tiles. `default` and `custom` have no
  // product of their own, so they wear the two readings they stand for.
  const themeChoices = useMemo(() => {
    const rows: { value: string; label: string; accent: string }[] = [
      {
        value: DEFAULT_THEME_ID,
        label: t('Default'),
        accent: defaultColors.accent
      }
    ]
    for (const preset of THEME_PRESETS) {
      rows.push({
        value: preset.id,
        label: t(preset.name),
        accent: preset.accent
      })
    }
    rows.push({
      value: CUSTOM_THEME_ID,
      label: t('Custom'),
      accent: effectiveAccent
    })
    return rows
  }, [defaultColors, effectiveAccent, t])

  // The pill wears the same mark as the row it stands for.
  const themeMenuAccent =
    themeChoices.find((choice) => choice.value === themeMenuValue)?.accent ?? effectiveAccent

  const popularOnSystem = useMemo(() => {
    if (systemFonts.length === 0) return []
    return POPULAR_FONT_FAMILIES.filter((font) => systemFonts.includes(font))
  }, [systemFonts])

  const otherSystemFonts = useMemo(() => {
    if (systemFonts.length === 0) return []
    const popSet = new Set(POPULAR_FONT_FAMILIES)
    return systemFonts.filter((font) => !popSet.has(font))
  }, [systemFonts])

  const fontChoices = useMemo(() => {
    const normalize = (value: string) => value.toLowerCase().replace(/[\s_-]+/g, '')
    const needle = normalize(fontQuery)
    const labelOf = (font: string) => t(FONT_DISPLAY_NAMES[font] ?? font)
    const matches = (value: string, label: string) =>
      !needle || normalize(value).includes(needle) || normalize(label).includes(needle)
    const choices: { value: string; label: string; group: string }[] = []
    const systemLabel = t(FONT_DISPLAY_NAMES.system)
    if (matches('system', systemLabel)) {
      choices.push({ value: 'system', label: systemLabel, group: '' })
    }
    // The named presets are stored as ids (`stepcode`, `sans`, …), not as an
    // installed family name, so the platform list below can never offer them.
    // They used to be pushed only when the font probe failed, which left every
    // one of them unreachable on a machine where the probe worked.
    const presetGroup = t('Presets')
    const presets = [
      ['stepcode', t('StepCode (Geist)')],
      ['sans', t('Modern Sans')],
      ['chinese', t('Chinese First')],
      ['mono', t('Monospace Code')],
      ['serif', t('Classic Serif')]
    ] as const
    for (const [value, label] of presets) {
      if (matches(value, label)) choices.push({ value, label, group: presetGroup })
    }
    const recommended = t('Recommended')
    for (const font of popularOnSystem) {
      const label = labelOf(font)
      if (matches(font, label)) choices.push({ value: font, label, group: recommended })
    }
    if (otherSystemFonts.length > 0) {
      const group = `${t('System Fonts')} (${systemFonts.length})`
      for (const font of otherSystemFonts) {
        const label = labelOf(font)
        if (matches(font, label)) choices.push({ value: font, label, group })
      }
    }
    if (
      currentFontVal !== 'system' &&
      !popularOnSystem.includes(currentFontVal) &&
      !otherSystemFonts.includes(currentFontVal) &&
      !choices.some((choice) => choice.value === currentFontVal) &&
      matches(currentFontVal, currentFontLabel)
    ) {
      choices.push({ value: currentFontVal, label: currentFontLabel, group: '' })
    }
    return choices
  }, [
    currentFontLabel,
    currentFontVal,
    fontQuery,
    otherSystemFonts,
    popularOnSystem,
    settings.language,
    systemFonts.length,
    t
  ])

  const terminalSizeOptions: SettingsSelectOption[] = [
    { value: '', label: t('Follow app text size') },
    ...[11, 12, 13, 14, 16, 18].map((size) => ({ value: String(size), label: `${size} px` }))
  ]
  if (
    settings.terminalFontSize &&
    !terminalSizeOptions.some((option) => option.value === String(settings.terminalFontSize))
  ) {
    terminalSizeOptions.push({
      value: String(settings.terminalFontSize),
      label: `${settings.terminalFontSize} px`
    })
  }

  const handleModeChange = (mode: 'system' | 'light' | 'dark') => {
    if (pendingMode || resetting || savingKey) return
    const nextDark =
      mode === 'dark' ||
      (mode === 'system' &&
        typeof window !== 'undefined' &&
        window.matchMedia('(prefers-color-scheme: dark)').matches)

    // With no preset chosen, changing the mode must only change the mode:
    // writing the old ChatGPT colours here is what made the dialog lie.
    const preset = findThemePreset(settings.themePreset)
    const palette = preset ? presetPalette(preset, nextDark) : null
    setPendingMode(mode)
    void updateSettings(
      preset && palette
        ? { theme: mode, accentColor: preset.accent, customBg: palette.bg, customFg: palette.fg }
        : { theme: mode }
    )
      .catch((error) => showToast(t(errorText(error)), 'error'))
      .finally(() => setPendingMode((current) => (current === mode ? null : current)))
  }

  const handlePresetChange = (presetId: string) => {
    if (presetId === DEFAULT_THEME_ID) {
      saveChoice('theme', {
        themePreset: undefined,
        accentColor: undefined,
        customBg: undefined,
        customFg: undefined
      })
      return
    }
    if (presetId === CUSTOM_THEME_ID) {
      saveChoice('theme', { themePreset: CUSTOM_THEME_ID })
      return
    }
    const preset = findThemePreset(presetId)
    if (!preset) return
    const palette = presetPalette(preset, isDark)
    saveChoice('theme', {
      themePreset: preset.id,
      accentColor: preset.accent,
      customBg: palette.bg,
      customFg: palette.fg
    })
  }

  const applyImportedTheme = async (patch: ThemeImportPatch): Promise<boolean> => {
    try {
      await updateSettings(patch)
      setImportOpen(false)
      showToast(t('Theme imported'))
      return true
    } catch (error) {
      showToast(t(errorText(error)), 'error')
      return false
    }
  }

  const handleResetDefaults = () => {
    if (pendingMode || resetting || savingKey) return
    setResetting(true)
    void updateSettings({
      theme: 'dark',
      themePreset: undefined,
      themeTone: 'neutral',
      accentColor: undefined,
      customBg: undefined,
      customFg: undefined,
      fontFamily: 'system',
      fontScale: 1,
      diffSplit: false
    })
      .then(() => showToast(t('Appearance reset to defaults')))
      .catch((error) => showToast(t(errorText(error)), 'error'))
      .finally(() => setResetting(false))
  }

  const saveChoice = (key: string, patch: Parameters<typeof updateSettings>[0]) => {
    if (pendingMode || resetting || savingKey) return
    setSavingKey(key)
    void updateSettings(patch)
      .catch((error) => showToast(t(errorText(error)), 'error'))
      .finally(() => setSavingKey((current) => (current === key ? null : current)))
  }

  /** Clamp a typed pixel size, put it in the field, and write it if it moved. */
  const commitFontSize = () => {
    const raw = fontSizeDraft.trim()
    const parsed = raw ? Math.round(Number(raw)) : Number.NaN
    const px = Number.isFinite(parsed)
      ? Math.min(FONT_SIZE_MAX_PX, Math.max(FONT_SIZE_MIN_PX, parsed))
      : fontScaleToPx(settings.fontScale)
    setFontSizeDraft(String(px))
    setFontSizeEditing(false)
    if (px === fontScaleToPx(settings.fontScale)) return
    saveChoice('font-scale', { fontScale: fontScaleFromPx(px) })
  }

  const copyThemeJson = async () => {
    const config = {
      theme: settings.theme,
      themePreset: settings.themePreset ?? 'default',
      accentColor: effectiveAccent,
      customBg: effectiveBg,
      customFg: effectiveFg,
      themeTone: settings.themeTone ?? 'neutral',
      fontFamily: settings.fontFamily ?? 'system'
    }
    try {
      await navigator.clipboard.writeText(JSON.stringify(config, null, 2))
      showToast(t('Theme copied to clipboard'))
    } catch {
      showToast(t('The clipboard is not available'), 'error')
    }
  }

  const exportThemeJson = () => {
    const config = {
      name: currentPresetObj?.name ?? (settings.themePreset === 'custom' ? 'Custom' : 'Default'),
      theme: settings.theme,
      themePreset: settings.themePreset ?? 'default',
      accentColor: effectiveAccent,
      customBg: effectiveBg,
      customFg: effectiveFg,
      themeTone: settings.themeTone ?? 'neutral',
      fontFamily: settings.fontFamily ?? 'system'
    }
    const blob = new Blob([JSON.stringify(config, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `pi-theme-${config.themePreset}.json`
    a.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  return (
    <div className="appearance-container">
      {/* The page's own title is drawn by the settings screen; the subtitle is
          the lead the page keeps. */}
      <div className="appearance-subtitle">{t('Visual style')}</div>

      {/* 模式选择卡片 */}
      <div className="appearance-card appearance-card--mode">
        <div className="appearance-row__label">{t('Mode')}</div>
        <div className="appearance-mode-picker" role="group" aria-label={t('Mode')}>
          {/* 跟随系统 */}
          <button
            type="button"
            className="appearance-mode-btn"
            data-active={settings.theme === 'system'}
            aria-pressed={settings.theme === 'system'}
            aria-busy={pendingMode === 'system' || undefined}
            disabled={pendingMode !== null || resetting || savingKey !== null}
            onClick={() => handleModeChange('system')}
            title={pendingMode === 'system' ? `${t('System')} · ${t('Updating…')}` : t('System')}
            aria-label={pendingMode === 'system' ? `${t('System')} · ${t('Updating…')}` : t('System')}
          >
            <div className="mini-preview-system">
              <div className="mini-preview-system__left">
                <div className="mini-line mini-line--top-light" />
                <div className="mini-line mini-line--text-light" />
                <div className="mini-line mini-line--text-light" style={{ width: '60%' }} />
              </div>
              <div className="mini-preview-system__right">
                <div className="mini-line mini-line--top-dark" />
                <div className="mini-line mini-line--accent" />
                <div className="mini-line mini-line--text-dark" style={{ width: '70%' }} />
              </div>
            </div>
          </button>

          {/* 浅色模式 */}
          <button
            type="button"
            className="appearance-mode-btn"
            data-active={settings.theme === 'light'}
            aria-pressed={settings.theme === 'light'}
            aria-busy={pendingMode === 'light' || undefined}
            disabled={pendingMode !== null || resetting || savingKey !== null}
            onClick={() => handleModeChange('light')}
            title={pendingMode === 'light' ? `${t('Light')} · ${t('Updating…')}` : t('Light')}
            aria-label={pendingMode === 'light' ? `${t('Light')} · ${t('Updating…')}` : t('Light')}
          >
            <div className="mini-preview-light">
              <div className="mini-line mini-line--top-light" />
              <div className="mini-line mini-line--text-light" />
              <div className="mini-line mini-line--accent" />
              <div className="mini-line mini-line--text-light" style={{ width: '65%' }} />
            </div>
          </button>

          {/* 深色模式 */}
          <button
            type="button"
            className="appearance-mode-btn"
            data-active={settings.theme === 'dark'}
            aria-pressed={settings.theme === 'dark'}
            aria-busy={pendingMode === 'dark' || undefined}
            disabled={pendingMode !== null || resetting || savingKey !== null}
            onClick={() => handleModeChange('dark')}
            title={pendingMode === 'dark' ? `${t('Dark')} · ${t('Updating…')}` : t('Dark')}
            aria-label={pendingMode === 'dark' ? `${t('Dark')} · ${t('Updating…')}` : t('Dark')}
          >
            <div className="mini-preview-dark">
              <div className="mini-line mini-line--top-dark" />
              <div className="mini-line mini-line--text-dark" />
              <div className="mini-line mini-line--accent" />
              <div className="mini-line mini-line--text-dark" style={{ width: '65%' }} />
            </div>
          </button>
        </div>
      </div>

      {/* 视觉配置详情卡片 */}
      <div className="appearance-card appearance-group-card">
        {/* 主题 */}
        <div className="appearance-row">
          <div className="appearance-row__label">{t('Theme')}</div>
          <div className="appearance-row__right">
            <button
              type="button"
              className="appearance-action-btn"
              title={t('Import theme')}
              aria-label={t('Import theme')}
              onClick={() => setImportOpen(true)}
            >
              <Upload size={14} />
            </button>
            <button
              type="button"
              className="appearance-action-btn"
              title={t('Export theme')}
              aria-label={t('Export theme')}
              onClick={exportThemeJson}
            >
              <Download size={14} />
            </button>
            <button
              type="button"
              className="appearance-action-btn"
              title={t('Copy theme')}
              aria-label={t('Copy theme')}
              onClick={() => void copyThemeJson()}
            >
              <Copy size={14} />
            </button>
            <Popover
              align="right"
              width={244}
              className="appearance-menu"
              renderTrigger={({ open, toggle }) => (
                <button
                  type="button"
                  className="appearance-select-pill"
                  aria-label={
                    pendingMode || savingKey === 'theme'
                      ? `${t('Theme')} · ${t('Updating…')}`
                      : t('Theme')
                  }
                  aria-haspopup="listbox"
                  aria-expanded={open}
                  aria-busy={pendingMode !== null || savingKey === 'theme' || undefined}
                  disabled={pendingMode !== null || resetting || savingKey !== null}
                  onClick={() => { if (!pendingMode && !resetting && !savingKey) toggle() }}
                  onKeyDown={(event) => {
                    if (!pendingMode && !resetting && !savingKey) {
                      handleListboxTriggerKeyDown(event, open, toggle)
                    }
                  }}
                >
                  <ThemeBrandMark theme={themeMenuValue} color={themeMenuAccent} />
                  <span className="appearance-select-pill__label">{themeLabel}</span>
                  <ChevronDown size={13} className="appearance-select-pill__chevron" />
                </button>
              )}
            >
              {(close) => (
                <div className="appearance-menu__list" role="listbox" aria-label={t('Theme')}>
                  {themeChoices.map((choice) => (
                    <MenuRow
                      key={choice.value}
                      label={choice.label}
                      selected={choice.value === themeMenuValue}
                      swatch={
                        <ThemeBrandMark theme={choice.value} color={choice.accent} />
                      }
                      onPick={() => {
                        handlePresetChange(choice.value)
                        close()
                      }}
                    />
                  ))}
                </div>
              )}
            </Popover>
          </div>
        </div>

        {/* 强调色 */}
        <div className="appearance-row">
          <div className="appearance-row__label">{t('Accent color')}</div>
          <div className="appearance-row__right">
            <Popover
              align="right"
              width={244}
              className="appearance-menu"
              renderTrigger={({ open, toggle }) => (
                <button
                  type="button"
                  className="appearance-select-pill"
                  aria-label={
                    savingKey === 'accent'
                      ? `${t('Accent color')} · ${t('Updating…')}`
                      : t('Accent color')
                  }
                  aria-haspopup="listbox"
                  aria-expanded={open}
                  aria-busy={savingKey === 'accent' || undefined}
                  disabled={pendingMode !== null || resetting || savingKey !== null}
                  onClick={() => {
                    if (!pendingMode && !resetting && !savingKey) toggle()
                  }}
                  onKeyDown={(event) => {
                    if (!pendingMode && !resetting && !savingKey) {
                      handleListboxTriggerKeyDown(event, open, toggle)
                    }
                  }}
                >
                  <AccentSwatch color={effectiveAccent} />
                  <span>{accentLabel}</span>
                  <ChevronDown size={13} className="appearance-select-pill__chevron" />
                </button>
              )}
            >
              {(close) => (
                <div className="appearance-menu__list" role="listbox" aria-label={t('Accent color')}>
                  {ACCENT_PRESETS.map((preset) => {
                    const isCustomRow = preset.value === CUSTOM_THEME_ID
                    const selected = isCustomRow
                      ? !matchedAccentPreset
                      : matchedAccentPreset?.value === preset.value
                    return (
                      <MenuRow
                        key={preset.value}
                        label={t(preset.label)}
                        selected={selected}
                        swatch={<AccentSwatch color={isCustomRow ? effectiveAccent : preset.value} />}
                        onPick={() => {
                          if (!isCustomRow) {
                            saveChoice('accent', {
                              accentColor: preset.value,
                              themePreset: CUSTOM_THEME_ID
                            })
                          }
                          close()
                        }}
                      />
                    )
                  })}
                </div>
              )}
            </Popover>
            <ColorField
              label={t('Accent color')}
              value={effectiveAccent}
              onChange={(hex) => {
                if (pendingMode || resetting || savingKey) return
                void updateSettings({ accentColor: hex, themePreset: 'custom' }).catch((error) =>
                  showToast(t(errorText(error)), 'error')
                )
              }}
            />
          </div>
        </div>

        {/* 背景 */}
        <div className="appearance-row">
          <div className="appearance-row__label">{t('Background')}</div>
          <div className="appearance-row__right">
            <ColorField
              label={t('Background')}
              value={effectiveBg}
              onChange={(hex) => {
                if (pendingMode || resetting || savingKey) return
                void updateSettings({ customBg: hex, themePreset: 'custom' }).catch((error) =>
                  showToast(t(errorText(error)), 'error')
                )
              }}
            />
          </div>
        </div>

        {/* 前景 */}
        <div className="appearance-row">
          <div className="appearance-row__label">{t('Foreground')}</div>
          <div className="appearance-row__right">
            <ColorField
              label={t('Foreground')}
              value={effectiveFg}
              onChange={(hex) => {
                if (pendingMode || resetting || savingKey) return
                void updateSettings({ customFg: hex, themePreset: 'custom' }).catch((error) =>
                  showToast(t(errorText(error)), 'error')
                )
              }}
            />
          </div>
        </div>

        {/* 色调 */}
        <div className="appearance-row">
          <div className="appearance-row__label">{t('Tone')}</div>
          <div className="appearance-row__right">
            <Popover
              align="right"
              width={220}
              className="appearance-menu"
              renderTrigger={({ open, toggle }) => (
                <button
                  type="button"
                  className="appearance-select-pill"
                  aria-label={savingKey === 'tone' ? `${t('Tone')} · ${t('Updating…')}` : t('Tone')}
                  aria-haspopup="listbox"
                  aria-expanded={open}
                  aria-busy={savingKey === 'tone' || undefined}
                  disabled={pendingMode !== null || resetting || savingKey !== null}
                  onClick={() => {
                    if (!pendingMode && !resetting && !savingKey) toggle()
                  }}
                  onKeyDown={(event) => {
                    if (!pendingMode && !resetting && !savingKey) {
                      handleListboxTriggerKeyDown(event, open, toggle)
                    }
                  }}
                >
                  <span>{t(matchedTone?.label ?? 'Default')}</span>
                  <ChevronDown size={13} className="appearance-select-pill__chevron" />
                </button>
              )}
            >
              {(close) => (
                <div className="appearance-menu__list" role="listbox" aria-label={t('Tone')}>
                  {TONE_PRESETS.map((tone) => (
                    <MenuRow
                      key={tone.id}
                      label={t(tone.label)}
                      selected={tone.id === toneValue}
                      onPick={() => {
                        saveChoice('tone', { themeTone: tone.id })
                        close()
                      }}
                    />
                  ))}
                </div>
              )}
            </Popover>
          </div>
        </div>

        {/* 字体 */}
        <div className="appearance-row">
          <div className="appearance-row__label">{t('Font')}</div>
          <div className="appearance-row__right">
            <Popover
              align="right"
              width={280}
              className="font-menu-popover"
              renderTrigger={({ open, toggle }) => (
                <button
                  type="button"
                  className="appearance-select-pill"
                  aria-label={savingKey === 'font' ? `${t('Font')} · ${t('Updating…')}` : t('Font')}
                  aria-haspopup="listbox"
                  aria-expanded={open}
                  aria-busy={savingKey === 'font' || undefined}
                  disabled={pendingMode !== null || resetting || savingKey !== null}
                  onClick={(event) => {
                    if (pendingMode || resetting || savingKey) return
                    if (!open) setFontQuery('')
                    toggle(event)
                  }}
                  onKeyDown={(event) => {
                    if (pendingMode || resetting || savingKey) return
                    if (!open && (event.key === 'ArrowDown' || event.key === 'ArrowUp') && !event.altKey && !event.ctrlKey && !event.metaKey) {
                      setFontQuery('')
                    }
                    handleListboxTriggerKeyDown(event, open, toggle)
                  }}
                >
                  <span>{currentFontLabel}</span>
                  <ChevronDown size={13} className="appearance-select-pill__chevron" />
                </button>
              )}
            >
              {(close) => {
                let lastGroup = ''
                return (
                  <div
                    className="font-menu"
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing || event.keyCode === 229) return
                      if (
                        event.key === '/' &&
                        !event.ctrlKey &&
                        !event.metaKey &&
                        !event.altKey &&
                        !event.shiftKey
                      ) {
                        const target = event.target as HTMLElement | null
                        if (
                          !target ||
                          !target.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]')
                        ) {
                          event.preventDefault()
                          event.stopPropagation()
                          fontSearchRef.current?.focus()
                          fontSearchRef.current?.select()
                          return
                        }
                      }
                      if (event.key === 'Escape' && fontQuery) {
                        event.preventDefault()
                        event.stopPropagation()
                        setFontQuery('')
                        event.currentTarget.querySelector<HTMLInputElement>('.font-menu__search input')?.focus()
                      }
                    }}
                  >
                    <div className="font-menu__search">
                      <Search size={13} />
                      <input
                        ref={fontSearchRef}
                        autoFocus
                        data-escape-clears=""
                        value={fontQuery}
                        placeholder={t('Search fonts')}
                        aria-label={t('Search fonts')}
                        onChange={(event) => setFontQuery(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.nativeEvent.isComposing || event.keyCode === 229) return
                          if (event.key === 'Escape' && fontQuery) {
                            event.preventDefault()
                            event.stopPropagation()
                            setFontQuery('')
                            return
                          }
                          if (event.key === 'ArrowDown') {
                            event.preventDefault()
                            const list = event.currentTarget.closest('.font-menu')?.querySelector<HTMLElement>('.font-menu__list')
                            const target =
                              (!fontQuery ? list?.querySelector<HTMLButtonElement>('.popover__item[data-selected="true"]') : null) ??
                              list?.querySelector<HTMLButtonElement>('.popover__item')
                            target?.focus()
                            target?.scrollIntoView({ block: 'nearest' })
                            return
                          }
                          if (event.key === 'ArrowUp') {
                            event.preventDefault()
                            const list = event.currentTarget.closest('.font-menu')?.querySelector<HTMLElement>('.font-menu__list')
                            const items = list?.querySelectorAll<HTMLButtonElement>('.popover__item')
                            const target = items && items.length > 0 ? items[items.length - 1] : null
                            target?.focus()
                            target?.scrollIntoView({ block: 'nearest' })
                            return
                          }
                          if (event.key === 'Enter' && fontChoices.length > 0) {
                            event.preventDefault()
                            saveChoice('font', { fontFamily: fontChoices[0].value })
                            close()
                          }
                        }}
                      />
                      {fontQuery ? (
                        <button
                          type="button"
                          className="font-menu__clear"
                          aria-label={t('Clear the filter')}
                          title={t('Clear the filter')}
                          onClick={() => {
                            setFontQuery('')
                            fontSearchRef.current?.focus()
                          }}
                        >
                          <X size={12} />
                        </button>
                      ) : null}
                    </div>
                    <div
                      className="font-menu__list" role="listbox" aria-label={t('Font')}
                      onKeyDown={(event) => {
                        if (event.altKey || event.ctrlKey || event.metaKey) return
                        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
                        const items = [
                          ...(event.currentTarget.querySelectorAll<HTMLButtonElement>(
                            '.font-menu__item:not(:disabled)'
                          ) ?? [])
                        ]
                        if (!items.length) return
                        const active = document.activeElement
                        const index = items.indexOf(active as HTMLButtonElement)
                        event.preventDefault()
                        event.stopPropagation()
                        if (event.key === 'ArrowUp' && index <= 0) {
                          event.currentTarget
                            .closest('.font-menu')
                            ?.querySelector<HTMLInputElement>('.font-menu__search input')
                            ?.focus()
                          return
                        }
                        const next =
                          event.key === 'Home'
                            ? 0
                            : event.key === 'End'
                              ? items.length - 1
                              : event.key === 'ArrowDown'
                                ? Math.min(items.length - 1, Math.max(0, index + 1))
                                : Math.max(0, index - 1)
                        items[next]?.focus()
                        items[next]?.scrollIntoView({ block: 'nearest' })
                      }}
                    >
                      {fontsLoading ? (
                        <div className="font-menu__empty" role="status">{t('Loading fonts…')}</div>
                      ) : null}
                      {fontChoices.length === 0 && !fontsLoading ? (
                        <div className="font-menu__empty">
                          {t('No matching fonts')}
                        </div>
                      ) : (
                        fontChoices.map((choice) => {
                          const header =
                            choice.group && choice.group !== lastGroup ? (
                              <div className="popover__label" key={`group-${choice.group}`}>
                                {choice.group}
                              </div>
                            ) : null
                          lastGroup = choice.group
                          const selected = choice.value === currentFontVal
                          return (
                            <div key={choice.value}>
                              {header}
                              <button
                                type="button"
                                role="option"
                                aria-selected={selected}
                                className="popover__item font-menu__item"
                                data-selected={selected}
                                onClick={() => {
                                  saveChoice('font', { fontFamily: choice.value })
                                  close()
                                }}
                              >
                                <span className="popover__item-text">{choice.label}</span>
                                {selected ? <Check size={14} /> : null}
                              </button>
                            </div>
                          )
                        })
                      )}
                    </div>
                  </div>
                )
              }}
            </Popover>
          </div>
        </div>
      </div>

      {/* 高级选项：标题行右端就是重置，展开后所有行落在同一张卡片里。 */}
      <div className="appearance-advanced">
        <div className="appearance-advanced__head">
          <button
            type="button"
            className="appearance-advanced__toggle"
            aria-expanded={showAdvanced}
            onClick={() => setShowAdvanced((v) => !v)}
          >
            <span>{t('Advanced')}</span>
            {showAdvanced ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          </button>
          <button
            type="button"
            className="appearance-text-btn appearance-text-btn--reset"
            disabled={resetting || pendingMode !== null || savingKey !== null}
            aria-busy={resetting || undefined}
            onClick={handleResetDefaults}
          >
            {t(resetting ? 'Resetting…' : 'Reset to default settings')}
          </button>
        </div>

        {showAdvanced ? (
          <div className="appearance-card appearance-advanced__card">
            <div className="settings-item-row settings-item-row--fixed-control">
              <div className="settings-item-row__info">
                <span className="settings-item-row__title">{t('Text size')}</span>
                <span className="settings-item-row__desc">
                  {savingKey === 'font-scale'
                    ? t('Updating…')
                    : t('The size of text across the app.')}
                </span>
              </div>
              <span
                className="appearance-size-field"
                aria-busy={savingKey === 'font-scale' || undefined}
              >
                <input
                  type="number"
                  inputMode="numeric"
                  min={FONT_SIZE_MIN_PX}
                  max={FONT_SIZE_MAX_PX}
                  step={1}
                  value={fontSizeDraft}
                  aria-label={t('Text size')}
                  title={`${FONT_SIZE_MIN_PX}–${FONT_SIZE_MAX_PX} px`}
                  disabled={pendingMode !== null || resetting || savingKey !== null}
                  onFocus={() => setFontSizeEditing(true)}
                  onChange={(event) => {
                    setFontSizeEditing(true)
                    setFontSizeDraft(event.target.value)
                  }}
                  onBlur={commitFontSize}
                  onKeyDown={(event) => {
                    if (event.key !== 'Enter') return
                    event.preventDefault()
                    event.currentTarget.blur()
                  }}
                />
                <span className="appearance-size-field__unit" aria-hidden="true">
                  px
                </span>
              </span>
            </div>

            <div className="settings-item-row settings-item-row--fixed-control">
              <div className="settings-item-row__info">
                <span className="settings-item-row__title">{t('Diff layout')}</span>
                <span className="settings-item-row__desc">
                  {t('Show changes in one column, or old and new side by side.')}
                </span>
              </div>
              <div className="segmented" role="group" aria-label={t('Diff layout')}>
                <button
                  type="button"
                  aria-pressed={!settings.diffSplit}
                  data-active={!settings.diffSplit}
                  aria-busy={savingKey === 'diff:unified' || undefined}
                  disabled={pendingMode !== null || resetting || savingKey !== null}
                  onClick={() => saveChoice('diff:unified', { diffSplit: false })}
                >
                  {savingKey === 'diff:unified' ? `${t('Unified')} · ${t('Updating…')}` : t('Unified')}
                </button>
                <button
                  type="button"
                  aria-pressed={settings.diffSplit === true}
                  data-active={settings.diffSplit === true}
                  aria-busy={savingKey === 'diff:split' || undefined}
                  disabled={pendingMode !== null || resetting || savingKey !== null}
                  onClick={() => saveChoice('diff:split', { diffSplit: true })}
                >
                  {savingKey === 'diff:split' ? `${t('Side by side')} · ${t('Updating…')}` : t('Side by side')}
                </button>
              </div>
            </div>

            <div className="settings-item-row settings-item-row--fixed-control">
              <div className="settings-item-row__info">
                <span className="settings-item-row__title">{t('Terminal font size')}</span>
                <span className="settings-item-row__desc">
                  {savingKey === 'terminal'
                    ? t('Updating…')
                    : t('The terminal’s text size. Follow app text size keeps it in step with the appearance scale.')}
                </span>
              </div>
              <SettingsSelect
                label={savingKey === 'terminal' ? `${t('Terminal font size')} · ${t('Updating…')}` : t('Terminal font size')}
                value={settings.terminalFontSize ? String(settings.terminalFontSize) : ''}
                options={terminalSizeOptions}
                busy={savingKey === 'terminal'}
                disabled={pendingMode !== null || resetting || savingKey !== null}
                onChange={(value) =>
                  saveChoice('terminal', { terminalFontSize: value ? Number(value) : undefined })
                }
                menuWidth={200}
              />
            </div>

            <div className="settings-item-row settings-item-row--fixed-control">
              <div className="settings-item-row__info">
                <span className="settings-item-row__title">{t('Desktop notifications')}</span>
                <span className="settings-item-row__desc">
                  {savingKey === 'notifications'
                    ? t('Updating…')
                    : t(
                        'Notify when Pi finishes a turn or needs confirmation while the window is in the background.'
                      )}
                </span>
              </div>
              <Switch
                checked={settings.desktopNotifications !== false}
                busy={savingKey === 'notifications'}
                disabled={pendingMode !== null || resetting || savingKey !== null}
                onChange={(value) => saveChoice('notifications', { desktopNotifications: value })}
                label={
                  savingKey === 'notifications'
                    ? `${t('Desktop notifications')} · ${t('Updating…')}`
                    : t('Desktop notifications')
                }
              />
            </div>

            <div className="settings-item-row settings-item-row--fixed-control">
              <div className="settings-item-row__info">
                <span className="settings-item-row__title">{t('In-progress animation')}</span>
                <span className="settings-item-row__desc">
                  {savingKey?.startsWith('progress:')
                    ? t('Updating…')
                    : t('The running mark beside a conversation in the sidebar.')}
                </span>
              </div>
              <div className="segmented" role="group" aria-label={t('In-progress animation')}>
                <button
                  type="button"
                  aria-pressed={progressAnimation === 'dots'}
                  data-active={progressAnimation === 'dots'}
                  aria-busy={savingKey === 'progress:dots' || undefined}
                  disabled={pendingMode !== null || resetting || savingKey !== null}
                  onClick={() => saveChoice('progress:dots', { progressAnimation: 'dots' })}
                >
                  {savingKey === 'progress:dots'
                    ? `${t('Dots')} · ${t('Updating…')}`
                    : t('Dots')}
                </button>
                <button
                  type="button"
                  aria-pressed={progressAnimation === 'matrix'}
                  data-active={progressAnimation === 'matrix'}
                  aria-busy={savingKey === 'progress:matrix' || undefined}
                  disabled={pendingMode !== null || resetting || savingKey !== null}
                  onClick={() => saveChoice('progress:matrix', { progressAnimation: 'matrix' })}
                >
                  {savingKey === 'progress:matrix'
                    ? `${t('Matrix')} · ${t('Updating…')}`
                    : t('Matrix')}
                </button>
              </div>
            </div>

            <div className="settings-item-row settings-item-row--fixed-control">
              <div className="settings-item-row__info">
                <span className="settings-item-row__title">{t('Reduce motion')}</span>
                <span className="settings-item-row__desc">
                  {savingKey === 'motion'
                    ? t('Updating…')
                    : t('Keep animations and smooth scrolling still. Off follows the system preference.')}
                </span>
              </div>
              <Switch
                checked={settings.reduceMotion === true}
                busy={savingKey === 'motion'}
                disabled={pendingMode !== null || resetting || savingKey !== null}
                onChange={(value) => saveChoice('motion', { reduceMotion: value })}
                label={
                  savingKey === 'motion'
                    ? `${t('Reduce motion')} · ${t('Updating…')}`
                    : t('Reduce motion')
                }
              />
            </div>
          </div>
        ) : null}
      </div>

      {importOpen ? (
        <ThemeImportDialog
          onCancel={() => setImportOpen(false)}
          onApply={applyImportedTheme}
        />
      ) : null}
    </div>
  )
}
