/**
 * The bytes of a picture the app already holds as a data URL.
 *
 * `fs:saveImage` takes base64 and a media type, not the `data:` wrapper the
 * `<img>` needs, so the two shapes are converted in one place instead of every
 * caller cutting the string itself.
 */
export interface ImagePayload {
  /** Base64 bytes, without the `data:…;base64,` prefix. */
  data: string
  /** The media type the wrapper declared (`image/png`). */
  mimeType: string
}

export function imagePayloadOf(dataUrl: string): ImagePayload | null {
  const match = /^data:([^;,]+);base64,([\s\S]*)$/.exec(dataUrl)
  if (!match) return null
  const mimeType = match[1].trim()
  const data = match[2]
  if (!mimeType || !data) return null
  return { data, mimeType }
}

// Only a short, temporary identifier leaves the renderer for an inline
// picture. A project picture takes the same path as a drag from Files.
let inlineDrag: { id: string; src: string } | undefined

export function startPictureDrag(data: DataTransfer, path?: string, src?: string): void {
  data.effectAllowed = 'copy'
  if (path) data.setData('application/x-pi-file', path)
  else if (src?.startsWith('data:image/')) {
    inlineDrag = { id: crypto.randomUUID(), src }
    data.setData('application/x-pi-inline-image', inlineDrag.id)
  }
}

export function draggedPicture(data: DataTransfer): string | undefined {
  if (inlineDrag && data.getData('application/x-pi-inline-image') === inlineDrag.id) return inlineDrag.src
  return data.getData('application/x-pi-file') || undefined
}

export function endPictureDrag(): void {
  inlineDrag = undefined
}
