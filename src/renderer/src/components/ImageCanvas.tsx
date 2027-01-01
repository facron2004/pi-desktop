import {
  memo, useCallback, useEffect, useId, useLayoutEffect, useRef, useState,
  type PointerEvent as ReactPointerEvent
} from 'react'
import {
  BoxSelect, Check, ChevronDown, Download, ExternalLink, Frame, Hand, Images, LayoutGrid, MessageCircle, Minus,
  MousePointer2, Send, MoveUpRight, Paperclip, Pencil, Plus, Redo2, Square, Trash2, Type, Undo2
} from 'lucide-react'
import { useT } from '../lib/i18n'
import { draggedPicture } from '../lib/image-data'
import { useAppStore } from '../store/useAppStore'
import {
  arrange, editBoard, fit, HOME, isPicture, localPoint, markPath, parentAt, PICTURE_WIDTH, place,
  itemsInFrame, removeItem, resizePicture, selectionFrame, updateItem, world, zoomAt,
  type CanvasItem, type Frame as Rect, type History, type Mark, type Picture, type Point
} from '../lib/image-canvas'
import { exportBoard, importItem, readBoard, saveBoard } from '../lib/image-canvas-io'
import { CanvasLabel, NoteEditor, openCanvasFile, type EditorTarget, type Note } from './CanvasNotes'
import { CanvasSend } from './CanvasSend'
import { ColorButton } from './ColorPicker'
import { ProjectPictureStrip, useProjectPictures } from './ProjectPictures'
import { Popover } from './Popover'
import '../styles/image-canvas.css'

const tools = [
  ['select', MousePointer2, 'Select and move'],
  ['marquee', BoxSelect, 'Box select'],
  ['hand', Hand, 'Pan canvas'],
  ['text', Type, 'Add text'],
  ['comment', MessageCircle, 'Add comment'],
  ['pen', Pencil, 'Draw on a picture'],
  ['box', Square, 'Draw a rectangle'],
  ['arrow', MoveUpRight, 'Draw an arrow']
] as const
type Tool = typeof tools[number][0]

/** The zoom ratios the canvas offers beside its zoom controls. */
const ZOOM_RATIOS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4]
type Drag = {
  pointer: number
  start: Point
  action: 'pan' | 'move' | 'resize' | 'mark' | 'marquee'
  previous?: Set<string>
  additive?: boolean
  item?: CanvasItem
  mark?: Mark
}

function Button({ icon: Icon, label, active, disabled, onClick }: {
  icon: typeof Plus
  label: string
  active?: boolean
  disabled?: boolean
  onClick: () => void
}) {
  return (
    <button type="button" className="icon-btn" title={label} aria-label={label}
      aria-pressed={active} disabled={disabled} onClick={onClick}>
      <Icon size={16} />
    </button>
  )
}

const CanvasPicture = memo(function CanvasPicture({ item, selected, zoom }: {
  item: Picture
  selected: boolean
  zoom: number
}) {
  const t = useT()
  const ref = useRef<HTMLImageElement>(null)
  useLayoutEffect(() => {
    const url = URL.createObjectURL(item.blob)
    if (ref.current) ref.current.src = url
    return () => URL.revokeObjectURL(url)
  }, [item.blob])
  const { x, y, width, height } = item
  return (
    <div className="image-canvas__item" data-item={item.id} data-picture={item.id} data-selected={selected}
      style={{ left: x * zoom, top: y * zoom, width: width * zoom, height: height * zoom }}>
      <img ref={ref} alt={item.name} draggable={false} />
      <svg viewBox={`0 0 ${PICTURE_WIDTH} ${height * PICTURE_WIDTH / width}`}
        fill="none" strokeWidth={3} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {item.marks.map((mark, i) => <path key={i} stroke={mark.color} d={markPath(mark)} />)}
      </svg>
      {selected ? <span className="image-canvas__resize" title={t('Resize picture')} /> : null}
    </div>
  )
})

function offset(node: HTMLElement, e: { clientX: number; clientY: number }): Point {
  const rect = node.getBoundingClientRect()
  return { x: e.clientX - rect.left - rect.width / 2, y: e.clientY - rect.top - rect.height / 2 }
}

