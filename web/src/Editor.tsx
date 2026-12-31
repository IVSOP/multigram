import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, Check, Download, Save, LoaderCircle } from 'lucide-react'
import { api, ApiError, download, tools, type Diagram, type Draft } from './api'

const Sketch = lazy(() => import('./Sketch'))
const Mermaid = lazy(() => import('./Mermaid'))
export interface Snapshot {
  source: string
  preview: string
}
export interface EditorProps {
  draft: Draft
  capture: React.MutableRefObject<(() => Promise<Snapshot>) | null>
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
function serveScripts(port: MessagePort, signal: AbortSignal) {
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
      const response = await fetch('/drawio/' + path + '?v=' + encodeURIComponent(integrity), {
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

function Drawio({
  draft,
  capture,
  change,
  base,
  save,
}: EditorProps & { base: string; save: () => void }) {
  const frame = useRef<HTMLIFrameElement>(null)
  const [ready, setReady] = useState(false)
  const [slow, setSlow] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const url = new URL(base, window.location.origin)
  const origin = url.origin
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
  const onSave = useRef(save)
  onSave.current = save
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
          serveScripts(port, controller.signal)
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
          setReady(true)
          capture.current = () =>
            new Promise<Snapshot>((resolve, reject) => {
              pending = resolve
              timeout = window.setTimeout(() => {
                pending = undefined
                reject(Error('draw.io did not return a preview. Please retry.'))
              }, 20000)
              post({
                action: 'export',
                format: 'png',
                background: '#ffffff',
                scale: 1.5,
                border: 20,
              })
            })
          break
        case 'autosave':
          change()
          break
        case 'save':
          onSave.current()
          break
        case 'export':
          if (pending && msg.xml && msg.data) {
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
  }, [bundled, origin, draft, capture, change, attempt])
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

export default function Editor({
  draft,
  base,
  remaining,
  close,
}: {
  draft: Draft
  base: string
  remaining: number
  close: (next: boolean) => void
}) {
  const [title, setTitle] = useState(draft.title)
  const [doc, setDoc] = useState(draft.diagram)
  const capture = useRef<EditorProps['capture']['current']>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [conflict, setConflict] = useState(false)
  const [dirty, setDirty] = useState(!doc)
  const edits = useRef(0)
  const change = useRef(() => {
    edits.current++
    setDirty(true)
  }).current
  const working = useRef(false)
  async function run(action: 'save' | 'copy' | 'download') {
    if (working.current) return
    if (!capture.current) {
      setError('Wait for the editor to finish loading.')
      return
    }
    working.current = true
    setBusy(true)
    setError('')
    const start = edits.current
    try {
      const { source, preview } = await capture.current()
      if (action === 'download') {
        download(title, draft.kind, source)
        return
      }
      const original = action === 'copy' ? undefined : doc
      const nextTitle = action === 'copy' ? title.slice(0, 110) + ' (copy)' : title
      const png = draft.kind === 'drawio' ? await rasterize(preview) : preview
      const saved = await api<Diagram>('/api/diagrams', {
        id: original?.id,
        revision: original?.revision ?? 0,
        source,
        preview: png,
        title: nextTitle,
        kind: draft.kind,
        blueprint: original ? undefined : draft.blueprint,
      })
      setDoc(saved)
      setConflict(false)
      if (start === edits.current) {
        setDirty(false)
        setTitle(saved.title)
      }
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) setConflict(true)
      setError((e as Error).message)
    } finally {
      setBusy(false)
      working.current = false
    }
  }
  useEffect(() => {
    function before(e: BeforeUnloadEvent) {
      if (dirty || busy) {
        e.preventDefault()
        e.returnValue = true
      }
    }
    function key(e: KeyboardEvent) {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault()
        void run('save')
      }
    }
    window.addEventListener('beforeunload', before)
    window.addEventListener('keydown', key, true)
    return () => {
      window.removeEventListener('beforeunload', before)
      window.removeEventListener('keydown', key, true)
    }
  })
  function leave(next: boolean) {
    if (dirty && !confirm('Discard unsaved changes?')) return
    close(next)
  }
  const props = { draft, capture, change }
  return (
    <main className="flex h-dvh flex-col">
      <header className="toolbar">
        <button
          className="icon"
          aria-label="Back to library"
          disabled={busy}
          onClick={() => leave(false)}
        >
          <ArrowLeft />
        </button>
        <span className="hidden text-sm text-gray-500 sm:block">{tools[draft.kind].name} /</span>
        <input
          className="title-input"
          aria-label="Diagram title"
          value={title}
          maxLength={120}
          onChange={(e) => {
            setTitle(e.target.value)
            change()
          }}
        />
        <span className="ml-auto hidden items-center gap-1 text-xs text-gray-500 sm:flex">
          {dirty ? (
            'Unsaved changes'
          ) : (
            <>
              <Check size={14} />
              Saved
            </>
          )}
        </span>
        <button
          className="icon"
          title="Download source"
          aria-label="Download source"
          disabled={busy}
          onClick={() => run('download')}
        >
          <Download />
        </button>
        <button
          className="btn primary"
          disabled={!title.trim() || busy}
          onClick={() => run('save')}
        >
          {busy ? <LoaderCircle className="animate-spin" /> : <Save />}Save
        </button>
        {remaining > 0 && (
          <button
            className="btn"
            disabled={busy}
            onClick={() => leave(true)}
            aria-label={'Next file (' + remaining + ' remaining)'}
          >
            Next <span className="hidden sm:inline">file ({remaining})</span>
            <ArrowRight />
          </button>
        )}
      </header>
      {(error || conflict) && (
        <div className="warning" role="alert">
          {error}{' '}
          {conflict && (
            <button className="btn" onClick={() => run('copy')}>
              Save as a copy
            </button>
          )}
        </div>
      )}
      <div className="min-h-0 flex-1">
        <Suspense fallback={<div className="center">Loading editor…</div>}>
          {draft.kind === 'drawio' ? (
            <Drawio {...props} base={base} save={() => run('save')} />
          ) : draft.kind === 'excalidraw' ? (
            <Sketch {...props} />
          ) : (
            <Mermaid {...props} />
          )}
        </Suspense>
      </div>
    </main>
  )
}
