import type { InspectorRequest } from '@shared/types'
import { isImageName } from './files'

/**
 * Open a file a run produced where the reader can read it.
 *
 * A picture is not worth reading as text, so it goes to the Images page with
 * its own path so the stage selects that picture; everything else opens in the
 * Files viewer, which renders Markdown and HTML instead of their source. The
 * rail's deliverables and the turn's artifacts card are two doors to the same
 * file, so they share this one opener.
 */
export function openProducedFile(name: string, target: string): void {
  const detail: InspectorRequest = isImageName(name)
    ? { tab: 'images', image: target }
    : { tab: 'files', file: target }
  window.dispatchEvent(new CustomEvent<InspectorRequest>('pi:open-inspector', { detail }))
}
