/**
 * Electron-facing half of the WeChat 微信智能机器人 channel: the fetch
 * transport with the iLink headers and the adapter factory the IM channel
 * service wires up. The protocol state machine — QR login, long-poll
 * monitor, markdown filter — lives in `wechat-core.ts`, ported from
 * `@tencent-weixin/openclaw-weixin` (MIT, Tencent).
 */
import { randomBytes } from 'node:crypto'
import { app } from 'electron'
import type { ImChannelConfig } from '@shared/types'
import type { ChannelAdapter, ChannelAdapterContext } from './im-channel-service'
import {
  CHANNEL_PROTOCOL_VERSION,
  ILINK_APP_ID,
  createWechatAdapter,
  type WechatHttpCall,
  type WechatHttpTransport
} from './wechat-core'

/** iLink identifies the channel build by this packed integer. */
function packedClientVersion(version: string): number {
  const [major = 0, minor = 0, patch = 0] = version.split('.').map((part) => Number.parseInt(part, 10) || 0)
  return ((major & 0xff) << 16) | ((minor & 0xff) << 8) | (patch & 0xff)
}

/** `X-WECHAT-UIN`: a random uint32, as decimal text, base64-encoded. */
function randomWechatUin(): string {
  const uint32 = randomBytes(4).readUInt32BE(0)
  return Buffer.from(String(uint32), 'utf-8').toString('base64')
}

/** The endpoint without its query string, so a token never lands in a log. */
function describeCall(request: WechatHttpCall): string {
  return `${request.label} ${request.endpoint.split('?')[0]}`
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

function createFetchTransport(baseUrl: string, clientVersion: number): WechatHttpTransport {
  const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`
  return {
    async call(request) {
      const isPost = request.body !== undefined
      const headers: Record<string, string> = {
        'iLink-App-Id': ILINK_APP_ID,
        'iLink-App-ClientVersion': String(clientVersion)
      }
      if (isPost) {
        headers['Content-Type'] = 'application/json'
        headers.AuthorizationType = 'ilink_bot_token'
        headers['X-WECHAT-UIN'] = randomWechatUin()
        const token = request.token?.trim()
        if (token) headers.Authorization = `Bearer ${token}`
      }

      const timeoutController = request.timeoutMs !== undefined ? new AbortController() : undefined
      const timer =
        timeoutController && request.timeoutMs !== undefined
          ? setTimeout(() => timeoutController.abort(), request.timeoutMs)
          : undefined
      let detachAbort: (() => void) | undefined
      let signal = timeoutController?.signal
      const external = request.abortSignal
      if (external && timeoutController) {
        if (external.aborted) timeoutController.abort()
        else {
          const onAbort = () => timeoutController.abort()
          external.addEventListener('abort', onAbort, { once: true })
          detachAbort = () => external.removeEventListener('abort', onAbort)
        }
      } else if (external) {
        signal = external
      }

      try {
        const response = await fetch(new URL(request.endpoint, base).toString(), {
          method: isPost ? 'POST' : 'GET',
          headers,
          ...(isPost ? { body: JSON.stringify(request.body) } : {}),
          ...(signal ? { signal } : {})
        })
        const raw = await response.text()
        if (!response.ok) {
          // The body is the server's own message; keep it bounded.
          throw new Error(`${describeCall(request)} ${response.status}: ${raw.slice(0, 300)}`)
        }
        return raw
      } catch (error) {
        // A stop or a timeout is the loop's own signal, not a transport failure.
        if (isAbortError(error) && request.abortSignal?.aborted) throw error
        if (isAbortError(error) && timer !== undefined) throw error
        throw new Error(`${describeCall(request)}: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
      } finally {
        if (timer !== undefined) clearTimeout(timer)
        detachAbort?.()
      }
    }
  }
}

/**
 * Build the WeChat adapter: the iLink bot protocol over the injected fetch
 * transport, with this app's own version naming the bot agent.
 */
export function buildWechatAdapter(channel: ImChannelConfig, context: ChannelAdapterContext): ChannelAdapter {
  return createWechatAdapter(channel, context, {
    createTransport: (baseUrl) => createFetchTransport(baseUrl, packedClientVersion(CHANNEL_PROTOCOL_VERSION)),
    clientVersion: app.getVersion() || '0.0.0'
  })
}
