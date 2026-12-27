import type * as React from 'react'
import type { RemoteModelOption, ThinkingLevel } from '@shared/types'
import { CONNECTION_LABEL, connectionTone, machineLine } from '../lib/connection-info'
import { useAppStore } from '../lib/store'

export const THINKING_LEVELS: readonly ThinkingLevel[] = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh'
]

export const THINKING_LABELS: Record<ThinkingLevel | 'default', string> = {
  default: '默认',
  off: '关',
  minimal: '极简',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高'
}

export const THINKING_DESCRIPTIONS: Record<ThinkingLevel | 'default', string> = {
  default: '跟随电脑端默认设置',
  off: '关闭思考，最快返回回答',
  minimal: '极简思考，仅做轻量判断',
  low: '轻度思考，兼顾速度与准确度',
  medium: '平衡响应速度与分析深度',
  high: '深入推理，适合复杂改动与排查',
  xhigh: '最高推理强度，适合高难度问题'
}

/** Find the catalog entry matching a canonical `provider/id` key (or bare id). */
export function resolveModelOption(
  key: string | null | undefined,
  models: readonly RemoteModelOption[]
): RemoteModelOption | undefined {
  if (!key) return undefined
  return models.find((entry) => entry.key === key || entry.id === key)
}

/** Short display label for the compact mobile composer model control. */
export function formatModelLabel(
  key: string | null | undefined,
  models: readonly RemoteModelOption[]
): string {
  if (!key) return '默认模型'
  const found = resolveModelOption(key, models)
  if (found?.name) return found.name
  const slash = key.indexOf('/')
  return slash >= 0 && slash < key.length - 1 ? key.slice(slash + 1) : key
}

/** Compact localized label for thinking intensity in the composer and sheet. */
export function formatThinkingLabel(level: ThinkingLevel | 'default' | null | undefined): string {
  if (!level) return THINKING_LABELS.default
  return THINKING_LABELS[level] ?? THINKING_LABELS.default
}

interface RemoteMachinePillProps {
  className?: string
}

/**
 * Floating remote-computer status pill positioned directly above the composer.
 *
 * Shows live reachability dot + desktop machine name (falling back to host on
 * older desktops without `machineName`). Tapping opens the DeviceSheet for
 * full version, network, address copy, reconnect and unpair controls.
 */
export function RemoteMachinePill({ className }: RemoteMachinePillProps): React.JSX.Element {
  const serverInfo = useAppStore((state) => state.serverInfo)
  const connection = useAppStore((state) => state.connection)
  const openSheet = useAppStore((state) => state.openSheet)

  const tone = connectionTone(connection)
  const dotClass = tone === 'warn' ? 'm-dot m-dot--warn-live' : `m-dot m-dot--${tone}`
  const host = typeof window !== 'undefined' ? window.location.host : ''
  const label = serverInfo?.machineName?.trim() || host || 'Pi Desktop'
  const meta = machineLine({
    version: serverInfo?.version ?? '',
    network: serverInfo?.network,
    host
  })

  return (
    <button
      type="button"
      className={className ? `m-machine-pill ${className}` : 'm-machine-pill'}
      data-machine-info
      data-device-button
      data-tone={tone}
      aria-label={`设备与连接：${label}，${CONNECTION_LABEL[connection]}${meta ? `，${meta}` : ''}`}
      onClick={() => openSheet('device')}
    >
      <span className={dotClass} aria-hidden="true" />
      <span className="m-machine-pill__name">{label}</span>
    </button>
  )
}
