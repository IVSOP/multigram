import { useEffect, useState } from 'react'
import {
  ArrowRight,
  LockKeyhole,
  ZoomIn,
  ZoomOut,
  ChevronLeft,
  ChevronRight,
  Eye,
} from 'lucide-react'
import { api, ApiError } from './api'
import { Brand, PasswordField } from './Common'

type Shared = { title: string; description?: string; diagrams: { title: string; id: string }[] }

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

export function Viewer({ token }: { token: string }) {
  const [info, setInfo] = useState<Shared>()
  const [failure, setFailure] = useState<'missing' | 'network'>()
  const [page, setPage] = useState(0)
  const [zoom, setZoom] = useState(1)
  // The token is scoped to this link and kept in this tab's memory only.
  const [access, setAccess] = useState<string | null>('')
  const [preview, setPreview] = useState<{ id: string; url: string }>()
  const base = '/api/share/' + encodeURIComponent(token)
  const d = info?.diagrams[page]
  useEffect(() => {
    if (access === null) return
    const controller = new AbortController()
    const { signal } = controller
    let image: string | undefined
    async function load() {
      const res = await fetch(d ? base + '/' + d.id : base, {
        headers: access ? { 'X-Share-Access': access } : {},
        signal,
      })
      if (signal.aborted) return
      if (res.status === 401) {
        setInfo(undefined)
        setPreview(undefined)
        setPage(0)
        setAccess(null)
        return
      }
      if (res.status === 404) {
        setFailure('missing')
        return
      }
      if (!res.ok) throw Error()
      if (d) {
        const blob = await res.blob()
        if (signal.aborted) return
        image = URL.createObjectURL(blob)
        setPreview({ id: d.id, url: image })
      } else {
        const data: Shared = await res.json()
        if (!signal.aborted) setInfo(data)
      }
    }
    load().catch(() => {
      if (!signal.aborted) setFailure('network')
    })
    return () => {
      controller.abort()
      if (image) URL.revokeObjectURL(image)
    }
  }, [base, access, d])
  const move = (delta: number) => {
    setPreview(undefined)
    setZoom(1)
    setPage(page + delta)
  }
  return (
    <div className="flex h-dvh flex-col">
      <header className="toolbar">
        <Brand />
        <span className="ml-auto flex items-center gap-2 text-sm text-gray-500">
          <Eye size={16} />
          View only
        </span>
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
      ) : !info ? (
        <div className="center">Loading…</div>
      ) : !d ? (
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
        <>
          <div className="flex flex-wrap items-center justify-between gap-3 p-5">
            <div>
              {info.title !== d.title && (
                <p className="text-sm wrap-anywhere text-gray-500">{info.title}</p>
              )}
              <h2 className="wrap-anywhere">{d.title}</h2>
              {info.description && (
                <p className="mt-1 max-h-24 max-w-prose overflow-auto whitespace-pre-wrap wrap-anywhere text-sm text-gray-600">
                  {info.description}
                </p>
              )}
            </div>
            <div className="flex items-center gap-2 text-sm">
              {info.diagrams.length > 1 && (
                <>
                  <button
                    className="icon"
                    disabled={!page}
                    aria-label="Previous"
                    onClick={() => move(-1)}
                  >
                    <ChevronLeft />
                  </button>
                  {page + 1} / {info.diagrams.length}
                  <button
                    className="icon"
                    disabled={page === info.diagrams.length - 1}
                    aria-label="Next"
                    onClick={() => move(1)}
                  >
                    <ChevronRight />
                  </button>
                </>
              )}
              <button
                className="icon"
                onClick={() => setZoom(Math.max(0.5, zoom - 0.5))}
                aria-label="Zoom out"
              >
                <ZoomOut />
              </button>
              <button onClick={() => setZoom(1)}>{zoom * 100}%</button>
              <button
                className="icon"
                onClick={() => setZoom(Math.min(5, zoom + 0.5))}
                aria-label="Zoom in"
              >
                <ZoomIn />
              </button>
            </div>
          </div>
          <div className="dots min-h-0 flex-1 overflow-auto">
            <div
              className="grid min-h-full min-w-full place-items-center p-8"
              style={{ width: zoom * 100 + '%', height: zoom * 100 + '%' }}
            >
              {preview?.id === d.id ? (
                <img
                  key={d.id}
                  className="h-full w-full min-h-0 object-contain"
                  src={preview.url}
                  alt={d.title}
                  onError={() => setFailure('network')}
                />
              ) : (
                <p role="status">Loading preview…</p>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  )
}
