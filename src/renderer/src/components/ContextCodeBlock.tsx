import { memo, useMemo, useState } from 'react'
import { WrapText } from 'lucide-react'
import { codeBlockLineCount } from '../lib/code-block-fold'
import { prepareContextCode } from '../lib/code-format'
import { useT } from '../lib/i18n'
import { CodeSnippet } from './CodeSnippet'
import { CopyButton } from './conversation/CopyButton'

/**
 * One expanded context entry's payload (system prompt, message text, tool
 * schema or call arguments) on a single code sheet.
 *
 * Context rows used to print their text into a bare `<pre>` inside a tinted
 * box: no copy button, no way to see long lines without wrapping, and a
 * minified JSON tool call sat as one unreadable line. A payload that parses as
 * JSON is pretty-printed and highlighted; anything else stays verbatim text
 * with line numbers, a wrap toggle and a fold past `CONTEXT_CODE_FOLD_LINES`.
 */

export const CONTEXT_CODE_FOLD_LINES = 24

export const ContextCodeBlock = memo(function ContextCodeBlock({
  text,
  defaultWrap = true
}: {
  text: string
  defaultWrap?: boolean
}) {
  const t = useT()
  const [wrap, setWrap] = useState(defaultWrap)
  const [expanded, setExpanded] = useState(false)
  const prepared = useMemo(() => prepareContextCode(text), [text])
  const totalLines = useMemo(() => codeBlockLineCount(prepared.code), [prepared.code])
  const foldable = totalLines > CONTEXT_CODE_FOLD_LINES
  const folded = foldable && !expanded
  const shownCode = useMemo(
    () => (folded ? prepared.code.split('\n').slice(0, CONTEXT_CODE_FOLD_LINES).join('\n') : prepared.code),
    [prepared.code, folded]
  )

  if (!text) return null

  const wrapTitle = wrap ? t('Scroll long lines horizontally') : t('Wrap long lines')

  return (
    <div className="context-code" data-folded={folded ? 'true' : undefined} data-wrap={wrap ? 'true' : 'false'}>
      <div className="context-code__bar">
        <span className="context-code__lang">{prepared.language === 'json' ? 'JSON' : t('Text')}</span>
        <span className="context-code__spacer" />
        <button
          type="button"
          className="context-code__action"
          data-active={wrap ? 'true' : undefined}
          aria-pressed={wrap}
          title={wrapTitle}
          aria-label={wrapTitle}
          onClick={() => setWrap((value) => !value)}
        >
          <WrapText size={13} />
        </button>
        <CopyButton text={prepared.code} label="Copy" className="context-code__action context-code__copy" />
      </div>
      <div className="context-code__body">
        <CodeSnippet code={shownCode} language={prepared.language} wrap={wrap} />
      </div>
      {foldable ? (
        <button
          type="button"
          className="context-code__more"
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
