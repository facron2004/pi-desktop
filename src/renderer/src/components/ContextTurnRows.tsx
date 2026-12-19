import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ChevronRight } from 'lucide-react'
import type { SessionContextSnapshot } from '@shared/types'
import type { ContextSelection } from '../lib/context-jump'
import { categoryLabels, contextShareLabel, contextTokenLabel, contextTurnStats, rankedTurnMessages } from '../lib/context-stats'
import { useT } from '../lib/i18n'
import { formatNumber } from '../lib/intl'
import { ContextRowButton } from './ContextRowButton'

type Turn = ReturnType<typeof contextTurnStats>[number]
type Message = ReturnType<typeof rankedTurnMessages>[number]

// A jump to an old turn or a small result should not mount thousands of
// intervening rows. Include just that row until paging catches up to it.
function visibleRows<T extends { number: number }>(rows: T[], limit: number, target?: number) {
  const page = rows.slice(0, limit)
  if (target !== undefined && !page.some(row => row.number === target)) {
    const selected = rows.find(row => row.number === target)
    if (selected) page.push(selected)
  }
  return page
}

function TurnMessage({ snapshot, message, total, selection, denominator }: {
  snapshot: SessionContextSnapshot
  message: Message
  total: number
  selection?: ContextSelection
  denominator: number
}) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const usage = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (!selection) return
    // Wait for any active category filter to uncover the statistics.
    const frame = requestAnimationFrame(() => usage.current?.scrollIntoView({ block: 'center', behavior: 'instant' }))
    return () => cancelAnimationFrame(frame)
  }, [selection])
  const { entryStart, entryCount, category, name, target } = message
  const entries = snapshot.entries.slice(entryStart, entryStart + entryCount)
  const images = entries.reduce((sum, entry) => sum + (entry.images ?? 0), 0)
  const text = entries.find(entry => entry.category === category)?.text || entries[0]?.text
  const preview = target || text?.slice(0, 160).trim() || (message.thinking ? t('Thinking') : '')
  const label = category === 'assistant' ? t('Assistant message') : t(categoryLabels[category])
  const toolNames = entries.filter(entry => entry.category === 'toolCall').map(entry => entry.name).join(', ')
  const title = name || toolNames ? label + ' · ' + (name || toolNames) : label
  const reading = (
    <>
      <span className="context-row__label">
        <strong>#{message.number} · {title}</strong>
        {preview && !open && <span>{preview}</span>}
      </span>
      <span className="context-row__size">
        <strong>{contextTokenLabel(message)}{selection && ' ' + t('tokens')}</strong>
        <span>{contextShareLabel(message.estimate, total)}</span>
      </span>
    </>
  )
  return (
    <div className="context-row context-turn__message" aria-current={selection ? 'true' : undefined}>
      {entryCount > 0 || message.incomplete ? (
        <ContextRowButton anchor={message.anchor} open={open} toggle={() => setOpen(!open)}>
          {reading}
        </ContextRowButton>
      ) : <div className="context-turn__private">{reading}</div>}
      {selection && (
        <div ref={usage} className="context-turn__usage" role="status">
          <span>{selection.turn ? t('Turn {number}').replace('{number}', String(selection.turn)) : t('Earlier context')}</span>
          <span>{t('Share of used context')} {contextShareLabel(message.estimate, denominator)}</span>
        </div>
      )}
      {open && (
        <div className="context-row__body">
          <strong>#{message.number} · {title}</strong>
          {target && <pre>{target}</pre>}
          {entries.map((entry, i) => (
            <div key={i}>
              {entry.category === 'toolCall' && <strong>{t('Tool calls')} · {entry.name}</strong>}
              {entry.text && <pre>{entry.text}</pre>}
              {entry.text.length < entry.chars && <p>{t('Only the beginning of this entry is shown.')}</p>}
            </div>
          ))}
          {images > 0 && <p>{t('Images')} × {images}</p>}
          {message.thinking && <p>{t('Thinking is counted without displaying its text.')}</p>}
          {message.incomplete && <p>{t('Some message text is outside the preview limit.')}</p>}
        </div>
      )}
    </div>
  )
}

interface TurnProps {
  turn: Turn
  snapshot: SessionContextSnapshot
  denominator: number
  selection?: ContextSelection
}

