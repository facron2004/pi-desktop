import { useId } from 'react'
import { ChevronRight } from 'lucide-react'
import type { ModelParameter, ParameterSource, ProviderModel } from '@shared/providers'
import { useT } from '../../lib/i18n'

const SOURCE_LABELS: Record<ParameterSource, string> = {
  upstream: 'From upstream', catalog: 'Pi catalog reference', saved: 'Configured', manual: 'Edited manually'
}

export function ModelParameters({ model, disabled, onChange, nested = false }: {
  model: ProviderModel
  disabled: boolean
  onChange: (field: ModelParameter, value: ProviderModel[ModelParameter]) => void
  /** Inside an expanded model row the id and display name are already on the row. */
  nested?: boolean
}) {
  const t = useT()
  const limitsId = useId()
  const capabilitiesId = useId()
  // A field with nothing to report gets no tag. Six "Not supplied" chips on one
  // panel read as six errors; the field itself already says it follows Pi.
  const source = (field: ModelParameter) => {
    const value = model.sources?.[field]
    return value ? (
      <span className="provider-source" data-source={value}>{t(SOURCE_LABELS[value])}</span>
    ) : null
  }
  const number = (field: 'contextWindow' | 'maxTokens', label: string) => (
    <label className="field">
      <span className="provider-field-label">{t(label)}{source(field)}</span>
      <input className="input" type="number" min="1" step="1" inputMode="numeric" value={model[field] ?? ''}
        disabled={disabled} placeholder={t('Use Pi default')}
        onChange={event => onChange(field, event.target.value === '' ? undefined : Number(event.target.value))} />
    </label>
  )
  // A capability is a choice, so it reads as one compact row: the name and
  // where its value came from on the left, the choices themselves on the
  // right. Four dropdowns hid three-word answers behind a menu and read as
  // large empty form fields; a segmented control shows the whole choice — and
  // the current value — without opening anything.
  const choice = (
    field: ModelParameter,
    label: string,
    options: { value: string; label: string }[],
    value: string,
    parse: (raw: string) => ProviderModel[ModelParameter]
  ) => (
    <div className="provider-choice">
      <span className="provider-choice__label">
        <span>{t(label)}</span>
        {source(field)}
      </span>
      <div className="segmented segmented--tight provider-choice__control" role="group" aria-label={t(label)}>
        {options.map(option => {
          const active = option.value === value
          return (
            <button key={option.value} type="button" data-active={active} aria-pressed={active}
              disabled={disabled} onClick={() => onChange(field, parse(option.value))}>
              {t(option.label)}
            </button>
          )
        })}
      </div>
    </div>
  )
  return (
    <section className={nested ? 'provider-parameters provider-parameters--nested' : 'provider-parameters'} aria-label={t('Model parameters')}>
      {nested ? null : <div className="provider-section-head"><h4>{t('Model parameters')}</h4></div>}
      {nested ? null : <label className="field">
        <span className="provider-field-label">{t('Display name')}{source('name')}</span>
        <input className="input" value={model.name ?? ''} disabled={disabled} placeholder={model.id}
          onChange={event => onChange('name', event.target.value || undefined)} />
      </label>}
      <div className="provider-parameter-groups">
        <div className="provider-parameter-group" role="group" aria-labelledby={limitsId}>
          <div className="provider-parameter-group__label" id={limitsId}>{t('Token limits')}</div>
          <div className="provider-parameter-group__grid">
            {number('contextWindow', 'Context window (tokens)')}
            {number('maxTokens', 'Maximum output (tokens)')}
          </div>
        </div>
        <div className="provider-parameter-group" role="group" aria-labelledby={capabilitiesId}>
          <div className="provider-parameter-group__label" id={capabilitiesId}>{t('Capabilities')}</div>
          <div className="provider-parameter-rows">
            {choice('reasoning', 'Reasoning support', [
              { value: '', label: 'Follow Pi' },
              { value: 'true', label: 'Supported' },
              { value: 'false', label: 'Not supported' }
            ], model.reasoning === undefined ? '' : String(model.reasoning),
              raw => raw === '' ? undefined : raw === 'true')}
            {choice('input', 'Input types', [
              { value: '', label: 'Follow Pi' },
              { value: 'text', label: 'Text' },
              { value: 'image', label: 'Text and images' }
            ], !model.input ? '' : model.input.includes('image') ? 'image' : 'text',
              raw => raw === '' ? undefined : raw === 'image' ? ['text', 'image'] : ['text'])}
            {choice('output', 'Output types', [
              { value: '', label: 'Follow Pi' },
              { value: 'text', label: 'Text' },
              { value: 'image', label: 'Images only' },
              { value: 'both', label: 'Text and images' }
            ], !model.output ? '' : model.output.includes('image') && model.output.includes('text') ? 'both' : model.output.includes('image') ? 'image' : 'text',
              raw => raw === '' ? undefined : raw === 'both' ? ['text', 'image'] : raw === 'image' ? ['image'] : ['text'])}
            {choice('tools', 'Tool support', [
              { value: '', label: 'Follow Pi' },
              { value: 'true', label: 'Supported' },
              { value: 'false', label: 'Not supported' }
            ], model.tools === undefined ? '' : String(model.tools),
              raw => raw === '' ? undefined : raw === 'true')}
          </div>
        </div>
      </div>
      <p className="field__hint">{t('Empty fields use Pi defaults. Values from upstream or the Pi catalog are labelled.')}</p>
      <details className="provider-price-details">
        <summary>
          <ChevronRight size={13} className="provider-price-details__chevron" aria-hidden="true" />
          <span className="provider-price-details__title">{t('Pricing (USD / million tokens)')}</span>
          {source('cost')}
        </summary>
        <div className="provider-form-grid">
          {(['input', 'output', 'cacheRead', 'cacheWrite'] as const).map(field => (
            <label className="field" key={field}>
              <span className="field__label">{t({ input: 'Input price', output: 'Output price', cacheRead: 'Cache read price', cacheWrite: 'Cache write price' }[field])}</span>
              <input className="input" type="number" min="0" step="any" inputMode="decimal" value={model.cost?.[field] ?? ''} disabled={disabled}
                placeholder={t('Not supplied')}
                onChange={event => {
                  const cost = { ...model.cost }
                  if (event.target.value === '') delete cost[field]
                  else cost[field] = Number(event.target.value)
                  onChange('cost', Object.keys(cost).length ? cost : undefined)
                }} />
            </label>
          ))}
        </div>
        <p className="field__hint">{t('Catalog prices are not copied to custom providers. Only upstream prices or your own values are used.')}</p>
      </details>
    </section>
  )
}
