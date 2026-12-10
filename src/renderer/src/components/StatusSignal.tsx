import { memo } from 'react'
import '../styles/status-signal.css'

/**
 * The traffic-light status lamp.
 *
 * One lamp, one colour: amber while the work runs, green once it completed,
 * red when it failed, grey when it was stopped. It sits inside an element that
 * carries `data-status`, so the rail's row and the task page read the same
 * signal from the same stylesheet. The soft ring is the lens, not a pulse.
 */
export const StatusSignal = memo(function StatusSignal() {
  return <span className="status-signal" aria-hidden="true" />
})
