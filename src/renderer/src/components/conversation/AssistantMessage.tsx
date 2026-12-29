import { memo, useMemo, type ReactNode } from 'react'
import type { NoticeItem, ToolItem, UserItem } from '../../lib/thread'
import { noticeSlots, replyStartOf, type Turn } from '../../lib/turns'
import { AssistantImage, NoticeMessage, ThinkingBlock } from '../MessageItem'
import { ProcessTrail } from '../ProcessTrail'
import { ToolCard } from '../ToolCard'
import { StreamingText } from './StreamingText'
import { stripEchoedPrompt } from '../../lib/image-echo'

type TurnSegment = { kind: 'node'; node: ReactNode } | { kind: 'process'; tools: ToolItem[] }

/**
 * The agent's body of one turn.
 *
 * Commentary, tool groups and reply text stay in their original order. A group
 * spans assistant messages until text or an image interrupts it. ProcessTrail
 * owns the expansion of each group, and the run summary can hide the process.
 */
export const AssistantMessage = memo(function AssistantMessage({
  turn,
  toolMap,
  liveTail,
  processOpen = true,
  notices = [],
  renderSteer,
  head
}: {
  turn: Turn
  toolMap: Map<string, ToolItem>
  /** True while this turn is the part of the conversation still being written. */
  liveTail: boolean
  /** Whether the turn's tool/thinking process is visible. */
  processOpen?: boolean
  /**
   * Notices to draw at the position where they arrived, in the order given.
   *
   * They are the caller's filtered list (`Thread` drops the failure notice, the
   * compacting row and a retry start that already settled), and they fold with
   * the process: a notice is part of what the turn did, not a closing statement
   * after its answer.
   */
  notices?: NoticeItem[]
  /**
   * Draws one interjection (a message the reader sent while this turn was
   * working). It is called where the message landed among the turn's rows, so
   * the bubble keeps its place and the turn keeps one clock and one usage.
   */
  renderSteer?: (item: UserItem) => ReactNode
  /**
   * The turn's run head (summary, failure reason, folded caption), drawn as
   * one of the answer's rows: after every reader message that arrived before
   * the response and before the agent's first visible row, so the head never
   * splits the reader's own messages from one another.
   */
  head?: ReactNode
}) {
  const segments: TurnSegment[] = []
  // A generated picture is the answer, and it reads best under the words that
  // explain it. The cards are collected here and appended after the turn's
  // text, so the image always sits at the bottom of the reply.
  const imageCards: ReactNode[] = []
  // An older run was told to quote its prompt in the reply, and a current one
  // sometimes does it anyway. The card's fold keeps the prompt, so the reply's
  // copy is dropped there instead of here — one copy, and it is the collapsible
  // one.
  const imagePrompts = useMemo(() => turn.tools
    .filter((tool) => tool.toolName === 'generate_image')
    .map((tool) => (typeof tool.args?.prompt === 'string' ? tool.args.prompt.trim() : ''))
    .filter(Boolean), [turn.tools])
  const replyStart = replyStartOf(turn)
  let beforeReply = Boolean(replyStart) || turn.tools.length > 0
  const hasProcessTools = turn.tools.some((tool) => tool.toolName !== 'generate_image')
  let group: ToolItem[] = []
  // One readable thinking stretch waiting to be drawn. A stretch is the run of
  // assistant work between two reader-facing blocks — the prose text, an image,
  // a notice, the turn's end — and every thought inside it joins this one row.
  // A long run of tool rounds with nothing said between them therefore keeps
  // one thought row in front of its one tool group, instead of alternating
  // "read · thought · read · thought" down the column, while prose still gets
  // its thought at the place it was written.
  let thinking: { key: string; parts: string[]; streaming: boolean } | null = null
  // The head waits behind the interjections that arrived before the response:
  // an interjection is the reader's own message, and the run summary must not
  // be printed between two of them. Once the agent has produced a visible row,
  // the head goes in front of it and stays there for the rest of the turn.
  let headEmitted = !head
  const emitHead = () => {
    if (headEmitted) return
    headEmitted = true
    segments.push({ kind: 'node', node: head })
  }

  const flushThinking = () => {
    if (!thinking) return
    const run = thinking
    thinking = null
    emitHead()
    segments.push({
      kind: 'node',
      node: (
        <ThinkingBlock
          key={run.key}
          rowId={run.key}
          parts={run.parts}
          streaming={run.streaming}
        />
      )
    })
  }

  const flushTools = () => {
    if (!group.length) return
    emitHead()
    segments.push({ kind: 'process', tools: group })
    group = []
  }

  const flushProcess = () => {
    // A held thought precedes the tool group it led to, so it leaves first.
    flushThinking()
    flushTools()
  }

  // A retry succeeded between two answers, and that is where it reads: the
  // notice joins the flow in front of the answer that followed it instead of
  // being drawn after every answer of the turn (where it stayed at the bottom
  // of a live turn for as long as the conversation kept growing).
  // Interjections landed between the rows of this turn: Pi hands a steering
  // message to the running agent at a tool boundary, so each one is drawn where
  // it arrived instead of after the answer.
  const pendingSteers = useMemo(() => turn.steers.length < 2
    ? turn.steers
    : [...turn.steers].sort((left, right) => left.order - right.order), [turn.steers])
  let nextSteer = 0
  const emitSteersBefore = (order: number | undefined) => {
    if (!renderSteer) return
    while (nextSteer < pendingSteers.length && (order === undefined || pendingSteers[nextSteer].order < order)) {
      const steer = pendingSteers[nextSteer++]
      flushProcess()
      segments.push({ kind: 'node', node: renderSteer(steer) })
    }
  }
  const slots = processOpen && notices.length ? noticeSlots(turn, notices) : undefined
  const emitNotices = (slot: readonly NoticeItem[]) => {
    for (const item of slot) {
      if (!item.text.trim()) continue
      flushProcess()
      emitHead()
      segments.push({ kind: 'node', node: <NoticeMessage key={item.id} item={item} /> })
    }
  }

  for (const [assistantIndex, assistant] of turn.assistants.entries()) {
    emitSteersBefore(assistant.order)
    if (slots?.[assistantIndex].length) emitNotices(slots[assistantIndex])
    const lastTextIndex = assistant.streaming ? assistant.blocks.findLastIndex(block => block.type === 'text') : -1

    assistant.blocks.forEach((block, index) => {
      if (block === replyStart) beforeReply = false
      if (block.type === 'text') {
        // The picture card keeps the prompt in its fold, so a reply that quotes
        // it would print the same paragraph twice. Keep the copy the reader can
        // collapse and drop the one in the answer column.
        const text = stripEchoedPrompt(block.text, imagePrompts)
        if (!text.trim()) return
        flushProcess()
        if (beforeReply && replyStart && !processOpen) return
        emitHead()
        // While a multi-step turn is still live after tool work, newly streamed
        // prose usually precedes the next tool call rather than closing the
        // turn. Keep it styled as commentary until the turn settles so it shares
        // the exact spacing and ink of earlier steps instead of opening a
        // premature --sp-5 gap and snapping back on the next tool call.
        const commentary = beforeReply || (liveTail && hasProcessTools)
        segments.push({
          kind: 'node',
          node: (
            <StreamingText
              key={`${assistant.id}-${index}`}
              revealKey={`${assistant.id}-${index}`}
              text={text}
              streaming={assistant.streaming && index === lastTextIndex}
              commentary={commentary}
            />
          )
        })
        return
      }
      if (block.type === 'thinking') {
        if (!processOpen || block.redacted || !block.text.trim()) return
        const streaming = assistant.streaming && index === assistant.blocks.length - 1
        if (thinking) {
          // Another thought before the next reader-facing block joins the
          // stretch's row: no text divides the rounds, so a second row would
          // only add noise to a silent stretch of work.
          thinking.parts.push(block.text)
          thinking.streaming = streaming
        } else {
          thinking = {
            key: `${assistant.id}-${index}`,
            parts: [block.text],
            streaming
          }
        }
        return
      }
      if (block.type === 'image') {
        flushProcess()
        if (beforeReply && replyStart && !processOpen) return
        emitHead()
        segments.push({
          kind: 'node',
          node: (
            <AssistantImage
              key={`${assistant.id}-${index}`}
              blockKey={`${assistant.id}-${index}`}
              data={block.data}
              mimeType={block.mimeType}
            />
          )
        })
        return
      }
      const tool = toolMap.get(block.id)
      if (!tool) return
      // A generated picture is the answer, not a step inside the process fold:
      // it stays on the reading column so the image is visible without opening
      // anything. A settled call is drawn as the picture alone — no row naming
      // the call above a second copy of the result; the row stays for a call
      // that is still running or that failed, where it is the only reading.
      if (tool.toolName === 'generate_image') {
        flushProcess()
        emitHead()
        imageCards.push(
          <ToolCard
            key={tool.id}
            item={tool}
            presentation={tool.status === 'ok' ? 'picture' : 'card'}
          />
        )
        return
      }
      if (processOpen) group.push(tool)
    })
  }
  flushProcess()
  emitSteersBefore(undefined)
  if (slots) emitNotices(slots[slots.length - 1])
  // A body of only interjections (or none at all) still carries its head,
  // after those reader messages and before nothing else.
  emitHead()

  return (
    <>
      {segments.map((segment, index) => {
        if (segment.kind === 'node') return segment.node
        const { tools } = segment
        return (
          <ProcessTrail
            key={`process-${tools[0].id}`}
            tools={tools}
            live={
              liveTail &&
              (index === segments.length - 1 ||
                tools.some((tool) => tool.status === 'running'))
            }
          />
        )
      })}
      {imageCards}
    </>
  )
})
