import { useCallback, useEffect, useRef, useState } from 'react'
import { Pencil, Plus, Trash2, Webhook } from 'lucide-react'
import {
  HOOK_EVENTS,
  HOOK_TIMEOUT_DEFAULT_MS,
  HOOK_TIMEOUT_MAX_MS,
  HOOK_TIMEOUT_MIN_MS,
  MAX_HOOKS,
  isToolHookEvent,
  type HookEvent,
  type HookRule
} from '@shared/hooks'
import { errorText } from '../../lib/ipc-error'
import { useT } from '../../lib/i18n'
import { ConfirmDialog } from '../ConfirmDialog'
import { Switch } from '../Switch'
import { PageIntro, SettingsGroup, SettingsSelect, type SettingsSelectOption } from './SettingsShared'
import '../../styles/hooks-settings.css'

/**
 * The friendly name of each event. The raw protocol name is drawn on the row
 * next to it, because the command's environment carries that name and a hook
 * writer needs to see it.
 */
const EVENT_LABELS: Record<HookEvent, string> = {
  session_start: 'Session start',
  agent_start: 'Agent start',
  turn_start: 'Turn start',
  tool_call: 'Before a tool call',
  tool_result: 'After a tool result',
  turn_end: 'Turn end',
  agent_settled: 'Agent settled',
  session_shutdown: 'Session shutdown'
}

const DEFAULT_EVENT: HookEvent = 'agent_settled'
const DEFAULT_TIMEOUT_SECONDS = HOOK_TIMEOUT_DEFAULT_MS / 1000
const HOOK_EVENT_OPTIONS: ReadonlyArray<HookEvent> = HOOK_EVENTS

interface HookDraft {
  id?: string
  event: HookEvent
  tool: string
  command: string
  timeoutSeconds: number
  enabled: boolean
}

