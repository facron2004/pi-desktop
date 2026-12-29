import { useMemo, useState, type ComponentType, type CSSProperties } from 'react'
import {
  Brain,
  FileText,
  Folder,
  Layers,
  MessageSquare,
  Plug,
  Settings2,
  SlidersHorizontal,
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
const ICONS: Record<ContextCard['id'], LucideIcon> = {
  outputs: FileText,
  terminal: SquareTerminal,
  thinking: Brain,
  messages: MessageSquare,
  otherMessages: Layers,
  rules: Folder,
  tools: Wrench,
  skills: Sparkles,
  system: Settings2,
  mcp: Plug,
  other: SlidersHorizontal
}

function BucketIcon({ id }: { id: ContextCard['id'] }) {
  const Icon: ComponentType<{ size?: number; 'aria-hidden'?: boolean }> = ICONS[id]
  return <Icon size={13} aria-hidden />
}

/** A share as a length, the same reading the usage table's hairline draws. */
function meter(tokens: number, denominator: number) {
  if (!denominator) return 0
  return Math.max(0, Math.min(100, (tokens * 100) / denominator))
}

// A category keeps its colour when another turn changes the ranking.
const segmentColors: Record<ContextCard['id'], string> = {
  outputs: 'light-dark(#1269a8, #76acff)',
  terminal: 'light-dark(#087d61, #4bd1ae)',
  thinking: 'light-dark(#b74c22, #ff9367)',
  messages: 'light-dark(#b54373, #f481ac)',
  otherMessages: 'light-dark(#118b80, #41c4af)',
  rules: 'light-dark(#987228, #edc572)',
  tools: 'var(--ctx-tools)',
  skills: 'var(--ctx-skills)',
  system: 'var(--ctx-system)',
  mcp: 'var(--ctx-mcp)',
  other: 'light-dark(#8793a5, #8794a9)'
}

function UsedContextBlocks({ segments }: { segments: ContextCard[] }) {
  const t = useT()
  const ranked = [...segments].sort((a, b) => b.tokens - a.tokens)
  const total = (items: ContextCard[]) => items.reduce((sum, item) => sum + item.tokens, 0)
  const tile = ({ id, label, tokens, share }: ContextCard) => {
    const name = t(label)
    const amount = formatTokens(tokens)
    const description = [name, share, '~' + amount].join(' · ')
    return (
      <div
        key={id}
        role="listitem"
        className="ctx-used__block"
        data-bucket={id}
        style={{ flexGrow: tokens, '--block-color': segmentColors[id] } as CSSProperties}
        title={description}
        aria-label={description}
      >
        <div className="ctx-used__face">
          <div className="ctx-used__head">
            <BucketIcon id={id} />
            <span className="ctx-used__name">{name}</span>
          </div>
          <div className="ctx-used__reading">
            <span className="ctx-used__share">{share}</span>
            <span className="ctx-used__amount">{amount}</span>
          </div>
        </div>
      </div>
    )
  }

  // Each column takes the sum of its cells. Within it the same weights
  // divide the height, so the area always represents the token share.
  const stack = ranked.length >= 4 || (ranked.length === 3 && ranked[2]!.tokens < total(ranked) / 10)
  const pair = ranked.slice(-2)
  const tail = ranked.slice(-3)
  return (
    <div className="ctx-used" role="list">
      {stack ? (
        <>
          {ranked.slice(0, -3).map(tile)}
          <div className="ctx-used__tail" role="presentation" style={{ flexGrow: total(tail) }}>
            {tile(tail[0]!)}
            <div className="ctx-used__pair" role="presentation" style={{ flexGrow: total(pair) }}>
              {pair.map(tile)}
            </div>
          </div>
        </>
      ) : ranked.map(tile)}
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
 * The context page's reading below the gauge: the split, the per-turn chart and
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
  const segments = useMemo(() => contextCards(sections, stats.denominator), [sections, stats.denominator])
  const timeline = useMemo(
    () => contextTimeline(snapshot.turns, stats.messageTokens),
    [snapshot.turns, stats.messageTokens]
  )
  return (
    <div className="ctx-overview">
      <section className="ctx-section" aria-label={t('Used context')}>
        <h3 className="ctx-section__title">{t('Used context')}</h3>
        <UsedContextBlocks segments={segments} />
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