function TurnDetails({ turn, snapshot, denominator, selection }: TurnProps) {
  const t = useT()
  const [limit, setLimit] = useState(10)
  const ranked = useMemo(() => rankedTurnMessages(turn), [turn])
  const missing = turn.count - ranked.length
  const visible = visibleRows(ranked, limit, selection?.message)
  return (
    <div className="context-turn__details">
      <div className="context-turn__caption">
        <span>{t('Largest messages first')}</span>
        <span>{t('Share of turn')}</span>
      </div>
      {visible.map(message => (
        <TurnMessage key={message.number} snapshot={snapshot} message={message} total={turn.estimate}
          denominator={denominator} selection={selection?.message === message.number ? selection : undefined} />
      ))}
      {ranked.length > visible.length && (
        <button type="button" className="context-stats__more" onClick={() => setLimit(limit + 30)}>
          {t('Show more')} · {ranked.length - visible.length}
        </button>
      )}
      {missing > 0 && (
        <p>{t('Earlier messages')} · {formatNumber(missing)} · ~{formatNumber(turn.tokens - ranked.reduce((sum, m) => sum + m.tokens, 0))}</p>
      )}
    </div>
  )
}

function TurnRow({ turn, snapshot, denominator, selection }: TurnProps) {
  const t = useT()
  const [open, setOpen] = useState(Boolean(selection))
  useLayoutEffect(() => {
    if (selection) setOpen(true)
  }, [selection])
  const label = turn.number ? t('Turn {number}').replace('{number}', String(turn.number)) : t('Earlier context')
  const subtitle = turn.goal ? t('Goal continuation') : turn.prompt
  return (
    <div className="context-turn">
      <button type="button" className="context-stats__row" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="context-stats__title">{label} · {formatNumber(turn.count)}</span>
        <span>{contextTokenLabel(turn)}</span>
        <span>{contextShareLabel(turn.estimate, denominator)}</span>
        <ChevronRight size={13} aria-hidden="true" />
        {subtitle && <span className="context-turn__prompt" title={subtitle}>{subtitle}</span>}
        <span className="context-stats__meter" aria-hidden="true">
          <span style={{ width: (denominator ? turn.estimate * 100 / denominator : 0) + '%' }} />
        </span>
      </button>
      {open && <TurnDetails turn={turn} snapshot={snapshot} denominator={denominator} selection={selection} />}
    </div>
  )
}

export function ContextTurnRows({ snapshot, messageTokens, denominator, selection }: {
  snapshot: SessionContextSnapshot
  messageTokens: number
  denominator: number
  selection?: ContextSelection
}) {
  const t = useT()
  const [largest, setLargest] = useState(false)
  const [limit, setLimit] = useState(8)
  const rows = useMemo(() => {
    const turns = contextTurnStats(snapshot.turns, messageTokens)
    return largest ? turns.sort((a, b) => b.weight - a.weight) : turns
  }, [snapshot, messageTokens, largest])
  const visible = visibleRows(rows, limit, selection?.turn)
  return (
    <>
      <div className="context-turn__caption">
        <span>{t('Retained messages only')}</span>
        <button type="button" aria-pressed={largest} onClick={() => setLargest(!largest)}>
          {t('Largest turns first')}
        </button>
      </div>
      <div className="context-stats__head">
        <span>{t('Turn / messages')}</span>
        <span>{t('Est. tokens')}</span>
        <span>{t('Share')}</span>
      </div>
      {visible.map(turn => (
        <TurnRow key={turn.number + ':' + turn.prompt} turn={turn} snapshot={snapshot} denominator={denominator}
          selection={selection?.turn === turn.number ? selection : undefined} />
      ))}
      {!rows.length && <p>{t('No entries in this category.')}</p>}
      {(rows.length > visible.length || limit > 8) && (
        <button type="button" className="context-stats__more" onClick={() => setLimit(visible.length >= rows.length ? 8 : limit + 30)}>
          {visible.length >= rows.length ? t('Show less') : t('Show more') + ' · ' + (rows.length - visible.length)}
        </button>
      )}
      {denominator > messageTokens && (
        <div className="context-stats__row">
          <span className="context-stats__title">{t('Outside turns')}</span>
          <span>~{formatNumber(denominator - messageTokens)}</span>
          <span>{contextShareLabel(denominator - messageTokens, denominator)}</span>
        </div>
      )}
      <div className="context-stats__note">
        {t('Turns start at the first retained prompt. Shared prompts and tool definitions are counted separately.')}
      </div>
    </>
  )
}
