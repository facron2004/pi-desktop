/**
 * A live label's ellipsis, drawn as three dots that wave in sequence.
 *
 * The ellipsis character stays in the DOM, clipped, so the transcript's text
 * still reads "Working…" to tests and screen readers; the visible dots are
 * decorative and the only thing that moves.
 */
export function AnimatedEllipsis() {
  return (
    <span className="ellipsis-anim">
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
