import { useEffect, useRef, useState } from 'react'
import { Check, ChevronRight, Eye, EyeOff, LoaderCircle, Wifi } from 'lucide-react'
import type { ProviderApi } from '@shared/providers'
import type { useProviders } from '../../hooks/useProviders'
import { useT } from '../../lib/i18n'
import { presetKey, presetOptions } from '../../lib/provider-presets'
import { SettingsSelect, type SettingsSelectOption } from '../settings/SettingsShared'
import { ModelList } from './ModelList'

/** A new provider starts on one of two doors; an existing one is always the full form. */
type SetupMode = 'preset' | 'custom'

/**
 * The selected provider's form, shown beside the provider list. It has no
 * Back control of its own: the pane's Cancel is the way out, and the page
 * owns the unsaved-changes question because switching rows is the same door.
 */
export function ProviderEditor({ controller, onCancel }: {
  controller: ReturnType<typeof useProviders>
  onCancel: () => void
}) {
  const { draft, busy, probe, error, change, applyPreset, clearPreset, patchModel, toggleModel, makeDefault, addModel, removeModel, fetchModels, test, save } = controller
  const t = useT()
  const [showKey, setShowKey] = useState(false)
  const [mode, setMode] = useState<SetupMode>('preset')
  // Which preset row was picked. It cannot be derived from the draft's address:
  // the reader may edit the Base URL, and the row they chose is still the row
  // that supplied the format and models.
  const [presetId, setPresetId] = useState('')
  const keyInput = useRef<HTMLInputElement>(null)
  // A revealed key must not stay visible after the editor moves to another provider.
  useEffect(() => {
    setShowKey(false)
    setMode('preset')
    setPresetId('')
  }, [draft?.id])
  if (!draft) return null
  const disabled = Boolean(busy)
  const locked = disabled || Boolean(draft.external)
  const canConnect = Boolean(draft.baseUrl && (draft.apiKey.trim() || draft.hasApiKey)) && !draft.external
  const presets = controller.presets
  const presetRows = presetOptions(presets)
  const selectedPreset = presetRows.find(row => row.key === presetId)?.preset
  const presetMode = !draft.id && presets.length > 0 && mode === 'preset'
  const apiOptions: SettingsSelectOption[] = [
    { value: 'openai-completions', label: 'OpenAI Chat Completions' },
    { value: 'openai-responses', label: 'OpenAI Responses' },
    { value: 'anthropic-messages', label: 'Anthropic Messages' },
    { value: 'google-generative-ai', label: 'Google Gemini' },
    ...(!['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'].includes(draft.api) && draft.external
      ? [{ value: draft.api, label: draft.api } satisfies SettingsSelectOption]
      : [])
  ]
  // Until a preset is chosen there is nothing to connect to; once it is, the
  // name and address are editable below the key rather than owned by the row.
  const connected = !presetMode || Boolean(selectedPreset)
  const pickPreset = (value: string) => {
    const preset = presetRows.find(row => row.key === value)?.preset
    if (!preset) return
    setPresetId(value)
    void applyPreset(preset)
    // The key is the only thing left to type, so the field it goes in takes the
    // keyboard once the preset has filled the rest.
    requestAnimationFrame(() => keyInput.current?.focus())
  }
  const canSave = (draft.external
    ? Boolean(draft.selectedModel.trim())
    : draft.models.some(model => model.enabled !== false && model.id.trim())) &&
    connected &&
    // The fields are inside a closed fold; a native `required` there would
    // block submit with a control the reader cannot see. The button gates them
    // instead, and the preset fills both before the fold can be opened.
    (!presetMode || Boolean(draft.name.trim() && draft.baseUrl.trim()))
  // A preset's models are already chosen; the footer only has to say when they
  // take effect. The form has more to explain when the reader built it by hand.
  const footerHint = presetMode
    ? 'After saving, new conversations can choose these models.'
    : 'Saves the provider. Only enabled models appear in the picker, and the default model is used for new conversations.'
  const defaultModel = draft.models.find(model => model.id === draft.selectedModel)
  const defaultModelName = defaultModel?.name?.trim() || defaultModel?.id
  const modelList = (
    <ModelList
      models={draft.models}
      selectedId={draft.selectedModel}
      external={Boolean(draft.external)}
      locked={locked}
      busy={disabled}
      fetching={busy === 'models'}
      canFetch={canConnect}
      onFetch={fetchModels}
      onAdd={addModel}
      onToggle={toggleModel}
      onMakeDefault={makeDefault}
      onRemove={removeModel}
      onPatch={patchModel}
    />
  )
  return (
    <form className="provider-editor" onSubmit={event => { event.preventDefault(); save() }}>
      <div className="provider-editor__body">
        {draft.external ? <p className="provider-notice">{t('This provider uses Pi-managed authentication. Choose a model here, or add an API-key provider for another endpoint.')}</p> : null}
        {!draft.id && presets.length ? (
          <div className="provider-setup">
            <div className="segmented provider-setup__tabs" role="group" aria-label={t('Provider setup')}>
              <button type="button" data-active={mode === 'preset'} aria-pressed={mode === 'preset'} disabled={disabled}
                onClick={() => setMode('preset')}>{t('Model provider')}</button>
              <button type="button" data-active={mode === 'custom'} aria-pressed={mode === 'custom'} disabled={disabled}
                onClick={() => { setMode('custom'); setPresetId(''); clearPreset() }}>{t('Custom model API')}</button>
            </div>
            {presetMode ? (
              <p className="provider-setup__lead">{t('Choose a provider from Pi’s built-in catalog, enter its API key, and it is ready to use.')}</p>
            ) : null}
          </div>
        ) : null}
        <section className="provider-connection" aria-label={t('Provider connection')}>
          {presetMode ? (
            // A native select opens the OS's own list, which carries none of the
            // app's menu surface. The settings picker is the app's listbox: one
            // quiet row when closed, a checked list of the catalog when open.
            <div className="field provider-preset__picker">
              <span className="field__label">{t('Provider')}</span>
              <SettingsSelect
                label={t('Provider')}
                value={selectedPreset ? presetKey(selectedPreset) : ''}
                placeholder={t('Choose a provider…')}
                options={presetRows.map(row => ({ value: row.key, label: row.label }))}
                className="provider-preset__select"
                menuWidth={300}
                disabled={disabled}
                onChange={pickPreset}
              />
            </div>
          ) : (
            <>
              <div className="provider-section-head"><h4>{t('Provider connection')}</h4></div>
              <div className="provider-form-grid">
                <label className="field"><span className="field__label">{t('Provider name')}</span>
                  <input className="input" required value={draft.name} disabled={locked} placeholder={t('e.g. My API provider')}
                    onChange={event => change({ name: event.target.value })} />
                </label>
                <div className="field"><span className="field__label">{t('API format')}</span>
                  <SettingsSelect
                    label={t('API format')}
                    value={draft.api}
                    options={apiOptions}
                    className="provider-api__select"
                    menuWidth={260}
                    disabled={locked}
                    onChange={value => change({ api: value as ProviderApi })}
                  />
                </div>
              </div>
              <label className="field"><span className="field__label">{t('Base URL')}</span>
                <input className="input" type="url" required={!draft.external} value={draft.baseUrl} disabled={locked}
                  placeholder="https://api.example.com/v1" spellCheck={false}
                  onChange={event => change({ baseUrl: event.target.value })} />
              </label>
            </>
          )}
          <label className="field"><span className="provider-field-label">{t('API Key')}{draft.hasApiKey ? <span className="provider-source">{t('Saved in Pi configuration')}</span> : null}</span>
            <span className="provider-key">
              <input ref={keyInput} className="input" type="text" data-masked={showKey ? 'false' : 'true'} required={!draft.hasApiKey && !draft.external} value={draft.apiKey} disabled={locked}
                autoComplete="off" spellCheck={false} placeholder={draft.hasApiKey && !draft.apiKey.trim() ? t('Leave blank to keep the saved key') : 'sk-…'}
                onChange={event => change({ apiKey: event.target.value })} />
              <button className="icon-btn provider-key__toggle" type="button" disabled={locked}
                aria-pressed={showKey} aria-label={t(showKey ? 'Hide API key' : 'Show API key')}
                onMouseDown={event => event.preventDefault()}
                onClick={() => setShowKey(value => !value)}>
                {showKey ? <EyeOff size={14} /> : <Eye size={14} />}
              </button>
            </span>
          </label>
          {!draft.external ? (
            <div className="provider-connection__actions">
              <button className="btn btn--sm" type="button" disabled={disabled || !canConnect} aria-busy={busy === 'probe' || undefined} onClick={test}>
                {busy === 'probe' ? <LoaderCircle size={13} className="spin" /> : <Wifi size={13} />}
                {busy === 'probe' ? t('Testing…') : t('Test connection')}
              </button>
            </div>
          ) : null}
          {probe ? <div className="provider-probe" data-ok={probe.ok} role="status">
            {probe.ok ? <Check size={13} /> : <Wifi size={13} />}
            <span>{probe.ok ? `${t(probe.stage === 'inference' ? 'Model request succeeded' : 'Model endpoint reachable')} · ${probe.latencyMs} ms` : t(probe.error ?? '')}</span>
          </div> : null}
        </section>
        {connected ? (
          presetMode ? (
            // The preset fills the primary fields; its connection details and
            // the prefilled model list are what the reader rarely needs, so
            // they fold together under one Custom settings row (collapsed).
            <details className="provider-custom-settings">
              <summary>
                <ChevronRight size={14} className="provider-custom-settings__chevron" aria-hidden="true" />
                <span className="provider-custom-settings__title">{t('Custom settings')}</span>
                {defaultModelName ? <span className="provider-custom-settings__meta">{defaultModelName}</span> : null}
              </summary>
              <div className="provider-custom-settings__body">
                <label className="field"><span className="field__label">{t('Provider name')}</span>
                  <input className="input" value={draft.name} disabled={locked}
                    placeholder={t('e.g. My API provider')}
                    onChange={event => change({ name: event.target.value })} />
                </label>
                <div className="field provider-custom-settings__api"><span className="field__label">{t('API format')}</span>
                  <SettingsSelect
                    label={t('API format')}
                    value={draft.api}
                    options={apiOptions}
                    className="provider-api__select"
                    menuWidth={260}
                    disabled={locked}
                    onChange={value => change({ api: value as ProviderApi })}
                  />
                </div>
                <label className="field"><span className="field__label">{t('Base URL')}</span>
                  <input className="input" value={draft.baseUrl} disabled={locked}
                    placeholder="https://api.example.com/v1" spellCheck={false}
                    onChange={event => change({ baseUrl: event.target.value })} />
                </label>
                <div className="provider-custom-settings__models">{modelList}</div>
              </div>
            </details>
          ) : modelList
        ) : null}
        {error ? <div className="provider-error" role="alert">{t(error)}</div> : null}
      </div>
      <div className="provider-editor__footer">
        <span className="field__hint">{t(footerHint)}</span>
        <div className="provider-editor__actions">
          <button className="btn" type="button" disabled={busy === 'save'} onClick={onCancel}>
            {t('Cancel')}
          </button>
          <button
            className="btn btn--primary"
            type="submit"
            disabled={disabled || !canSave}
            aria-busy={busy === 'save' || undefined}
          >
            {busy === 'save' ? <LoaderCircle size={13} className="spin" /> : <Check size={13} />}
            {busy === 'save' ? t('Saving…') : t('Save and use')}
          </button>
        </div>
      </div>
    </form>
  )
}
