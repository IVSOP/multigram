import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Draft } from './api'

const Sketch = lazy(() => import('./Sketch'))
const Mermaid = lazy(() => import('./Mermaid'))

interface Snapshot {
  source: string
  preview?: string
}
export type Capture = (includePreview: boolean) => Promise<Snapshot>
export interface EditorProps {
  draft: Draft
  capture: React.MutableRefObject<Capture | null>
  change: () => void
}

// Rasterize in an image context. No imported SVG markup enters the page DOM.
export async function rasterize(url: string): Promise<string> {
  const img = new Image()
  img.src = url
  await img.decode()
  if (!img.naturalWidth || !img.naturalHeight) throw Error('The preview is empty.')
  const scale = Math.min(2, 2400 / Math.max(img.naturalWidth, img.naturalHeight))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(img.naturalWidth * scale))
  canvas.height = Math.max(1, Math.round(img.naturalHeight * scale))
  const ctx = canvas.getContext('2d')!
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
  return canvas.toDataURL('image/png').split(',')[1]
}

// Opaque iframes cannot reuse each other's HTTP cache. Fetch only local
// draw.io bundles. Their build hashes pin the bytes and version the cache.
function serveScripts(port: MessagePort, root: string, signal: AbortSignal) {
  port.onmessage = async ({ data }) => {
    const { path, integrity } = data ?? {}
    if (
      typeof path !== 'string' ||
      !/^js\/[a-z0-9-]+\.min\.js$/.test(path) ||
      typeof integrity !== 'string' ||
      !/^sha256-[a-zA-Z0-9+/]{43}=$/.test(integrity)
    )
      return
    try {
      const response = await fetch(root + path + '?v=' + encodeURIComponent(integrity), {
        cache: 'force-cache',
        credentials: 'omit',
        redirect: 'error',
        integrity,
        signal,
      })
      if (!response.ok) throw Error()
      const bytes = await response.arrayBuffer()
      port.postMessage({ path, bytes }, [bytes])
    } catch {
      // Let draw.io retry through its normal script loader.
      if (!signal.aborted) port.postMessage({ path })
    }
  }
}

interface CanvasProps extends EditorProps {
  base: string
  onSave: () => void
  focusDiagram?: boolean
}

