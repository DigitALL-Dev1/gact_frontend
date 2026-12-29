// A dark board that can be dragged and zoomed, used by the screen designer and the AI architect.
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'

export interface BoardView { x: number; y: number; z: number }

export function PanZoom({ label, title, hint, fitKey, onTap, onDoubleTap, overlay, className = '', children }: {
  label: string
  title: ReactNode
  hint: string
  /** The board fits its content again whenever this changes. */
  fitKey: string
  onTap?: (target: HTMLElement) => void
  onDoubleTap?: (target: HTMLElement) => void
  /** Drawn over the board at normal size. */
  overlay?: ReactNode
  className?: string
  children: ReactNode | ((view: BoardView) => ReactNode)
}) {
  const box = useRef<HTMLDivElement>(null)
  const world = useRef<HTMLDivElement>(null)
  const [view, setView] = useState<BoardView>({ x: 40, y: 40, z: 0.25 })
  // Once a person moves or zooms the board, it stays where they put it until the content changes.
  const touched = useRef(false)
  const drag = useRef<{ x: number; y: number; vx: number; vy: number; moved: boolean } | null>(null)

  const fit = useCallback(() => {
    const el = box.current, w = world.current
    if (!el || !w || !w.offsetWidth) return
    touched.current = false
    const pad = 32
    const z = Math.min(1, (el.clientWidth - pad * 2) / w.offsetWidth, (el.clientHeight - pad * 2) / w.offsetHeight)
    setView({ z, x: (el.clientWidth - w.offsetWidth * z) / 2, y: pad })
  }, [])
  useEffect(fit, [fit, fitKey])
  useEffect(() => {
    const seen = new ResizeObserver(() => { if (!touched.current) fit() })
    seen.observe(box.current!)
    return () => seen.disconnect()
  }, [fit])

  const zoomAt = useCallback((factor: number, cx?: number, cy?: number) => setView((v) => {
    touched.current = true
    const el = box.current!
    const px = cx ?? el.clientWidth / 2, py = cy ?? el.clientHeight / 2
    const z = Math.min(2, Math.max(0.08, v.z * factor))
    return { z, x: px - ((px - v.x) * z) / v.z, y: py - ((py - v.y) * z) / v.z }
  }), [])

  // Wheel zooms toward the cursor; a non-passive listener lets us stop the page scrolling.
  useEffect(() => {
    const el = box.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      if ((e.target as HTMLElement).closest('.board-overlay')) return
      e.preventDefault()
      const r = el.getBoundingClientRect()
      if (e.ctrlKey || e.metaKey || Math.abs(e.deltaY) > Math.abs(e.deltaX)) zoomAt(e.deltaY < 0 ? 1.12 : 1 / 1.12, e.clientX - r.left, e.clientY - r.top)
      else setView((v) => ({ ...v, x: v.x - e.deltaX }))
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [zoomAt])

  return (
    <section className={`canvas ${className}`} aria-label={label}>
      <div className="canvas-bar">
        <span className="canvas-title">{title}</span>
        <span className="canvas-hint">{hint}</span>
      </div>
      <div
        ref={box}
        className="canvas-area"
        onPointerDown={(e) => { drag.current = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y, moved: false } }}
        onPointerMove={(e) => {
          const d = drag.current
          if (!d) return
          if (!d.moved && Math.abs(e.clientX - d.x) + Math.abs(e.clientY - d.y) > 4) { d.moved = true; touched.current = true; e.currentTarget.setPointerCapture(e.pointerId) }
          if (d.moved) setView((v) => ({ ...v, x: d.vx + e.clientX - d.x, y: d.vy + e.clientY - d.y }))
        }}
        onPointerUp={(e) => {
          const d = drag.current
          drag.current = null
          if (d && !d.moved) onTap?.(e.target as HTMLElement)
        }}
        onPointerCancel={() => { drag.current = null }}
        onDoubleClick={(e) => onDoubleTap?.(e.target as HTMLElement)}
      >
        <div ref={world} className="canvas-world" style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.z})` }}>
          {typeof children === 'function' ? children(view) : children}
        </div>
        {overlay && <div className="board-overlay" onPointerDown={(e) => e.stopPropagation()} onPointerUp={(e) => e.stopPropagation()}>{overlay}</div>}
        <div className="canvas-zoom" onPointerDown={(e) => e.stopPropagation()}>
          <button type="button" aria-label="Zoom out" onClick={() => zoomAt(1 / 1.25)}>−</button>
          <button type="button" aria-label="Fit to the board" onClick={fit}>Fit</button>
          <button type="button" aria-label="Zoom in" onClick={() => zoomAt(1.25)}>+</button>
          <span className="zoom-pct">{Math.round(view.z * 100)}%</span>
        </div>
      </div>
    </section>
  )
}
