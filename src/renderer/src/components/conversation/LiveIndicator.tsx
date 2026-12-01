/**
 * The breathing dot that says "this is happening right now".
 *
 * Every live surface of the conversation — the run summary, the run status
 * line, the thinking row, the tool row's halo — shares this one glyph and this
 * one rhythm, so a run in progress reads as the same state wherever it is
 * described. It is a dot, not a spinner: the stream's philosophy is that text
 * pulses and ink breathes; nothing spins a busy cursor beside a sentence.
 *
 * It is purely decorative — the words beside it already say what is going on —
 * so it is `aria-hidden` and carries no state of its own.
 */
export function LiveDot() {
  return <span className="live-dot" aria-hidden="true" />
}
