import type { ImChannelConfig } from '@shared/types'
import type { ChannelAdapter, ChannelAdapterContext } from './im-channel-service'
import { createWecomAdapter, type WecomSocketTransport } from './wecom-core'

/** WeCom's open WebSocket endpoint for AI bots in long-connection mode. */
const WECOM_WS_URL = 'wss://openws.work.weixin.qq.com'

/** The minimal surface the adapter needs from a browser-style WebSocket. */
interface WecomSocket {
  send(data: string): void
  close(): void
  addEventListener(type: 'open', listener: () => void): void
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void
  addEventListener(type: 'close', listener: () => void): void
  addEventListener(type: 'error', listener: () => void): void
}

type WecomSocketConstructor = new (url: string) => WecomSocket

/**
 * WeCom 智能机器人 (AI Bot) transport in long-connection mode.
 *
 * The whole protocol rides one WebSocket: subscribe with the bot's id and
 * secret, ping every 30 seconds, receive `aibot_msg_callback` frames, answer
 * through `aibot_respond_msg` and push through `aibot_send_msg`. No public
 * URL, no decryption and no signature handling — the same shape as the
 * Feishu long-connection channel. Node 22 (the engine floor) ships the
 * global WebSocket the transport uses, so no dependency is added.
 */
export function buildWecomAdapter(channel: ImChannelConfig, context: ChannelAdapterContext): ChannelAdapter {
  const Socket = (globalThis as { WebSocket?: WecomSocketConstructor }).WebSocket
  if (!Socket) throw new Error('This environment has no WebSocket implementation.')
  return createWecomAdapter(channel, context, {
    createTransport: (): WecomSocketTransport => {
      const ws = new Socket(WECOM_WS_URL)
      let messageHandler: ((raw: string) => void) | undefined
      let closeHandler: (() => void) | undefined
      let opened = false
      let closed = false
      let settleOpen!: () => void
      let failOpen!: (error: Error) => void
      const openPromise = new Promise<void>((resolve, reject) => {
        settleOpen = resolve
        failOpen = reject
      })
      const finishClose = (): void => {
        if (closed) return
        closed = true
        closeHandler?.()
      }
      ws.addEventListener('open', () => {
        if (closed) return
        opened = true
        settleOpen()
      })
      ws.addEventListener('message', (event) => {
        const raw = typeof event.data === 'string' ? event.data : ''
        if (raw) messageHandler?.(raw)
      })
      ws.addEventListener('close', () => {
        if (!opened) failOpen(new Error('The WeCom connection was closed before it opened.'))
        finishClose()
      })
      ws.addEventListener('error', () => {
        // The close event follows with the reason; only a pre-open failure
        // rejects the open promise here.
        if (!opened) failOpen(new Error('The WeCom connection could not be opened.'))
      })
      return {
        onMessage(handler) {
          messageHandler = handler
        },
        onClose(handler) {
          closeHandler = handler
        },
        open: () => openPromise,
        send(raw) {
          if (!opened || closed) throw new Error('The WeCom socket is not open.')
          ws.send(raw)
        },
        close() {
          if (closed) return
          try {
            ws.close()
          } catch {
            /* already gone */
          }
          finishClose()
        }
      }
    }
  })
}
