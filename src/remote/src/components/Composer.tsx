import type { ReactNode } from 'react'
import { useLayoutEffect, useRef } from 'react'
import { ArrowUp, Plus, Square, X } from 'lucide-react'
import { countComposerBreaks } from '@renderer/lib/composer-input'
import type { DraftImage } from '../lib/attachments'

const MAX_HEIGHT_PX = 150
/** At 16px iOS font size, 8+ hard line breaks always reach the 150px height cap. */
const CAPPED_BREAKS = 8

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
  /** Pictures waiting to go with the next prompt. */
  images?: DraftImage[]
  onAddImages?: (files: File[]) => void
  onRemoveImage?: (id: string) => void
  /** A pick is being decoded; the picture button says so and takes no second press. */
  picking?: boolean
  /** Why the last pick could not take every picture, shown over the box. */
  attachError?: string
  /** Floating pill strip rendered directly above the composer card. */
  aboveDock?: ReactNode
  /** Compact model selector label rendered inside the composer toolbar. */
  modelLabel?: string
  /** Compact thinking intensity label rendered next to the model selector. */
  thinkingLabel?: string
  /** True when the active model does not support reasoning intensity. */
  thinkingDisabled?: boolean
  onPickModel?: () => void
  onPickThinking?: () => void
  /** The textarea's id; the project page keeps its own name for the audit. */
  inputId?: string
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
 *
 * The picture button is the camera-roll door. It opens the platform picker
 * (`accept="image/*"`), which on a phone is the sheet that offers the library
 * and the camera; the chosen files are downscaled before they reach the draft,
 * and the strip above the field is what the reader checks before sending.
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
  autoFocus,
  images,
  onAddImages,
  onRemoveImage,
  picking,
  attachError,
  aboveDock,
  modelLabel,
  thinkingLabel,
  thinkingDisabled,
  onPickModel,
  onPickThinking,
  inputId = 'remote-composer'
}: ComposerProps) {
  const ref = useRef<HTMLTextAreaElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const resizeStateRef = useRef<{ capped: boolean; height: number }>({ capped: false, height: 0 })
  const attached = images ?? []
  const stopMode = running === true && value.trim().length === 0
  const canSend = value.trim().length > 0 && !busy && !disabled
  const pressed = stopMode ? stopping === true : busy === true

  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const breaks = countComposerBreaks(value, CAPPED_BREAKS)
    if (breaks >= CAPPED_BREAKS) {
      if (!resizeStateRef.current.capped || resizeStateRef.current.height !== MAX_HEIGHT_PX) {
        element.style.height = `${MAX_HEIGHT_PX}px`
        element.style.overflowY = 'auto'
        resizeStateRef.current = { capped: true, height: MAX_HEIGHT_PX }
      }
      return
    }
    // Shrink first, so deleting a line gives the height back. `scrollHeight`
    // includes the padding, and the field is borderless, so it is the height.
    element.style.height = 'auto'
    const next = Math.min(element.scrollHeight, MAX_HEIGHT_PX)
    const capped = element.scrollHeight > MAX_HEIGHT_PX
    element.style.height = `${next}px`
    element.style.overflowY = capped ? 'auto' : 'hidden'
    resizeStateRef.current = { capped, height: next }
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

  const hasModel = Boolean(modelLabel && onPickModel)
  const hasThinking = Boolean(thinkingLabel && onPickThinking)
  const thinkingActive =
    !thinkingDisabled &&
    Boolean(thinkingLabel) &&
    thinkingLabel !== '默认' &&
    thinkingLabel !== 'default'

  return (
    <form
      className="m-composer"
      data-composer-form
      onSubmit={(event) => {
        event.preventDefault()
        if (!stopMode) press()
      }}
    >
      {aboveDock ? <div className="m-composer__above">{aboveDock}</div> : null}
      {attachError ? (
        <p className="m-composer__attach-error" role="alert">
          {attachError}
        </p>
      ) : null}
      <div className="m-composer__field">
        {attached.length > 0 ? (
          <div className="m-composer__attachments" aria-label="已附加的图片">
            {attached.map((image) => (
              <span className="m-composer__attachment" key={image.id}>
                <img
                  src={`data:${image.mimeType};base64,${image.data}`}
                  alt="附加的图片"
                  width={48}
                  height={48}
                />
                <button
                  type="button"
                  className="m-composer__attachment-remove"
                  aria-label="移除这张图片"
                  onClick={() => onRemoveImage?.(image.id)}
                >
                  <X size={11} aria-hidden="true" />
                </button>
              </span>
            ))}
          </div>
        ) : null}
        <textarea
          ref={ref}
          id={inputId}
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
        <div className="m-composer__toolbar">
          <div className="m-composer__toolbar-left">
            {onAddImages ? (
              <>
                <button
                  type="button"
                  className="m-composer__attach"
                  aria-label={picking ? '正在处理图片…' : '添加图片'}
                  aria-busy={picking || undefined}
                  disabled={picking || disabled || attached.length >= 3}
                  onClick={() => fileRef.current?.click()}
                >
                  {picking ? (
                    <span className="m-spinner" />
                  ) : (
                    <Plus size={22} strokeWidth={1.85} aria-hidden="true" />
                  )}
                </button>
                <input
                  ref={fileRef}
                  className="m-composer__file"
                  type="file"
                  accept="image/*"
                  multiple
                  tabIndex={-1}
                  aria-hidden="true"
                  onChange={(event) => {
                    const files = Array.from(event.currentTarget.files ?? [])
                    event.currentTarget.value = ''
                    if (files.length > 0) onAddImages(files)
                  }}
                />
              </>
            ) : null}
          </div>
          <div className="m-composer__toolbar-right">
            {hasModel ? (
              <button
                type="button"
                className="m-composer__picker m-composer__picker--model"
                data-composer-model
                disabled={disabled}
                aria-label={`选择模型：${modelLabel}`}
                title={modelLabel}
                onClick={onPickModel}
              >
                <span className="m-composer__picker-label">{modelLabel}</span>
              </button>
            ) : null}
            {hasThinking ? (
              <button
                type="button"
                className="m-composer__picker m-composer__picker--thinking"
                data-composer-thinking
                data-active={thinkingActive ? 'true' : undefined}
                data-muted={thinkingDisabled ? 'true' : undefined}
                disabled={disabled || thinkingDisabled}
                aria-label={
                  thinkingDisabled
                    ? '当前模型不支持思考强度调节'
                    : `选择思考强度：${thinkingLabel}`
                }
                title={thinkingDisabled ? '当前模型不支持思考强度调节' : thinkingLabel}
                onClick={onPickThinking}
              >
                <span className="m-composer__picker-label">{thinkingLabel}</span>
              </button>
            ) : null}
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
        </div>
      </div>
    </form>
  )
}
