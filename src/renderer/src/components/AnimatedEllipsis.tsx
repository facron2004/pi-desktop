/** A live label's ellipsis stays the three dots; the setting owns sidebar work marks. */
export function AnimatedEllipsis() {
  return (
    <span className="ellipsis-anim ellipsis-anim--dots">
      <span className="ellipsis-anim__text">…</span>
      <span className="ellipsis-anim__dots" aria-hidden="true">
        <span>.</span>
        <span>.</span>
        <span>.</span>
      </span>
    </span>
  )
}

/** Split a translated live label at its trailing ellipsis and animate it. */
export function LabelWithEllipsis({ text }: { text: string }) {
  if (!text.endsWith('…')) return <>{text}</>
  return (
    <>
      {text.slice(0, -1)}
      <AnimatedEllipsis />
    </>
  )
}
