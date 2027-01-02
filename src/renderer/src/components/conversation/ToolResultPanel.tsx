import { memo, Suspense, useCallback, useEffect, useMemo } from 'react'
import { lazyDoor } from '../../lib/lazy-door'
import { Check } from 'lucide-react'
import type { ToolItem } from '../../lib/thread'
import { askQuestionDetail } from '../../lib/ask-question'
import { diffableEdits, writtenContent } from '../../lib/tool-renderers'
import { readLineRangeOf } from '@shared/read-range'
import { buildDiff, type DiffBlock } from '../../lib/diff-fold'
import { languageOf } from '../../lib/files'
import { basename } from '../../lib/path'
import { countLines, LOG_PAGE_LINES } from '../../lib/log-output'
import { CodeSnippet } from '../CodeSnippet'
import { Markdown } from '../Markdown'
import { ImageButton } from '../Lightbox'
import { LogOutput } from './LogOutput'
import { ToolArgumentsBlock } from './ToolArgumentsBlock'
import { useThreadEnv } from './ThreadEnvContext'
import { useAppStore } from '../../store/useAppStore'

/** Shared empty reading for a folded panel, so nothing is rebuilt while hidden. */
const NO_DIFFS: DiffBlock[] = []
import { useT } from '../../lib/i18n'
import { formatNumber } from '../../lib/intl'

const DiffView = lazyDoor(() => import('../DiffView').then((m) => ({ default: m.DiffView })))

/** Result characters shown before the "show more" control. */
export const RESULT_PREVIEW = 1200

const KNOWN_TOOL_ERROR_PREFIXES = [
  'Image generation',
  'Image gateway HTTP',
  'Could not reach the image gateway',
  'Image prompt ',
  'Unsupported image type:',
  'Output directory escapes the project',
  'Refusing to write outside the project',
  'The gateway returned no images',
  'Extension error:',
  'Retry failed:'
]

/** Translate app-owned tool errors while leaving raw command output untouched. */
export function localizeToolError(text: string, t: (text: string) => string): string {
  const trimmed = text.trim()
  if (!trimmed) return text
  if (KNOWN_TOOL_ERROR_PREFIXES.some((prefix) => trimmed.startsWith(prefix))) {
    return t(trimmed)
  }
  return text
}

export interface ToolResultPanelProps {
  item: ToolItem
  /** The card owns the caret; when false the panel renders nothing. */
  open: boolean
  /**
   * The fold has closed but the body is still mounted for its exit beat: it
   * keeps rendering what it showed so the fade has something to fade.
   */
  exiting?: boolean
  /** The card owns the "show more" state so it survives body toggles. */
  full?: boolean
  onFullChange?: (full: boolean) => void
  /** Precomputed diff blocks, so the card and the panel do not diff twice. */
  diffs?: DiffBlock[]
  /** Precomputed written content, same reason. */
  content?: string
  /** Opens one line of an edit diff in the file inspector. */
  onOpenLine?: (line: number) => void
  /** The reply already quotes this image prompt; do not print it a second time. */
  hideImagePrompt?: boolean
}

/**
 * Everything a tool call keeps behind its caret: the diff of an edit, the
 * content of a write, the result of a read or command, and the JSON arguments
 * of a call that produced none of those.
 *
 * The panel is presentation only. The card decides whether it is open and
 * whether the long result has been expanded, so those states do not reset
 * when the body unmounts.
 */
