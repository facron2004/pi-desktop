import { useLayoutEffect, useRef } from 'react'
import { ArrowUp, Square } from 'lucide-react'

const MAX_HEIGHT_PX = 150

interface ComposerProps {
  value: string
  onChange: (value: string) => void
  onSend: () => void
  /** The same round button stops the run while the box is empty. */
  onStop?: () => void
  running?: boolean
  stopping?: boolean
  busy?: boolean
  disabled?: boolean
  placeholder?: string
  autoFocus?: boolean
}

/**
 * The box the reader types in.
 *
 * A phone composer is one rounded field with its send control inside it, so the
 * thumb that types is already over the button that sends. While a run is live
 * and the box is empty the same button is Stop: one control, one place, and no
 * second floating stop button hovering over the transcript.
 *
 * Three phone-specific rules live here: the font is 16px because iOS zooms the
 * whole page on a smaller one, the box grows only to a third of the screen so
 * the transcript stays visible, and Enter sends only when the IME is not
 * composing (a Chinese keyboard's Enter picks a candidate, not a message).
 */
export function Composer({
  value,
  onChange,
  onSend,
  onStop,
  running,
  stopping,
  busy,
  disabled,
  placeholder,
  autoFocus
}: ComposerProps) {
  const ref = useRef<HTMLTextAreaElement>(null)
  const stopMode = running === true && value.trim().length === 0
  const canSend = value.trim().length > 0 && !busy && !disabled
  const pressed = stopMode ? stopping === true : busy === true

  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    // Shrink first, so deleting a line gives the height back. `scrollHeight`
    // includes the padding, and the field is borderless, so it is the height.
    element.style.height = 'auto'
    const next = Math.min(element.scrollHeight, MAX_HEIGHT_PX)
    element.style.height = `${next}px`
    element.style.overflowY = element.scrollHeight > MAX_HEIGHT_PX ? 'auto' : 'hidden'
  }, [value])

  useLayoutEffect(() => {
    if (autoFocus) ref.current?.focus()
  }, [autoFocus])

  const press = (): void => {
    if (stopMode) {
      if (!stopping && onStop) onStop()
      return
    }
    if (canSend) onSend()
  }

  const label = stopping
    ? '正在停止…'
    : stopMode
      ? '停止运行'
      : busy
        ? '发送中…'
        : '发送'

  return (
    <form
      className="m-composer"
      data-composer-form
      onSubmit={(event) => {
        event.preventDefault()
        if (!stopMode) press()
      }}
    >
      <div className="m-composer__field">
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
              if (!stopMode && canSend) onSend()
            }
          }}
        />
        <button
          type={stopMode ? 'button' : 'submit'}
          className="m-composer__send"
          data-send
          data-stop={stopMode ? 'true' : undefined}
          disabled={stopMode ? stopping || !onStop : !canSend}
          aria-busy={pressed || undefined}
          aria-label={label}
          title={label}
          onClick={stopMode ? press : undefined}
        >
          {pressed ? (
            <span className="m-spinner m-spinner--dark" />
          ) : stopMode ? (
            <Square size={12} fill="currentColor" strokeWidth={0} />
          ) : (
            <ArrowUp size={19} strokeWidth={2.4} />
          )}
        </button>
      </div>
    </form>
  )
}
