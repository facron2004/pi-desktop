import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { ChevronRight, Loader2, Plus, Server, Trash2 } from 'lucide-react'
import type { ProviderProfile } from '@shared/providers'
import { useProviders } from '../../hooks/useProviders'
import { useT } from '../../lib/i18n'
import { rowIndexAfterKey } from '../../lib/row-nav'
import { useAppStore } from '../../store/useAppStore'
import { ConfirmDialog } from '../ConfirmDialog'
import { ProviderEditor } from './ProviderEditor'
import '../../styles/providers.css'

/**
 * Where the editor is about to go when the reader leaves it with unsaved
 * edits: another provider, a new one, or just away (`close`).
 */
type ProviderSwitch = { target: ProviderProfile | 'new' | 'close' }

/**
 * The models page is a workbench: the provider list on the left of one card,
 * the selected provider's form beside it. It used to swap the whole page for
 * the editor, so the list disappeared while a connection was being edited and
 * coming back to another provider was a second navigation.
 */
export function ModelsSettings() {
  const controller = useProviders()
  const settings = useAppStore((state) => state.settings)
  const t = useT()
  const [pendingRemove, setPendingRemove] = useState<ProviderProfile | null>(null)
  // The editor shares the card with the list now, so switching providers (or
  // closing the editor) is the old back button's unsaved-changes guard: the
  // form stays where it is until the reader answers.
  const [pendingSwitch, setPendingSwitch] = useState<ProviderSwitch | null>(null)
  const pageRef = useRef<HTMLDivElement>(null)
  const lastEditedId = useRef<string | null>(null)
  const wasEditing = useRef(false)
  const pendingDeleteFocusRef = useRef<{ id: string; nextId: string | null } | null>(null)
  /** The initial selection happens once; a reader's own choice always wins. */
  const autoOpened = useRef(false)

  // When the editor closes (save, cancel or a refused save), the keyboard
  // returns to the row it was opened from, or to the add control.
  useEffect(() => {
    const editing = Boolean(controller.draft)
    if (wasEditing.current && !editing) {
      const targetId = lastEditedId.current
      requestAnimationFrame(() => {
        const root = pageRef.current
        if (!root) return
        const target =
          (targetId && targetId !== '__new__'
            ? root.querySelector<HTMLButtonElement>(
                `[data-provider-edit="${CSS.escape(targetId)}"]`
              )
            : null) ?? root.querySelector<HTMLButtonElement>('[data-add-provider="true"]')
        target?.focus()
      })
    }
    wasEditing.current = editing
  }, [controller.draft])

  const openEditor = (provider?: ProviderProfile) => {
    autoOpened.current = true
    lastEditedId.current = provider?.id ?? '__new__'
    // Replacing a draft must invalidate whatever was in flight for it — a
    // model fetch that resolves afterwards would install the old provider's
    // models in the new form.
    if (controller.draft) controller.cancel()
    controller.edit(provider)
  }

  // The pane starts on the provider the app is using, not on an empty stage:
  // the list beside it is for choosing another one. This opens once, on the
  // first answer the list gives, and never takes a reader's place again.
  const editRef = useRef(controller.edit)
  editRef.current = controller.edit
  useEffect(() => {
    if (autoOpened.current || controller.loading || controller.loadError) return
    if (controller.draft || !controller.providers.length) return
    autoOpened.current = true
    const provider =
      controller.providers.find(
        (item) => settings.provider === item.id || settings.model?.startsWith(`${item.id}/`)
      ) ?? controller.providers[0]
    lastEditedId.current = provider.id
    editRef.current(provider)
  }, [controller.draft, controller.loadError, controller.loading, controller.providers, settings.model, settings.provider])

  const requestEditor = (provider?: ProviderProfile) => {
    if (controller.busy === 'save') return
    // A dirty draft keeps the form where it is until the reader answers.
    if (controller.draft && controller.dirty) {
      setPendingSwitch({ target: provider ?? 'new' })
      return
    }
    openEditor(provider)
  }

  const requestClose = () => {
    if (controller.busy === 'save') return
    if (controller.draft && controller.dirty) {
      setPendingSwitch({ target: 'close' })
      return
    }
    controller.cancel()
  }

  const requestRemove = (provider: ProviderProfile) => {
    if (!provider.revision || controller.removingId) return
    setPendingRemove(provider)
  }

  const configured = controller.providers.filter((provider) => !provider.external)
  const managed = controller.providers.filter((provider) => provider.external)
  const cancelRef = useRef(controller.cancel)
  cancelRef.current = controller.cancel

  const confirmRemoveProvider = async (provider: ProviderProfile) => {
    if (controller.removingId) return
    const ordered = [...configured, ...managed]
    const index = ordered.findIndex((item) => item.id === provider.id)
    pendingDeleteFocusRef.current = {
      id: provider.id,
      nextId: ordered[index + 1]?.id ?? ordered[index - 1]?.id ?? null
    }
    try {
      await controller.remove(provider)
    } finally {
      setPendingRemove(null)
    }
  }

  useEffect(() => {
    const pending = pendingDeleteFocusRef.current
    if (!pending || controller.removingId) return
    pendingDeleteFocusRef.current = null
    if (controller.providers.some((provider) => provider.id === pending.id)) return
    const fallbackId = pending.nextId ?? '__new__'
    lastEditedId.current = fallbackId
    if (controller.draft?.id === pending.id) {
      cancelRef.current()
      return
    }
    requestAnimationFrame(() => {
      const root = pageRef.current
      if (!root) return
      const target =
        (fallbackId !== '__new__'
          ? root.querySelector<HTMLButtonElement>(`[data-provider-edit="${CSS.escape(fallbackId)}"]`)
          : null) ?? root.querySelector<HTMLButtonElement>('[data-add-provider="true"]')
      target?.focus()
    })
  }, [controller.draft?.id, controller.providers, controller.removingId])
  const noProviders = !controller.loading && !controller.loadError && !controller.providers.length
  const draft = controller.draft
  const emptyTitle = noProviders ? t('Connect your first provider') : t('Select a provider')
  const emptyLine = noProviders
    ? t('Add a Base URL and API key to get started.')
    : t('Pick a provider on the left, or add a new one.')
  const editingProvider = draft ? controller.providers.find((provider) => provider.id === draft.id) : undefined

  const renderProvider = (provider: ProviderProfile) => {
    const editing = controller.draft?.id === provider.id
    const removing = controller.removingId === provider.id
    return (
      <button
        key={provider.id}
        className="provider-row"
        type="button"
        data-provider-edit={provider.id}
        data-active={editing || undefined}
        aria-current={editing ? 'true' : undefined}
        aria-label={`${t(removing ? 'Deleting…' : 'Edit provider')}: ${provider.name}`}
        aria-busy={removing || undefined}
        disabled={Boolean(controller.removingId)}
        onClick={() => requestEditor(provider)}
      >
        <span className="provider-row__icon">
          <Server size={15} />
        </span>
        <span className="provider-row__text">
          <span className="provider-row__name">{provider.name}</span>
          {/* The group heading already says "Managed by Pi" for the rows that
              have no address of their own; repeating it under the name was a
              second label for the same fact. */}
          {provider.baseUrl ? <span className="provider-row__meta">{provider.baseUrl}</span> : null}
        </span>
        {removing ? (
          <Loader2 size={14} className="spin" aria-hidden="true" />
        ) : (
          <ChevronRight size={14} className="provider-row__chevron" aria-hidden="true" />
        )}
      </button>
    )
  }

  return (
    <div className="settings-page provider-settings" ref={pageRef}>
      <header className="settings-page-head">
        <p>{t('Configure providers, fetch their models, and choose where Pi connects.')}</p>
      </header>
      <div className="provider-workbench">
        <div
          className="provider-rail"
          role="group"
          aria-label={t('Providers')}
          onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
            if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
            const target =
              event.target instanceof HTMLElement
                ? event.target.closest<HTMLButtonElement>('.provider-row, .provider-rail__add')
                : null
            if (!target) return
            const items = Array.from(
              event.currentTarget.querySelectorAll<HTMLButtonElement>(
                '.provider-row:not(:disabled), .provider-rail__add:not(:disabled)'
              )
            )
            const current = items.indexOf(target)
            if (current < 0) return
            const next = rowIndexAfterKey(event.key, current, items.length)
            if (next === undefined) return
            event.preventDefault()
            items[next]?.focus()
          }}
        >
          {controller.loading ? (
            <div className="provider-rail__note" role="status">{t('Loading providers…')}</div>
          ) : null}
          {!controller.loading && controller.loadError ? (
            <div className="provider-error provider-error--retry" role="alert">
              <span>{t(controller.loadError)}</span>
              <button className="btn btn--sm" type="button" onClick={() => void controller.reload()}>
                {t('Try again')}
              </button>
            </div>
          ) : null}
          {configured.length ? (
            <section className="provider-rail__group">
              <div className="provider-rail__label">{t('Configured providers')}</div>
              {configured.map(renderProvider)}
            </section>
          ) : null}
          {managed.length ? (
            <section className="provider-rail__group">
              <div className="provider-rail__label">{t('Managed by Pi')}</div>
              {managed.map(renderProvider)}
            </section>
          ) : null}
          <button
            className="provider-rail__add"
            type="button"
            data-add-provider="true"
            data-active={Boolean(controller.draft && !controller.draft.id)}
            disabled={controller.busy === 'save'}
            onClick={() => requestEditor()}
          >
            <Plus size={14} />
            {t('Add provider')}
          </button>
        </div>
        <div className="provider-detail">
          {draft ? (
            <>
              <div className="provider-detail__head">
                <span className="provider-detail__title">{draft.name.trim() || t('New provider')}</span>
                {draft.external ? (
                  <span className="provider-detail__badge">{t('Managed by Pi')}</span>
                ) : null}
                {editingProvider?.revision && !draft.external ? (
                  <button
                    className="icon-btn provider-detail__delete"
                    type="button"
                    aria-label={`${t(controller.removingId === editingProvider.id ? 'Deleting…' : 'Delete provider')}: ${editingProvider.name}`}
                    title={t(controller.removingId === editingProvider.id ? 'Deleting…' : 'Delete provider')}
                    aria-busy={controller.removingId === editingProvider.id || undefined}
                    disabled={Boolean(controller.busy) || Boolean(controller.removingId)}
                    onClick={() => requestRemove(editingProvider)}
                  >
                    {controller.removingId === editingProvider.id ? (
                      <Loader2 size={14} className="spin" aria-hidden="true" />
                    ) : (
                      <Trash2 size={14} aria-hidden="true" />
                    )}
                  </button>
                ) : null}
              </div>
              <ProviderEditor controller={controller} onCancel={requestClose} />
            </>
          ) : (
            <div className="provider-detail__empty">
              <span className="provider-detail__empty-icon">
                <Server size={20} />
              </span>
              <h4>{emptyTitle}</h4>
              <p>{emptyLine}</p>
              {noProviders ? (
                <button className="btn btn--sm" type="button" onClick={() => requestEditor()}>
                  <Plus size={13} />
                  {t('Add provider')}
                </button>
              ) : null}
            </div>
          )}
        </div>
      </div>
      {controller.error ? <div className="provider-error" role="alert">{t(controller.error)}</div> : null}
      {pendingRemove ? (
        <ConfirmDialog
          title={t('Delete this provider?')}
          body={t('The saved connection is removed. Pi sign-in is left as Pi stored it.')}
          detail={pendingRemove.name}
          confirmLabel={t(controller.removingId === pendingRemove.id ? 'Deleting…' : 'Delete')}
          confirmBusy={controller.removingId === pendingRemove.id}
          confirmDisabled={controller.removingId === pendingRemove.id}
          tone="danger"
          onCancel={() => {
            if (controller.removingId) return
            setPendingRemove(null)
          }}
          onConfirm={() => void confirmRemoveProvider(pendingRemove)}
        />
      ) : null}
      {pendingSwitch ? (
        <ConfirmDialog
          title={t('Unsaved changes')}
          body={t('Leave this editor without saving your changes?')}
          confirmLabel={t('Discard changes')}
          cancelLabel={t('Keep editing')}
          tone="danger"
          onCancel={() => setPendingSwitch(null)}
          onConfirm={() => {
            const target = pendingSwitch.target
            setPendingSwitch(null)
            if (target === 'close') controller.cancel()
            else openEditor(target === 'new' ? undefined : target)
          }}
        />
      ) : null}
    </div>
  )
}
