import { memo, useMemo, useState } from 'react'
import { codeBlockLineCount } from '../../lib/code-block-fold'
import { formatToolArguments } from '../../lib/code-format'
import { useT } from '../../lib/i18n'
import { CodeSnippet } from '../CodeSnippet'
import { CopyButton } from './CopyButton'

/**
 * A tool call's arguments on one readable code sheet.
 *
 * Commands, writes, edits and reads draw their own dedicated blocks; every other
 * call (MCP tools, extensions, background tasks) used to either drop its
 * arguments once a result arrived or print an unstyled grey `JSON.stringify`
 * pre. Here the input gets the same lifted surface, JSON highlighting, wrapping
 * and copy affordance as a fenced block, folded past a short preview.
 */

export const TOOL_ARGUMENT_FOLD_LINES = 16

export const ToolArgumentsBlock = memo(function ToolArgumentsBlock({
  args,
  label
}: {
  args: unknown
  /** Defaults to "Input"; pass null to draw the code sheet without a header. */
  label?: string | null
}) {
  const t = useT()
  const [expanded, setExpanded] = useState(false)
  const fullCode = useMemo(() => formatToolArguments(args), [args])
  const totalLines = useMemo(() => codeBlockLineCount(fullCode), [fullCode])
  const folded = totalLines > TOOL_ARGUMENT_FOLD_LINES && !expanded
  const shownCode = useMemo(
    () => (folded ? fullCode.split('\n').slice(0, TOOL_ARGUMENT_FOLD_LINES).join('\n') : fullCode),
    [fullCode, folded]
  )

  if (!fullCode || fullCode === '{}') return null

  const heading = label === undefined ? t('Input') : label

  return (
    <div className="tool-code-block" data-folded={folded ? 'true' : undefined}>
      {heading ? (
        <div className="tool-code-block__bar">
          <span className="tool-code-block__label">{heading}</span>
          <span className="tool-code-block__lang">JSON</span>
          <span className="tool-code-block__spacer" />
          <CopyButton text={fullCode} label="Copy the input" className="tool-code-block__copy" />
        </div>
      ) : null}
      <div className="tool-code-block__code">
        <CodeSnippet code={shownCode} language="json" wrap />
      </div>
      {totalLines > TOOL_ARGUMENT_FOLD_LINES ? (
        <button
          type="button"
          className="tool-code-block__more"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded
            ? t('Show less')
            : t('Show all {count} lines').replace('{count}', String(totalLines))}
        </button>
      ) : null}
    </div>
  )
})
