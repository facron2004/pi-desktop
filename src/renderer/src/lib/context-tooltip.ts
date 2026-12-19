import { useAppStore } from '../store/useAppStore'
import { readSessionViewSlice } from './conversation-scope'
import { transcriptAnchor } from './context-jump'
import { createUsageReader, messageUsage } from './context-usage'
import { translate } from './i18n'

const readUsage = createUsageReader(key => window.pi.sessions.context(key, 'usage'))

export async function contextTooltip(id: string) {
  const source = readSessionViewSlice(useAppStore.getState())
  if (!source.sessionKey || source.hydrating) return
  const anchor = transcriptAnchor(source.items, id)
  if (!anchor) return
  const snapshot = await readUsage(source)
  const state = useAppStore.getState()
  const current = readSessionViewSlice(state)
  if (source.sessionKey !== current.sessionKey || source.clientKey !== current.clientKey) return
  const t = (text: string) => translate(text, state.settings.language)
  const usage = messageUsage(snapshot, anchor, current)
  if (!usage) return t('No context reading is available for this message.')
  const turn = usage.turn ? t('Turn {number}').replace('{number}', String(usage.turn)) : t('Earlier context')
  const share = usage.scaled ? t('Share of used context') : t('Share of measured context')
  return usage.tokens + ' ' + t('tokens') + '  ·  ' + share + ' ' + usage.contextShare +
    '\n' + turn + '  ·  ' + t('Share of turn') + ' ' + usage.turnShare
}