function newHookId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `hook-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

export function HooksSettings() {
  const t = useT()
  const [hooks, setHooks] = useState<HookRule[]>([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [draft, setDraft] = useState<HookDraft | null>(null)
  const [formError, setFormError] = useState('')
  const [removeTarget, setRemoveTarget] = useState<HookRule | null>(null)
  const requestSeq = useRef(0)
  const alive = useRef(true)
  const pageRef = useRef<HTMLDivElement>(null)
  const formRef = useRef<HTMLDivElement>(null)
  const lastOpenerRef = useRef<HTMLElement | null>(null)
  const [draftSeq, setDraftSeq] = useState(0)

  const load = useCallback(async () => {
    const seq = ++requestSeq.current
    setLoading(true)
    setLoadError('')
    try {
      if (typeof window.pi?.hooks?.read !== 'function') {
        setHooks([])
        setLoadError(t('The hooks settings are not available in this build.'))
        return
      }
      const config = await window.pi.hooks.read()
      if (!alive.current || seq !== requestSeq.current) return
      setHooks(config.hooks)
      setLoadError(config.error ?? '')
    } catch (error: unknown) {
      if (!alive.current || seq !== requestSeq.current) return
      setHooks([])
      setLoadError(`${t('Could not load hooks')}: ${t(errorText(error))}`)
    } finally {
      if (alive.current && seq === requestSeq.current) setLoading(false)
    }
  }, [t])

  useEffect(() => {
    alive.current = true
    void load()
    return () => {
      alive.current = false
      requestSeq.current += 1
    }
  }, [load])

  const persist = useCallback(
    async (next: HookRule[]): Promise<boolean> => {
      setSaving(true)
      setSaveError('')
      try {
        if (typeof window.pi?.hooks?.save !== 'function') {
          throw new Error(t('The hooks settings are not available in this build.'))
        }
        const config = await window.pi.hooks.save(next)
        setHooks(config.hooks)
        setLoadError('')
        return true
      } catch (error: unknown) {
        setSaveError(`${t('Could not save hooks')}: ${t(errorText(error))}`)
        return false
      } finally {
        setSaving(false)
      }
    },
    [t]
  )

  const openNew = () => {
    lastOpenerRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null
    setDraft({
      event: DEFAULT_EVENT,
      tool: '',
      command: '',
      timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
      enabled: true
    })
    setFormError('')
    setSaveError('')
    setDraftSeq((seq) => seq + 1)
  }

  const openEdit = (rule: HookRule) => {
    lastOpenerRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null
    setDraft({
      id: rule.id,
      event: rule.event,
      tool: rule.tool,
      command: rule.command,
      timeoutSeconds: Math.round(rule.timeoutMs / 1000),
      enabled: rule.enabled
    })
    setFormError('')
    setSaveError('')
    setDraftSeq((seq) => seq + 1)
  }

  useEffect(() => {
    if (!draftSeq) return
    requestAnimationFrame(() => {
      const form = formRef.current
      if (!form) return
      form.scrollIntoView({ block: 'nearest' })
      const firstControl = form.querySelector<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), textarea:not([disabled])'
      )
      firstControl?.focus()
    })
  }, [draftSeq])

  const cancelDraft = useCallback(() => {
    if (saving) return
    setDraft(null)
    setFormError('')
    const opener = lastOpenerRef.current
    requestAnimationFrame(() => {
      if (opener?.isConnected && !(opener instanceof HTMLButtonElement && opener.disabled)) {
        opener.focus()
        return
      }
      const addBtn = pageRef.current?.querySelector<HTMLButtonElement>('[data-hook-add="true"]')
      if (addBtn && !addBtn.disabled) {
        addBtn.focus()
        return
      }
      pageRef.current?.focus()
    })
  }, [saving])

  const saveDraft = async () => {
    if (!draft) return
    const command = draft.command.trim()
    if (!command) {
      setFormError(t('Enter a command.'))
      return
    }
    const seconds = Math.trunc(Number(draft.timeoutSeconds))
    if (!Number.isFinite(seconds) || seconds * 1000 < HOOK_TIMEOUT_MIN_MS || seconds * 1000 > HOOK_TIMEOUT_MAX_MS) {
      setFormError(t('A hook timeout must be between 1 and 60 seconds.'))
      return
    }
    const rule: HookRule = {
      id: draft.id ?? newHookId(),
      event: draft.event,
      tool: isToolHookEvent(draft.event) ? draft.tool.trim() : '',
      command,
      timeoutMs: seconds * 1000,
      enabled: draft.enabled
    }
    const next = draft.id
      ? hooks.map((candidate) => (candidate.id === draft.id ? rule : candidate))
      : [...hooks, rule]
    if (await persist(next)) {
      const savedId = rule.id
      setDraft(null)
      setFormError('')
      requestAnimationFrame(() => {
        const root = pageRef.current
        const rowEdit = root?.querySelector<HTMLButtonElement>(
          `[data-hook-id="${CSS.escape(savedId)}"] .hooks-settings__edit`
        )
        if (rowEdit && !rowEdit.disabled) {
          rowEdit.focus()
          return
        }
        const addBtn = root?.querySelector<HTMLButtonElement>('[data-hook-add="true"]')
        if (addBtn && !addBtn.disabled) {
          addBtn.focus()
          return
        }
        root?.focus()
      })
    }
  }

  const [togglingId, setTogglingId] = useState<string | null>(null)
  const [resetting, setResetting] = useState(false)

  const toggle = (rule: HookRule, enabled: boolean) => {
    if (saving) return
    const next = hooks.map((candidate) =>
      candidate.id === rule.id ? { ...candidate, enabled } : candidate
    )
    setHooks(next)
    setTogglingId(rule.id)
    void persist(next)
      .then((ok) => {
        if (!ok) void load()
      })
      .finally(() => setTogglingId((current) => (current === rule.id ? null : current)))
  }

  const confirmRemove = async () => {
    const target = removeTarget
    if (!target || saving) return
    const index = hooks.findIndex((candidate) => candidate.id === target.id)
    const nextHookId = hooks[index + 1]?.id ?? hooks[index - 1]?.id ?? null
    // The question stays up until the file write finishes. Closing it first
    // left the list disabled with nothing saying why.
    const ok = await persist(hooks.filter((candidate) => candidate.id !== target.id))
    setRemoveTarget(null)
    if (ok) {
      setDraft((current) => (current?.id === target.id ? null : current))
      requestAnimationFrame(() => {
        const root = pageRef.current
        const nextDelete = nextHookId
          ? root?.querySelector<HTMLButtonElement>(
              `[data-hook-id="${CSS.escape(nextHookId)}"] .hooks-settings__delete`
            )
          : null
        if (nextDelete && !nextDelete.disabled) {
          nextDelete.focus()
          return
        }
        const addBtn = root?.querySelector<HTMLButtonElement>('[data-hook-add="true"]')
        if (addBtn && !addBtn.disabled) {
          addBtn.focus()
          return
        }
        root?.focus()
      })
    }
  }

  const resetFile = () => {
    if (saving) return
    setResetting(true)
    void persist([])
      .then((ok) => {
        if (ok) setDraft(null)
      })
      .finally(() => setResetting(false))
  }

  const eventOptions: SettingsSelectOption[] = HOOK_EVENT_OPTIONS.map((event) => ({
    value: event,
    label: t(EVENT_LABELS[event])
  }))

  // The empty state owns the call to action; a second Add button in the group
  // head beside it would be the same door twice.
  const showHeaderAdd = loading || Boolean(loadError) || hooks.length > 0

  return (
    <div className="settings-page settings-page--wide hooks-settings" ref={pageRef} tabIndex={-1}>
      <PageIntro
        description={t(
          'Run a command when a Pi event fires. Hooks run with your user permissions, so only add commands you trust.'
        )}
      />

      <SettingsGroup
        title={t('Configured hooks')}
        action={
          showHeaderAdd ? (
            <button
              type="button"
              className="btn btn--sm btn--primary"
              data-hook-add="true"
              onClick={openNew}
              disabled={loading || saving || hooks.length >= MAX_HOOKS}
            >
              <Plus size={13} />
              {t('Add hook')}
            </button>
          ) : undefined
        }
      >
        {loading ? (
          <div className="settings-empty" role="status">
            {t('Loading…')}
          </div>
        ) : null}

        {!loading && loadError ? (
          <div className="settings-empty hooks-settings__error" role="alert">
            <span>{t(loadError)}</span>
            <div className="hooks-settings__error-actions">
              <button type="button" className="btn btn--sm" onClick={() => void load()}>
                {t('Try again')}
              </button>
              <button type="button" className="btn btn--sm" onClick={resetFile} disabled={saving} aria-busy={resetting || undefined}>
                {resetting ? t('Resetting…') : t('Reset')}
              </button>
            </div>
          </div>
        ) : null}

        {!loading && !loadError && hooks.length === 0 ? (
          <div className="hooks-empty">
            <span className="hooks-empty__mark" aria-hidden="true">
              <Webhook size={18} />
            </span>
            <span className="hooks-empty__title">{t('No hooks yet')}</span>
            <span className="hooks-empty__desc">
              {t('Run a command when a session starts, a turn ends, or a tool is called.')}
            </span>
            <span className="hooks-empty__events" aria-hidden="true">
              <code>session_start</code>
              <code>tool_call</code>
              <code>agent_settled</code>
            </span>
            <button
              type="button"
              className="btn btn--sm btn--primary"
              data-hook-add="true"
              onClick={openNew}
              disabled={saving}
            >
              <Plus size={13} />
              {t('Add your first hook')}
            </button>
          </div>
        ) : null}

        {!loading
          ? hooks.map((rule) => (
              <div className="settings-item-row hooks-settings__row" key={rule.id} data-hook-id={rule.id}>
                <div className="settings-item-row__info">
                  <span className="settings-item-row__title">
                    <Webhook size={13} aria-hidden="true" />
                    {t(EVENT_LABELS[rule.event])}
                    <code className="hooks-settings__event">{rule.event}</code>
                    {rule.tool ? <span className="settings-tag">{rule.tool}</span> : null}
                  </span>
                  <span className="settings-item-row__desc hooks-settings__command" title={rule.command}>
                    {rule.command}
                  </span>
                </div>
                <div className="hooks-settings__actions">
                  <Switch
                    checked={rule.enabled}
                    onChange={(value) => toggle(rule, value)}
                    busy={togglingId === rule.id}
                    label={togglingId === rule.id
                      ? `${t(EVENT_LABELS[rule.event])}: ${rule.enabled ? t('enabled') : t('disabled')} · ${t('Updating…')}`
                      : `${t(EVENT_LABELS[rule.event])}: ${rule.enabled ? t('enabled') : t('disabled')}`}
                    disabled={saving}
                  />
                  <button
                    type="button"
                    className="icon-btn hooks-settings__edit"
                    aria-label={t('Edit hook')}
                    title={t('Edit hook')}
                    disabled={saving}
                    onClick={() => openEdit(rule)}
                  >
                    <Pencil size={13} />
                  </button>
                  <button
                    type="button"
                    className="icon-btn hooks-settings__delete"
                    aria-label={t('Remove')}
                    title={t('Remove')}
                    disabled={saving}
                    onClick={() => setRemoveTarget(rule)}
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              </div>
            ))
          : null}
      </SettingsGroup>

      {saveError ? (
        <div className="settings-empty hooks-settings__error" role="alert">
          {saveError}
        </div>
      ) : null}

      {draft ? (
        <SettingsGroup title={draft.id ? t('Edit hook') : t('New hook')}>
          <div
            className="hooks-form"
            ref={formRef}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || saving) return
              if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                event.preventDefault()
                void saveDraft()
                return
              }
              if (event.key !== 'Escape') return
              if (event.currentTarget.querySelector('[aria-expanded="true"]')) return
              event.preventDefault()
              event.stopPropagation()
              cancelDraft()
            }}
          >
            <div className="hooks-form__field">
              <span>{t('Event')}</span>
              <SettingsSelect
                label={t('Event')}
                value={draft.event}
                options={eventOptions}
                className="hooks-form__select"
                menuWidth={260}
                disabled={saving}
                onChange={(value) => {
                  const next = value as HookEvent
                  setDraft((current) =>
                    current
                      ? {
                          ...current,
                          event: next,
                          tool: isToolHookEvent(next) ? current.tool : ''
                        }
                      : current
                  )
                }}
              />
            </div>

            <label className="hooks-form__field">
              <span>{t('Tool (optional)')}</span>
              <input
                className="input"
                value={draft.tool}
                disabled={saving || !isToolHookEvent(draft.event)}
                placeholder={t('Any tool')}
                spellCheck={false}
                onChange={(event) =>
                  setDraft((current) => (current ? { ...current, tool: event.target.value } : current))
                }
              />
            </label>

            <label className="hooks-form__field">
              <span>{t('Command')}</span>
              <textarea
                className="input hooks-form__command"
                value={draft.command}
                rows={3}
                disabled={saving}
                placeholder={t('A shell command, run in the project folder.')}
                spellCheck={false}
                onChange={(event) =>
                  setDraft((current) => (current ? { ...current, command: event.target.value } : current))
                }
              />
            </label>

            <label className="hooks-form__field hooks-form__timeout">
              <span>{t('Timeout (seconds)')}</span>
              <input
                className="input"
                type="number"
                min={1}
                max={60}
                value={draft.timeoutSeconds}
                disabled={saving}
                onChange={(event) =>
                  setDraft((current) =>
                    current ? { ...current, timeoutSeconds: Number(event.target.value) } : current
                  )
                }
              />
            </label>

            <p className="hooks-form__hint">
              {t(
                'The command gets PI_HOOK_EVENT; tool events also set PI_HOOK_TOOL and write a JSON payload to standard input.'
              )}
            </p>

            {formError ? (
              <p className="hooks-settings__form-error" role="alert">
                {formError}
              </p>
            ) : null}

            <div className="hooks-form__actions">
              <button
                type="button"
                className="btn"
                disabled={saving}
                onClick={cancelDraft}
              >
                {t('Cancel')}
              </button>
              <button type="button" className="btn btn--primary" disabled={saving} onClick={() => void saveDraft()}>
                {saving ? t('Saving…') : t('Save')}
              </button>
            </div>
          </div>
        </SettingsGroup>
      ) : null}

      {removeTarget ? (
        <ConfirmDialog
          title={t('Remove hook?')}
          body={t('This removes the hook from hooks.json. It cannot be undone.')}
          confirmLabel={saving ? 'Removing…' : 'Remove'}
          confirmBusy={saving}
          confirmDisabled={saving}
          tone="danger"
          onConfirm={() => void confirmRemove()}
          onCancel={() => {
            if (saving) return
            setRemoveTarget(null)
          }}
        />
      ) : null}
    </div>
  )
}