export const ToolResultPanel = memo(function ToolResultPanel({
  item,
  open,
  exiting = false,
  full = false,
  onFullChange,
  diffs: providedDiffs,
  content: providedContent,
  onOpenLine,
  hideImagePrompt = false
}: ToolResultPanelProps) {
  const { diffSplit, threadKey } = useThreadEnv()
  const loadToolOutput = useAppStore((state) => state.loadToolOutput)
  const t = useT()

  // The card keeps this panel mounted while it is folded (that is what preserves
  // the expansion state), and the item gets a new identity on every reducer
  // patch. Building the diff and the written content is the expensive part, so
  // a folded panel must not do it: `shown` is a dependency and the hidden
  // branch returns empty values. A panel on its exit beat is still shown.
  const shown = open || exiting
  const diffs = useMemo(
    () => (shown
      ? providedDiffs ?? diffableEdits(item).map((pair) => buildDiff(pair.oldText, pair.newText))
      : NO_DIFFS),
    [shown, item, providedDiffs]
  )
  const content = useMemo(
    () => (shown ? providedContent ?? writtenContent(item) : ''),
    [shown, item, providedContent]
  )

  const result = item.result ?? ''
  const resultLines = useMemo(
    () => (shown && result ? countLines(result) : 0),
    [shown, result]
  )
  // Swarm worker reports are Markdown prose like subagent answers, except
  // `swarm_status` with `diffOffset`, which returns a raw unified Git patch.
  const isSwarmMarkdownResult =
    item.toolName === 'swarm_task' ||
    item.toolName === 'swarm_message' ||
    item.toolName === 'swarm_collect' ||
    (item.toolName === 'swarm_status' && typeof item.args?.diffOffset !== 'number')
  // Multi-line command/error/large-read output is already line-paged by
  // LogOutput (200 lines per page + tail jump), so slicing by characters first
  // would double-truncate and hide the tail of long build logs. Keep character
  // truncation for single-line blobs, subagent/swarm markdown, and highlighted reads.
  const usesLogOutput =
    item.status === 'error' ||
    (item.toolName !== 'subagent' &&
      !isSwarmMarkdownResult &&
      (item.toolName !== 'read' || resultLines > LOG_PAGE_LINES))
  const bypassCharTruncate =
    usesLogOutput && resultLines > 1 && result.length <= resultLines * RESULT_PREVIEW
  const truncated = !bypassCharTruncate && result.length > RESULT_PREVIEW
  const visibleResult = truncated && !full ? result.slice(0, RESULT_PREVIEW) : result
  const visibleResultLines = useMemo(
    () => (shown && visibleResult ? (visibleResult === result ? resultLines : countLines(visibleResult)) : 0),
    [shown, visibleResult, result, resultLines]
  )
  const contentLines = useMemo(() => (shown ? countLines(content) : 0), [shown, content])
  const shellCommand =
    item.toolName === 'bash' || item.toolName === 'powershell' ? String(item.args?.command ?? '') : ''
  const shellCommandLines = useMemo(
    () => (shown && shellCommand ? countLines(shellCommand) : 0),
    [shown, shellCommand]
  )
  const fileName = basename(String(item.args?.path ?? ''))
  const language = languageOf(fileName)
  // A read that began mid-file keeps the file's own line numbers in the
  // snippet's gutter, so a line can be matched to the file without arithmetic.
  const readStartLine = item.toolName === 'read'
    ? readLineRangeOf(item.args ?? {}, result, {
        error: item.status === 'error',
        preview: item.resultTruncated === true,
        details: item.details
      })?.start ?? 1
    : 1
  // A submitted plan is prose, not a JSON argument. Render the document the
  // agent wrote; the approval result still appears below it as ordinary text.
  const plan = item.toolName === 'exit_plan_mode' && typeof item.args?.plan === 'string'
    ? item.args.plan
    : ''
  const shot = computerShot(item.details)
  // A question tool call is a choice the reader made — or dismissed. The
  // options are part of the record: after a replay the answer alone does not
  // say what the alternatives were.
  const question = askQuestionDetail(item)
  // The prompt belongs to the picture's fold: the card keeps its one-line
  // header for the verb, and this is where the reader finds the words again.
  const imagePrompt =
    item.toolName === 'generate_image' && typeof item.args?.prompt === 'string'
      ? item.args.prompt.trim()
      : ''
  // A successful image call already renders its pictures in the card strip and
  // its prompt above; the tool's text summary of saved paths is for the model.
  // A question's result is addressed to the model ("The user selected: …") and
  // would only repeat the marked option below it.
  const suppressResult =
    (item.toolName === 'generate_image' && item.status !== 'error') || question !== null
  // A reopened conversation carries a preview of a long tool output. The card
  // asks for the rest when the reader expands it; the same node is patched when
  // the text arrives, so the row fills in where it stands.
  const resultTruncated = item.resultTruncated === true
  const fetchTruncatedResult = useCallback(() => {
    if (!item.toolCallId) return
    void loadToolOutput(threadKey, item.toolCallId)
  }, [item.toolCallId, loadToolOutput, threadKey])
  useEffect(() => {
    // Opening the row is the reader asking to see the result: the rest of a
    // previewed output (or a left-out screenshot) is fetched then. A failure
    // stops the retry until the row offers its own Try again.
    if (!open || !resultTruncated) return
    if (item.resultLoading || item.resultLoadFailed) return
    fetchTruncatedResult()
  }, [open, resultTruncated, item.resultLoading, item.resultLoadFailed, fetchTruncatedResult])

  // Tools with a dedicated block for their input (shell command, file write,
  // edit diff, read content, subagent brief, plan, prompt or question) already
  // show it below. Every other structured call still shows its arguments on a
  // highlighted sheet above the result rather than hiding them once output
  // arrives.
  const hasDedicatedArgs =
    Boolean(shellCommand) ||
    diffs.length > 0 ||
    item.toolName === 'read' ||
    item.toolName === 'write' ||
    item.toolName === 'edit' ||
    item.toolName === 'subagent' ||
    (isSwarmMarkdownResult && Boolean(visibleResult) && item.args?.wait !== false) ||
    Boolean(plan) ||
    Boolean(shot) ||
    Boolean(question) ||
    Boolean(imagePrompt)
  const showArgsBlock =
    Object.keys(item.args ?? {}).length > 0 && !hasDedicatedArgs && !imagePrompt && !question

  if (!shown) return null

  return (
    <div className="tool__body" data-closing={exiting || undefined}>
      {item.status === 'error' && visibleResult ? (
        <LogOutput text={localizeToolError(visibleResult, t)} className="tool__error" />
      ) : null}

      {imagePrompt && !hideImagePrompt ? (
        <div className="tool__image-prompt">
          <span className="tool__image-prompt-label">{t('Prompt')}</span>
          <p>{imagePrompt}</p>
        </div>
      ) : null}

      {plan ? (
        <div className="tool__plan">
          <Markdown>{plan}</Markdown>
        </div>
      ) : null}

      {question ? (
        <div className="tool__question">
          {question.question ? <p className="tool__question-text">{question.question}</p> : null}
          {question.options.length ? (
            <ul className="tool__question-options">
              {question.options.map((option) => (
                <li
                  key={option.value}
                  className="tool__question-option"
                  data-answer={option.chosen || undefined}
                >
                  <span className="tool__question-mark" aria-hidden="true">
                    {option.chosen ? <Check size={11} /> : null}
                  </span>
                  <span className="tool__question-label">{option.label}</span>
                  {/* The recommendation the model wrote is part of the record:
                      after the answer it is what says the reader took the
                      advised path — or did not. */}
                  {option.recommended ? (
                    <span className="tool__question-rec">{t('Recommended choice')}</span>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
          {question.answered && !question.answer ? (
            <p className="tool__question-none">{t('No option was selected')}</p>
          ) : null}
          {/* An answer typed in the reader's own words is not one of the rows
              above, so the record has to print it. */}
          {question.custom && question.answer ? (
            <p className="tool__question-custom">
              <span className="tool__question-custom-label">{t('Custom answer')}</span>
              {question.answer}
            </p>
          ) : null}
        </div>
      ) : null}

      {shot ? (
        <ImageButton
          src={`data:${shot.mimeType};base64,${shot.data}`}
          alt={t('Desktop screenshot')}
          inline={shot}
        />
      ) : null}

      {diffs.length > 0 ? (
        <Suspense fallback={null}>
          <DiffView
            diffs={diffs}
            mode={diffSplit ? 'split' : 'unified'}
            onOpenLine={onOpenLine}
          />
        </Suspense>
      ) : null}

      {content ? (
        contentLines > LOG_PAGE_LINES ? (
          <LogOutput text={content} lineCount={contentLines} />
        ) : (
          <CodeSnippet code={content} language={language} wrap />
        )
      ) : null}

      {shellCommand ? (
        shellCommandLines > LOG_PAGE_LINES ? (
          <LogOutput text={shellCommand} lineCount={shellCommandLines} />
        ) : (
          <CodeSnippet
            code={shellCommand}
            language={item.toolName === 'powershell' ? 'powershell' : 'bash'}
            wrap
          />
        )
      ) : null}

      {visibleResult && item.status !== 'error' && !suppressResult ? (
        item.toolName === 'read' && visibleResultLines <= LOG_PAGE_LINES ? (
          <CodeSnippet code={visibleResult} language={language} wrap startLine={readStartLine} />
        ) : item.toolName === 'subagent' || isSwarmMarkdownResult ? (
          <div className="tool__plan">
            <Markdown>{visibleResult}</Markdown>
          </div>
        ) : (
          <LogOutput text={visibleResult} lineCount={visibleResultLines} />
        )
      ) : null}

      {resultTruncated ? (
        <div className="tool__output-note" role="status">
          {item.resultLoading ? (
            t('Loading the full output…')
          ) : item.resultLoadFailed ? (
            <>
              {t('The full output could not be loaded.')}{' '}
              <button
                type="button"
                className="tool__more"
                onClick={() => {
                  if (!item.toolCallId) return
                  void loadToolOutput(threadKey, item.toolCallId, { retry: true })
                }}
              >
                {t('Try again')}
              </button>
            </>
          ) : full ? (
            t('Showing the first part of the output.')
          ) : null}
        </div>
      ) : null}

      {truncated && !suppressResult ? (
        <button type="button" className="tool__more" onClick={() => onFullChange?.(!full)}>
          {full
            ? t('Show less')
            : `${t('Show')} ${formatNumber(result.length - RESULT_PREVIEW)} ${t('more characters')}`}
        </button>
      ) : null}

      {showArgsBlock ? <ToolArgumentsBlock args={item.args} /> : null}
      {!diffs.length && !visibleResult && !content && !plan && !shot && !shellCommand && !imagePrompt && !question && !showArgsBlock ? (
        <pre className="tool__pre">{JSON.stringify(item.args ?? {}, null, 2)}</pre>
      ) : null}
    </div>
  )
})

/** The screenshot a computer action attached for the reader, not the model. */
function computerShot(details: unknown): { data: string; mimeType: string } | null {
  if (!details || typeof details !== 'object') return null
  const image = (details as { image?: { data?: unknown; mimeType?: unknown } }).image
  if (!image || typeof image.data !== 'string' || !image.data) return null
  const mimeType = typeof image.mimeType === 'string' && image.mimeType.startsWith('image/')
    ? image.mimeType
    : 'image/png'
  return { data: image.data, mimeType }
}
