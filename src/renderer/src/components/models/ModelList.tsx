import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { Check, ChevronRight, Download, LoaderCircle, Plus, Trash2 } from 'lucide-react'
import type { ModelParameter, ProviderModel } from '@shared/providers'
import type { EditorModel } from '../../hooks/useProviders'
import { useT } from '../../lib/i18n'
import { rowIndexAfterKey } from '../../lib/row-nav'
import { ConfirmDialog } from '../ConfirmDialog'
import { Switch } from '../Switch'
import { ModelParameters } from './ModelParameters'

export function ModelList({ models, selectedId, external, locked, busy, fetching, canFetch, onFetch, onAdd, onToggle, onMakeDefault, onRemove, onPatch }: {
  models: EditorModel[]
  selectedId: string
  external: boolean
  locked: boolean
  busy: boolean
  fetching: boolean
  canFetch: boolean
  onFetch: () => void
  onAdd: (clientKey: string) => void
  onToggle: (clientKey: string) => void
  onMakeDefault: (clientKey: string) => void
  onRemove: (clientKey: string) => void
  onPatch: (clientKey: string, patch: Partial<ProviderModel>, manual?: ModelParameter[]) => void
}) {
  const t = useT()
  const [open, setOpen] = useState<Set<string>>(() => new Set())
  const [pendingRemove, setPendingRemove] = useState<EditorModel | null>(null)
  const sectionRef = useRef<HTMLElement>(null)
  const focusKey = useRef<string | null>(null)
  useEffect(() => {
    const key = focusKey.current
    if (!key) return
    focusKey.current = null
    document.getElementById(`provider-model-${key}`)?.focus()
  }, [models])

  const add = () => {
    const clientKey = crypto.randomUUID()
    focusKey.current = clientKey
    setOpen(current => new Set(current).add(clientKey))
    onAdd(clientKey)
  }

  // The remove button unmounts with its row, so the keyboard lands on the row
  // that took its place — or on the door that adds another model — rather than
  // falling back to <body> and losing the reader's place in the form.
  const removeNow = (model: EditorModel) => {
    const index = models.findIndex(item => item.clientKey === model.clientKey)
    onRemove(model.clientKey)
    requestAnimationFrame(() => {
      const root = sectionRef.current
      if (!root) return
      const rows = root.querySelectorAll<HTMLButtonElement>('.provider-models__expand')
      const next = rows[Math.min(Math.max(index, 0), rows.length - 1)]
      ;(next ?? root.querySelector<HTMLButtonElement>('[data-add-model="true"]'))?.focus()
    })
  }

  // A named model carries configuration the reader may have typed by hand, so
  // it asks first. A blank row is a line someone just opened and abandoned.
  const moveExpandFocus = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const root = sectionRef.current
    if (!root) return
    const buttons = Array.from(root.querySelectorAll<HTMLButtonElement>('.provider-models__expand'))
    const next = rowIndexAfterKey(event.key, buttons.indexOf(event.currentTarget), buttons.length)
    if (next === undefined) return
    event.preventDefault()
    buttons[next]?.focus()
  }

  const requestRemove = (model: EditorModel) => {
    if (model.id.trim()) setPendingRemove(model)
    else removeNow(model)
  }

  const actions = external ? null : (
    <div className="provider-models__actions">
      <button
        className="btn btn--sm"
        type="button"
        disabled={busy || !canFetch}
        aria-busy={fetching || undefined}
        onClick={onFetch}
      >
        {fetching ? <LoaderCircle size={13} className="spin" /> : <Download size={13} />}
        {fetching ? t('Fetching…') : t('Fetch model list')}
      </button>
      <button className="btn btn--sm" type="button" data-add-model="true" disabled={busy} onClick={add}>
        <Plus size={13} />{t('Add manually')}
      </button>
    </div>
  )
  return (
    <section className="provider-models" data-external={external} aria-label={t('Model configuration')} ref={sectionRef}>
      <div className="provider-section-head">
        <h4>{t('Model configuration')}</h4>
        {actions}
      </div>
      <p className="field__hint">{t(external
        ? 'This catalog is managed by Pi. Choose the model to use; the arrow shows its configuration.'
        : 'Fetched models include the configuration returned upstream. The switch controls whether a model appears in the picker; the arrow opens that configuration.')}</p>
      {models.length ? (
        <div className="provider-models__list" role="list">
          <div className="provider-models__columns" aria-hidden="true">
            <span />
            <span>{t('Model ID')}</span>
            <span>{t('Display name')}</span>
            <span />
            {external ? null : <span />}
          </div>
          {models.map(model => {
            const expanded = open.has(model.clientKey)
            const enabled = model.enabled !== false
            const isDefault = Boolean(model.id) && model.id === selectedId && (external || enabled)
            const detailsId = `provider-model-config-${model.clientKey}`
            return (
              <div
                className="provider-models__item"
                role="listitem"
                key={model.clientKey}
                data-open={expanded}
                data-enabled={external || enabled}
                data-default={isDefault || undefined}
              >
                <div className="provider-models__row">
                  <button
                    className="icon-btn provider-models__expand"
                    onKeyDown={moveExpandFocus}
                    type="button"
                    aria-expanded={expanded}
                    aria-controls={expanded ? detailsId : undefined}
                    aria-label={`${t(expanded ? 'Hide model configuration' : 'Show model configuration')}: ${model.id || t('New model')}`}
                    onClick={() => setOpen(current => {
                      const next = new Set(current)
                      if (next.has(model.clientKey)) next.delete(model.clientKey)
                      else next.add(model.clientKey)
                      return next
                    })}
                  >
                    <ChevronRight size={14} />
                  </button>
                  <div className="provider-models__fields">
                    <input
                      id={`provider-model-${model.clientKey}`}
                      className="input"
                      value={model.id}
                      disabled={locked}
                      spellCheck={false}
                      autoComplete="off"
                      aria-label={t('Model ID')}
                      placeholder={t('e.g. deepseek-v4-pro')}
                      onChange={event => onPatch(model.clientKey, { id: event.target.value })}
                    />
                    <div className="provider-models__name">
                      <input
                        className="input"
                        value={model.name ?? ''}
                        disabled={locked}
                        spellCheck={false}
                        autoComplete="off"
                        aria-label={t('Display name')}
                        placeholder={model.id || t('Display name')}
                        onChange={event => onPatch(model.clientKey, { name: event.target.value || undefined }, ['name'])}
                      />
                    </div>
                  </div>
                  {external ? (
                    <button
                      className="icon-btn provider-models__choose"
                      type="button"
                      aria-pressed={isDefault}
                      aria-label={t('Use this model')}
                      title={t('Use this model')}
                      disabled={busy || !model.id.trim()}
                      onClick={() => onMakeDefault(model.clientKey)}
                    >
                      <Check size={14} />
                    </button>
                  ) : (
                    <>
                      <Switch
                        checked={enabled}
                        disabled={busy}
                        label={`${t(enabled ? 'Disable this model in the picker' : 'Enable this model in the picker')}: ${model.id || t('New model')}`}
                        onChange={() => onToggle(model.clientKey)}
                      />
                      {/* Removal lives on the row itself: making a model leave
                          its provider should not mean opening its parameters
                          first. It shares requestRemove with the details row,
                          so a named model asks the same question from both. */}
                      <button
                        className="icon-btn provider-models__row-remove"
                        type="button"
                        aria-label={`${t('Remove model')}: ${model.id || t('New model')}`}
                        title={t('Remove model')}
                        disabled={busy}
                        onClick={() => requestRemove(model)}
                      >
                        <Trash2 size={14} />
                      </button>
                    </>
                  )}
                </div>
                {expanded ? (
                  <div className="provider-models__details" id={detailsId}>
                    <ModelParameters
                      nested
                      model={model}
                      disabled={locked}
                      onChange={(field, value) => onPatch(model.clientKey, { [field]: value }, [field])}
                    />
                    {external ? null : (
                      <div className="provider-models__detail-actions">
                        <div className="provider-models__detail-status">
                          {model.id.trim() && enabled && !isDefault ? (
                            <button className="btn btn--sm" type="button" disabled={busy} onClick={() => onMakeDefault(model.clientKey)}>
                              {t('Use as default')}
                            </button>
                          ) : null}
                        </div>
                        <button className="btn btn--sm btn--danger provider-models__remove" type="button" disabled={busy}
                          onClick={() => requestRemove(model)}>
                          <Trash2 size={13} />{t('Remove model')}
                        </button>
                      </div>
                    )}
                  </div>
                ) : null}
              </div>
            )
          })}
        </div>
      ) : <p className="field__hint">{t(external ? 'No models yet.' : 'Fetch the list or add a model manually.')}</p>}
      {pendingRemove ? (
        <ConfirmDialog
          title={t('Remove this model?')}
          body={t('It leaves the provider when you save. The rest of the form stays as it is.')}
          detail={pendingRemove.name?.trim() || pendingRemove.id}
          confirmLabel={t('Remove')}
          tone="danger"
          onCancel={() => setPendingRemove(null)}
          onConfirm={() => {
            const model = pendingRemove
            setPendingRemove(null)
            removeNow(model)
          }}
        />
      ) : null}
    </section>
  )
}
