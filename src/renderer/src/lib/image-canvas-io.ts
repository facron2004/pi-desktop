import { MAX_IMAGE_DATA_BYTES } from '@shared/types'
import { basename } from './path'
import { isImageName } from './files'
import { formatBytes } from './format'
import { imagePayloadOf } from './image-data'
import {
  bounds, isPicture, markPath, PICTURE_WIDTH,
  type CanvasItem, type CanvasText, type CanvasFile, type Picture, type Point
} from './image-canvas'

// Keep snapshots in the renderer profile, never in a user's project tree.
// Blob references survive structured cloning without repeated base64 copies.
let database: Promise<IDBDatabase> | undefined
function openBoards(): Promise<IDBDatabase> {
  return database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('pi-image-boards', 1)
    request.onupgradeneeded = () => request.result.createObjectStore('boards')
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => {
      database = undefined
      reject(request.error)
    }
  })
}

export async function readBoard(key: string): Promise<CanvasItem[]> {
  const db = await openBoards()
  return new Promise((resolve, reject) => {
    const request = db.transaction('boards').objectStore('boards').get(key)
    request.onsuccess = () => resolve(request.result ?? [])
    request.onerror = () => reject(request.error)
  })
}

export async function saveBoard(key: string, pictures: CanvasItem[]): Promise<void> {
  const db = await openBoards()
  return new Promise((resolve, reject) => {
    const transaction = db.transaction('boards', 'readwrite')
    transaction.oncomplete = () => resolve()
    transaction.onabort = () => reject(transaction.error)
    const store = transaction.objectStore('boards')
    if (pictures.length) store.put(pictures, key)
    else store.delete(key)
  })
}

async function pictureBlob(path: string): Promise<Blob> {
  const data = path.startsWith('data:image/') ? path : await window.pi.fs.readImageDataUrl(path)
  if (data && data.length > Math.ceil(MAX_IMAGE_DATA_BYTES / 3) * 4 + 256) throw new Error('Image too large')
  const payload = data && imagePayloadOf(data)
  if (!payload) throw new Error('Image unavailable')
  const raw = atob(payload.data)
  const bytes = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i)
  return new Blob([bytes], { type: payload.mimeType })
}

async function withImage<T>(blob: Blob, consume: (image: HTMLImageElement) => T): Promise<T> {
  const url = URL.createObjectURL(blob)
  try {
    const image = new Image()
    image.src = url
    await image.decode()
    if (!image.naturalWidth || !image.naturalHeight) throw new Error('Empty image')
    return consume(image)
  } finally {
    URL.revokeObjectURL(url)
  }
}

export async function importPicture(source: string | File): Promise<Picture> {
  const file = typeof source === 'string' ? await pictureBlob(source) : source
  if (!file.type.startsWith('image/') || file.size > MAX_IMAGE_DATA_BYTES) {
    throw new Error('Unsupported image')
  }
  // Snapshot an OS file instead of keeping a handle to a mutable original.
  const blob = file instanceof File ? new Blob([await file.arrayBuffer()], { type: file.type }) : file
  return withImage(blob, ({ naturalWidth, naturalHeight }) => ({
    id: crypto.randomUUID(),
    name: typeof source === 'string'
      ? source.startsWith('data:image/') ? 'image.' + blob.type.split('/')[1] : basename(source)
      : source.name,
    blob, naturalWidth, x: 0, y: 0,
    width: PICTURE_WIDTH, height: PICTURE_WIDTH * naturalHeight / naturalWidth,
    marks: []
  }))
}

export async function importItem(source: string | File): Promise<Picture | CanvasFile> {
  const name = typeof source === 'string' ? basename(source) : source.name
  if (isImageName(name) || (typeof source === 'string'
    ? source.startsWith('data:image/') : source.type.startsWith('image/'))) {
    return importPicture(source)
  }
  const path = typeof source === 'string' ? source : window.pi.fs.pathForFile(source)
  const item: CanvasFile = {
    kind: 'file', id: crypto.randomUUID(), name, path, x: 0, y: 0, width: 256, height: 64
  }
  if (typeof source !== 'string') {
    item.size = source.size
    // Pasted files sometimes have no native path. Only those need a copy.
    if (!path) {
      if (source.size > MAX_IMAGE_DATA_BYTES) throw new Error('Attachment too large')
      item.blob = new Blob([await source.arrayBuffer()], { type: source.type })
    }
  }
  return item
}

