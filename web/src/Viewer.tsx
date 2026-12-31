import { Component, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  ArrowRight,
  LockKeyhole,
  Download,
  ChevronLeft,
  ChevronRight,
  LoaderCircle,
} from 'lucide-react'
import { api, ApiError, download, tools, type Draft, type Kind } from './api'
import { Brand, PasswordField } from './Common'
import { EditorCanvas, useEditorKeys, type Capture } from './EditorCanvas'

type Shared = {
  title: string
  description?: string
  diagrams: { title: string; id: string; kind: Kind }[]
}

function Unlock({
  token,
  open,
  expired,
}: {
  token: string
  open: (access: string) => void
  expired: () => void
}) {
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  async function submit() {
    setBusy(true)
    setError('')
    try {
      const data = await api<{ access: string }>('/api/unlock', { key: token, password })
      open(data.access)
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return expired()
      setError(
        error instanceof ApiError && error.status === 401
          ? 'Incorrect password. Try again.'
          : error instanceof ApiError && error.status === 429
            ? 'Too many attempts. Try again in a minute.'
            : 'Unable to open the link. Try again.',
      )
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="center dots flex-1">
      <form
        className="signin"
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
      >
        <div className="mb-4 grid size-11 place-items-center rounded-xl bg-violet-100 text-brand">
          <LockKeyhole size={21} />
        </div>
        <h2>Password required</h2>
        <p className="mt-1 mb-5 text-sm text-gray-500">
          Enter the password shared with you to view this link.
        </p>
        <label htmlFor="unlock-password" className="text-sm font-medium">
          Password
        </label>
        <PasswordField
          id="unlock-password"
          required
          autoFocus
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        {error && (
          <p role="alert" className="mt-3 text-sm text-red-700">
            {error}
          </p>
        )}
        <button className="btn primary mt-4 w-full" disabled={busy}>
          {busy ? 'Checking…' : 'View link'}
          <ArrowRight />
        </button>
      </form>
    </div>
  )
}

// Keep the toolbar available if an editor chunk fails to load or an older
// file cannot be rendered. The original source is already in this tab.
class EditorBoundary extends Component<{ children: ReactNode }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  render() {
    if (!this.state.failed) return this.props.children
    return (
      <div className="center p-5 text-center" role="alert">
        Couldn’t open the editor. Download a copy or reload to try again.
      </div>
    )
  }
}

function LocalEditor({
  info,
  draft,
  page,
  switchTo,
}: {
  info: Shared
  draft: Draft
  page: number
  switchTo: (page: number) => void
}) {
  const capture = useRef<Capture | null>(null)
  const [dirty, setDirty] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const working = useRef(false)
  const edits = useRef(0)
  const change = useRef(() => {
    edits.current++
    setDirty(true)
  }).current

  // The download is entirely local. No library session, document revision
  // or save endpoint participates, including for the signed-in owner.
  async function downloadCopy() {
    if (working.current) return
    working.current = true
    const start = edits.current
    setBusy(true)
    setError('')
    try {
      if (dirty && !capture.current) throw Error('Wait for the editor to finish loading.')
      const source = capture.current ? (await capture.current(false)).source : draft.source
      download(draft.title, draft.kind, source)
      if (edits.current === start) setDirty(false)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
      working.current = false
    }
  }
  useEditorKeys(dirty || busy, downloadCopy)

  function move(next: number) {
    if (
      dirty &&
      !confirm('Discard your changes and switch diagrams? Download a copy first to keep them.')
    )
      return
    switchTo(next)
  }

  const multiple = info.diagrams.length > 1
  const label = tools[draft.kind].name
  return (
    <main className="flex h-dvh flex-col">
      <header className="copy-toolbar">
        <Brand />
        <div className="copy-title">
          <div className="truncate text-xs text-gray-500">
            {(multiple || info.title !== draft.title) && info.title + ' / '}
            {label}
          </div>
          {multiple ? (
            <select
              aria-label="Diagram in blueprint"
              className="max-w-full truncate text-base font-semibold"
              value={page}
              disabled={busy}
              onChange={(e) => move(Number(e.target.value))}
            >
              {info.diagrams.map((diagram, index) => (
                <option key={diagram.id} value={index}>
                  {diagram.title}
                </option>
              ))}
            </select>
          ) : (
            <h1 className="truncate text-base! font-semibold!" title={draft.title}>
              {draft.title}
            </h1>
          )}
        </div>
        {multiple && (
          <div className="copy-pages flex items-center gap-1 text-sm tabular-nums">
            <button
              type="button"
              className="icon"
              aria-label="Previous"
              disabled={busy || !page}
              onClick={() => move(page - 1)}
            >
              <ChevronLeft />
            </button>
            {page + 1} / {info.diagrams.length}
            <button
              type="button"
              className="icon"
              aria-label="Next"
              disabled={busy || page === info.diagrams.length - 1}
              onClick={() => move(page + 1)}
            >
              <ChevronRight />
            </button>
          </div>
        )}
        <span className="copy-status" role="status">
          {dirty ? 'Download to keep your changes' : 'Edits stay in this tab'}
        </span>
        <button
          className="btn primary"
          aria-label="Download copy"
          aria-keyshortcuts="Control+S Meta+S"
          disabled={busy}
          onClick={downloadCopy}
        >
          {busy ? <LoaderCircle className="animate-spin" /> : <Download />}
          Download copy
        </button>
      </header>
      {info.description && (
        <p className="max-h-20 shrink-0 overflow-auto border-b border-violet-100 bg-violet-50 px-[3vw] py-2 text-sm whitespace-pre-wrap wrap-anywhere text-violet-950">
          {info.description}
        </p>
      )}
      {error && (
        <div role="alert" className="warning">
          {error}
        </div>
      )}
      <div className="min-h-0 flex-1">
        <EditorBoundary>
          <EditorCanvas
            draft={draft}
            base="/editor/drawio/editor"
            focusDiagram
            change={change}
            capture={capture}
            onSave={downloadCopy}
          />
        </EditorBoundary>
      </div>
    </main>
  )
}

