export interface Point { x: number; y: number }
export interface Size { width: number; height: number }
export type Frame = Point & Size
export type View = Point & { zoom: number }
export interface Mark {
  kind: 'pen' | 'box' | 'arrow'
  color: string
  points: Point[]
}

interface CanvasObject extends Frame {
  id: string
  name: string
}

export interface Picture extends CanvasObject {
  // Original boards stored pictures without a kind.
  kind?: 'picture'
  blob: Blob
  naturalWidth: number
  marks: Mark[]
}

export interface CanvasFile extends CanvasObject {
  kind: 'file'
  path: string
  size?: number
  blob?: Blob
}

export interface CanvasText extends CanvasObject {
  kind: 'text'
  parent?: string
  text: string
  lines: string[]
  color: string
  fontSize: number
}

export interface CanvasComment extends CanvasObject {
  kind: 'comment'
  parent?: string
  messages: string[]
  resolved: boolean
}

export type CanvasItem = Picture | CanvasFile | CanvasText | CanvasComment

export function selectionFrame(start: Point, end: Point): Frame {
  return {
    x: Math.min(start.x, end.x), y: Math.min(start.y, end.y),
    width: Math.abs(end.x - start.x), height: Math.abs(end.y - start.y)
  }
}

export function itemsInFrame(items: CanvasItem[], box: Frame, zoom: number): string[] {
  return items.filter((item) => {
    // Pins stay the same size on screen and point at their lower left corner.
    const pin = item.kind === 'comment'
    const width = pin ? item.width / zoom : item.width
    const height = pin ? item.height / zoom : item.height
    const x = pin ? item.x - width * 0.12 : item.x
    const y = pin ? item.y - height * 0.88 : item.y
    return x < box.x + box.width && x + width > box.x &&
      y < box.y + box.height && y + height > box.y
  }).map((item) => item.id)
}

export function isPicture(item: CanvasItem): item is Picture {
  return !item.kind || item.kind === 'picture'
}

export function parentOf(item: CanvasItem): string | undefined {
  return item.kind === 'text' || item.kind === 'comment' ? item.parent : undefined
}

// Keep annotations attached to the same point on their parent through a drag,
// resize or grid layout. A removed parent leaves the notes on the board.
function follow(item: CanvasItem, from: CanvasItem, to: CanvasItem): CanvasItem {
  if (parentOf(item) !== from.id) return item
  return {
    ...item,
    x: to.x + (item.x - from.x) * to.width / from.width,
    y: to.y + (item.y - from.y) * to.height / from.height
  }
}

export function updateItem(items: CanvasItem[], next: CanvasItem): CanvasItem[] {
  const previous = items.find((item) => item.id === next.id)
  if (!previous) return [...items, next]
  const rest = items.filter((item) => item !== previous)
  const children = rest.filter((item) => parentOf(item) === next.id)
  return [
    ...rest.filter((item) => parentOf(item) !== next.id), next,
    ...children.map((item) => follow(item, previous, next))
  ]
}

export function removeItem(items: CanvasItem[], id: string): CanvasItem[] {
  return items.filter((item) => item.id !== id)
    .map((item) => parentOf(item) === id ? { ...item, parent: undefined } : item)
}

export function parentAt(items: CanvasItem[], point: Point): string | undefined {
  return items.findLast((item) => (isPicture(item) || item.kind === 'file') &&
    point.x >= item.x && point.x <= item.x + item.width &&
    point.y >= item.y && point.y <= item.y + item.height)?.id
}

export const PICTURE_WIDTH = 320
const GAP = 24
export const HOME: View = { x: 0, y: 0, zoom: 1 }

// The view is a world point at the centre of the panel. Resizing the panel
// therefore keeps the same part of the board in the middle.
export function world(view: View, offset: Point): Point {
  return { x: view.x + offset.x / view.zoom, y: view.y + offset.y / view.zoom }
}

export function zoomAt(view: View, offset: Point, factor: number): View {
  const zoom = Math.max(0.02, Math.min(12, view.zoom * factor))
  const anchor = world(view, offset)
  return { zoom, x: anchor.x - offset.x / zoom, y: anchor.y - offset.y / zoom }
}