export function fileCaption(item: CanvasFile): string {
  const extension = item.name.includes('.') ? item.name.split('.').pop()?.toUpperCase() : ''
  return [extension, item.size != null ? formatBytes(item.size) : ''].filter(Boolean).join(' · ')
}

export function makeText(at: Point, text: string, fontSize: number, color: string): CanvasText {
  const ctx = document.createElement('canvas').getContext('2d')
  if (!ctx) throw new Error('Canvas unavailable')
  ctx.font = `600 ${fontSize}px sans-serif`
  const lines: string[] = []
  for (const paragraph of text.split('\n')) {
    let line = ''
    for (const character of paragraph) {
      if (line && ctx.measureText(line + character).width > PICTURE_WIDTH - 12) {
        lines.push(line)
        line = ''
      }
      line += character
    }
    lines.push(line)
  }
  return {
    kind: 'text', id: crypto.randomUUID(), name: lines[0], text, lines, color, fontSize,
    x: at.x, y: at.y,
    width: Math.ceil(Math.max(...lines.map((line) => ctx.measureText(line).width))) + 12,
    height: Math.ceil(lines.length * fontSize * 1.35) + 8
  }
}

function drawLabel(ctx: CanvasRenderingContext2D, item: CanvasText | CanvasFile) {
  ctx.textBaseline = 'middle'
  if (item.kind === 'text') {
    ctx.font = `600 ${item.fontSize}px sans-serif`
    ctx.fillStyle = item.color
    ctx.strokeStyle = 'white'
    ctx.lineWidth = 3
    ctx.lineJoin = 'round'
    item.lines.forEach((line, index) => {
      const y = 4 + (index + 0.5) * item.fontSize * 1.35
      ctx.strokeText(line, 6, y)
      ctx.fillText(line, 6, y)
    })
  } else {
    ctx.fillStyle = '#f3f5f9'
    ctx.fillRect(0, 0, item.width, item.height)
    ctx.fillStyle = '#202530'
    ctx.font = '600 15px sans-serif'
    ctx.fillText(item.name, 14, 22, item.width - 28)
    ctx.fillStyle = '#53637a'
    ctx.font = '13px sans-serif'
    ctx.fillText(fileCaption(item), 14, 43, item.width - 28)
  }
}

export async function renderBoardPng(items: CanvasItem[]) {
  const pictures = items.filter((item) => item.kind !== 'comment')
  if (!pictures.length) return null
  const area = bounds(pictures)
  // Limit the surface before allocating it. Leave space for PNG overhead
  // under the same byte limit as the main process's save dialog.
  const scale = Math.min(
    Math.max(1, ...pictures.map((p) => isPicture(p) ? p.naturalWidth / p.width : 2)),
    8192 / Math.max(area.width, area.height),
    Math.sqrt((MAX_IMAGE_DATA_BYTES / 5) / (area.width * area.height))
  )
  const canvas = document.createElement('canvas')
  canvas.width = Math.ceil(area.width * scale)
  canvas.height = Math.ceil(area.height * scale)
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('Canvas unavailable')
  ctx.scale(scale, scale)
  for (const p of pictures) {
    ctx.save()
    ctx.translate(p.x - area.x, p.y - area.y)
    ctx.beginPath()
    ctx.rect(0, 0, p.width, p.height)
    ctx.clip()
    if (isPicture(p)) await withImage(p.blob, (image) => {
      ctx.drawImage(image, 0, 0, p.width, p.height)
      ctx.scale(p.width / PICTURE_WIDTH, p.width / PICTURE_WIDTH)
      ctx.lineWidth = 3
      ctx.lineJoin = ctx.lineCap = 'round'
      for (const mark of p.marks) {
        ctx.strokeStyle = mark.color
        ctx.stroke(new Path2D(markPath(mark)))
      }
    })
    else drawLabel(ctx, p)
    ctx.restore()
  }
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob)
      else reject(new Error('PNG encoding failed'))
    }, 'image/png')
  })
}

export function readImagePayload(blob: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const payload = imagePayloadOf(String(reader.result))
      if (payload) resolve(payload.data)
      else reject(new Error('Image encoding failed'))
    }
    reader.onerror = reader.onabort = () => reject(new Error('Image unavailable'))
    reader.readAsDataURL(blob)
  })
}

export async function exportBoard(items: CanvasItem[]): Promise<string | null> {
  const png = await renderBoardPng(items)
  return png && window.pi.fs.saveImage(await readImagePayload(png), png.type)
}
