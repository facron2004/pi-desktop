import { createRequire } from 'node:module'
import path from 'node:path'
import { app } from 'electron'
import type { FeishuAppDomain, ImChannelConfig } from '@shared/types'
import type { ChannelAdapter, ChannelAdapterContext } from './im-channel-service'
import { createFeishuAdapter } from './feishu-core'

/**
 * Feishu transport for one bot app in long-connection mode.
 *
 * The official WSClient owns the socket, the handshake and the reconnect, so
 * no public URL, decryption or signature handling exists here. Inbound text
 * messages are deduped on `message_id`, mention placeholders are replaced
 * with the mention's name, and replies go to the chat they came from. When
 * the channel has no app yet, the SDK's `registerApp` turns a QR scan into a
 * new app with the bot capability, event subscription and permissions.
 */
export function buildFeishuAdapter(channel: ImChannelConfig, context: ChannelAdapterContext): ChannelAdapter {
  // Keep the SDK and its HTTP dependencies off the startup path for other channels.
  const lark = createRequire(path.join(app.getAppPath(), 'package.json'))(
    '@larksuiteoapi/node-sdk'
  ) as typeof import('@larksuiteoapi/node-sdk')
  const sdkDomain = (domain?: FeishuAppDomain): number =>
    domain === 'lark' ? lark.Domain.Lark : lark.Domain.Feishu
  return createFeishuAdapter(channel, context, {
    registerApp: (options) => {
      if (typeof lark.registerApp !== 'function') {
        throw new Error('The Feishu SDK does not support one-click app creation.')
      }
      return lark.registerApp({
        signal: options.signal,
        createOnly: options.createOnly ?? true,
        source: options.source ?? 'pi-desktop',
        addons: options.addons,
        onQRCodeReady: options.onQRCodeReady
      })
    },
    createClient: ({ appId, appSecret, domain }) => {
      const sdkClient = new lark.Client({
        appId,
        appSecret,
        domain: sdkDomain(domain),
        loggerLevel: lark.LoggerLevel.warn
      })
      return {
        async sendText(chatId: string, text: string): Promise<void> {
          await sdkClient.im.message.create({
            params: { receive_id_type: 'chat_id' },
            data: {
              receive_id: chatId,
              msg_type: 'text',
              content: text
            }
          })
        },
        async sendCard(chatId: string, content: string): Promise<void> {
          await sdkClient.im.message.create({
            params: { receive_id_type: 'chat_id' },
            data: {
              receive_id: chatId,
              msg_type: 'interactive',
              content
            }
          })
        }
      }
    },
    createWsClient: ({ appId, appSecret, domain }) => {
      // The callbacks are constructor options, so the transport holds them in
      // mutable slots until start() supplies the adapter's handlers.
      let notifyReady: (() => void) | undefined
      let notifyError: ((error: Error) => void) | undefined
      const sdkWs = new lark.WSClient({
        appId,
        appSecret,
        domain: sdkDomain(domain),
        loggerLevel: lark.LoggerLevel.warn,
        onReady: () => notifyReady?.(),
        onError: (error) => notifyError?.(error)
      })
      return {
        async start(
          onMessage: (data: unknown) => void,
          handlers?: { onReady: () => void; onError: (error: Error) => void }
        ): Promise<void> {
          notifyReady = handlers?.onReady
          notifyError = handlers?.onError
          const dispatcher = new lark.EventDispatcher({}).register({
            'im.message.receive_v1': onMessage
          })
          await sdkWs.start({ eventDispatcher: dispatcher })
        },
        close(params?: { force?: boolean }): void {
          ;(sdkWs as unknown as { close?: (opts?: { force?: boolean }) => void }).close?.(params)
        }
      }
    }
  })
}
