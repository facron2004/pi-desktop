import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  AlertTriangle,
  ChevronDown,
  Clock,
  Ellipsis,
  FolderOpen,
  Loader2,
  MessageSquarePlus,
  Pause,
  Play,
  Plus,
  Search,
  Square,
  SquarePen,
  X
} from 'lucide-react'
import type {
  AppLanguage,
  ModelInfo,
  ScheduledTask,
  ScheduledTaskInput,
  ScheduledTaskSchedule,
  ScheduledTaskSessionMode,
  Workspace
} from '@shared/types'
import { resolveSavedModel, selectableModels } from '@shared/provider-models'
import { DateTimeField } from './DateTimeField'
import { Popover } from './Popover'
import { SettingsSelect, type SettingsSelectOption } from './settings/SettingsShared'
import { useAppStore } from '../store/useAppStore'
import { useT } from '../lib/i18n'
import { formatDefaultDateTime } from '../lib/intl'
import { errorText } from '../lib/ipc-error'
import { useNow } from '../hooks/useNow'
import { rowIndexAfterKey } from '../lib/row-nav'
import { DEFAULT_THINKING_LEVELS } from '../lib/thinking'
import '../styles/scheduled-tasks.css'

type RepeatKind = 'once' | 'daily' | 'weekly'
type TaskState = 'active' | 'paused' | 'ended'
type StatusFilter = TaskState | 'all'
type DetailTab = 'rule' | 'records'

interface TaskForm {
  id?: string
  title: string
  prompt: string
  workspaceId: string
  model: string
  thinkingLevel: string
  sessionMode: ScheduledTaskSessionMode
  kind: RepeatKind
  dateTime: string
  time: string
  weekday: number
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const STATUS_FILTERS: StatusFilter[] = ['active', 'paused', 'ended', 'all']

const modelSpec = (model: ModelInfo): string => `${model.provider}/${model.id}`

function levelLabel(level: string): string {
  return level.charAt(0).toUpperCase() + level.slice(1)
}

function localDateTime(timestamp: number): string {
  const date = new Date(timestamp)
  date.setMinutes(date.getMinutes() - date.getTimezoneOffset())
  return date.toISOString().slice(0, 16)
}

function newForm(workspaces: Workspace[], activeWorkspaceId?: string | null): TaskForm {
  const nextHour = new Date(Date.now() + 60 * 60 * 1000)
  nextHour.setSeconds(0, 0)
  return {
    title: '',
    prompt: '',
    workspaceId: workspaces.find((item) => item.id === activeWorkspaceId)?.id ?? workspaces[0]?.id ?? '',
    // Empty means the run follows the model and effort saved in Settings.
    model: '',
    thinkingLevel: '',
    sessionMode: 'new',
    kind: 'once',
    dateTime: localDateTime(nextHour.getTime()),
    time: '09:00',
    weekday: 1
  }
}

function editForm(task: ScheduledTask): TaskForm {
  const form: TaskForm = {
    id: task.id,
    title: task.title,
    prompt: task.prompt,
    workspaceId: task.workspaceId,
    model: task.model ?? '',
    thinkingLevel: task.thinkingLevel ?? '',
    sessionMode: task.sessionMode ?? 'new',
    kind: task.schedule.kind,
    // A recurring task has no single date here; createdAt is a stable stand-in
    // until the user switches the repeat control to "once".
    dateTime: localDateTime(task.schedule.kind === 'once' ? task.schedule.at : task.createdAt),
    time: task.schedule.kind === 'once' ? '09:00' : task.schedule.time,
    weekday: task.schedule.kind === 'weekly' ? task.schedule.weekday : 1
  }
  if (task.schedule.kind === 'daily') form.time = task.schedule.time
  return form
}

function formKey(form: TaskForm): string {
  return JSON.stringify(form)
}

function scheduleFor(form: TaskForm): ScheduledTaskSchedule {
  if (form.kind === 'once') return { kind: 'once', at: new Date(form.dateTime).getTime() }
  if (form.kind === 'weekly') return { kind: 'weekly', time: form.time, weekday: form.weekday }
  return { kind: 'daily', time: form.time }
}

function describeSchedule(task: ScheduledTask, t: (text: string) => string): string {
  if (task.schedule.kind === 'once') {
    return `${t('Once')} · ${formatDefaultDateTime(new Date(task.schedule.at))}`
  }
  if (task.schedule.kind === 'daily') return `${t('Daily')} · ${task.schedule.time}`
  return `${t('Weekly on')} ${t(WEEKDAYS[task.schedule.weekday])} · ${task.schedule.time}`
}

function taskState(task: ScheduledTask, now = Date.now()): TaskState {
  if (task.enabled) return 'active'
  if (task.schedule.kind === 'once' && task.schedule.at <= now) return 'ended'
  return 'paused'
}

function stateLabel(state: TaskState, t: (text: string) => string): string {
  if (state === 'active') return t('Enabled')
  if (state === 'paused') return t('Paused')
  return t('Ended')
}

function runStatusLabel(task: ScheduledTask, t: (text: string) => string, now = Date.now()): string {
  if (task.lastStatus === 'running') return t('Running')
  if (task.lastStatus === 'completed') return t('Completed')
  if (task.lastStatus === 'aborted') return t('Stopped')
  if (task.lastStatus === 'error') return t('Failed')
  return stateLabel(taskState(task, now), t)
}

function formatDateTime(timestamp: number | undefined): string {
  return timestamp ? formatDefaultDateTime(new Date(timestamp)) : '—'
}

const relativeTimeFormatters = new Map<AppLanguage, Intl.RelativeTimeFormat>()

function getRelativeTimeFormatter(language: AppLanguage): Intl.RelativeTimeFormat {
  let formatter = relativeTimeFormatters.get(language)
  if (!formatter) {
    formatter = new Intl.RelativeTimeFormat(language, { numeric: 'auto' })
    relativeTimeFormatters.set(language, formatter)
  }
  return formatter
}

function formatRelative(timestamp: number, language: AppLanguage, now = Date.now()): string {
  const difference = timestamp - now
  const absolute = Math.abs(difference)
  const day = 86_400_000
  const hour = 3_600_000
  const minute = 60_000
  const unit = absolute >= day ? 'day' : absolute >= hour ? 'hour' : absolute >= minute ? 'minute' : 'second'
  const step = unit === 'day' ? day : unit === 'hour' ? hour : unit === 'minute' ? minute : 1_000
  try {
    return getRelativeTimeFormatter(language).format(Math.round(difference / step), unit)
  } catch {
    return ''
  }
}

export function ScheduledTasksDialog() {
  const t = useT()
  // "Next run in 3 minutes" and "Ended" are readings of the clock; the page can
  // stay open, so they re-render on a slow tick instead of freezing.
  const now = useNow(30_000)
  const settings = useAppStore((state) => state.settings)
  const runtimeModels = useAppStore((state) => state.models)
  const catalogModels = useAppStore((state) => state.catalogModels)
  const disabledModelSpecs = useAppStore((state) => state.disabledModelSpecs)
  const refreshModelCatalog = useAppStore((state) => state.refreshModelCatalog)
  const models = useMemo(
    () => selectableModels(runtimeModels, catalogModels, disabledModelSpecs),
    [runtimeModels, catalogModels, disabledModelSpecs]
  )
  const modelGroups = useMemo(() => {
    const groups = new Map<string, ModelInfo[]>()
    for (const model of models) {
      const group = groups.get(model.provider)
      if (group) group.push(model)
      else groups.set(model.provider, [model])
    }
    return [...groups]
  }, [models])
  const [modelLevels, setModelLevels] = useState<string[]>([])
  const [tasks, setTasks] = useState<ScheduledTask[]>([])
  const [loading, setLoading] = useState(true)
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null)
  const [manualOpen, setManualOpen] = useState(false)
  const [detailTab, setDetailTab] = useState<DetailTab>('rule')
  const [draft, setDraft] = useState<TaskForm | null>(null)
  const [blockedSwitch, setBlockedSwitch] = useState<
    { kind: 'task'; task: ScheduledTask } | { kind: 'new' } | { kind: 'conversation' } | { kind: 'close' } | null
  >(null)
  const [draftBase, setDraftBase] = useState('')
  const titleRef = useRef<HTMLInputElement>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const allFilterRef = useRef<HTMLButtonElement>(null)
  const showAllEmptyRef = useRef<HTMLButtonElement>(null)
  const restoreAllFilterRef = useRef(false)
  const listPaneRef = useRef<HTMLElement>(null)
  const detailRef = useRef<HTMLElement>(null)
  const moreActionsRef = useRef<HTMLButtonElement>(null)
  const unsavedRef = useRef<HTMLDivElement>(null)
  const deleteConfirmRef = useRef<HTMLDivElement>(null)
  /** One creation flow at a time: a second press while the chat starts would start another. */
  const startingConversationRef = useRef(false)
  const [startingConversation, setStartingConversation] = useState(false)
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('active')
  const [search, setSearch] = useState('')
  const [saving, setSaving] = useState(false)
  const [workingId, setWorkingId] = useState<string | null>(null)
  const [stoppingId, setStoppingId] = useState<string | null>(null)
  /** Pause and resume share `workingId` with run and delete, so only this one renames the icon. */
  const [togglingId, setTogglingId] = useState<string | null>(null)
  /** Deletion is confirmed inside the detail pane; the desk page never opens a modal. */
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const [error, setError] = useState('')