export function Viewer({ token }: { token: string }) {
  const [info, setInfo] = useState<Shared>()
  const [failure, setFailure] = useState<'missing' | 'network'>()
  const [page, setPage] = useState(0)
  // null means the share is locked. The unlock token only lives in this tab.
  const [access, setAccess] = useState<string | null>('')
  const [draft, setDraft] = useState<Draft>()
  const base = '/api/share/' + encodeURIComponent(token)
  const diagram = info?.diagrams[page]
  useEffect(() => {
    if (access === null) return
    const controller = new AbortController()
    const { signal } = controller
    async function load() {
      const res = await fetch(diagram ? base + '/' + diagram.id : base, {
        credentials: 'omit',
        headers: access ? { 'X-Share-Access': access } : {},
        signal,
      })
      if (signal.aborted) return
      if (res.status === 401) {
        setInfo(undefined)
        setDraft(undefined)
        setPage(0)
        setAccess(null)
        return
      }
      if (res.status === 404) {
        setFailure('missing')
        return
      }
      if (!res.ok) throw Error()
      if (diagram) {
        const source = await res.text()
        if (!signal.aborted) setDraft({ kind: diagram.kind, title: diagram.title, source })
      } else {
        const data: Shared = await res.json()
        if (!signal.aborted) setInfo(data)
      }
    }
    load().catch(() => {
      if (!signal.aborted) setFailure('network')
    })
    return () => controller.abort()
  }, [base, access, diagram])

  if (info && draft) {
    return (
      <LocalEditor
        info={info}
        draft={draft}
        page={page}
        switchTo={(index) => {
          setDraft(undefined)
          setPage(index)
        }}
      />
    )
  }

  return (
    <main className="flex h-dvh flex-col">
      <header className="toolbar">
        <Brand />
        <span className="ml-auto text-sm text-gray-500">Shared link</span>
      </header>
      {failure === 'network' ? (
        <div className="center flex-1 p-5 text-center" role="alert">
          Could not load this link.
          <button className="btn" onClick={() => location.reload()}>
            Retry
          </button>
        </div>
      ) : failure === 'missing' ? (
        <div className="center flex-1">This link is invalid, expired or revoked.</div>
      ) : access === null ? (
        <Unlock token={token} open={setAccess} expired={() => setFailure('missing')} />
      ) : info && !info.diagrams.length ? (
        <div className="center p-5 text-center">
          <h2 className="wrap-anywhere">{info.title}</h2>
          {info.description && (
            <p className="max-w-prose whitespace-pre-wrap wrap-anywhere text-gray-600">
              {info.description}
            </p>
          )}
          This blueprint is empty.
        </div>
      ) : (
        <div className="center flex-1" role="status">
          Opening diagram…
        </div>
      )}
    </main>
  )
}
