import { useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, Check, Download, Save, LoaderCircle } from 'lucide-react'
import { api, ApiError, download, tools, type Diagram, type Draft } from './api'
import { EditorCanvas, rasterize, useEditorKeys, type Capture } from './EditorCanvas'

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
  const capture = useRef<Capture | null>(null)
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
      const { source, preview } = await capture.current(action !== 'download')
      if (action === 'download') {
        download(title, draft.kind, source)
        return
      }
      if (!preview) throw Error('The editor could not create a preview.')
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
  useEditorKeys(dirty || busy, () => void run('save'))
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
        <EditorCanvas {...props} base={base} onSave={() => void run('save')} />
      </div>
    </main>
  )
}
