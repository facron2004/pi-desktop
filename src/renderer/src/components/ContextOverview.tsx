import { useMemo, useState, type ComponentType } from 'react'
import {
  Brain,
  FileText,
  Layers,
  MessageSquare,
  Plug,
  Settings2,
  Sparkles,
  SquareTerminal,
  Wrench,
  type LucideIcon
} from 'lucide-react'
import type { ContextBreakdown, SessionContextSnapshot } from '@shared/types'
import { contextStats, type ContextFilter } from '../lib/context-stats'
import {
  contextBuckets,
  contextCards,
  contextTimeline,
  type ContextBucket,
  type ContextCard,
  type ContextTimelinePoint
} from '../lib/context-overview'
import { formatTokens } from '../lib/format'
import { useT } from '../lib/i18n'

/** The row's own mark. One glyph per bucket, small enough to stay a caption. */
const ICONS: Record<ContextBucket['id'] | 'other', LucideIcon> = {
  outputs: FileText,
  terminal: SquareTerminal,
  thinking: Brain,
  messages: MessageSquare,
  otherMessages: Layers,
  rules: FileText,
  tools: Wrench,
  skills: Sparkles,
  system: Settings2,
  mcp: Plug,
  other: Layers
}

function BucketIcon({ id }: { id: ContextBucket['id'] | 'other' }) {
  const Icon: ComponentType<{ size?: number; 'aria-hidden'?: boolean }> = ICONS[id]
  return <Icon size={13} aria-hidden />
}

/** A share as a length, the same reading the usage table's hairline draws. */
function meter(tokens: number, denominator: number) {
  if (!denominator) return 0
  return Math.max(0, Math.min(100, (tokens * 100) / denominator))
}

/**
 * The four heaviest rows, then the rest of the reading.
 *
 * A card answers "what is filling this window" in one glance, so it carries the
 * name, the tokens and the share — and no control: the sections below are where
 * a row can be pressed to filter the entry list.
 */
function Cards({ cards, denominator }: { cards: ContextCard[]; denominator: number }) {
  const t = useT()
  return (
    <div className="ctx-cards" role="list">
      {cards.map((card) => (
        <div className="ctx-card" role="listitem" key={card.id} data-bucket={card.id}>
          <span className="ctx-card__head">
            <BucketIcon id={card.id} />
            <span className="ctx-card__name">{t(card.label)}</span>
            <span className="ctx-card__share">{card.share}</span>
          </span>
          <span className="ctx-card__value">~{formatTokens(card.tokens)}</span>
          <span className="ctx-card__meter" aria-hidden="true">
            <span style={{ width: `${meter(card.tokens, denominator)}%` }} />
          </span>
        </div>
      ))}
    </div>
  )
}

/**
 * One bar per turn: the context each prompt added, or how large the context
 * stood after it. The bars are a shape; the peak and the axis carry the numbers
 * a screen reader can read, so no bar needs its own tab stop.
 */
function Timeline({ points, peak }: { points: ContextTimelinePoint[]; peak: number }) {
  const t = useT()
  const [cumulativeMode, setCumulativeMode] = useState(false)
  const values = points.map((point) => (cumulativeMode ? point.cumulative : point.tokens))
  const max = Math.max(1, ...values)
  if (!points.length) return null
  const last = points[points.length - 1]!
  const first = points[0]!
  return (
    <figure className="ctx-timeline">
      <figcaption>
        <span className="ctx-timeline__title">{t('Added over time')}</span>
        <span className="ctx-timeline__peak">{t('Peak')} +{formatTokens(peak)}</span>
        <span className="ctx-timeline__modes" role="group" aria-label={t('Added over time')}>
          <button type="button" aria-pressed={!cumulativeMode} onClick={() => setCumulativeMode(false)}>
            {t('Added')}
          </button>
          <button type="button" aria-pressed={cumulativeMode} onClick={() => setCumulativeMode(true)}>
            {t('Cumulative')}
          </button>
        </span>
      </figcaption>
      <div
        className="ctx-timeline__plot"
        role="img"
        aria-label={`${points.length} ${t('turns')} · ${t('Peak')} +${formatTokens(peak)}`}
      >
        {points.map((point, index) => (
          <span
            className="ctx-timeline__bar"
            key={`${point.number}:${index}`}
            style={{ height: `${Math.max(3, (values[index]! / max) * 100)}%` }}
            title={`#${point.number} · ${point.label}`}
          />
        ))}
      </div>
      <p className="ctx-timeline__axis">
        <span>#{first.number}</span>
        <span>#{last.number}</span>
      </p>
    </figure>
  )
}

function BucketRows({
  title,
  rows,
  denominator,
  onFilter
}: {
  title: string
  rows: ContextBucket[]
  denominator: number
  onFilter: (filter: ContextFilter) => void
}) {
  const t = useT()
  return (
    <section className="ctx-section" aria-label={title}>
      <h3 className="ctx-section__title">{title}</h3>
      {rows.map((row) => (
        <button
          type="button"
          className="ctx-bucket"
          key={row.id}
          onClick={() => onFilter({ categories: row.categories, label: row.label })}
        >
          <BucketIcon id={row.id} />
          <span className="ctx-bucket__name">{t(row.label)}</span>
          <span className="ctx-bucket__value">~{formatTokens(row.tokens)}</span>
          <span className="ctx-bucket__share">{row.share}</span>
          <span className="ctx-bucket__meter" aria-hidden="true">
            <span style={{ width: `${meter(row.tokens, denominator)}%` }} />
          </span>
        </button>
      ))}
    </section>
  )
}

/**
 * The context page's reading below the gauge: the cards, the per-turn chart and
 * the two sections — what the conversation holds and what the harness brings.
 * Every row is a filter into the entry list, the same door the usage table
 * opens, so the page keeps one list of entries rather than three.
 */
export function ContextOverview({ snapshot, breakdown, used, onFilter }: {
  snapshot: SessionContextSnapshot
  breakdown?: ContextBreakdown
  used: number | null
  onFilter: (filter: ContextFilter) => void
}) {
  const t = useT()
  const stats = useMemo(() => contextStats(snapshot, breakdown, used), [snapshot, breakdown, used])
  const sections = useMemo(
    () => contextBuckets(stats.categories, stats.denominator),
    [stats]
  )
  const cards = useMemo(() => contextCards(sections, stats.denominator), [sections, stats.denominator])
  const timeline = useMemo(
    () => contextTimeline(snapshot.turns, stats.messageTokens),
    [snapshot.turns, stats.messageTokens]
  )
  return (
    <div className="ctx-overview">
      <section className="ctx-section" aria-label={t('Used context')}>
        <h3 className="ctx-section__title">{t('Used context')}</h3>
        <Cards cards={cards} denominator={stats.denominator} />
        <Timeline points={timeline.points} peak={timeline.peak} />
      </section>
      <BucketRows
        title={t('Conversation')}
        rows={sections.conversation}
        denominator={stats.denominator}
        onFilter={onFilter}
      />
      <BucketRows
        title={t('Configuration and rules')}
        rows={sections.configuration}
        denominator={stats.denominator}
        onFilter={onFilter}
      />
    </div>
  )
}
