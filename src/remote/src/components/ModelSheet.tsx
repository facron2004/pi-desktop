import { useMemo, useState } from 'react'
import type * as React from 'react'
import { Check, RefreshCw, Search, Sparkles, X } from 'lucide-react'
import type { RemoteModelOption } from '@shared/types'
import { Sheet } from './Sheet'
import { formatModelLabel } from './RemoteMachinePill'
import { conversationKey, useAppStore } from '../lib/store'

interface ModelGroup {
  provider: string
  items: RemoteModelOption[]
}

/**
 * Bottom sheet for choosing the active model on Home, Project, or Conversation.
 *
 * On a conversation route, picking a model applies it to that session via
 * `POST /api/session/model`; on Home/Project it updates the preferred model
 * sent with newly created conversations.
 */
export function ModelSheet(): React.JSX.Element {
  const sheet = useAppStore((state) => state.sheet)
  const route = useAppStore((state) => state.route)
  const models = useAppStore((state) => state.models)
  const modelsLoading = useAppStore((state) => state.modelsLoading)
  const defaultModel = useAppStore((state) => state.defaultModel)
  const selectedModel = useAppStore((state) => state.selectedModel)
  const sessionModel = useAppStore((state) =>
    state.route.view === 'conversation'
      ? state.sessionModels[conversationKey(state.route.workspaceId, state.route.sessionId)]?.model ?? null
      : null
  )
  const openSheet = useAppStore((state) => state.openSheet)
  const loadModels = useAppStore((state) => state.loadModels)
  const setSelectedModel = useAppStore((state) => state.setSelectedModel)
  const updateSessionModel = useAppStore((state) => state.updateSessionModel)

  const [query, setQuery] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const needle = query.trim().toLowerCase()
  const filtered = useMemo(() => {
    if (!needle) return models
    return models.filter(
      (model) =>
        model.name.toLowerCase().includes(needle) ||
        model.id.toLowerCase().includes(needle) ||
        model.provider.toLowerCase().includes(needle)
    )
  }, [models, needle])

  const groups = useMemo<ModelGroup[]>(() => {
    const byProvider = new Map<string, RemoteModelOption[]>()
    for (const model of filtered) {
      const list = byProvider.get(model.provider)
      if (list) list.push(model)
      else byProvider.set(model.provider, [model])
    }
    return [...byProvider.entries()].map(([provider, items]) => ({ provider, items }))
  }, [filtered])

  if (sheet !== 'model') return <></>

  const inConversation = route.view === 'conversation'
  const activeKey = inConversation ? sessionModel ?? selectedModel ?? defaultModel : selectedModel
  const usingDefault = inConversation
    ? Boolean(defaultModel && activeKey === defaultModel) || !activeKey
    : selectedModel === null
  const defaultName = defaultModel ? formatModelLabel(defaultModel, models) : ''
  const showSearch = models.length > 8

  const pick = async (nextKey: string | null): Promise<void> => {
    if (saving) return
    setError('')
    if (inConversation) {
      const resolved = nextKey ?? defaultModel
      if (!resolved) {
        setSelectedModel(null)
        openSheet(null)
        return
      }
      setSaving(true)
      try {
        await updateSessionModel(route.workspaceId, route.sessionId, { model: resolved })
        openSheet(null)
      } catch (cause) {
        setError(cause instanceof Error && cause.message ? cause.message : '无法切换模型。')
      } finally {
        setSaving(false)
      }
      return
    }
    setSelectedModel(nextKey)
    openSheet(null)
  }

  return (
    <Sheet
      kind="model"
      title="选择模型"
      description={inConversation ? '切换当前对话使用的模型' : '选择新对话使用的模型'}
      locked={saving}
      onClose={() => {
        if (!saving) openSheet(null)
      }}
    >
      <div className="m-sheet__picker">
        {showSearch ? (
          <div className="m-field m-sheet__search">
            <Search size={16} aria-hidden="true" />
            <input
              id="model-sheet-search"
              className="m-field__input"
              type="search"
              value={query}
              placeholder="搜索模型或提供商"
              aria-label="搜索模型或提供商"
              autoComplete="off"
              enterKeyHint="search"
              onChange={(event) => setQuery(event.target.value)}
            />
            {query ? (
              <button
                type="button"
                className="m-field__clear"
                aria-label="清除搜索"
                onClick={() => setQuery('')}
              >
                <X size={16} aria-hidden="true" />
              </button>
            ) : null}
          </div>
        ) : null}

        {error ? (
          <p className="m-conv__error" role="alert">
            {error}
          </p>
        ) : null}

        {modelsLoading && models.length === 0 ? (
          <div className="m-sheet__empty" aria-busy="true">
            <span className="m-spinner" aria-hidden="true" />
            <p>正在读取电脑端可用模型…</p>
          </div>
        ) : models.length === 0 ? (
          <div className="m-sheet__empty">
            <p>未获取到可用模型列表，当前将跟随电脑端默认设置。</p>
            <button
              type="button"
              className="m-sheet__action"
              onClick={() => void loadModels()}
            >
              <RefreshCw size={15} aria-hidden="true" />
              重新加载
            </button>
          </div>
        ) : (
          <div className="m-sheet__menu" data-model-list>
            {!needle ? (
              <button
                type="button"
                className="m-sheet__option"
                data-model-option="default"
                aria-current={usingDefault ? 'true' : undefined}
                disabled={saving}
                onClick={() => void pick(null)}
              >
                <span className="m-sheet__option-body">
                  <span className="m-sheet__option-title">跟随电脑默认</span>
                  {defaultName ? (
                    <span className="m-sheet__option-sub">当前默认：{defaultName}</span>
                  ) : null}
                </span>
                {usingDefault ? (
                  <span className="m-sheet__menu-check" aria-hidden="true">
                    <Check size={16} />
                  </span>
                ) : null}
              </button>
            ) : null}

            {filtered.length === 0 ? (
              <div className="m-sheet__empty">
                <p>没有匹配的模型</p>
              </div>
            ) : (
              groups.map((group) => (
                <div className="m-sheet__group" key={group.provider}>
                  {groups.length > 1 ? (
                    <div className="m-sheet__group-head">{group.provider}</div>
                  ) : null}
                  {group.items.map((model) => {
                    const selected = !usingDefault && activeKey === model.key
                    const showId = model.id !== model.name
                    return (
                      <button
                        key={model.key}
                        type="button"
                        className="m-sheet__option"
                        data-model-option={model.key}
                        aria-current={selected ? 'true' : undefined}
                        disabled={saving}
                        onClick={() => void pick(model.key)}
                      >
                        <span className="m-sheet__option-body">
                          <span className="m-sheet__option-title-row">
                            <span className="m-sheet__option-title">{model.name}</span>
                            {model.reasoning ? (
                              <span className="m-sheet__option-tag">
                                <Sparkles size={11} aria-hidden="true" />
                                推理
                              </span>
                            ) : null}
                          </span>
                          <span className="m-sheet__option-sub">
                            {showId ? `${model.provider} · ${model.id}` : model.provider}
                          </span>
                        </span>
                        {selected ? (
                          <span className="m-sheet__menu-check" aria-hidden="true">
                            <Check size={16} />
                          </span>
                        ) : null}
                      </button>
                    )
                  })}
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </Sheet>
  )
}
