import { useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { PermissionMode } from '@shared/types'
import { DEFAULT_IMAGE_OUTPUT_DIR, IMAGE_MODELS, IMAGE_QUALITIES } from '@shared/types'
import { resolveSavedModel } from '@shared/provider-models'
import { useT } from '../../lib/i18n'
import { IMAGE_RATIO_OPTIONS, imageModelName, imageQualityLabel } from '../../lib/image-options'
import { errorText } from '../../lib/ipc-error'
import { DEFAULT_THINKING_LEVELS } from '../../lib/thinking'
import { useAppStore } from '../../store/useAppStore'
import { ConfirmDialog } from '../ConfirmDialog'
import { Switch } from '../Switch'
import { modelSpec, ModelSelect, useModelChoices } from './ModelSelect'
import { PageIntro, SettingsGroup, SettingsSelect, type SettingsSelectOption } from './SettingsShared'
import '../../styles/settings-agent.css'

/**
 * The three levels with the exact words `PermissionPicker` shows. That list is
 * private to the component, so the strings live here too; sharing the English
 * keys is what keeps the two dialogs from drifting into different wording.
 */
const PERMISSION_MODES: { value: PermissionMode; label: string; description: string }[] = [
  { value: 'ask', label: 'Request approval', description: 'Ask before every agent tool operation.' },
  {
    value: 'auto',
    label: 'Approve for me',
    description: 'Approve ordinary files in the working folder; ask for commands and other access.'
  },
  { value: 'full', label: 'Full access', description: 'Allow all agent tools without approval.' }
]

/** The row shape GeneralSettings uses: title and description left, control right. */
function SettingsItemRow({
  title,
  description,
  children
}: {
  title: string
  description?: string
  children: ReactNode
}) {
  return (
    // The page's own row class: these descriptions are two lines long, and the
    // shared row sizes its text column by content — which pushed the control
    // onto a second line instead of holding it on the row's right edge.
    <div className="settings-item-row settings-item-row--agent">
      <div className="settings-item-row__info">
        <span className="settings-item-row__title">{title}</span>
        {description ? <span className="settings-item-row__desc">{description}</span> : null}
      </div>
      {children}
    </div>
  )
}


/**
 * A reasoning-effort select.
 *
 * The levels Pi reports belong to the model on screen. A saved effort that came
 * from another model is still offered, or the control would read as unset.
 */
function LevelSelect({
  label,
  value,
  levels,
  emptyLabel,
  onChange,
  disabled = false,
  busy = false
}: {
  label: string
  value: string
  levels: readonly string[]
  emptyLabel: string
  onChange: (level: string) => void
  disabled?: boolean
  busy?: boolean
}) {
  const t = useT()
  const levelLabel = (level: string) => t(level.charAt(0).toUpperCase() + level.slice(1))
  const match = value
    ? levels.find((level) => level.toLowerCase() === value.toLowerCase())
    : undefined
  const options: SettingsSelectOption[] = [{ value: '', label: emptyLabel }]
  for (const level of levels) {
    options.push({ value: level, label: levelLabel(level) })
  }
  if (value && !match) options.push({ value, label: levelLabel(value) })
  return (
    <SettingsSelect
      label={label}
      value={match ?? value}
      options={options}
      onChange={onChange}
      menuWidth={200}
      disabled={disabled}
      busy={busy}
    />
  )
}

/**
 * The defaults a new conversation starts with and how its work is shown.
 * Every control saves on the spot — this dialog has no save button.
 */
export function AgentSettings() {
  const settings = useAppStore((state) => state.settings)
  const updateSettings = useAppStore((state) => state.updateSettings)
  const refreshModelCatalog = useAppStore((state) => state.refreshModelCatalog)
  const liveLevels = useAppStore((state) => state.thinkingLevels)
  const showToast = useAppStore((state) => state.showToast)
  const t = useT()
  const { models, groups } = useModelChoices()
  const [confirmFullAccess, setConfirmFullAccess] = useState(false)
  const [savingPermission, setSavingPermission] = useState<PermissionMode | null>(null)
  // A model, a level or a switch stays on the old value until the file answers.
  // One write at a time, including a permission change, so two patches cannot
  // overwrite each other.
  const [savingKey, setSavingKey] = useState<string | null>(null)
  const choiceLocked = savingPermission !== null || savingKey !== null
  const [imageDirBusy, setImageDirBusy] = useState<'save' | 'reset' | null>(null)
  // The output folder is a text field, so it commits on blur or Enter; the
  // main process refuses a path that would leave the project.
  const [imageOutputDirDraft, setImageOutputDirDraft] = useState(
    settings.imageOutputDir ?? DEFAULT_IMAGE_OUTPUT_DIR
  )
  const pendingImageOutputDir = useRef<string | undefined | null>(null)
  const cancelImageOutputDirRef = useRef(false)

  useEffect(() => {
    setImageOutputDirDraft(settings.imageOutputDir ?? DEFAULT_IMAGE_OUTPUT_DIR)
  }, [settings.imageOutputDir])

  const saveImageOutputDir = async (next: string | undefined, reason: 'save' | 'reset' = 'save') => {
    setImageDirBusy(reason)
    try {
      await updateSettings({ imageOutputDir: next })
      showToast(t('Settings saved'))
      return true
    } catch (error) {
      showToast(t(errorText(error)), 'error')
      return false
    } finally {
      setImageDirBusy((current) => (current === reason ? null : current))
    }
  }

  const commitImageOutputDir = () => {
    if (imageDirBusy !== null) return
    const next = imageOutputDirDraft.trim() || undefined
    const saved = settings.imageOutputDir?.trim() || undefined
    if (next === saved || next === pendingImageOutputDir.current) return
    pendingImageOutputDir.current = next
    void saveImageOutputDir(next, 'save').finally(() => {
      pendingImageOutputDir.current = null
    })
  }

  const isImageOutputDirDefault =
    !settings.imageOutputDir?.trim() && imageOutputDirDraft.trim() === DEFAULT_IMAGE_OUTPUT_DIR

  // A provider saved in the Model page is not in this store until the catalog is
  // re-read, and this page has to work with no Pi process to tell it otherwise.
  useEffect(() => {
    void refreshModelCatalog()
  }, [refreshModelCatalog])

  // This is a saved default for new conversations, so it can use Pi's generic
  // effort choices even when no running session has reported model-specific levels.
  const levels: readonly string[] = liveLevels.length > 0 ? liveLevels : DEFAULT_THINKING_LEVELS
  const permissionMode = settings.permissionMode ?? 'ask'
  const defaultModel = resolveSavedModel(settings.model, settings.provider, models)
  const subagentModel = resolveSavedModel(settings.subagentModel, settings.subagentProvider, models)

  // The same vocabulary the composer's image mode offers, so a default picked
  // here reads exactly like the chip a writer meets while drawing.
  const imageModelOptions: SettingsSelectOption[] = [
    { value: '', label: t('Gateway default') },
    ...IMAGE_MODELS.map((id) => ({ value: id, label: imageModelName(id) }))
  ]
  const imageSizeOptions: SettingsSelectOption[] = IMAGE_RATIO_OPTIONS.map((option) => ({
    value: option.value,
    label: option.value ? option.label : t('Auto')
  }))
  const imageQualityOptions: SettingsSelectOption[] = IMAGE_QUALITIES.map((value) => ({
    value,
    label: imageQualityLabel(value, t)
  }))

  const saveChoice = (key: string, patch: Parameters<typeof updateSettings>[0]) => {
    if (choiceLocked) return
    setSavingKey(key)
    void updateSettings(patch)
      .catch((error) => showToast(t(errorText(error)), 'error'))
      .finally(() => setSavingKey((current) => (current === key ? null : current)))
  }

  const saveModel = (spec: string) => {
    if (!spec) {
      saveChoice('model', { model: undefined, provider: undefined })
      return
    }
    const model = models.find((item) => modelSpec(item) === spec)
    if (!model) return
    // Kept in the shape the rest of the app compares: `provider/id`, plus the
    // provider id on its own, exactly as `setModel` writes the live choice.
    saveChoice('model', { model: spec, provider: model.provider })
  }

  const saveSubagentModel = (spec: string) => {
    if (!spec) {
      saveChoice('subagentModel', { subagentModel: undefined, subagentProvider: undefined })
      return
    }
    const model = models.find((item) => modelSpec(item) === spec)
    if (!model) return
    saveChoice('subagentModel', { subagentModel: spec, subagentProvider: model.provider })
  }

  const savePermission = async (value: PermissionMode) => {
    if (choiceLocked) return
    setSavingPermission(value)
    try {
      await updateSettings({ permissionMode: value })
      setConfirmFullAccess(false)
    } catch {
      showToast('Could not update agent permissions', 'error')
    } finally {
      setSavingPermission(null)
    }
  }

  // The picker's safety step, kept here too: full access is never one click away.
  const pickPermission = (value: PermissionMode) => {
    if (choiceLocked || value === permissionMode) return
    if (value === 'full') {
      setConfirmFullAccess(true)
      return
    }
    void savePermission(value)
  }

  return (
    <div className="settings-page">
      <PageIntro
        description={t('What every new conversation starts with, and how the work it does is shown to you.')}
      />

      <SettingsGroup title={t('Agent defaults')}>
        <SettingsItemRow
          title={t('Default model')}
          description={savingKey === 'model' ? t('Updating…') : t('The model a new conversation starts with. The conversation on screen keeps the model it already chose.')}
        >
          <ModelSelect
            label={savingKey === 'model' ? `${t('Default model')} · ${t('Updating…')}` : t('Default model')}
            value={defaultModel ? modelSpec(defaultModel) : (settings.model ?? '')}
            groups={groups}
            emptyLabel={t('Automatic (Pi default)')}
            onChange={saveModel}
            disabled={choiceLocked}
            busy={savingKey === 'model'}
          />
        </SettingsItemRow>

        <SettingsItemRow
          title={t('Default permission')}
          description={
            savingPermission
              ? t('Updating…')
              : t('How Pi asks before it uses a tool. This one applies straight away, including to a conversation already running.')
          }
        >
          <div
            className="segmented"
            role="group"
            aria-label={savingPermission ? `${t('Default permission')} · ${t('Updating…')}` : t('Default permission')}
            aria-busy={savingPermission !== null || undefined}
          >
            {PERMISSION_MODES.map((entry) => {
              const active = entry.value === permissionMode
              const writing = savingPermission === entry.value
              return (
                <button
                  key={entry.value}
                  type="button"
                  data-active={active}
                  aria-pressed={active}
                  aria-busy={writing || undefined}
                  title={writing ? t('Updating…') : t(entry.description)}
                  disabled={choiceLocked}
                  onClick={() => pickPermission(entry.value)}
                >
                  {t(entry.label)}
                </button>
              )
            })}
          </div>
        </SettingsItemRow>

        {/* Seven effort levels do not fit one segmented control, so this row
            gets a select; the scale is Pi's, not a made-up shortlist. */}
        <SettingsItemRow
          title={t('Default reasoning effort')}
          description={savingKey === 'thinking' ? t('Updating…') : t('The reasoning effort a new conversation starts with. Automatic leaves the choice to Pi.')}
        >
          <LevelSelect
            label={savingKey === 'thinking' ? `${t('Default reasoning effort')} · ${t('Updating…')}` : t('Default reasoning effort')}
            value={settings.thinkingLevel ?? ''}
            levels={levels}
            emptyLabel={t('Automatic (Pi default)')}
            onChange={(level) => saveChoice('thinking', { thinkingLevel: level || undefined })}
            disabled={choiceLocked}
            busy={savingKey === 'thinking'}
          />
        </SettingsItemRow>

        <SettingsItemRow
          title={t('Default plan mode')}
          description={savingKey === 'plan' ? t('Updating…') : t('Start new conversations in Plan Mode with read-only file tools, user questions, and plan review. Approving a plan starts implementation. Use /plan off to leave Plan Mode. Open and resumed conversations keep their saved mode.')}
        >
          <Switch
            checked={settings.defaultPlanMode === true}
            onChange={(checked) => saveChoice('plan', { defaultPlanMode: checked })}
            label={savingKey === 'plan' ? `${t('Default plan mode')} · ${t('Updating…')}` : t('Default plan mode')}
            busy={savingKey === 'plan'}
            disabled={choiceLocked && savingKey !== 'plan'}
          />
        </SettingsItemRow>
      </SettingsGroup>

      <SettingsGroup title={t('Subagents')}>
        <SettingsItemRow
          title={t('Subagent model')}
          description={savingKey === 'subagentModel' ? t('Updating…') : t('The model a spawned subagent runs on. Follow the conversation keeps the model of the conversation that delegated the task. Reaches the subagents dispatched by conversations started from now on.')}
        >
          <ModelSelect
            label={savingKey === 'subagentModel' ? `${t('Subagent model')} · ${t('Updating…')}` : t('Subagent model')}
            value={subagentModel ? modelSpec(subagentModel) : (settings.subagentModel ?? '')}
            groups={groups}
            emptyLabel={t('Follow the conversation')}
            className="settings-select--subagent"
            onChange={saveSubagentModel}
            disabled={choiceLocked}
            busy={savingKey === 'subagentModel'}
          />
        </SettingsItemRow>

        <SettingsItemRow
          title={t('Subagent reasoning effort')}
          description={savingKey === 'subagentThinking' ? t('Updating…') : t('The reasoning effort a spawned subagent runs with. The setup is written when a conversation starts, so it reaches the subagents of new conversations.')}
        >
          <LevelSelect
            label={savingKey === 'subagentThinking' ? `${t('Subagent reasoning effort')} · ${t('Updating…')}` : t('Subagent reasoning effort')}
            value={settings.subagentThinking ?? ''}
            levels={levels}
            emptyLabel={t('Follow the conversation')}
            onChange={(level) => saveChoice('subagentThinking', { subagentThinking: level || undefined })}
            disabled={choiceLocked}
            busy={savingKey === 'subagentThinking'}
          />
        </SettingsItemRow>
      </SettingsGroup>

      <SettingsGroup title={t('Composer')}>
        <SettingsItemRow
          title={t('Auto-mention pasted images')}
          description={savingKey === 'paste' ? t('Updating…') : t('Reference a pasted picture in the message, not only attach it.')}
        >
          <Switch
            checked={settings.pasteMentions === true}
            onChange={(checked) => saveChoice('paste', { pasteMentions: checked })}
            label={savingKey === 'paste' ? `${t('Auto-mention pasted images')} · ${t('Updating…')}` : t('Auto-mention pasted images')}
            busy={savingKey === 'paste'}
            disabled={choiceLocked && savingKey !== 'paste'}
          />
        </SettingsItemRow>
        <SettingsItemRow
          title={t('Predict the next prompt')}
          description={savingKey === 'prediction' ? t('Updating…') : t('After a turn finishes, suggest your likely next message as ghost text in the composer. Tab accepts it. Each turn spends one extra model call.')}
        >
          <Switch
            checked={settings.promptPrediction === true}
            onChange={(checked) => saveChoice('prediction', { promptPrediction: checked })}
            label={savingKey === 'prediction' ? `${t('Predict the next prompt')} · ${t('Updating…')}` : t('Predict the next prompt')}
            busy={savingKey === 'prediction'}
            disabled={choiceLocked && savingKey !== 'prediction'}
          />
        </SettingsItemRow>
      </SettingsGroup>

      <SettingsGroup title={t('Image generation')}>
        <SettingsItemRow
          title={t('Default image model')}
          description={savingKey === 'imageModel' ? t('Updating…') : t('The image model a new image request uses. Gateway default follows the model the gateway has configured.')}
        >
          <SettingsSelect
            label={savingKey === 'imageModel' ? `${t('Default image model')} · ${t('Updating…')}` : t('Default image model')}
            value={settings.imageModel ?? ''}
            options={imageModelOptions}
            onChange={(value) => saveChoice('imageModel', { imageModel: value || undefined })}
            menuWidth={260}
            disabled={choiceLocked}
            busy={savingKey === 'imageModel'}
          />
        </SettingsItemRow>

        <SettingsItemRow
          title={t('Default image size')}
          description={savingKey === 'imageSize' ? t('Updating…') : t('The shape a generated picture starts with. Auto leaves the choice to the gateway.')}
        >
          <SettingsSelect
            label={savingKey === 'imageSize' ? `${t('Default image size')} · ${t('Updating…')}` : t('Default image size')}
            value={settings.imageSize ?? ''}
            options={imageSizeOptions}
            onChange={(value) => saveChoice('imageSize', { imageSize: value || undefined })}
            menuWidth={190}
            disabled={choiceLocked}
            busy={savingKey === 'imageSize'}
          />
        </SettingsItemRow>

        <SettingsItemRow
          title={t('Default image quality')}
          description={savingKey === 'imageQuality' ? t('Updating…') : t('The quality a new image request starts with.')}
        >
          <SettingsSelect
            label={savingKey === 'imageQuality' ? `${t('Default image quality')} · ${t('Updating…')}` : t('Default image quality')}
            value={settings.imageQuality ?? 'auto'}
            options={imageQualityOptions}
            onChange={(value) => saveChoice('imageQuality', { imageQuality: value })}
            menuWidth={170}
            disabled={choiceLocked}
            busy={savingKey === 'imageQuality'}
          />
        </SettingsItemRow>

        <SettingsItemRow
          title={t('Image output folder')}
          description={t('The folder inside the project where generated pictures are saved. Use a path relative to the project; the app creates it when needed.')}
        >
          <div className="settings-path-field">
            <input
              className="input settings-path-input"
              value={imageOutputDirDraft}
              placeholder={DEFAULT_IMAGE_OUTPUT_DIR}
              aria-label={t('Image output folder')}
              aria-busy={imageDirBusy !== null || undefined}
              disabled={imageDirBusy !== null}
              spellCheck={false}
              onFocus={() => {
                cancelImageOutputDirRef.current = false
              }}
              onChange={(event) => setImageOutputDirDraft(event.target.value)}
              onBlur={() => {
                if (cancelImageOutputDirRef.current) {
                  cancelImageOutputDirRef.current = false
                  return
                }
                commitImageOutputDir()
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return
                if (event.key === 'Enter') {
                  event.preventDefault()
                  commitImageOutputDir()
                  return
                }
                if (event.key === 'Escape') {
                  event.preventDefault()
                  event.stopPropagation()
                  cancelImageOutputDirRef.current = true
                  setImageOutputDirDraft(settings.imageOutputDir ?? DEFAULT_IMAGE_OUTPUT_DIR)
                  event.currentTarget.blur()
                }
              }}
            />
            <button
              type="button"
              className="btn btn--sm"
              disabled={imageDirBusy !== null || isImageOutputDirDefault}
              aria-busy={imageDirBusy === 'reset' || undefined}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                if (imageDirBusy !== null || isImageOutputDirDefault) return
                const previousDraft = imageOutputDirDraft
                setImageOutputDirDraft(DEFAULT_IMAGE_OUTPUT_DIR)
                if (settings.imageOutputDir) {
                  void saveImageOutputDir(undefined, 'reset').then((ok) => {
                    if (!ok) setImageOutputDirDraft(previousDraft)
                  })
                }
              }}
            >
              {t(imageDirBusy === 'reset' ? 'Resetting…' : 'Reset')}
            </button>
          </div>
        </SettingsItemRow>
      </SettingsGroup>

      <SettingsGroup title={t('Message folding')}>
        <SettingsItemRow
          title={t('Auto-fold the working process')}
          description={savingKey === 'fold' ? t('Updating…') : t('Keep completed tool groups folded under a summary. Click the summary to see commands, results, and edits.')}
        >
          <Switch
            checked={settings.autoFoldProcess !== false}
            onChange={(checked) => saveChoice('fold', { autoFoldProcess: checked })}
            label={savingKey === 'fold' ? `${t('Auto-fold the working process')} · ${t('Updating…')}` : t('Auto-fold the working process')}
            busy={savingKey === 'fold'}
            disabled={choiceLocked && savingKey !== 'fold'}
          />
        </SettingsItemRow>

        {/* A different thing from the row above: this one is about the live list
            while the agent works, not about a turn that has already settled. */}
        <SettingsItemRow
          title={t('Tool call summary')}
          description={savingKey === 'summary' ? t('Updating…') : t('Gather consecutive tool calls into one expandable summary while they run.')}
        >
          <Switch
            checked={settings.toolCallSummary !== false}
            onChange={(checked) => saveChoice('summary', { toolCallSummary: checked })}
            label={savingKey === 'summary' ? `${t('Tool call summary')} · ${t('Updating…')}` : t('Tool call summary')}
            busy={savingKey === 'summary'}
            disabled={choiceLocked && savingKey !== 'summary'}
          />
        </SettingsItemRow>
      </SettingsGroup>

      <SettingsGroup title={t('Chat titles')}>
        <SettingsItemRow
          title={t('Auto-generate title')}
          description={savingKey === 'title' ? t('Updating…') : t('Name a new conversation as soon as its first prompt is sent. This spends one extra model call.')}
        >
          <Switch
            checked={settings.autoTitle === true}
            onChange={(checked) => saveChoice('title', { autoTitle: checked })}
            label={savingKey === 'title' ? `${t('Auto-generate title')} · ${t('Updating…')}` : t('Auto-generate title')}
            busy={savingKey === 'title'}
            disabled={choiceLocked && savingKey !== 'title'}
          />
        </SettingsItemRow>
      </SettingsGroup>

      {confirmFullAccess
        ? createPortal(
            <ConfirmDialog
              className="permission-confirm"
              title={t('Enable full access?')}
              body={t(
                'Full access lets the agent read and change files outside the working folder, run commands, and access the network with your system account permissions. Tool operations will no longer ask for approval. You can switch back at any time.'
              )}
              tone="danger"
              confirmLabel={savingPermission === 'full' ? 'Saving…' : 'Confirm'}
              confirmBusy={savingPermission === 'full'}
              confirmDisabled={savingPermission === 'full'}
              onCancel={() => {
                if (savingPermission !== 'full') setConfirmFullAccess(false)
              }}
              onConfirm={() => {
                void savePermission('full')
              }}
            />,
            document.body
          )
        : null}
    </div>
  )
}
