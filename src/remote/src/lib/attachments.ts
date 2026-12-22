/**
 * Pictures waiting to be sent, kept for the conversation they belong to.
 *
 * A phone's camera roll is full of screenshots — an error, a design, a receipt
 * — and a coding agent that cannot see one is half blind on the device the
 * reader actually carries. The desktop composer already sends images inline
 * with a prompt; this is the phone's half of that same door.
 *
 * Two rules keep it usable:
 *
 * - A picture is downscaled here, before it leaves the phone. A modern phone
 *   photo is 4–12 MB and a cellular upload of that is not an attachment, it is
 *   a wait. The longest edge is 1600px and the encoded result is kept under
 *   about 800 KB; the server refuses anything larger, and the reader is told.
 * - The pile lives in memory for the session, not in localStorage. It is not
 *   a draft's text — it can be several megabytes, and a reload that costs a
 *   quota failure is worse than a reload that forgets a picture the reader is
 *   about to send anyway.
 */
export interface DraftImage {
  id: string
  /** Base64 without the `data:` prefix, the shape Pi's prompt API takes. */
  data: string
  mimeType: string
  /** Decoded size, for the cap and for saying why a picture was refused. */
  bytes: number
}

const MAX_IMAGES_PER_MESSAGE = 3
/** Conversations whose pictures stay in memory; the rest can be re-picked. */
const MAX_CONVERSATION_KEYS = 8
/**
 * Base64 characters one picture may spend: about 225 KB decoded.
 *
 * The server's snapshot keeps at most 900 000 characters across three
 * pictures, so a picture larger than this would be uploaded and then missing
 * from the reopened transcript. The bound is shared on purpose.
 */
export const MAX_DRAFT_IMAGE_CHARS = 300_000
/** The largest edge the phone uploads. */
export const MAX_DRAFT_IMAGE_EDGE = 1600
const SCALES = [1600, 1200, 900]
const JPEG_QUALITY = 0.82

const store = new Map<string, DraftImage[]>()
let counter = 0

export function draftImageLimit(): number {
  return MAX_IMAGES_PER_MESSAGE
}

export function loadAttachments(key: string): DraftImage[] {
  return [...(store.get(key) ?? [])]
}

export function saveAttachments(key: string, images: DraftImage[]): void {
  if (images.length === 0) {
    store.delete(key)
    return
  }
  store.delete(key)
  store.set(key, images.slice(0, MAX_IMAGES_PER_MESSAGE))
  while (store.size > MAX_CONVERSATION_KEYS) {
    const oldest = store.keys().next().value
    if (oldest === undefined) break
    store.delete(oldest)
  }
}

export function clearAttachments(key: string): void {
  store.delete(key)
}

export function clearAllAttachments(): void {
  store.clear()
}

export interface PreparedAttachments {
  images: DraftImage[]
  /** Pictures the picker offered but the cap or the encoder refused. */
  rejected: number
}

function nextImageId(): string {
  const random = globalThis.crypto?.randomUUID?.()
  if (random) return random
  counter += 1
  return `image-${counter}`
}

/** The encoded length of a data URL's base64 half. */
export function base64LengthOf(dataUrl: string): number {
  const comma = dataUrl.indexOf(',')
  return comma >= 0 ? dataUrl.length - comma - 1 : dataUrl.length
}

export function mimeTypeOf(dataUrl: string): string {
  const match = /^data:([^;,]+)[;,]/.exec(dataUrl)
  return match?.[1]?.toLowerCase() || 'image/jpeg'
}

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '')
    reader.onerror = () => reject(new Error('That image could not be read.'))
    reader.readAsDataURL(file)
  })
}

async function loadImage(file: File): Promise<HTMLImageElement> {
  // A `blob:` URL is what a desktop would use, but the phone shell's CSP is
  // `img-src 'self' data:` — a blob is blocked before the first decode. The
  // file is read as a data URL, which the policy already admits.
  const url = await readAsDataUrl(file)
  if (!url) throw new Error('That image could not be read.')
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error('That image could not be read.'))
    image.src = url
  })
}

function render(image: HTMLImageElement, edge: number): string {
  const scale = Math.min(1, edge / Math.max(image.naturalWidth || image.width, image.naturalHeight || image.height))
  const width = Math.max(1, Math.round((image.naturalWidth || image.width) * scale))
  const height = Math.max(1, Math.round((image.naturalHeight || image.height) * scale))
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')
  if (!context) throw new Error('This browser cannot prepare an image.')
  // A white ground, because a transparent PNG encoded as JPEG would otherwise
  // turn its transparent pixels black.
  context.fillStyle = '#ffffff'
  context.fillRect(0, 0, width, height)
  context.drawImage(image, 0, 0, width, height)
  const webp = canvas.toDataURL('image/webp', JPEG_QUALITY)
  if (webp.startsWith('data:image/webp')) return webp
  return canvas.toDataURL('image/jpeg', JPEG_QUALITY)
}

async function prepareOne(file: File): Promise<DraftImage | null> {
  if (!file.type.startsWith('image/')) return null
  const image = await loadImage(file)
  let encoded = ''
  for (const edge of SCALES) {
    encoded = render(image, Math.min(edge, MAX_DRAFT_IMAGE_EDGE))
    if (base64LengthOf(encoded) <= MAX_DRAFT_IMAGE_CHARS) break
  }
  if (!encoded || base64LengthOf(encoded) > MAX_DRAFT_IMAGE_CHARS) return null
  const comma = encoded.indexOf(',')
  const data = comma >= 0 ? encoded.slice(comma + 1) : ''
  if (!data) return null
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0
  return {
    id: nextImageId(),
    data,
    mimeType: mimeTypeOf(encoded),
    bytes: Math.max(0, Math.floor(data.length * 3 / 4) - padding)
  }
}

/**
 * Turn picked files into prompt attachments.
 *
 * The caller passes what the picker returned, including HEIC photos iOS may
 * hand over: an unreadable or oversized picture is counted, never silently
 * dropped, so the composer can say how many it could not take.
 */
export async function prepareAttachments(
  files: readonly File[],
  room: number
): Promise<PreparedAttachments> {
  const images: DraftImage[] = []
  let rejected = 0
  for (const file of files) {
    if (images.length >= Math.max(0, room)) {
      rejected += 1
      continue
    }
    try {
      const prepared = await prepareOne(file)
      if (prepared) images.push(prepared)
      else rejected += 1
    } catch {
      rejected += 1
    }
  }
  return { images, rejected }
}
