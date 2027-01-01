import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, type FocusEvent as ReactFocusEvent } from 'react'
import type { ModelInfo } from '@shared/types'
import { isSideSessionKey } from '@shared/side-chat'
import { Check, ChevronDown, ChevronLeft, ChevronRight, Loader2, Search, X } from 'lucide-react'
import { selectableModels, resolveSavedModel } from '@shared/provider-models'
import { useAppStore } from '../store/useAppStore'
import { useSessionMetaSlice } from '../lib/conversation-scope'
import { sessionByFile } from '../lib/live-sessions'
import { EffortSlider } from './EffortSlider'
import { Popover } from './Popover'
import { useT } from '../lib/i18n'
import { filterModels } from '../lib/model-search'
import { modelRecencyKey, readModelRecency, sortModelsByRecency } from '../lib/model-recency'
import { preferredThinkingLevels, resolveThinkingLevel } from '../lib/thinking'
import { SidebarTip, useHoverTip, type SidebarTipRow } from './SidebarTip'
import '../styles/model-picker.css'

/** The picker prints context windows short; `0` means Pi did not report one. */
function formatContextWindow(value: number | undefined): string | null {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return null
  if (value >= 1_000_000) return `${Math.round(value / 100_000) / 10}M`
  if (value >= 1_000) return `${Math.round(value / 1_000)}K`
  return String(value)
}

/** A price without the cents a whole dollar does not need. */
function formatPrice(value: number): string {
  return `$${Math.round(value * 100) / 100}`
}

/**
 * Pi reports prices per million tokens. Custom endpoints often report no cost
 * at all, so a missing `cost` is a normal answer rather than a broken row.
 */
function modelPrice(
  model: ModelInfo,
  t: (key: string) => string
): { text: string; title: string } | null {
  const cost = model.cost
  if (!cost) return null

  const read = (key: string): number | undefined => {
    const value = cost[key]
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined
  }

  const input = read('input')
  const output = read('output')
  if (input === undefined && output === undefined) return null
  // A provider that reports zero for everything has no published price; a
  // "$0 / $0" row is noise rather than information.
  if ((input ?? 0) <= 0 && (output ?? 0) <= 0) return null

  const cacheRead = read('cacheRead')
  const cacheWrite = read('cacheWrite')
  const text =
    input !== undefined && output !== undefined
      ? `${formatPrice(input)} / ${formatPrice(output)}`
      : input !== undefined
        ? `${formatPrice(input)} ${t('in')}`
        : output !== undefined
          ? `${formatPrice(output)} ${t('out')}`
          : null
  if (text === null) return null
  const parts = [
    input !== undefined ? `${t('Input')} ${formatPrice(input)}` : null,
    output !== undefined ? `${t('Output')} ${formatPrice(output)}` : null,
    cacheRead !== undefined ? `${t('Cache read')} ${formatPrice(cacheRead)}` : null,
    cacheWrite !== undefined ? `${t('Cache write')} ${formatPrice(cacheWrite)}` : null
  ].filter((part): part is string => part !== null)

  return { text, title: `${parts.join(' · ')} ${t('per 1M tokens')}` }
}

function acceptsImages(model: ModelInfo): boolean {
  // The type says string[], but a custom endpoint can leave it out at runtime.
  return Array.isArray(model.input) && model.input.includes('image')
}

function modelTipPayload(model: ModelInfo, t: (text: string) => string) {
  const modelContext = formatContextWindow(model.contextWindow)
  const price = modelPrice(model, t)
  const images = acceptsImages(model)
  return {
    title: model.name || model.id,
    rows: [
      { label: t('Provider'), value: model.provider },
      modelContext ? { label: t('Context'), value: `${modelContext} ${t('ctx')}` } : null,
      price ? { label: t('Price'), value: price.text } : null,
      model.reasoning ? { label: t('Reasoning'), value: t('Supported') } : null,
      images ? { label: t('Image input'), value: t('Supported') } : null
    ].filter((row): row is SidebarTipRow => row !== null)
  }
}

