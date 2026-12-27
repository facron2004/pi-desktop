import { useState } from 'react'
import type * as React from 'react'
import { Check, Info } from 'lucide-react'
import type { ThinkingLevel } from '@shared/types'
import { Sheet } from './Sheet'
import {
  formatThinkingLabel,
  resolveModelOption,
  THINKING_DESCRIPTIONS,
  THINKING_LEVELS
} from './RemoteMachinePill'
import { conversationKey, useAppStore } from '../lib/store'

/**
 * Bottom sheet for choosing thinking intensity (`默认` or concrete ThinkingLevel).
 *
 * Respects the active model's supported `thinkingLevels` when available and
 * shows a calm note if the selected model reports `reasoning: false`.
 */
export function ThinkingSheet(): React.JSX.Element {
  const sheet = useAppStore((state) => state.sheet)
  const route = useAppStore((state) => state.route)
  const models = useAppStore((state) => state.models)
  const defaultModel = useAppStore((state) => state.defaultModel)
  const defaultThinkingLevel = useAppStore((state) => state.defaultThinkingLevel)
  const selectedModel = useAppStore((state) => state.selectedModel)
  const selectedThinkingLevel = useAppStore((state) => state.selectedThinkingLevel)
  const sessionState = useAppStore((state) =>
    state.route.view === 'conversation'
      ? state.sessionModels[conversationKey(state.route.workspaceId, state.route.sessionId)]
      : undefined
  )
  const openSheet = useAppStore((state) => state.openSheet)
  const setSelectedThinkingLevel = useAppStore((state) => state.setSelectedThinkingLevel)
  const updateSessionModel = useAppStore((state) => state.updateSessionModel)

  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  if (sheet !== 'thinking') return <></>

  const inConversation = route.view === 'conversation'
  const activeModelKey = inConversation
    ? sessionState?.model ?? selectedModel ?? defaultModel
    : selectedModel ?? defaultModel
  const activeModel = resolveModelOption(activeModelKey, models)
  const reasoningUnsupported = activeModel ? !activeModel.reasoning : false

  const levels: readonly ThinkingLevel[] =
    activeModel && activeModel.thinkingLevels.length > 0
      ? activeModel.thinkingLevels
      : THINKING_LEVELS

  const currentLevel: ThinkingLevel | 'default' = inConversation
    ? sessionState?.thinkingLevel ??
      (selectedThinkingLevel !== 'default' ? selectedThinkingLevel : defaultThinkingLevel)
    : selectedThinkingLevel

  const defaultSubtitle =
    defaultThinkingLevel !== 'default'
      ? `跟随电脑端默认（${formatThinkingLabel(defaultThinkingLevel)}）`
      : THINKING_DESCRIPTIONS.default

  const showDefaultRow = !inConversation || defaultThinkingLevel !== 'default'

  const pick = async (level: ThinkingLevel | 'default'): Promise<void> => {
    if (saving) return
    setError('')
    if (inConversation) {
      const targetLevel = level === 'default' ? defaultThinkingLevel : level
      if (targetLevel === 'default') {
        openSheet(null)
        return
      }
      setSaving(true)
      try {
        await updateSessionModel(route.workspaceId, route.sessionId, { thinkingLevel: targetLevel })
        openSheet(null)
      } catch (cause) {
        setError(cause instanceof Error && cause.message ? cause.message : '无法调整思考强度。')
      } finally {
        setSaving(false)
      }
      return
    }
    setSelectedThinkingLevel(level)
    openSheet(null)
  }

  return (
    <Sheet
      kind="thinking"
      title="思考强度"
      description={inConversation ? '调整当前对话的推理深度' : '设置新对话的推理深度'}
      locked={saving}
      onClose={() => {
        if (!saving) openSheet(null)
      }}
    >
      <div className="m-sheet__picker">
        {reasoningUnsupported ? (
          <p className="m-sheet__info">
            <Info size={14} aria-hidden="true" />
            <span>当前模型（{activeModel?.name}）不支持推理强度调节，仅作为偏好保留。</span>
          </p>
        ) : null}

        {error ? (
          <p className="m-conv__error" role="alert">
            {error}
          </p>
        ) : null}

        <div className="m-sheet__menu" data-thinking-list>
          {showDefaultRow ? (
            <button
              type="button"
              className="m-sheet__option"
              data-thinking-option="default"
              aria-current={
                (!inConversation && currentLevel === 'default') ||
                (inConversation && sessionState?.thinkingLevel == null && currentLevel === defaultThinkingLevel)
                  ? 'true'
                  : undefined
              }
              disabled={saving}
              onClick={() => void pick('default')}
            >
              <span className="m-sheet__option-body">
                <span className="m-sheet__option-title">默认</span>
                <span className="m-sheet__option-sub">{defaultSubtitle}</span>
              </span>
              {(!inConversation && currentLevel === 'default') ||
              (inConversation && sessionState?.thinkingLevel == null && currentLevel === defaultThinkingLevel) ? (
                <span className="m-sheet__menu-check" aria-hidden="true">
                  <Check size={16} />
                </span>
              ) : null}
            </button>
          ) : null}

          {levels.map((level) => {
            const selected = inConversation
              ? sessionState?.thinkingLevel === level ||
                (sessionState?.thinkingLevel == null && !showDefaultRow && currentLevel === level)
              : currentLevel === level
            return (
              <button
                key={level}
                type="button"
                className="m-sheet__option"
                data-thinking-option={level}
                aria-current={selected ? 'true' : undefined}
                disabled={saving}
                onClick={() => void pick(level)}
              >
                <span className="m-sheet__option-body">
                  <span className="m-sheet__option-title">{formatThinkingLabel(level)}</span>
                  <span className="m-sheet__option-sub">{THINKING_DESCRIPTIONS[level]}</span>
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
      </div>
    </Sheet>
  )
}