export function bounds(frames: Frame[]): Frame {
  const x = Math.min(...frames.map((p) => p.x))
  const y = Math.min(...frames.map((p) => p.y))
  return {
    x, y,
    width: Math.max(...frames.map((p) => p.x + p.width)) - x,
    height: Math.max(...frames.map((p) => p.y + p.height)) - y
  }
}

export function fit(frames: Frame[], size: Size): View {
  if (!frames.length) return HOME
  const { x, y, width, height } = bounds(frames)
  return {
    x: x + width / 2,
    y: y + height / 2,
    zoom: Math.max(0.02, Math.min(1.5, (size.width - 56) / width, (size.height - 72) / height))
  }
}

export function resizePicture(p: Picture, width: number): Picture {
  const next = Math.min(4096, Math.max(48, width))
  return { ...p, width: next, height: next * (p.height / p.width) }
}

export function arrange(items: CanvasItem[]): CanvasItem[] {
  let y = 0
  let rowHeight = 0
  const roots = items.filter((item) => !parentOf(item))
  const columns = Math.ceil(Math.sqrt(roots.length))
  const grid = new Map<string, CanvasItem>()
  roots.forEach((original, i) => {
    const item = isPicture(original) ? resizePicture(original, PICTURE_WIDTH) : original
    const column = i % columns
    if (column === 0 && i > 0) {
      y += rowHeight + GAP
      rowHeight = 0
    }
    rowHeight = Math.max(rowHeight, item.height)
    grid.set(item.id, { ...item, x: column * (PICTURE_WIDTH + GAP), y })
  })
  const previous = new Map(roots.map((item) => [item.id, item]))
  return items.map((item) => {
    const parent = parentOf(item)
    const from = parent && previous.get(parent)
    const to = parent && grid.get(parent)
    return from && to ? follow(item, from, to) : grid.get(item.id) ?? item
  })
}

// A drop targets the centre of the first picture. Clicking a thumbnail
// appends to the right, preserving any manual layout.
export function place(current: CanvasItem[], incoming: CanvasItem[], drop?: Point): CanvasItem[] {
  if (!incoming.length) return current
  const edge = current.length ? bounds(current) : null
  const x = drop ? drop.x - incoming[0].width / 2 : edge ? edge.x + edge.width + GAP : 0
  const y = drop ? drop.y - incoming[0].height / 2 : edge?.y ?? 0
  return [...current, ...arrange(incoming).map((p) => ({ ...p, x: p.x + x, y: p.y + y }))]
}

// Annotations live in a fixed-width local coordinate system shared by
// the SVG overlay and the PNG renderer.
export function localPoint(p: Frame, point: Point): Point {
  const scale = PICTURE_WIDTH / p.width
  return {
    x: Math.max(0, Math.min(p.width, point.x - p.x)) * scale,
    y: Math.max(0, Math.min(p.height, point.y - p.y)) * scale
  }
}

export function markPath({ kind, points }: Mark): string {
  const a = points[0]
  const b = points[points.length - 1]
  const start = `M${a.x} ${a.y}`
  if (kind === 'box') return `${start} H${b.x} V${b.y} H${a.x} Z`
  if (kind === 'pen') return start + points.slice(1).map((p) => ` L${p.x} ${p.y}`).join('')
  const angle = Math.atan2(b.y - a.y, b.x - a.x)
  const length = Math.min(12, Math.hypot(b.y - a.y, b.x - a.x) * 0.45)
  const wing = (rad: number) =>
    `${b.x - length * Math.cos(rad)} ${b.y - length * Math.sin(rad)}`
  return `${start} L${b.x} ${b.y} M${wing(angle - 0.5)} L${b.x} ${b.y} L${wing(angle + 0.5)}`
}

export interface History {
  past: CanvasItem[][]
  present: CanvasItem[]
  future: CanvasItem[][]
}

export function editBoard(history: History, action: CanvasItem[] | 'undo' | 'redo'): History {
  const { past, present, future } = history
  if (action === 'undo') {
    if (!past.length) return history
    return { past: past.slice(0, -1), present: past[past.length - 1], future: [present, ...future] }
  }
  if (action === 'redo' && !future.length) return history
  return {
    past: [...past.slice(-29), present],
    present: action === 'redo' ? future[0] : action,
    future: action === 'redo' ? future.slice(1) : []
  }
}
