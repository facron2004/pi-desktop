import type { ImChannelConfig } from '@shared/types'
import type { ChannelAdapter, ChannelAdapterContext } from './im-channel-service'
import { buildFeishuAdapter } from './feishu'
import { buildWechatAdapter } from './wechat'
import { buildWecomAdapter } from './wecom'

/**
 * Build the transport adapter for one channel. Feishu speaks the official
 * long-connection SDK; WeChat speaks the wechatbot-webhook HTTP contract;
 * WeCom speaks the AI-bot long-connection WebSocket.
 * The service itself never imports this file — tests inject a fake through
 * the same constructor seam.
 */
export function createChannelAdapter(
  channel: ImChannelConfig,
  context: ChannelAdapterContext
): ChannelAdapter {
  if (channel.kind === 'feishu' && channel.feishu) return buildFeishuAdapter(channel, context)
  if (channel.kind === 'wechat' && channel.wechat) return buildWechatAdapter(channel, context)
  if (channel.kind === 'wecom' && channel.wecom) return buildWecomAdapter(channel, context)
  throw new Error('This channel has no usable configuration.')
}