function Drawio({ draft, capture, change, base, onSave, focusDiagram }: CanvasProps) {
  const frame = useRef<HTMLIFrameElement>(null)
  const [ready, setReady] = useState(false)
  const [slow, setSlow] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const url = new URL(base, window.location.origin)
  const origin = url.origin
  const root = new URL('./', url).pathname
  const bundled = origin === window.location.origin
  url.search = new URLSearchParams({
    embed: '1',
    proto: 'json',
    spin: '1',
    libraries: '1',
    noSaveBtn: '1',
    noExitBtn: '1',
    saveAndExit: '0',
    offline: '1',
    stealth: '1',
    pwa: '0',
    plugins: '0',
    ui: 'min',
    dark: '0',
  }).toString()
  if (bundled) url.searchParams.set('mgCache', '1')
  if (focusDiagram) {
    // Recipients can open the floating panels from the draw.io toolbar.
    url.searchParams.set('sidebar', '0')
    url.searchParams.set('format', '0')
  }
  const saveHandler = useRef(onSave)
  saveHandler.current = onSave
  useLayoutEffect(() => {
    // The local editor runs without same-origin access. Its bootstrap transfers
    // a port scoped to that document before draw.io sends the init event.
    const controller = new AbortController()
    let port: MessagePort | undefined
    const post = (msg: unknown) => {
      const json = JSON.stringify(msg)
      if (bundled) port?.postMessage(json)
      else frame.current?.contentWindow?.postMessage(json, origin)
    }
    let pending: ((s: Snapshot) => void) | undefined
    let timeout: number
    const slowTimer = window.setTimeout(() => setSlow(true), 12000)
    function receive(e: MessageEvent) {
      if (
        e.origin !== (bundled ? 'null' : origin) ||
        e.source !== frame.current?.contentWindow ||
        typeof e.data !== 'string'
      )
        return
      if (bundled && !port) {
        if (e.data === 'multigram:drawio' && e.ports.length === 1) {
          port = e.ports[0]
          serveScripts(port, root, controller.signal)
        }
        return
      }
      let msg
      try {
        msg = JSON.parse(e.data)
      } catch {
        return
      }
      switch (msg?.event) {
        case 'init':
          post({ action: 'load', xml: draft.source, autosave: 1, title: draft.title })
          break
        case 'load':
          clearTimeout(slowTimer)
          if (focusDiagram && msg.modelBounds?.width > 0 && msg.modelBounds.height > 0) {
            // Fit the drawing, including off-page shapes. Cap the initial zoom
            // near 150% so a small diagram doesn't fill the entire screen.
            const bounds = msg.modelBounds
            const width = Math.max(bounds.width, frame.current!.clientWidth / 1.5)
            post({
              action: 'viewbox',
              viewbox: { ...bounds, width, x: bounds.x - (width - bounds.width) / 2, border: 48 },
            })
          }
          setReady(true)
          capture.current = (includePreview) =>
            new Promise<Snapshot>((resolve, reject) => {
              pending = resolve
              timeout = window.setTimeout(() => {
                pending = undefined
                reject(Error('draw.io did not return the diagram. Please retry.'))
              }, 20000)
              post(
                includePreview
                  ? {
                      action: 'export',
                      format: 'png',
                      background: '#ffffff',
                      scale: 1.5,
                      border: 20,
                    }
                  : { action: 'export', format: 'xml' },
              )
            })
          break
        case 'autosave':
          change()
          break
        case 'save':
          saveHandler.current()
          break
        case 'export':
          if (pending && typeof msg.xml === 'string') {
            clearTimeout(timeout)
            pending({ source: msg.xml, preview: msg.data })
            pending = undefined
          }
      }
    }
    window.addEventListener('message', receive)
    return () => {
      controller.abort()
      port?.close()
      clearTimeout(slowTimer)
      clearTimeout(timeout)
      window.removeEventListener('message', receive)
      capture.current = null
    }
  }, [bundled, origin, root, draft, capture, change, attempt, focusDiagram])
  return (
    <div className="relative h-full">
      {!ready && (
        <div className="absolute inset-0 grid place-content-center justify-items-center gap-4 bg-white">
          <p role="status">{slow ? 'draw.io is taking longer than usual.' : 'Loading draw.io…'}</p>
          {slow && (
            <button
              className="btn"
              onClick={() => {
                setSlow(false)
                setAttempt((n) => n + 1)
              }}
            >
              Retry
            </button>
          )}
        </div>
      )}
      <iframe
        key={attempt}
        ref={frame}
        title="draw.io"
        sandbox={bundled ? 'allow-scripts allow-downloads allow-modals' : undefined}
        src={url.href}
        className="h-full w-full border-0"
      />
    </div>
  )
}

export function useEditorKeys(warn: boolean, save: () => void) {
  useEffect(() => {
    function before(e: BeforeUnloadEvent) {
      if (warn) {
        e.preventDefault()
        e.returnValue = true
      }
    }
    function key(e: KeyboardEvent) {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault()
        e.stopPropagation()
        save()
      }
    }
    window.addEventListener('beforeunload', before)
    window.addEventListener('keydown', key, true)
    return () => {
      window.removeEventListener('beforeunload', before)
      window.removeEventListener('keydown', key, true)
    }
  })
}

// Both entry points use the same editors. The caller decides what Ctrl+S does.
export function EditorCanvas(props: CanvasProps) {
  return (
    <Suspense fallback={<div className="center">Loading editor…</div>}>
      {props.draft.kind === 'drawio' ? (
        <Drawio {...props} />
      ) : props.draft.kind === 'excalidraw' ? (
        <Sketch {...props} />
      ) : (
        <Mermaid {...props} />
      )}
    </Suspense>
  )
}