export function ImageCanvas({ workspace, initialImage, initialSeq, onSent }: {
  workspace?: string
  initialImage: string | null
  initialSeq: number
  onSent: () => void
}) {
  const t = useT()
  const selectionCountId = useId()
  const toast = useAppStore((state) => state.showToast)
  const strip = useProjectPictures()
  const stage = useRef<HTMLDivElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const drag = useRef<Drag | null>(null)
  const [tool, setTool] = useState<Tool>('select')
  const [color, setColor] = useState('#f95b4e')
  const [view, setView] = useState(HOME)
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [marquee, setMarquee] = useState<Rect | null>(null)
  const [review, setReview] = useState<CanvasItem[] | null>(null)
  const select = (id: string | null) => setSelected(new Set(id ? [id] : []))
  const [dropping, setDropping] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [loading, setLoading] = useState(true)
  const [boardReady, setBoardReady] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  const [unsaved, setUnsaved] = useState(false)
  const [editor, setEditor] = useState<EditorTarget | null>(null)
  const [draft, setDraft] = useState<CanvasItem[] | null>(null)
  const [history, setHistory] = useState<History>({ past: [], present: [], future: [] })
  const latest = useRef(history)
  const key = workspace ?? ''
  const items = draft ?? history.present
  const selection = items.filter((p) => selected.has(p.id))
  const current = selection.length === 1 ? selection[0] : undefined

  function fitAll(pictures: CanvasItem[]) {
    if (stage.current) setView(fit(pictures, stage.current.getBoundingClientRect()))
  }

  const persistBoard = useCallback((board: CanvasItem[]) => {
    void saveBoard(key, board).then(
      () => setUnsaved(false),
      () => setUnsaved(true)
    )
  }, [key])

  const commit = useCallback((action: CanvasItem[] | 'undo' | 'redo') => {
    const next = editBoard(latest.current, action)
    if (next === latest.current) return
    latest.current = next
    setHistory(next)
    setEditor(null)
    setDraft(null)
    setMarquee(null)
    drag.current = null
    persistBoard(next.present)
  }, [persistBoard])

  const add = useCallback(async (sources: (string | File)[], drop?: Point) => {
    const incoming: CanvasItem[] = []
    let failed = false
    for (const source of sources) {
      try {
        incoming.push(await importItem(source))
      } catch {
        failed = true
      }
      if (!stage.current) return
    }
    if (failed) toast(t('Some files could not be added. Images and pasted copies must be under 24 MB.'), 'error')
    if (!incoming.length) return
    const pictures = place(latest.current.present, incoming, drop)
    commit(pictures)
    select(incoming[0].id)
    setTool('select')
    if (!drop || pictures.length === incoming.length || incoming.length > 1) fitAll(pictures)
    stage.current?.focus({ preventScroll: true })
  }, [commit, t, toast])

  // A different workspace mounts a fresh canvas and loads its saved board.
  const loaded = useRef(false)
  useEffect(() => {
    if (loaded.current || loadFailed) return
    let cancelled = false
    void readBoard(key).then((pictures) => {
      if (cancelled) return
      loaded.current = true
      latest.current = { past: [], present: pictures, future: [] }
      setHistory(latest.current)
      setLoading(false)
      setBoardReady(true)
      fitAll(pictures)
      if (document.activeElement === document.body) stage.current?.focus({ preventScroll: true })
    }, () => {
      // Never replace an unreadable board with a new, empty snapshot.
      if (!cancelled) setLoadFailed(true)
    })
    return () => { cancelled = true }
  }, [key, loadFailed])

  // A picture opened from an artifact, a deliverable or a canvas file card is
  // imported once the board is ready. Each request carries its own sequence, so
  // asking for the same picture again while the canvas is already open adds it
  // again instead of being swallowed by a mount-only ref.
  const consumedInitial = useRef<number | null>(null)
  useEffect(() => {
    if (!boardReady || !initialImage || initialSeq === consumedInitial.current) return
    consumedInitial.current = initialSeq
    void add([initialImage])
  }, [boardReady, initialImage, initialSeq, add])

  useEffect(() => {
    const node = stage.current
    if (!node) return
    const wheel = (event: WheelEvent) => {
      event.preventDefault()
      if (drag.current) return
      const anchor = offset(node, event)
      const delta = event.deltaY * (event.deltaMode === 0 ? 1 : 16)
      setView((old) => zoomAt(old, anchor, Math.exp(-delta * 0.002)))
    }
    node.addEventListener('wheel', wheel, { passive: false })
    return () => node.removeEventListener('wheel', wheel)
  }, [])

  function openItem(item: CanvasItem) {
    select(item.id)
    if (item.kind === 'file') openCanvasFile(item)
    if (item.kind === 'text' || item.kind === 'comment') {
      setEditor({ kind: item.kind, item, x: item.x, y: item.y, parent: item.parent })
    }
  }

  function closeEditor() {
    setEditor(null)
  }

  function saveNote(note: Note) {
    commit(updateItem(history.present, note))
    select(note.id)
    closeEditor()
  }

  function begin(event: ReactPointerEvent<HTMLDivElement>) {
    if (loading || drag.current || (event.button !== 0 && event.button !== 1)) return
    event.preventDefault()
    const node = event.currentTarget
    node.focus({ preventScroll: true })
    const target = event.target as Element
    const id = target.closest<HTMLElement>('[data-item]')?.dataset.item
    const item = items.find((p) => p.id === id)
    const start = world(view, offset(node, event))
    if (editor) {
      closeEditor()
      return
    }
    if (event.button === 0 && (tool === 'text' || tool === 'comment')) {
      setEditor({ kind: tool, ...start, parent: parentAt(items, start) })
      setTool('select')
      select(null)
      return
    }
    const pointer = event.pointerId
    node.setPointerCapture(pointer)
    if (event.button === 0 && (tool === 'marquee' || (tool === 'select' && !item))) {
      drag.current = { action: 'marquee', pointer, start, previous: selected, additive: event.shiftKey, item }
      if (!event.shiftKey) select(null)
      return
    }
    if (event.button === 0 && tool === 'select' && item && event.shiftKey) {
      const next = new Set(selected)
      if (next.has(item.id)) next.delete(item.id)
      else next.add(item.id)
      setSelected(next)
      return
    }
    if (tool === 'hand' || event.button === 1 || !item) {
      if (tool === 'select' && event.button === 0) select(null)
      drag.current = { action: 'pan', start, pointer }
      return
    }
    select(item.id)
    if (tool === 'select') {
      const resize = target.classList.contains('image-canvas__resize')
      drag.current = { action: resize ? 'resize' : 'move', start, pointer, item }
    } else if (isPicture(item) && tool !== 'text' && tool !== 'comment' && tool !== 'marquee') {
      const mark = { kind: tool, color, points: [localPoint(item, start)] }
      drag.current = { action: 'mark', start, pointer, item, mark }
    }
  }

  function move(event: ReactPointerEvent<HTMLDivElement>) {
    const d = drag.current
    if (!d || event.pointerId !== d.pointer) return
    const pos = offset(event.currentTarget, event)
    const point = world(view, pos)
    const dx = point.x - d.start.x
    const dy = point.y - d.start.y
    if (d.action === 'marquee') {
      const box = selectionFrame(d.start, point)
      setMarquee(box)
      const next = new Set(d.additive ? d.previous : [])
      for (const id of itemsInFrame(items, box, view.zoom)) next.add(id)
      setSelected(next)
      return
    }
    const p = d.item
    if (!p) {
      setView({ zoom: view.zoom, x: view.x - dx, y: view.y - dy })
      return
    }
    let next: CanvasItem
    if (d.mark && isPicture(p)) {
      const { kind, points } = d.mark
      const end = localPoint(p, point)
      const last = points[points.length - 1]
      if (Math.hypot(end.x - last.x, end.y - last.y) < 0.35) return
      d.mark = { ...d.mark, points: kind === 'pen' ? [...points, end] : [points[0], end] }
      next = { ...p, marks: [...p.marks, d.mark] }
    } else if (d.action === 'resize' && isPicture(p)) {
      const ratio = p.height / p.width
      next = resizePicture(p, p.width + (dx + dy * ratio) / (1 + ratio * ratio))
    } else {
      if (!draft && Math.hypot(dx, dy) * view.zoom < 3) return
      next = { ...p, x: p.x + dx, y: p.y + dy }
      if (next.kind === 'comment' || next.kind === 'text') next.parent = parentAt(items, next)
    }
    setDraft(updateItem(history.present, next))
  }

  function cancel() {
    if (drag.current?.previous) setSelected(drag.current.previous)
    drag.current = null
    setDraft(null)
    setMarquee(null)
  }

  function remove() {
    if (current) commit(removeItem(items, current.id))
    select(null)
  }

  async function download() {
    setExporting(true)
    try {
      if (await exportBoard(items)) toast(t('The image was saved'))
    } catch {
      toast(t('The image could not be saved'), 'error')
    } finally {
      setExporting(false)
    }
  }

  const zoom = (factor: number) => setView((old) => zoomAt(old, { x: 0, y: 0 }, factor))
  // A picked ratio keeps the viewport's centre where it is, the way the wheel
  // does; picking the ratio already in effect is a no-op.
  const setZoomRatio = (ratio: number) =>
    setView((old) => (Math.abs(old.zoom - ratio) < 0.001 ? old : zoomAt(old, { x: 0, y: 0 }, ratio / old.zoom)))
  const openPicker = () => picker.current?.click()
  const isPortalOrEditableTarget = (target: EventTarget | null): boolean => {
    if (!(target instanceof Element)) return false
    if (target.closest('.popover, input, textarea, select, [contenteditable="true"], [contenteditable=""]')) {
      return true
    }
    return target instanceof HTMLElement && target.isContentEditable
  }

  return (
    <div className="image-canvas" data-dropping={dropping} data-tool={tool}
      onPaste={(event) => {
        if (editor || loading || review || isPortalOrEditableTarget(event.target)) return
        const files = Array.from(event.clipboardData.files)
        const text = event.clipboardData.getData('text/plain')
        if (!files.length && !text.trim()) return
        event.preventDefault()
        if (files.length) void add(files)
        else setEditor({ kind: 'text', x: view.x - 80, y: view.y, initial: text.slice(0, 4000) })
      }}
      onDragOver={(event) => {
        event.preventDefault()
        event.dataTransfer.dropEffect = 'copy'
        setDropping(true)
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropping(false)
      }}
      onDrop={(event) => {
        event.preventDefault()
        setDropping(false)
        const node = stage.current
        if (!node || loading) return
        const path = draggedPicture(event.dataTransfer)
        const point = node.contains(event.target as Node) ? world(view, offset(node, event)) : undefined
        void add(path ? [path] : Array.from(event.dataTransfer.files), point)
      }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
        if (editor || review || isPortalOrEditableTarget(event.target)) return
        const mod = event.ctrlKey || event.metaKey
        const key = event.key.toLowerCase()
        if (key === 'escape') {
          if (event.currentTarget.querySelector('.popover-wrap [aria-expanded="true"]')) return
          if (!(drag.current || selection.length || tool !== 'select')) return
          cancel()
          setTool('select')
          select(null)
        } else if (mod && key === 'a') setSelected(new Set(items.map((item) => item.id)))
        else if (mod && key === 'z') commit(event.shiftKey ? 'redo' : 'undo')
        else if (mod && key === 'y') commit('redo')
        else if (key === 'delete' && current) remove()
        else if (key === '0') fitAll(items)
        else if (key === '+' || key === '=') zoom(1.25)
        else if (key === '-') zoom(0.8)
        else return
        event.preventDefault()
        event.stopPropagation()
      }}
    >
      <div className="image-canvas__bar">
        <input hidden ref={picker} type="file" multiple
          onChange={(event) => {
            void add(Array.from(event.target.files ?? []))
            event.target.value = ''
          }} />
        <Button icon={Paperclip} label={t('Add files')} disabled={loading} onClick={openPicker} />
        <i />
        {tools.map(([id, icon, label]) => (
          <Button key={id} icon={icon} label={t(label)} active={tool === id}
            onClick={() => { setEditor(null); setTool(id) }} />
        ))}
        <ColorButton label={t('Annotation color')} value={color} onChange={setColor} />
        <i />
        <Button icon={LayoutGrid} label={t('Arrange in a grid')} disabled={items.length < 2}
          onClick={() => {
            const grid = arrange(items)
            commit(grid)
            fitAll(grid)
          }} />
        <Button icon={Download} label={t(exporting ? 'Saving…' : 'Export as PNG')}
          disabled={!items.some((item) => item.kind !== 'comment') || exporting} onClick={() => void download()} />
      </div>
      <div className="image-canvas__space">
        <div ref={stage} className="image-canvas__stage" tabIndex={0}
          role="group" aria-label={t('Canvas')}
          style={{ backgroundPosition: `calc(50% - ${view.x * view.zoom}px) calc(50% - ${view.y * view.zoom}px)` }}
          onPointerDown={begin}
          onPointerMove={move}
          onPointerUp={(event) => {
            const gesture = drag.current
            if (!gesture || event.pointerId !== gesture.pointer) return
            if (gesture.action === 'marquee') {
              const end = world(view, offset(event.currentTarget, event))
              const box = selectionFrame(gesture.start, end)
              const ids = new Set(gesture.additive ? gesture.previous : [])
              if (Math.max(box.width, box.height) * view.zoom < 3) {
                if (gesture.item) {
                  if (ids.has(gesture.item.id)) ids.delete(gesture.item.id)
                  else ids.add(gesture.item.id)
                }
              } else {
                for (const id of itemsInFrame(items, box, view.zoom)) ids.add(id)
              }
              setSelected(ids)
              drag.current = null
            } else if (draft) commit(draft)
            else if (gesture.item?.kind === 'comment') openItem(gesture.item)
            cancel()
          }}
          onDoubleClick={(event) => {
            if (tool !== 'select' || editor) return
            const point = world(view, offset(event.currentTarget, event))
            const hit = items.findLast((item) => point.x >= item.x && point.x <= item.x + item.width &&
              point.y >= item.y && point.y <= item.y + item.height)
            if (hit?.kind === 'text' || hit?.kind === 'file') openItem(hit)
          }}
          onLostPointerCapture={cancel} onPointerCancel={cancel}
        >
          <div className="image-canvas__world"
            style={{ transform: `translate(${-view.x * view.zoom}px, ${-view.y * view.zoom}px)` }}>
            {items.map((item) => isPicture(item) ? (
              <CanvasPicture key={item.id} item={item} zoom={view.zoom} selected={selected.has(item.id)} />
            ) : (
              <CanvasLabel key={item.id} item={item} zoom={view.zoom} selected={selected.has(item.id)}
                onOpen={() => openItem(item)} />
            ))}
            {marquee ? <div className="image-canvas__marquee" style={{
              left: marquee.x * view.zoom, top: marquee.y * view.zoom,
              width: marquee.width * view.zoom, height: marquee.height * view.zoom
            }} /> : null}
          </div>
        </div>
        {editor ? (
          <>
            {!editor.item ? <span className="image-canvas__point" style={{
              left: `calc(50% + ${(editor.x - view.x) * view.zoom}px)`,
              top: `calc(50% + ${(editor.y - view.y) * view.zoom}px)`
            }} /> : null}
            <NoteEditor target={editor} view={view} onSave={saveNote} onClose={closeEditor}
              onFallbackFocus={() => stage.current?.focus({ preventScroll: true })} />
          </>
        ) : null}
        {!items.length && !editor ? (
          <div className="image-canvas__empty">
            {loadFailed ? (
              <>
                <span role="alert">{t('Could not load the canvas')}</span>
                <button type="button" className="btn btn--sm" onClick={() => setLoadFailed(false)}>
                  {t('Try again')}
                </button>
              </>
            ) : loading ? <span className="spinner" /> : (
              <>
                <Images size={36} strokeWidth={1.35} />
                <strong>{t('Drop images or files here')}</strong>
                <span>{t('Choose Text or Comment, then click anywhere')}</span>
                <button type="button" className="btn btn--sm" onClick={openPicker}>
                  <Plus size={14} /> {t('Add files')}
                </button>
              </>
            )}
          </div>
        ) : null}
      </div>
      <div className="image-canvas__footer">
        <Button icon={Undo2} label={t('Undo')} disabled={!history.past.length} onClick={() => commit('undo')} />
        <Button icon={Redo2} label={t('Redo')} disabled={!history.future.length} onClick={() => commit('redo')} />
        <Button icon={Trash2} label={t('Remove from canvas')} disabled={!current} onClick={remove} />
        {current && !isPicture(current) ? (
          <Button icon={current.kind === 'file' ? ExternalLink : current.kind === 'text' ? Pencil : MessageCircle}
            label={t(current.kind === 'file' ? current.blob ? 'Save a copy' : 'Open file'
              : current.kind === 'text' ? 'Edit text' : 'Comment')}
            onClick={() => openItem(current)} />
        ) : null}
        {selection.length && !editor ? (
          <button type="button" className="image-canvas__ask" title={`${t('Send to AI')} · ${selection.length}`}
            aria-label={t('Send to AI')} aria-describedby={selectionCountId} onClick={() => setReview(selection)}>
            <Send size={13} aria-hidden="true" />
            <span className="image-canvas__ask-label">{t('Send to AI')} · {selection.length}</span>
            <span id={selectionCountId} className="sr-only">{selection.length} / {items.length}</span>
          </button>
        ) : <span title={current?.name}>{current?.name ?? t('Canvas')}</span>}
        <Button icon={Minus} label={t('Zoom out')} onClick={() => zoom(0.8)} />
        <Popover align="right" placement="top" renderTrigger={({ open, toggle }) => (
          <button type="button" className="image-viewer__zoom" data-open={open || undefined}
            title={t('Canvas zoom')} aria-haspopup="menu" aria-expanded={open} onClick={toggle}>
            <span>{Math.round(view.zoom * 100)}%</span>
            <ChevronDown size={11} className="pill__caret" aria-hidden="true" />
          </button>
        )}>
          {(close) => (
            <div role="menu" aria-label={t('Canvas zoom')} className="image-canvas__zoom-menu">
              {ZOOM_RATIOS.map((ratio) => {
                const checked = Math.abs(view.zoom - ratio) < 0.001
                return (
                  <button key={ratio} type="button" className="popover__item" role="menuitemradio"
                    aria-checked={checked} onClick={() => { setZoomRatio(ratio); close() }}>
                    <span className="popover__item-text">{Math.round(ratio * 100)}%</span>
                    {checked ? <Check size={14} aria-hidden="true" /> : null}
                  </button>
                )
              })}
            </div>
          )}
        </Popover>
        <Button icon={Plus} label={t('Zoom in')} onClick={() => zoom(1.25)} />
        <Button icon={Frame} label={t('Fit all items')} onClick={() => fitAll(items)} />
      </div>
      {unsaved ? (
        <div className="image-canvas__notice" role="alert">
          <span>{t('Canvas not saved. Export a PNG before leaving.')}</span>
          <button type="button" className="btn btn--sm" onClick={() => persistBoard(latest.current.present)}>
            {t('Retry')}
          </button>
        </div>
      ) : null}
      {strip.scanError ? (
        <div className="image-canvas__notice" role="alert">
          <span>{t('That did not work. Try again.')}</span>
          <button type="button" className="btn btn--sm" onClick={() => strip.setScanToken((n) => n + 1)}>
            {t('Retry')}
          </button>
        </div>
      ) : null}
      <ProjectPictureStrip {...strip} onAdd={(path) => { if (!loading) void add([path]) }} />
      {review ? <CanvasSend items={review} onClose={() => setReview(null)} onSent={() => {
        setReview(null)
        select(null)
        setTool('select')
        onSent()
        requestAnimationFrame(() => {
          if (stage.current?.isConnected && document.activeElement === document.body) {
            stage.current.focus({ preventScroll: true })
          }
        })
      }} /> : null}
    </div>
  )
}
