/**
 * How the phone reads the desktop it is paired with.
 *
 * The home screen puts the machine above the composer: whether it is reachable,
 * which version it runs, how this phone reached it and at what address. Every
 * reading comes from what the closed API already answers (`/api/status`) or
 * from the page's own location — nothing here opens a route, and nothing here
 * needs the desktop to be reachable to say "离线".
 *
 * Kept as pure functions so `tests/remote-app.test.ts` can hold the words and
 * the fallbacks without a browser.
 */
import type { RemoteAccessAddressKind } from '@shared/types'
import type { ConnectionPhase } from './store'

export const CONNECTION_LABEL: Record<ConnectionPhase, string> = {
  idle: '已断开',
  connecting: '正在连接…',
  online: '已连接',
  reconnecting: '正在连接…',
  offline: '离线',
  unauthorized: '已断开'
}

export const NETWORK_LABEL: Record<RemoteAccessAddressKind, string> = {
  lan: '局域网',
  tailscale: 'Tailscale',
  tunnel: '公共地址'
}

export function networkLabel(kind: RemoteAccessAddressKind | undefined): string {
  return kind ? NETWORK_LABEL[kind] : ''
}

/** The status dot a phase wears: a live link, a link being rebuilt, or none. */
export function connectionTone(phase: ConnectionPhase): 'ok' | 'warn' | 'danger' {
  if (phase === 'online') return 'ok'
  if (phase === 'connecting' || phase === 'reconnecting') return 'warn'
  return 'danger'
}

export interface MachineReadings {
  version: string
  network?: RemoteAccessAddressKind
  /** The address this page was loaded from, `host[:port]`. */
  host: string
}

/**
 * One quiet line under the machine's name: `v0.12.3 · 局域网 · 192.168.1.5:7317`.
 *
 * The version is dropped when the desktop could not name one (an older build
 * answers `unknown`), and a missing piece never leaves a dangling separator.
 */
export function machineLine(readings: MachineReadings): string {
  const parts: string[] = []
  if (readings.version && readings.version !== 'unknown') parts.push(`v${readings.version}`)
  const network = networkLabel(readings.network)
  if (network) parts.push(network)
  if (readings.host) parts.push(readings.host)
  return parts.join(' · ')
}
