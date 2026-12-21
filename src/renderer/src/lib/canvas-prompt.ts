import { MAX_COMPOSER_IMAGE_BYTES, MAX_IMAGE_DATA_BYTES } from '@shared/types'
import type { ComposerDraft, ComposerDraftImage } from './composer-drafts'
import { composerFileToken, makeComposerFile, mergeComposerFiles } from './composer-files'
import { bounds, isPicture, parentOf, type CanvasItem } from './image-canvas'
import { readImagePayload, renderBoardPng } from './image-canvas-io'

type Translate = (text: string) => string

// Number the actual outgoing objects, never the whole board. A note whose
// parent was excluded must not disclose that parent's name or file path.
export function describeSelection(items: CanvasItem[], t: Translate): string {
  const area = bounds(items)
  const parents = new Map(items.map((item, i) => [item.id, { item, number: i + 1 }]))
  let image = 0
  return items.map((item, i) => {
    const parent = parents.get(parentOf(item) ?? '')
    const location = parent
      ? `#${parent.number} (${Math.round(100 * (item.x - parent.item.x) / parent.item.width)}%, ${Math.round(100 * (item.y - parent.item.y) / parent.item.height)}%)`
      : `(${Math.round(item.x - area.x)}, ${Math.round(item.y - area.y)})`
    const prefix = `#${i + 1} · ${location} · `
    if (isPicture(item)) return prefix + t('Image') + ' ' + (++image) + ' · ' + item.name
    if (item.kind === 'file') return prefix + t('File') + ' · ' + item.name
    if (item.kind === 'text') return prefix + t('Text') + '\n' + item.text
    return prefix + t(item.resolved ? 'Resolved comment' : 'Comment') + '\n' +
      item.messages.map((line, j) => j ? `↳ ${t('Reply')} · ${line}` : line).join('\n')
  }).join('\n\n')
}

export async function canvasSubmission(items: CanvasItem[], instruction: string, t: Translate) {
  if (!items.length) throw new Error(t('Select items on the canvas first'))
  const images: ComposerDraftImage[] = []
  const references: ReturnType<typeof makeComposerFile>[] = []
  const inline: string[] = []
  let bytes = 0
  for (const item of items) {
    if (isPicture(item)) {
      // Preserve the original pixels when possible. Draw only this image's
      // own marks, so overlapping objects cannot leak into the attachment.
      const original = !item.marks.length && /^image\/(png|jpeg|webp|gif)$/.test(item.blob.type)
      const blob = original ? item.blob : await renderBoardPng([item])
      if (!blob) throw new Error(t('This picture could not be read'))
      bytes += blob.size
      if (blob.size > MAX_IMAGE_DATA_BYTES || bytes > MAX_COMPOSER_IMAGE_BYTES) {
        throw new Error(t('Images exceed the 30 MB message limit. Select fewer images.'))
      }
      images.push({
        id: item.id, name: item.name, bytes: blob.size, type: 'image',
        data: await readImagePayload(blob), mimeType: blob.type
      })
    } else if (item.kind === 'file') {
      if (item.path) {
        references.push(makeComposerFile(item.path))
      } else {
        // A clipboard copy may have no path for Pi to read. Include small
        // UTF-8 documents verbatim, and never send a placeholder for binary data.
        const problem = () => new Error(t('Add this file from disk before sending') + ' · ' + item.name)
        if (!item.blob || item.blob.size > 64 * 1024) throw problem()
        const body = await item.blob.text()
        if (body.includes('\u0000') || body.includes('\ufffd')) throw problem()
        inline.push(item.name + '\n' + body)
      }
    }
  }
  const files = mergeComposerFiles([], references)
  const text = [
    ...files.map(composerFileToken),
    ...(files.length ? [t('Read the attached files when processing this request.')] : []),
    t('Canvas request') + '\n' + (instruction.trim() || t('Review the selection and suggest next steps.')),
    t('Canvas selection · positions from the top left') + '\n' + describeSelection(items, t),
    ...inline
  ].join('\n\n')
  const draft: ComposerDraft = { text, images, files }
  // This draft belongs only to the canvas. The store clears the main
  // composer's draft on acceptance only if it is the same object.
  return { draft, text, kind: 'followUp' as const }
}