  const workspaces = settings.workspaces ?? []
  const selectedTask = selectedTaskId
    ? tasks.find((task) => task.id === selectedTaskId)
    : undefined
  const detailOpen = Boolean(draft && (manualOpen || selectedTask))
  const dirty = useMemo(
    () => draft !== null && draftBase !== '' && formKey(draft) !== draftBase,
    [draft, draftBase]
  )
  const detailBusy = Boolean(
    selectedTask &&
    (workingId === selectedTask.id || selectedTask.lastStatus === 'running' || saving)
  )

  // The scheduled page can be the first screen after a restart, before the
  // rest of the app has asked for the saved provider catalog.
  useEffect(() => {
    void refreshModelCatalog()
  }, [refreshModelCatalog])

  // Pi reports the efforts a model supports from its local catalog, so the
  // task can offer the same scale as the composer without starting a process.
  useEffect(() => {
    let cancelled = false
    // The previous model's levels must not describe the new one while its
    // catalog answer is still in flight.
    setModelLevels([])
    const target = draft?.model ? resolveSavedModel(draft.model, undefined, models) : undefined
    if (!target) {
      return () => { cancelled = true }
    }
    const query = window.pi.modelCatalog?.thinkingLevels
    if (typeof query !== 'function') {
      return () => { cancelled = true }
    }
    void query(target.provider, target.id)
      .then((levels) => {
        if (!cancelled) setModelLevels(levels)
      })
      .catch(() => {
        if (!cancelled) setModelLevels([])
      })
    return () => { cancelled = true }
  }, [draft?.model, models])

