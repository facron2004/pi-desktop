import { useEffect, useRef } from 'react'
import { ArrowUp } from 'lucide-react'

const MAX_HEIGHT_PX = 150

interface ComposerProps {
  value: string
  onChange: (value: string) => void
  onSend: () => void
  busy?: boolean
  disabled?: boolean
  placeholder?: string
  autoFocus?: boolean
}

/**
 * The box the reader types in.
 *
 * Three phone-specific rules live here: the font is 16px because iOS zooms the
 * whole page on a smaller one, the box grows only to a third of the screen so
 * the transcript stays visible, and Enter sends only when the IME is not
 * composing (a Chinese keyboard's Enter picks a candidate, not a message).
 */
export function Composer({ value, onChange, onSend, busy, disabled, placeholder, autoFocus }: ComposerProps) {
  const ref = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    const element = ref.current
    if (!element) return
    element.style.height = 'auto'
    element.style.height = `${Math.min(element.scrollHeight, MAX_HEIGHT_PX)}px`
  }, [value])

  useEffect(() => {
    if (autoFocus) ref.current?.focus()
  }, [autoFocus])

  const canSend = value.trim().length > 0 && !busy && !disabled

  return (
    <form
      className="m-composer"
      onSubmit={(event) => {
        event.preventDefault()
        if (canSend) onSend()
      }}
    >
      <textarea
        ref={ref}
        id="remote-composer"
        name="message"
        data-composer
        aria-label="输入消息"
        rows={1}
        value={value}
        placeholder={placeholder ?? '继续这个对话…'}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault()
            if (canSend) onSend()
          }
        }}
      />
      <button
        type="submit"
        className="m-composer__send"
        data-send
        disabled={!canSend}
        aria-busy={busy || undefined}
        aria-label={busy ? '发送中…' : '发送'}
      >
        {busy ? <span className="m-spinner m-spinner--light" /> : <ArrowUp size={19} />}
      </button>
    </form>
  )
}
