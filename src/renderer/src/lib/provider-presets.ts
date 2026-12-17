import type { ProviderApi, ProviderPreset } from '@shared/providers'

export const PROVIDER_API_LABELS: Record<ProviderApi, string> = {
  'openai-completions': 'Chat Completions',
  'openai-responses': 'Responses',
  'anthropic-messages': 'Messages',
  'google-generative-ai': 'Gemini'
}

export interface ProviderPresetOption {
  /** Stable identity of one endpoint and API format. */
  key: string
  label: string
  preset: ProviderPreset
}

export function presetKey(preset: ProviderPreset): string {
  return `${preset.id}\n${preset.api}\n${preset.baseUrl}`
}

export function sameBaseUrl(a: string, b: string): boolean {
  return a.trim().replace(/\/+$/, '') === b.trim().replace(/\/+$/, '')
}

/** What a new draft starts as, and what leaving a preset returns to. */
export const BLANK_CONNECTION = {
  name: '',
  api: 'openai-completions' as ProviderApi,
  baseUrl: '',
  models: [],
  selectedModel: ''
}

/**
 * Whether a preset wrote anything into this draft. Choosing an endpoint fills
 * the name, format, address and models, and those belong to that endpoint —
 * the custom form must not open carrying a provider the reader never typed.
 */
export function hasPresetContent(draft: { name: string; baseUrl: string; models: readonly unknown[] }): boolean {
  return Boolean(draft.name.trim() || draft.baseUrl.trim() || draft.models.length)
}

/**
 * The rows of the preset picker. The address is not part of the label: choosing
 * a row fills the connection, so the line only has to name the provider. A name
 * Pi lists for several API formats — GitHub Copilot serves three, OpenCode four
 * — keeps the format in parentheses, because those rows would otherwise be one
 * label the reader cannot aim at.
 */
export function presetOptions(presets: ProviderPreset[]): ProviderPresetOption[] {
  const names = new Map<string, number>()
  for (const preset of presets) names.set(preset.name, (names.get(preset.name) ?? 0) + 1)
  return presets.map(preset => ({
    key: presetKey(preset),
    preset,
    label: (names.get(preset.name) ?? 0) > 1
      ? `${preset.name} (${PROVIDER_API_LABELS[preset.api]})`
      : preset.name
  }))
}
