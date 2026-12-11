/** A small on/off switch used for boolean settings. */
export function Switch({
  checked,
  onChange,
  label,
  disabled = false,
  busy = false
}: {
  checked: boolean
  onChange: (value: boolean) => void
  label: string
  disabled?: boolean
  /** The switch is applying a change, not merely unavailable. */
  busy?: boolean
}) {
  return (
    <button
      type="button"
      className="switch"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      title={label}
      aria-busy={busy || undefined}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <span className="switch__thumb" aria-hidden="true" />
    </button>
  )
}