  const load = useCallback(async () => {
    setLoading(true)
    try {
      setTasks(await window.pi.scheduledTasks.list())
      setError('')
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    const unsubscribe = window.pi.scheduledTasks.onChanged(setTasks)
    void load()
    return unsubscribe
  }, [load])

  // A task deleted in another window must not leave its detail pane behind.
  useEffect(() => {
    if (!selectedTaskId || loading || manualOpen) return
    if (tasks.some((task) => task.id === selectedTaskId)) return
    setSelectedTaskId(null)
    setDraft(null)
    setDraftBase('')
    setConfirmingDelete(false)
    setBlockedSwitch(null)
  }, [tasks, selectedTaskId, loading, manualOpen])

  // An untouched detail follows a task another window just changed; a dirty
  // draft is the user's work and is never overwritten.
  useEffect(() => {
    if (!selectedTask || manualOpen || dirty) return
    const base = editForm(selectedTask)
    const key = formKey(base)
    if (key === draftBase) return
    setDraft(base)
    setDraftBase(key)
  }, [selectedTask, manualOpen, dirty, draftBase])

  // Inline notices can mount above or below the current scroll position of the
  // detail form; bring them into view so the user sees what blocked or awaits
  // confirmation immediately.
  useEffect(() => {
    if (!blockedSwitch) return
    const frame = requestAnimationFrame(() => {
      unsavedRef.current?.scrollIntoView({ block: 'nearest' })
    })
    return () => cancelAnimationFrame(frame)
  }, [blockedSwitch])

  useEffect(() => {
    if (!confirmingDelete) return
    const frame = requestAnimationFrame(() => {
      deleteConfirmRef.current?.scrollIntoView({ block: 'nearest' })
      deleteConfirmRef.current?.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(frame)
  }, [confirmingDelete])

  useEffect(() => {
    if (statusFilter !== 'all' || !restoreAllFilterRef.current) return
    restoreAllFilterRef.current = false
    const frame = requestAnimationFrame(() => allFilterRef.current?.focus())
    return () => cancelAnimationFrame(frame)
  }, [statusFilter])

  /**
   * Move the pane without asking. The guarded entry points below are what the
   * rows, the New task button and the close button call; this is the body they
   * run once the draft is safe (never dirty, or just discarded).
   */
  const showTask = (task: ScheduledTask) => {
    const base = editForm(task)
    setSelectedTaskId(task.id)
    setManualOpen(false)
    setDetailTab('rule')
    setDraft(base)
    setDraftBase(formKey(base))
    setConfirmingDelete(false)
    setBlockedSwitch(null)
    setError('')
  }

  const showNewTask = () => {
    const base = newForm(workspaces, settings.activeWorkspaceId)
    setSelectedTaskId(null)
    setManualOpen(true)
    setDetailTab('rule')
    setDraft(base)
    setDraftBase(formKey(base))
    setConfirmingDelete(false)
    setBlockedSwitch(null)
    setError('')
    // The pane mounts after this state commits; the next keystroke belongs in
    // the name field, not on the button that opened the form.
    requestAnimationFrame(() => titleRef.current?.focus())
  }

  /**
   * The other way to create a task: a new chat in this project, where Pi asks
   * the questions and calls `desktop_schedule` with the answers. The first
   * message is the reader's request, so the agent starts on the task they
   * chose; the tool is the only thing that writes the task.
   */
  const startConversationCreation = async () => {
    if (startingConversationRef.current) return
    // The project on screen is the truth: selecting a conversation in another
    // project writes `workspace` in the same commit, while the saved
    // `activeWorkspaceId` can still name the project the reader just left.
    const store = useAppStore.getState()
    const target = store.workspace
      ?? workspaces.find((workspace) => workspace.id === settings.activeWorkspaceId)
      ?? workspaces[0]
    if (!target) return
    startingConversationRef.current = true
    setStartingConversation(true)
    try {
      if (useAppStore.getState().workspace?.id !== target.id) {
        await useAppStore.getState().switchProject(target.path)
        if (useAppStore.getState().workspace?.id !== target.id) {
          throw new Error(t('Could not open the project.'))
        }
      }
      // The task tool is a working-mode tool: this conversation must start in
      // Default even when Settings seeds new chats into Plan Mode.
      const previousDraft = useAppStore.getState().draftId
      const previousMode = previousDraft ? useAppStore.getState().threads[previousDraft]?.agentMode : undefined
      await useAppStore.getState().newChat({ agentMode: 'default' })
      const draftKey = useAppStore.getState().draftId
      if (
        draftKey &&
        draftKey === previousDraft &&
        previousMode !== undefined &&
        previousMode !== 'default' &&
        (typeof window.pi.runtime.has === 'function'
          ? await window.pi.runtime.has(draftKey).catch(() => false)
          : false)
      ) {
        // A blank chat the reader already switched (a mode chip starts a real
        // process, not a speculative one) must hear the mode the kickoff needs.
        await useAppStore.getState().setAgentMode('default', draftKey)
      }
      await useAppStore.getState().send(
        t('I want to create a scheduled task. Ask me what you still need to know — what the task should do, when it should run, which project it belongs to, and whether every run starts a new conversation — then create it with desktop_schedule. Use the default model and reasoning effort unless I say otherwise.'),
        [],
        'steer'
      )
    } catch (cause) {
      useAppStore.getState().showToast(errorText(cause), 'error')
    } finally {
      startingConversationRef.current = false
      setStartingConversation(false)
    }
  }

  const openConversationCreation = () => {
    if (dirty) {
      setBlockedSwitch({ kind: 'conversation' })
      return
    }
    void startConversationCreation()
  }

  /**
   * A dirty form is the reader's work. Clicking another row, New task or the
   * close button used to replace it on the spot and lose a typed prompt; the
   * switch waits here until the reader keeps editing or discards it. The
   * confirmation is inline because a desk page never opens a modal.
   */
  const openTask = (task: ScheduledTask) => {
    if (!manualOpen && selectedTaskId === task.id) return
    if (dirty) {
      setBlockedSwitch({ kind: 'task', task })
      return
    }
    showTask(task)
  }

  const openNewTask = () => {
    if (dirty) {
      setBlockedSwitch({ kind: 'new' })
      return
    }
    showNewTask()
  }

  const requestCloseDetail = () => {
    if (dirty) {
      setBlockedSwitch({ kind: 'close' })
      return
    }
    closeDetail()
  }

  const closeDetail = () => {
    const hadFocus = Boolean(detailRef.current?.contains(document.activeElement))
    const previouslySelected = selectedTaskId
    setSelectedTaskId(null)
    setManualOpen(false)
    setDraft(null)
    setDraftBase('')
    setConfirmingDelete(false)
    setError('')
    setBlockedSwitch(null)
    if (hadFocus) {
      requestAnimationFrame(() => {
        const targetRow = previouslySelected
          ? listPaneRef.current?.querySelector<HTMLElement>(
              `[data-scheduled-task="${CSS.escape(previouslySelected)}"]`
            )
          : null
        const fallback =
          targetRow ??
          listPaneRef.current?.querySelector<HTMLElement>('[data-scheduled-task]') ??
          searchInputRef.current
        fallback?.focus()
      })
    }
  }

  /** Carry out the switch that was waiting on a dirty draft; it replaces the draft. */
  const runBlockedSwitch = () => {
    const target = blockedSwitch
    setBlockedSwitch(null)
    if (!target) return
    if (target.kind === 'task') {
      showTask(target.task)
      return
    }
    if (target.kind === 'new') {
      showNewTask()
      return
    }
    if (target.kind === 'conversation') {
      void startConversationCreation()
      return
    }
    closeDetail()
  }

  const save = async (event?: FormEvent) => {
    event?.preventDefault()
    if (!draft || saving || !dirty) return
    if (!draft.title.trim() || !draft.prompt.trim() || !draft.workspaceId) return
    setSaving(true)
    setError('')
    const input: ScheduledTaskInput = {
      title: draft.title.trim(),
      prompt: draft.prompt.trim(),
      workspaceId: draft.workspaceId,
      schedule: scheduleFor(draft),
      // An empty control follows the app's saved default, so it stays absent.
      model: draft.model || undefined,
      thinkingLevel: draft.thinkingLevel || undefined,
      // A fresh conversation per run is the default, so only `reuse` is stored.
      sessionMode: draft.sessionMode === 'reuse' ? 'reuse' : undefined
    }
    const previousIds = new Set(tasks.map((task) => task.id))
    try {
      const next = manualOpen
        ? await window.pi.scheduledTasks.create(input)
        : draft.id
          ? await window.pi.scheduledTasks.update(draft.id, input)
          : []
      setTasks(next)
      const target = manualOpen
        ? next.find((task) => !previousIds.has(task.id))
        : next.find((task) => task.id === draft.id)
      if (target) {
        const base = editForm(target)
        setSelectedTaskId(target.id)
        setManualOpen(false)
        setDraft(base)
        setDraftBase(formKey(base))
        setDetailTab('rule')
        if (manualOpen) {
          setSearch('')
          setStatusFilter('all')
        }
      } else {
        closeDetail()
      }
      // A switch that was waiting on this draft can happen now: the form is
      // clean, so the guard in the row handlers would let it through. The
      // conversation door is the exception: the reader just saved the task, so
      // carrying that door out would create a second task in a chat.
      if (blockedSwitch) {
        if (blockedSwitch.kind === 'conversation') setBlockedSwitch(null)
        else runBlockedSwitch()
      }
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setSaving(false)
    }
  }

  const perform = async (id: string, action: () => Promise<ScheduledTask[]>): Promise<boolean> => {
    setWorkingId(id)
    setError('')
    try {
      setTasks(await action())
      return true
    } catch (cause) {
      setError(errorText(cause))
      return false
    } finally {
      setWorkingId(null)
    }
  }

  const removeTask = async (task: ScheduledTask) => {
    const removed = await perform(task.id, () => window.pi.scheduledTasks.remove(task.id))
    if (removed) closeDetail()
  }

  /**
   * Stop the run a task is doing now.
   *
   * The list is not patched here: the service publishes the finished task, and
   * `onChanged` repaints it as stopped. Everything else in the detail pane is
   * gated while a run is going, so this is the one action that has to work.
   */
  const stopTaskRun = async (task: ScheduledTask) => {
    setWorkingId(task.id)
    setStoppingId(task.id)
    setError('')
    try {
      await window.pi.scheduledTasks.stopRun(task.id)
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setWorkingId(null)
      setStoppingId(null)
    }
  }

  const discardDraft = () => {
    setBlockedSwitch(null)
    if (manualOpen) {
      closeDetail()
      return
    }
    if (!selectedTask) {
      closeDetail()
      return
    }
    const base = editForm(selectedTask)
    setDraft(base)
    setDraftBase(formKey(base))
    setError('')
  }

  const currentWorkspaceName = (id: string) =>
    workspaces.find((workspace) => workspace.id === id)?.name ?? t('Project unavailable')
  const selectedModel = draft?.model ? resolveSavedModel(draft.model, undefined, models) : undefined
  // A model the catalog does not know keeps Pi's full scale rather than
  // hiding an effort that was saved earlier.
  const levelChoices = selectedModel && modelLevels.length > 0
    ? modelLevels
    : [...DEFAULT_THINKING_LEVELS]
  const levelOptions = draft?.thinkingLevel &&
    !levelChoices.some((level) => level.toLowerCase() === draft.thinkingLevel.toLowerCase())
    ? [...levelChoices, draft.thinkingLevel]
    : levelChoices
  const repeatOptions: SettingsSelectOption[] = [
    { value: 'once', label: t('Once') },
    { value: 'daily', label: t('Daily') },
    { value: 'weekly', label: t('Weekly') }
  ]
  const weekdayOptions: SettingsSelectOption[] = WEEKDAYS.map((day, index) => ({
    value: String(index),
    label: t(day)
  }))
  const workspaceOptions: SettingsSelectOption[] = workspaces.map((workspace) => ({
    value: workspace.id,
    label: workspace.name
  }))
  if (draft?.workspaceId && !workspaces.some((workspace) => workspace.id === draft.workspaceId)) {
    workspaceOptions.push({ value: draft.workspaceId, label: t('Project unavailable') })
  }
  const modelOptions: SettingsSelectOption[] = [{ value: '', label: t('Follow app default') }]
  for (const [provider, list] of modelGroups) {
    for (const model of list) {
      modelOptions.push({ value: modelSpec(model), label: model.name || model.id, group: provider })
    }
  }
  const draftModel = draft?.model ?? ''
  const modelUnavailable = Boolean(draftModel) && !models.some((model) => modelSpec(model) === draftModel)
  if (draftModel && modelUnavailable) {
    modelOptions.push({ value: draftModel, label: `${draftModel} · ${t('Unavailable')}` })
  }
  const effortOptions: SettingsSelectOption[] = [
    { value: '', label: t('Follow app default') },
    ...levelOptions.map((level) => ({ value: level, label: t(levelLabel(level)) }))
  ]
  const canSubmit = Boolean(draft && dirty && draft.title.trim() && draft.prompt.trim() && draft.workspaceId && !saving)
  const language = settings.language ?? 'en'

  const visibleTasks = useMemo(() => {
    const query = search.trim().toLocaleLowerCase()
    return tasks
      .filter((task) => statusFilter === 'all' || taskState(task, now) === statusFilter)
      .filter((task) => {
        if (!query) return true
        return [task.title, task.prompt, currentWorkspaceName(task.workspaceId), task.model ?? '']
          .join('\n')
          .toLocaleLowerCase()
          .includes(query)
      })
      .sort((left, right) => {
        const leftTime = left.nextRunAt ?? Number.POSITIVE_INFINITY
        const rightTime = right.nextRunAt ?? Number.POSITIVE_INFINITY
        return leftTime - rightTime
      })
  }, [tasks, statusFilter, search, workspaces, now, t])

  const emptyMessage = tasks.length === 0
    ? t('No scheduled tasks yet')
    : search.trim()
      ? t('No matching scheduled tasks')
      : statusFilter === 'active'
        ? t('No active scheduled tasks')
        : statusFilter === 'paused'
          ? t('No paused scheduled tasks')
          : t('No ended scheduled tasks')

  const selectedState = selectedTask ? taskState(selectedTask, now) : undefined
  const detailStatusText = selectedTask
    ? selectedTask.lastStatus === 'running'
      ? t('Running')
      : stateLabel(selectedState!, t)
    : ''
  const taskRunning = selectedTask?.lastStatus === 'running'
  const pauseLabel = t(
    selectedTask && togglingId === selectedTask.id && selectedTask.enabled
      ? 'Pausing…'
      : selectedTask && togglingId === selectedTask.id
        ? 'Resuming…'
        : selectedTask?.enabled
          ? 'Pause'
          : 'Resume'
  )
  const pauseDisabledReason = saving
    ? t('Saving…')
    : taskRunning
      ? t('This task is already running.')
      : dirty
        ? t('You have unsaved changes')
        : selectedState === 'ended'
          ? t('This one-time task has already run. Pick a future date to run it again.')
          : undefined
  const runNowDisabledReason = saving
    ? t('Saving…')
    : taskRunning
      ? t('This task is already running.')
      : dirty
        ? t('You have unsaved changes')
        : selectedState === 'ended'
          ? t('This one-time task has already run. Pick a future date to run it again.')
          : undefined
  const deleteDisabledReason = saving
    ? t('Saving…')
    : taskRunning
      ? t('This task is already running.')
      : dirty
        ? t('You have unsaved changes')
        : undefined

  /**
   * The one creation entry: a menu with the two doors. The header and the
   * empty state render the same control, so two buttons named "New task" can
   * never mean two different things.
   */
  const newTaskMenu = (triggerClassName: string) => (
    <Popover
      align="right"
      width={200}
      renderTrigger={({ open, toggle }) => (
        <button
          type="button"
          className={triggerClassName}
          disabled={workspaces.length === 0 || startingConversation}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-busy={startingConversation || undefined}
          title={
            workspaces.length === 0
              ? t('Add a project before creating a scheduled task.')
              : startingConversation
                ? t('Starting…')
                : undefined
          }
          onClick={toggle}
        >
          <Plus size={13} />
          {startingConversation ? t('Starting…') : t('New task')}
          <ChevronDown size={13} aria-hidden="true" />
        </button>
      )}
    >
      {(close) => (
        <div role="menu" className="scheduled-tasks__new-menu" aria-label={t('Create a scheduled task')}>
          <button
            type="button"
            role="menuitem"
            className="popover__item"
            onClick={() => {
              close()
              openNewTask()
            }}
          >
            <SquarePen size={15} />
            <span className="popover__item-text">{t('Create directly')}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="popover__item"
            onClick={() => {
              close()
              openConversationCreation()
            }}
          >
            <MessageSquarePlus size={15} />
            <span className="popover__item-text">{t('Create in conversation')}</span>
          </button>
        </div>
      )}
    </Popover>
  )

  const handleSearchNavKey = (event: React.KeyboardEvent<HTMLInputElement>): boolean => {
    if (event.altKey || event.ctrlKey || event.metaKey) return false
    if (event.key === 'Enter' && !event.shiftKey) {
      const first = visibleTasks[0]
      if (!first) return false
      event.preventDefault()
      if (blockedSwitch) {
        unsavedRef.current?.querySelector<HTMLButtonElement>('button')?.focus()
        return true
      }
      openTask(first)
      return true
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return false
    const rows = [
      ...(listPaneRef.current?.querySelectorAll<HTMLElement>('[data-scheduled-task]') ?? [])
    ]
    if (rows.length === 0) return false
    event.preventDefault()
    const row = event.key === 'ArrowDown' ? rows[0] : rows[rows.length - 1]
    row?.focus()
    return true
  }

  const onPaneKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
    if (event.altKey || event.ctrlKey || event.metaKey || event.key !== '/') return
    const target = event.target
    if (
      target instanceof HTMLElement &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT' ||
        target.isContentEditable)
    ) {
      return
    }
    event.preventDefault()
    event.stopPropagation()
    searchInputRef.current?.focus()
    searchInputRef.current?.select()
  }

  return (
    <div className="scheduled-tasks" data-detail={detailOpen ? 'open' : 'closed'} onKeyDown={onPaneKeyDown}>
      <section ref={listPaneRef} className="scheduled-tasks__list-pane" aria-label={t('Scheduled tasks')}>
        <div className="scheduled-tasks__scroll">
          <div className="scheduled-tasks__content">
            <header className="scheduled-tasks__page-head">
              <h1 id="scheduled-tasks-title">{t('Scheduled tasks')}</h1>
              <div className="scheduled-tasks__create-actions">
                {newTaskMenu('btn btn--primary scheduled-tasks__new')}
              </div>
            </header>

            <div className="scheduled-tasks__filters">
              <div className="scheduled-tasks__filter-tabs" role="group" aria-label={t('Task status')}>
                {STATUS_FILTERS.map((value) => (
                  <button
                    key={value}
                    ref={value === 'all' ? allFilterRef : undefined}
                    type="button"
                    className="scheduled-tasks__filter"
                    data-active={statusFilter === value}
                    aria-pressed={statusFilter === value}
                    onClick={() => setStatusFilter(value)}
                  >
                    {value === 'all' ? t('All') : stateLabel(value, t)}
                  </button>
                ))}
              </div>
            </div>

            <div className="scheduled-tasks__search">
              <div className="scheduled-tasks__search-field">
                <Search size={14} />
                <input
                  ref={searchInputRef}
                  type="search"
                  value={search}
                  aria-label={t('Search scheduled tasks')}
                  placeholder={t('Search scheduled tasks')}
                  onChange={(event) => setSearch(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
                    if (handleSearchNavKey(event)) return
                    // A controlled `type="search"` field does not clear itself
                    // on Escape: the browser's native cancel never reaches the
                    // React state, so the old value is painted straight back.
                    if (event.key !== 'Escape' || !search) return
                    event.preventDefault()
                    event.stopPropagation()
                    setSearch('')
                  }}
                />
                {search ? (
                  <button
                    type="button"
                    className="icon-btn scheduled-tasks__search-clear"
                    aria-label={t('Clear search')}
                    title={t('Clear search')}
                    onClick={() => {
                      setSearch('')
                      requestAnimationFrame(() => searchInputRef.current?.focus())
                    }}
                  >
                    <X size={14} />
                  </button>
                ) : null}
              </div>
            </div>

            {error && !detailOpen ? (
              <div className="scheduled-tasks__error" role="alert">
                <AlertTriangle size={14} />
                <span>{t(error)}</span>
                {tasks.length === 0 ? (
                  <button type="button" className="btn btn--sm" onClick={() => void load()}>
                    {t('Try again')}
                  </button>
                ) : null}
              </div>
            ) : null}

            {workspaces.length === 0 && tasks.length === 0 && !error ? (
              <div className="scheduled-tasks__empty" role="status">
                <Clock className="scheduled-tasks__empty-glyph" size={30} />
                <h2>{t('Add a project before creating a scheduled task.')}</h2>
                <button
                  type="button"
                  className="btn scheduled-tasks__empty-action"
                  onClick={() => void useAppStore.getState().pickWorkspace()}
                >
                  <FolderOpen size={14} />
                  {t('Open project')}
                </button>
              </div>
            ) : loading ? (
              <div className="scheduled-tasks__empty" role="status">
                <Loader2 size={16} className="spin" />
                <h2>{t('Loading scheduled tasks…')}</h2>
              </div>
            ) : error && tasks.length === 0 ? null : visibleTasks.length === 0 ? (
              <div
                className="scheduled-tasks__empty"
                role="status"
                onClickCapture={(event) => {
                  if (showAllEmptyRef.current?.contains(event.target as Node)) {
                    restoreAllFilterRef.current = true
                  }
                }}
              >
                <Clock className="scheduled-tasks__empty-glyph" size={30} />
                <h2>{emptyMessage}</h2>
                {search.trim() ? (
                  <button
                    type="button"
                    className="btn scheduled-tasks__empty-action"
                    onClick={() => {
                      setSearch('')
                      requestAnimationFrame(() => searchInputRef.current?.focus())
                    }}
                  >
                    {t('Clear search')}
                  </button>
                ) : tasks.length > 0 && statusFilter !== 'all' ? (
                  <button
                    ref={showAllEmptyRef}
                    type="button"
                    className="btn scheduled-tasks__empty-action"
                    onClick={() => setStatusFilter('all')}
                  >
                    {t('Show all')}
                  </button>
                ) : tasks.length === 0 && workspaces.length > 0 ? (
                  newTaskMenu('btn scheduled-tasks__empty-action')
                ) : null}
              </div>
            ) : (
              <ul
                className="scheduled-tasks__rows"
                aria-label={t('Task list')}
                onKeyDown={(event) => {
                  // The list is one keyboard column: the arrows walk the rows
                  // and select each one, which is what a click on it does.
                  if (event.altKey || event.ctrlKey || event.metaKey) return
                  const target = event.target
                  if (
                    !(target instanceof HTMLElement) ||
                    !target.matches('[data-scheduled-task]')
                  ) return
                  const rows = [
                    ...event.currentTarget.querySelectorAll<HTMLElement>('[data-scheduled-task]')
                  ]
                  const next = rowIndexAfterKey(event.key, rows.indexOf(target), rows.length)
                  if (next === undefined) return
                  event.preventDefault()
                  if (blockedSwitch) {
                    unsavedRef.current?.querySelector<HTMLButtonElement>('button')?.focus()
                    return
                  }
                  const row = rows[next]
                  row.focus()
                  row.click()
                }}
              >
                {visibleTasks.map((task) => {
                  const state = taskState(task, now)
                  return (
                    <li key={task.id}>
                      <button
                        type="button"
                        className="scheduled-task"
                        data-selected={selectedTaskId === task.id}
                        data-state={state}
                        data-scheduled-task={task.id}
                        aria-expanded={selectedTaskId === task.id}
                        onClick={() => openTask(task)}
                      >
                        <Clock className="scheduled-task__glyph" size={16} strokeWidth={1.6} aria-hidden="true" />
                        <span className="scheduled-task__content">
                          <span className="scheduled-task__title">{task.title}</span>
                          <span className="scheduled-task__summary">
                            {state !== 'active' ? (
                              <span className="scheduled-task__meta">{stateLabel(state, t)}</span>
                            ) : null}
                            <span className="scheduled-task__meta">{describeSchedule(task, t)}</span>
                            {state === 'active' && task.nextRunAt ? (
                              <span className="scheduled-task__meta">
                                {t('Next run')}: {formatDateTime(task.nextRunAt)}{' '}
                                <span className="scheduled-task__relative">({formatRelative(task.nextRunAt, language, now)})</span>
                              </span>
                            ) : null}
                          </span>
                        </span>
                      </button>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        </div>
      </section>

      {detailOpen && draft ? (
        <aside
          ref={detailRef}
          className="scheduled-detail"
          aria-label={manualOpen ? t('New scheduled task') : t('Task details')}
          aria-busy={detailBusy || saving}
          tabIndex={-1}
        >
          <div className="scheduled-detail__bar">
            {manualOpen ? (
              <h2 className="scheduled-detail__create-title">{t('New scheduled task')}</h2>
            ) : (
              // Two panes switched by two buttons: a toggle group is what this
              // is, and it needs no tab panel or arrow-key model to be operable.
              <div className="scheduled-detail__tabs" role="group" aria-label={t('Task details tabs')}>
                <button
                  type="button"
                  aria-pressed={detailTab === 'rule'}
                  className="scheduled-detail__tab"
                  disabled={saving}
                  onClick={() => setDetailTab('rule')}
                >
                  {t('Rule')}
                </button>
                <button
                  type="button"
                  aria-pressed={detailTab === 'records'}
                  className="scheduled-detail__tab"
                  disabled={saving}
                  onClick={() => setDetailTab('records')}
                >
                  {t('Run history')}
                </button>
              </div>
            )}
            <div className="scheduled-detail__actions">
              {!manualOpen && selectedTask ? (
                <>
                  {selectedTask.lastStatus === 'running' ? (
                    <button
                      type="button"
                      className="icon-btn scheduled-detail__icon"
                      aria-label={t(stoppingId === selectedTask.id ? 'Stopping…' : 'Stop the running task')}
                      title={t(stoppingId === selectedTask.id ? 'Stopping…' : 'Stop the running task')}
                      aria-busy={stoppingId === selectedTask.id || undefined}
                      disabled={stoppingId === selectedTask.id || saving}
                      onClick={() => void stopTaskRun(selectedTask)}
                    >
                      <Square size={16} />
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="icon-btn scheduled-detail__icon"
                    aria-label={pauseLabel}
                    title={pauseDisabledReason ?? pauseLabel}
                    aria-busy={togglingId === selectedTask.id || undefined}
                    disabled={detailBusy || dirty || selectedState === 'ended'}
                    onClick={() => {
                      const id = selectedTask.id
                      const enabled = selectedTask.enabled
                      setTogglingId(id)
                      void perform(id, () => window.pi.scheduledTasks.setEnabled(id, !enabled)).finally(() => {
                        setTogglingId((current) => (current === id ? null : current))
                      })
                    }}
                  >
                    {selectedTask.enabled ? <Pause size={16} /> : <Play size={16} />}
                  </button>
                  <Popover
                    align="right"
                    width={180}
                    renderTrigger={({ open, toggle }) => (
                      <button
                        ref={moreActionsRef}
                        type="button"
                        className="icon-btn scheduled-detail__icon"
                        aria-label={t('More task actions')}
                        title={
                          saving
                            ? t('Saving…')
                            : taskRunning
                              ? t('This task is already running.')
                              : t('More task actions')
                        }
                        aria-haspopup="menu"
                        aria-expanded={open}
                        disabled={detailBusy}
                        onClick={toggle}
                      >
                        <Ellipsis size={17} />
                      </button>
                    )}
                  >
                    {(close) => (
                      <div role="menu" aria-label={t('More task actions')}>
                        <button
                          type="button"
                          role="menuitem"
                          className="popover__item"
                          disabled={detailBusy || dirty || selectedState === 'ended'}
                          title={runNowDisabledReason}
                          onClick={() => {
                            close()
                            void perform(selectedTask.id, () => window.pi.scheduledTasks.runNow(selectedTask.id))
                          }}
                        >
                          <Play size={15} />
                          {t('Run now')}
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          className="popover__item popover__item--danger"
                          disabled={detailBusy || dirty}
                          title={deleteDisabledReason}
                          onClick={() => {
                            close()
                            setDetailTab('rule')
                            setConfirmingDelete(true)
                          }}
                        >
                          {t('Delete task')}
                        </button>
                      </div>
                    )}
                  </Popover>
                </>
              ) : null}
              <button
                type="button"
                className="icon-btn scheduled-detail__icon"
                aria-label={t('Close details')}
                title={t('Close details')}
                disabled={saving}
                onClick={requestCloseDetail}
              >
                <X size={16} />
              </button>
            </div>
          </div>

          <div className="scheduled-detail__scroll">
            {blockedSwitch ? (
              <div ref={unsavedRef} className="scheduled-detail__unsaved" role="alert">
                <span className="scheduled-detail__unsaved-title">{t('Unsaved changes')}</span>
                <p>{t('Save or discard your changes before switching.')}</p>
                <div className="scheduled-detail__unsaved-actions">
                  <button
                    type="button"
                    className="btn btn--sm btn--ghost"
                    disabled={saving}
                    onClick={() => {
                      setBlockedSwitch(null)
                      requestAnimationFrame(() => (titleRef.current ?? detailRef.current)?.focus())
                    }}
                  >
                    {t('Keep editing')}
                  </button>
                  <button type="button" className="btn btn--sm" disabled={saving} onClick={runBlockedSwitch}>
                    {t('Discard changes')}
                  </button>
                </div>
              </div>
            ) : null}
            {error ? (
              <div className="scheduled-tasks__error scheduled-tasks__error--detail" role="alert">
                <AlertTriangle size={14} />
                <span>{t(error)}</span>
              </div>
            ) : null}
            {detailTab === 'records' && selectedTask ? (
              <div className="scheduled-detail__records">
                {selectedTask.lastRunAt ? (
                  <div className="scheduled-detail__record">
                    <div className="scheduled-detail__record-head">
                      <Clock size={14} />
                      <time dateTime={new Date(selectedTask.lastRunAt).toISOString()}>
                        {formatDateTime(selectedTask.lastRunAt)}
                      </time>
                      <span className="scheduled-detail__record-status" data-status={selectedTask.lastStatus}>
                        {runStatusLabel(selectedTask, t, now)}
                      </span>
                    </div>
                    {selectedTask.lastError ? (
                      <p className="scheduled-detail__record-error">{t(selectedTask.lastError)}</p>
                    ) : null}
                  </div>
                ) : (
                  <div className="scheduled-detail__empty">{t('No run records yet')}</div>
                )}
              </div>
            ) : (
              <>
                {selectedTask && !manualOpen ? (
                  <>
                    <h2 className="scheduled-detail__title">{selectedTask.title}</h2>
                    <div className="scheduled-detail__next">
                      {selectedState === 'active' && selectedTask.nextRunAt ? (
                        <p>
                          {t('Next run')}{' '}
                          <time dateTime={new Date(selectedTask.nextRunAt).toISOString()}>
                            {formatDateTime(selectedTask.nextRunAt)}
                          </time>{' '}
                          <span>({formatRelative(selectedTask.nextRunAt, language, now)})</span>
                        </p>
                      ) : (
                        <p>{detailStatusText}</p>
                      )}
                    </div>
                  </>
                ) : (
                  <h2 className="scheduled-detail__title">{t('New scheduled task')}</h2>
                )}
                <form className="scheduled-detail__form" onSubmit={(event) => void save(event)}>
                  <label className="scheduled-detail__field">
                    <span>{t('Task name')}</span>
                    <input
                      ref={titleRef}
                      className="input"
                      value={draft.title}
                      maxLength={120}
                      autoFocus={manualOpen}
                      disabled={saving}
                      onChange={(event) => setDraft({ ...draft, title: event.target.value })}
                      placeholder={t('e.g. Review project health')}
                    />
                  </label>
                  <label className="scheduled-detail__field">
                    <span>{t('Prompt')}</span>
                    <textarea
                      className="input scheduled-tasks__prompt"
                      value={draft.prompt}
                      disabled={saving}
                      onChange={(event) => setDraft({ ...draft, prompt: event.target.value })}
                      placeholder={t('What should Pi do when this task runs?')}
                      rows={5}
                    />
                  </label>
                  <div className="scheduled-detail__rule-rows">
                    <div className="scheduled-detail__rule-row">
                      <span>{t('Project')}</span>
                      <SettingsSelect
                        label={t('Project')}
                        value={draft.workspaceId}
                        options={workspaceOptions}
                        onChange={(workspaceId) => setDraft({ ...draft, workspaceId })}
                        menuWidth={260}
                        disabled={saving}
                        className="scheduled-detail__picker"
                      />
                    </div>
                    <div className="scheduled-detail__rule-row">
                      <span>{t('Repeat')}</span>
                      <SettingsSelect
                        label={t('Repeat')}
                        value={draft.kind}
                        options={repeatOptions}
                        onChange={(value) => {
                          const kind = value as RepeatKind
                          // Switching a recurring task to "once" has to land on a
                          // future moment; the value the form opened with may have
                          // passed while it was being edited.
                          const past = !(new Date(draft.dateTime).getTime() > Date.now())
                          setDraft({
                            ...draft,
                            kind,
                            dateTime: kind === 'once' && past
                              ? localDateTime(Date.now() + 60 * 60 * 1000)
                              : draft.dateTime
                          })
                        }}
                        menuWidth={160}
                        disabled={saving}
                        className="scheduled-detail__picker"
                      />
                    </div>
                    {draft.kind === 'once' ? (
                      <div className="scheduled-detail__rule-row">
                        <span>{t('Date and time')}</span>
                        <DateTimeField
                          mode="datetime"
                          value={draft.dateTime}
                          disabled={saving}
                          onChange={(dateTime) => setDraft({ ...draft, dateTime })}
                        />
                      </div>
                    ) : (
                      <>
                        {draft.kind === 'weekly' ? (
                          <div className="scheduled-detail__rule-row">
                            <span>{t('Day of week')}</span>
                            <SettingsSelect
                              label={t('Day of week')}
                              value={String(draft.weekday)}
                              options={weekdayOptions}
                              onChange={(value) => setDraft({ ...draft, weekday: Number(value) })}
                              menuWidth={180}
                              disabled={saving}
                              className="scheduled-detail__picker"
                            />
                          </div>
                        ) : null}
                        <div className="scheduled-detail__rule-row">
                          <span>{t('Time')}</span>
                          <DateTimeField
                            mode="time"
                            value={draft.time}
                            disabled={saving}
                            onChange={(time) => setDraft({ ...draft, time })}
                          />
                        </div>
                      </>
                    )}
                    <div className="scheduled-detail__rule-row">
                      <span>{t('Model')}</span>
                      <SettingsSelect
                        label={t('Model')}
                        value={draft.model}
                        options={modelOptions}
                        onChange={(model) => setDraft({ ...draft, model, thinkingLevel: '' })}
                        menuWidth={300}
                        disabled={saving}
                        className="scheduled-detail__picker"
                      />
                    </div>
                    <div className="scheduled-detail__rule-row">
                      <span>{t('Conversation')}</span>
                      <SettingsSelect
                        label={t('Conversation')}
                        value={draft.sessionMode}
                        options={[
                          { value: 'new', label: t('A new conversation each run') },
                          { value: 'reuse', label: t('Continue the same conversation') }
                        ]}
                        onChange={(sessionMode) =>
                          setDraft({ ...draft, sessionMode: sessionMode === 'reuse' ? 'reuse' : 'new' })
                        }
                        menuWidth={240}
                        disabled={saving}
                        className="scheduled-detail__picker"
                      />
                    </div>
                    <div className="scheduled-detail__rule-row">
                      <span>{t('Reasoning effort')}</span>
                      <SettingsSelect
                        label={t('Reasoning effort')}
                        value={draft.thinkingLevel}
                        options={effortOptions}
                        onChange={(thinkingLevel) => setDraft({ ...draft, thinkingLevel })}
                        menuWidth={200}
                        disabled={saving}
                        className="scheduled-detail__picker"
                      />
                    </div>
                  </div>
                  {modelUnavailable ? (
                    <p className="scheduled-tasks__hint" data-warning="true">
                      <AlertTriangle size={13} />
                      {t('This model is no longer available. Runs use the app default until you choose another.')}
                    </p>
                  ) : null}
                  {draft.id && draft.kind === 'once' && new Date(draft.dateTime).getTime() <= Date.now() ? (
                    <p className="scheduled-tasks__hint" data-warning="true">
                      <Clock size={13} />
                      {t('This one-time task has already run. Pick a future date to run it again.')}
                    </p>
                  ) : null}
                  <p className="scheduled-tasks__hint">
                    <Clock size={13} />
                    {draft.sessionMode === 'reuse'
                      ? t(
                          'Every run continues the conversation the previous run started. The first run starts it. Times use your system local time.'
                        )
                      : t('Every run starts a new conversation in this project. Times use your system local time.')}
                  </p>
                </form>
                {confirmingDelete ? (
                  <div
                    ref={deleteConfirmRef}
                    className="scheduled-task__confirm"
                    role="alert"
                    tabIndex={-1}
                  >
                    <span>{t('Delete this scheduled task?')}</span>
                    <button
                      type="button"
                      className="btn btn--sm btn--danger"
                      disabled={detailBusy}
                      aria-busy={(confirmingDelete && selectedTask && workingId === selectedTask.id) || undefined}
                      onClick={() => selectedTask && void removeTask(selectedTask)}
                    >
                      {t(confirmingDelete && selectedTask && workingId === selectedTask.id ? 'Deleting…' : 'Delete')}
                    </button>
                    <button
                      type="button"
                      className="btn btn--sm"
                      disabled={Boolean(confirmingDelete && selectedTask && workingId === selectedTask.id)}
                      onClick={() => {
                        setConfirmingDelete(false)
                        requestAnimationFrame(() => moreActionsRef.current?.focus())
                      }}
                    >
                      {t('Cancel')}
                    </button>
                  </div>
                ) : null}
              </>
            )}
          </div>

          {detailTab === 'rule' ? (
            <footer className="scheduled-detail__footer">
              <span className="scheduled-detail__footer-note">
                {dirty ? t('Unsaved changes') : ''}
              </span>
              <button type="button" className="btn btn--sm" disabled={saving} onClick={discardDraft}>
                {manualOpen ? t('Cancel') : t('Discard')}
              </button>
              <button
                type="button"
                className="btn btn--primary btn--sm"
                disabled={!canSubmit}
                onClick={() => void save()}
              >
                {saving ? <Loader2 size={13} className="spin" /> : null}
                {saving
                  ? manualOpen ? t('Creating…') : t('Saving…')
                  : manualOpen ? t('Create task') : t('Save changes')}
              </button>
            </footer>
          ) : null}
        </aside>
      ) : null}
    </div>
  )
}