/** The model and its reasoning effort share one composer control. */
export const ModelPicker = memo(function ModelPicker({
  sessionKey,
  rememberDefaults
}: {
  sessionKey?: string
  rememberDefaults?: boolean
} = {}) {
  const pickerA11yId = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const modelListId = `${pickerA11yId}-model-list`
  const recentListId = `${pickerA11yId}-recent-list`
  const keyboardTipRef = useRef(false)
  const slice = useSessionMetaSlice(sessionKey)
  const isSide = Boolean(sessionKey && isSideSessionKey(sessionKey))
  const mainModels = useAppStore((state) => state.models)
  const threadModels = slice.models.length > 0 ? slice.models : mainModels
  const catalogModels = useAppStore((state) => state.catalogModels)
  const disabledModelSpecs = useAppStore((state) => state.disabledModelSpecs)
  const piState = slice.piState
  const liveLevel = piState?.thinkingLevel
  const sideThinkingOverride = useAppStore((state) =>
    sessionKey ? state.sideThinkingOverrides?.[sessionKey] : undefined
  )
  const mainLiveLevel = useAppStore((state) => state.piState?.thinkingLevel)
  const savedLevel = useAppStore((state) => state.settings.thinkingLevel)
  const fallbackLevel = isSide
    ? (sideThinkingOverride ?? mainLiveLevel ?? savedLevel)
    : savedLevel
  const thinkingLevels = slice.thinkingLevels

  const [configuredThinkingLevels, setConfiguredThinkingLevels] = useState<string[]>([])
  const [configuredLevelsLoading, setConfiguredLevelsLoading] = useState(false)
  // A provider tool (magpie) can rewrite `models.json` while the app runs, so
  // opening the picker re-asks the local catalogue for the current model.
  const [catalogReload, setCatalogReload] = useState(0)
  const catalogModelRef = useRef<string | null>(null)
  // A row is one line now; its parameters live only in this card. The global
  // title-tip is suppressed inside an open popover, so a native title cannot
  // carry them — a card owned by this picker is the only place they show.
  const modelTip = useHoverTip<{ title: string; rows: SidebarTipRow[] }>()
  const enterModelTip = modelTip.enter
  const setModel = useAppStore((state) => state.setModel)
  const refreshModelCatalog = useAppStore((state) => state.refreshModelCatalog)
  const starting = slice.status.phase === 'starting' && !slice.cwdWait
  const models = useMemo(
    () => selectableModels(threadModels, catalogModels, disabledModelSpecs),
    [threadModels, catalogModels, disabledModelSpecs]
  )
  // The conversation's own model wins when Pi is cold: a session keeps the
  // model it last used, so the chip must not follow the app default, which
  // other conversations keep moving. Subscribe to stable values and resolve
  // in a memo — a selector returning the fallback literal would repaint the
  // picker on every store notification.
  const liveModel = piState?.model
  const sideModelOverride = useAppStore((state) =>
    sessionKey ? state.sideModelOverrides?.[sessionKey] : undefined
  )
  const mainLiveModel = useAppStore((state) => state.piState?.model)
  const sessionModelSpec = useAppStore((state) => {
    const key = sessionKey ?? state.activeSessionFile
    return key ? sessionByFile(state.sessions, key)?.model : undefined
  })
  const mainSessionModelSpec = useAppStore((state) =>
    state.activeSessionFile
      ? sessionByFile(state.sessions, state.activeSessionFile)?.model
      : undefined
  )
  const savedModel = useAppStore((state) => state.settings.model)
  const savedProvider = useAppStore((state) => state.settings.provider)
  const currentModel = useMemo(() => {
    if (liveModel?.id && liveModel.provider) return liveModel
    if (isSide) {
      if (sideModelOverride) {
        const resolved = resolveSavedModel(sideModelOverride.spec, sideModelOverride.provider, models)
        if (resolved) return resolved
      }
      if (sessionModelSpec) {
        const resolved = resolveSavedModel(sessionModelSpec, savedProvider, models)
        if (resolved) return resolved
      }
      if (mainLiveModel?.id && mainLiveModel.provider) return mainLiveModel
      return resolveSavedModel(mainSessionModelSpec ?? savedModel, savedProvider, models)
    }
    return resolveSavedModel(sessionModelSpec ?? savedModel, savedProvider, models)
  }, [
    liveModel,
    isSide,
    sideModelOverride,
    sessionModelSpec,
    mainLiveModel,
    mainSessionModelSpec,
    savedModel,
    savedProvider,
    models
  ])
  useEffect(() => {
    let cancelled = false
    const modelKey = currentModel ? `${currentModel.provider}\n${currentModel.id}` : null
    if (catalogModelRef.current !== modelKey) {
      catalogModelRef.current = modelKey
      setConfiguredThinkingLevels([])
    }
    // A live process reported the levels through `get_state` — and only a
    // non-empty list proves it did. An empty one is either a conversation Pi
    // has not started or a `piState` this picker painted to answer a click
    // (`setModel` writes the model before Pi hears it, `setThinkingLevel` the
    // level), and the catalogue is the only reading of that model until the
    // process answers. Treating the paint as the answer is what collapsed the
    // effort card to "This model has no reasoning levels" and dropped the
    // level from the chip.
    if (thinkingLevels.length > 0) {
      setConfiguredLevelsLoading(false)
      return () => {
        cancelled = true
      }
    }
    if (!currentModel) {
      setConfiguredLevelsLoading(false)
      return () => {
        cancelled = true
      }
    }
    const getLevels = window.pi.modelCatalog?.thinkingLevels
    if (typeof getLevels !== 'function') {
      setConfiguredLevelsLoading(false)
      return () => {
        cancelled = true
      }
    }
    setConfiguredLevelsLoading(true)
    void getLevels(currentModel.provider, currentModel.id)
      .then((levels) => {
        if (!cancelled) setConfiguredThinkingLevels(levels)
      })
      .catch(() => {
        if (!cancelled) setConfiguredThinkingLevels([])
      })
      .finally(() => {
        if (!cancelled) setConfiguredLevelsLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [currentModel?.provider, currentModel?.id, thinkingLevels.length, catalogReload])

  const availableThinkingLevels = preferredThinkingLevels(thinkingLevels, configuredThinkingLevels)
  // Before a runtime exists, use the exact level list resolved from Pi's model
  // catalog. A live session's RPC result takes precedence once it is available.
  const currentLevel =
    liveLevel || fallbackLevel
      ? resolveThinkingLevel(availableThinkingLevels, liveLevel, fallbackLevel) ??
        (!piState ? liveLevel || fallbackLevel : liveLevel)
      : undefined
  const [modelQuery, setModelQuery] = useState('')
  const [showModels, setShowModels] = useState(false)
  const [otherModelsExpanded, setOtherModelsExpanded] = useState(false)
  const [modelUpdating, setModelUpdating] = useState(false)
  const [effortUpdating, setEffortUpdating] = useState(false)
  const [recency, setRecency] = useState(readModelRecency)
  const [highlighted, setHighlighted] = useState(0)
  const listRef = useRef<HTMLDivElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const t = useT()

  const closeModelList = useCallback(() => {
    setShowModels(false)
    // Returning from the model list unmounts the focused search input or Back
    // button; move focus into the EffortSlider panel so it does not drop to
    // document.body and close the Popover on the next Tab.
    requestAnimationFrame(() => {
      const container = containerRef.current
      if (!container || !container.isConnected) return
      const target =
        container.querySelector<HTMLElement>(
          'button:not([disabled]):not([tabindex="-1"]), input:not([disabled]):not([tabindex="-1"]), [tabindex="0"]'
        ) ?? container
      target.focus()
    })
  }, [])

  const levelLabel = (level: string) => t(level.charAt(0).toUpperCase() + level.slice(1))
  const modelLabel = currentModel?.name || currentModel?.id || t('Select model')
  const effortLabel = currentLevel ? levelLabel(currentLevel) : t('Thinking')
  const updating = modelUpdating || effortUpdating
  const focusSearch = useCallback((input: HTMLInputElement | null) => {
    searchInputRef.current = input
    if (!input) return
    requestAnimationFrame(() => {
      if (input.isConnected && !input.closest('.model-picker')?.contains(document.activeElement)) {
        input.focus()
      }
    })
  }, [])
  const showSelectedModel = useCallback((list: HTMLDivElement | null) => {
    const selected = list?.querySelector<HTMLButtonElement>('.model-picker__row[data-selected="true"]')
    if (!list || !selected) return
    const listRect = list.getBoundingClientRect()
    const selectedRect = selected.getBoundingClientRect()
    if (selectedRect.top < listRect.top || selectedRect.bottom > listRect.bottom) {
      list.scrollTop += selectedRect.top - listRect.top - (list.clientHeight - selectedRect.height) / 2
    }
  }, [])
  const attachList = useCallback(
    (list: HTMLDivElement | null) => {
      listRef.current = list
      if (!list) modelTip.dismiss()
    },
    [modelTip.dismiss]
  )

  const needle = modelQuery.trim()
  const visibleModels = useMemo(() => filterModels(models, needle), [models, needle])
  // Recently used models are only a shortcut for the empty search state; a
  // search still walks the full provider-grouped list in Pi's order.
  const recentModels = useMemo(() => {
    if (needle) return []
    const used = sortModelsByRecency(models, recency)
      .filter((model) => recency[modelRecencyKey(model)] !== undefined)
      .slice(0, 3)
    return used
  }, [models, needle, recency])
  const showRecents = recentModels.length > 0
  const regularModels = useMemo(() => {
    if (!showRecents) return visibleModels
    const recent = new Set(recentModels.map(modelRecencyKey))
    return visibleModels.filter((model) => !recent.has(modelRecencyKey(model)))
  }, [recentModels, showRecents, visibleModels])
  const visibleRegularModels = useMemo(
    () => (showRecents && !otherModelsExpanded ? [] : regularModels),
    [showRecents, otherModelsExpanded, regularModels]
  )
  const hasOtherModels = showRecents && regularModels.length > 0
  const displayModels = useMemo(
    () => (showRecents ? [...recentModels, ...visibleRegularModels] : visibleModels),
    [recentModels, showRecents, visibleRegularModels, visibleModels]
  )
  // With a recent section the list opens at the top on purpose; scrolling to a
  // model far down the provider groups would hide the shortcut that was just
  // shown. Without it, keep the selected model visible as before.
  useEffect(() => {
    if (!showModels || modelQuery || showRecents) return
    showSelectedModel(listRef.current)
  }, [showModels, modelQuery, showRecents, showSelectedModel])
  const displayIndexByKey = useMemo(
    () => new Map(displayModels.map((model, index) => [modelRecencyKey(model), index])),
    [displayModels]
  )
  const activeIndex = useMemo(
    () =>
      displayModels.findIndex(
        (model) => currentModel?.id === model.id && currentModel.provider === model.provider
      ),
    [displayModels, currentModel?.id, currentModel?.provider]
  )
  const modelGroups = useMemo(() => {
    const groups = new Map<string, ModelInfo[]>()
    for (const model of visibleRegularModels) {
      const group = groups.get(model.provider)
      if (group) group.push(model)
      else groups.set(model.provider, [model])
    }
    return [...groups]
  }, [visibleRegularModels])

  useEffect(() => {
    if (!showModels) {
      modelTip.dismiss()
      return
    }
    setHighlighted(activeIndex >= 0 ? activeIndex : 0)
    setOtherModelsExpanded(false)
    // Another surface (the keyboard cycle) may have picked a model since the
    // last open; recency is cheap to re-read and belongs to the picker's view.
    setRecency(readModelRecency())
    // The saved catalog is the order the provider publishes, and it is read off
    // disk; another tool regenerating that file is how upstream gains models.
    // Read it again here so a new model shows up in its own place now instead
    // of landing at the bottom of a catalog this window read at launch.
    void refreshModelCatalog()
    // `activeIndex` is read at open only. Expanding the list changes it, and
    // re-running on that change would fold "Other models" straight back up.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showModels])

  useEffect(() => {
    setHighlighted((current) => {
      if (displayModels.length === 0) return 0
      return Math.min(current, displayModels.length - 1)
    })
  }, [displayModels.length])

  const safeHighlighted =
    displayModels.length === 0 ? -1 : Math.min(highlighted, displayModels.length - 1)
  const highlightedModel = safeHighlighted >= 0 ? displayModels[safeHighlighted] : undefined

  useEffect(() => {
    if (!showModels) return
    const list = listRef.current
    const row = list?.querySelector<HTMLElement>('.model-picker__row[data-highlighted="true"]')
    if (!list || !row) return
    const listRect = list.getBoundingClientRect()
    const rowRect = row.getBoundingClientRect()
    if (rowRect.top < listRect.top) list.scrollTop += rowRect.top - listRect.top
    else if (rowRect.bottom > listRect.bottom) list.scrollTop += rowRect.bottom - listRect.bottom
    if (keyboardTipRef.current && highlightedModel) {
      keyboardTipRef.current = false
      enterModelTip(modelTipPayload(highlightedModel, t))({
        type: 'focus',
        currentTarget: row
      } as unknown as ReactFocusEvent<HTMLElement>)
    }
  }, [safeHighlighted, showModels, displayModels.length, highlightedModel, enterModelTip, t])

  const pickModel = async (model: ModelInfo, close: () => void): Promise<void> => {
    modelTip.dismiss()
    if (updating) return
    const selected = currentModel?.id === model.id && currentModel.provider === model.provider
    // Leave the picker before talking to Pi. The switch can wait on a busy or
    // unresponsive process (bounded in the store), and a menu that stays open
    // with no feedback while that happens is what felt like a frozen app.
    setShowModels(false)
    close()
    if (selected) return
    setModelUpdating(true)
    try {
      if (await setModel(model, sessionKey ? { sessionKey, rememberDefaults } : undefined)) {
        setRecency(readModelRecency())
        setShowModels(false)
      }
    } finally {
      setModelUpdating(false)
    }
  }

  const renderModelRow = (model: ModelInfo, close: () => void) => {
    const selected = currentModel?.id === model.id && currentModel.provider === model.provider
    const key = modelRecencyKey(model)
    const modelIndex = displayIndexByKey.get(key) ?? 0
    const enter = modelTip.enter(modelTipPayload(model, t))

    return (
      <button
        key={key}
        type="button"
        id={`${modelListId}-option-${modelIndex}`}
        role="option"
        className="popover__item model-picker__row"
        data-selected={selected}
        data-highlighted={safeHighlighted === modelIndex}
        aria-selected={safeHighlighted === modelIndex}
        aria-disabled={updating}
        data-updating={modelUpdating || undefined}
        onMouseEnter={(event) => {
          setHighlighted(modelIndex)
          enter(event)
        }}
        onMouseLeave={modelTip.leave}
        onFocus={(event) => {
          setHighlighted(modelIndex)
          enter(event)
        }}
        onBlur={modelTip.leave}
        onClick={() => void pickModel(model, close)}
      >
        <span className="model-picker__row-body">
          <span className="model-picker__row-name">{model.name || model.id}</span>
        </span>
        {selected ? <Check size={13} className="model-picker__check" /> : null}
      </button>
    )
  }

  const currentContext = currentModel ? formatContextWindow(currentModel.contextWindow) : null
  const currentPrice = currentModel ? modelPrice(currentModel, t) : null
  const triggerTitle = currentModel
    ? [
        currentModel.provider,
        currentModel.name || currentModel.id,
        currentLevel ? `${t('Reasoning effort')}: ${effortLabel}` : null,
        currentContext ? `${currentContext} ${t('ctx')}` : null,
        currentPrice?.title ?? null
      ]
        .filter((part): part is string => Boolean(part))
        .join(' · ')
    : undefined

  return (
    <>
      <Popover
        placement="top"
      align="right"
      width={showModels ? 340 : 240}
      className="model-picker"
      // The panel calls itself a dialog, so focus has to enter it: Tab from the
      // chip would otherwise leave the portal and dismiss the picker.
      focusPanel
      renderTrigger={({ open, toggle }) => (
        <button
          type="button"
          className="model-chip"
          data-active={open}
          aria-expanded={open}
          aria-haspopup="dialog"
          aria-label={`${t('Model')}: ${modelLabel}${currentLevel ? ` · ${effortLabel}` : ''}${updating ? ` · ${t('Updating…')}` : ''}`}
          onClick={(e) => {
            if (!open) {
              setModelQuery('')
              setShowModels(false)
              setRecency(readModelRecency())
              setCatalogReload((value) => value + 1)
            }
            toggle(e)
          }}
          disabled={starting}
          data-busy={updating || undefined}
          aria-busy={updating || undefined}
          title={updating ? [triggerTitle, t('Updating…')].filter(Boolean).join(' · ') : triggerTitle}
        >
          {updating ? <Loader2 size={11} className="spin" aria-hidden="true" /> : null}
          <span className="model-chip__name">{modelLabel}</span>
          {currentLevel ? (
            <>
              <span className="model-chip__sep" aria-hidden="true">
                ·
              </span>
              <span className="model-chip__effort">{effortLabel}</span>
            </>
          ) : null}
          <ChevronDown size={11} className="pill__caret" />
        </button>
      )}
    >
      {(close) => (
        <div
          ref={containerRef}
          className="model-picker-container"
          role="dialog"
          aria-label={`${t('Model')} · ${t('Reasoning effort')}`}
          aria-busy={updating}
          tabIndex={-1}
          onKeyDown={(event) => {
            if (
              !showModels ||
              event.key !== 'Escape' ||
              event.nativeEvent.isComposing ||
              event.nativeEvent.keyCode === 229
            ) return
            event.preventDefault()
            event.stopPropagation()
            if (modelQuery) {
              setModelQuery('')
              setHighlighted(0)
              searchInputRef.current?.focus()
              return
            }
            closeModelList()
          }}
        >
          {showModels ? (
            <>
              <div className="model-picker__search">
                <button
                  type="button"
                  className="model-picker__back"
                  aria-label={t('Back')}
                  onClick={closeModelList}
                >
                  <ChevronLeft size={15} />
                </button>
                <div className="project-menu__search">
                  <Search size={14} className="project-menu__search-icon" />
                  <input
                    ref={focusSearch}
                    type="text"
                    className="project-menu__search-input"
                    value={modelQuery}
                    placeholder={t('Search models')}
                    aria-label={t('Search models')}
                    role="combobox"
                    aria-autocomplete="list"
                    aria-haspopup="listbox"
                    aria-expanded={showModels && displayModels.length > 0}
                    aria-controls={
                      [showRecents ? recentListId : null, modelGroups.length > 0 ? modelListId : null]
                        .filter(Boolean)
                        .join(' ') || undefined
                    }
                    aria-activedescendant={
                      safeHighlighted >= 0 && displayModels[safeHighlighted]
                        ? `${modelListId}-option-${safeHighlighted}`
                        : undefined
                    }
                    onChange={(event) => {
                      setModelQuery(event.target.value)
                      setHighlighted(0)
                    }}
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
                      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                        event.preventDefault()
                        if (displayModels.length === 0) return
                        keyboardTipRef.current = true
                        const direction = event.key === 'ArrowDown' ? 1 : -1
                        setHighlighted((index) => {
                          const base = Math.min(index, displayModels.length - 1)
                          return (base + direction + displayModels.length) % displayModels.length
                        })
                        return
                      }
                      if (event.key === 'Home' || event.key === 'End') {
                        if (displayModels.length === 0) return
                        event.preventDefault()
                        keyboardTipRef.current = true
                        setHighlighted(event.key === 'Home' ? 0 : displayModels.length - 1)
                        return
                      }
                      if (event.key === 'Enter') {
                        event.preventDefault()
                        const model = safeHighlighted >= 0 ? displayModels[safeHighlighted] : undefined
                        if (model && !updating) void pickModel(model, close)
                      }
                    }}
                  />
                  {modelQuery ? (
                    <button
                      type="button"
                      className="project-menu__search-clear"
                      onClick={() => {
                        setModelQuery('')
                        setHighlighted(0)
                        modelTip.dismiss()
                        searchInputRef.current?.focus()
                      }}
                      aria-label={t('Clear')}
                    >
                      <X size={12} />
                    </button>
                  ) : null}
                </div>
              </div>

              <div className="project-menu__divider" />

              <div
                className="model-picker__list"
                ref={attachList}
              >
                {displayModels.length === 0 ? (
                  <div className="model-picker__empty" role="status">
                    {models.length === 0 && !modelQuery.trim() ? (
                      <>
                        <div>{t('No models configured yet')}</div>
                        <button
                          type="button"
                          className="btn btn--sm"
                          style={{ marginTop: 8 }}
                          onClick={() => {
                            close()
                            window.dispatchEvent(
                              new CustomEvent('pi:open-settings', { detail: { page: 'models' } })
                            )
                          }}
                        >
                          {t('Open Models settings')}
                        </button>
                      </>
                    ) : (
                      <>
                        {t('No model matches')} “{modelQuery}”
                      </>
                    )}
                  </div>
                ) : null}
                {showRecents ? (
                  <div className="model-picker__group" id={recentListId} role="listbox" aria-label={t('Recent models')}>
                    <div className="popover__label model-picker__group-label" aria-hidden="true" title={t('Recent models')}>
                      {t('Recent models')}
                    </div>
                    {recentModels.map((model) => renderModelRow(model, close))}
                  </div>
                ) : null}
                {hasOtherModels ? (
                  <button
                    type="button"
                    className="model-picker__other"
                    aria-expanded={otherModelsExpanded}
                    onClick={() => setOtherModelsExpanded((expanded) => !expanded)}
                  >
                    {otherModelsExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                    <span>{t('Other models')}</span>
                  </button>
                ) : null}
                {modelGroups.length > 0 ? (
                  <div id={modelListId} role="listbox" aria-label={t('Models')}>
                    {modelGroups.map(([provider, group]) => (
                      <div className="model-picker__group" key={provider} role="group" aria-label={provider}>
                        <div className="popover__label model-picker__group-label" aria-hidden="true" title={provider}>
                          {provider}
                        </div>
                        {group.map((model) => renderModelRow(model, close))}
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
              {modelTip.tip ? (
                <SidebarTip
                  anchor={modelTip.tip.anchor}
                  title={modelTip.tip.payload.title}
                  rows={modelTip.tip.payload.rows}
                  onDismiss={modelTip.dismiss}
                />
              ) : null}
            </>
          ) : (
            <EffortSlider
              disabled={updating}
              modelLabel={modelLabel}
              availableLevels={availableThinkingLevels}
              levelsLoading={configuredLevelsLoading && thinkingLevels.length === 0}
              sessionKey={sessionKey}
              rememberDefaults={rememberDefaults}
              onOpenModelList={() => {
                if (updating) return
                setModelQuery('')
                setRecency(readModelRecency())
                setShowModels(true)
              }}
              onBusyChange={setEffortUpdating}
            />
          )}
        </div>
      )}
      </Popover>
    </>
  )
})
