import { createRoot } from 'react-dom/client'
import { useEffect, useState } from 'react'
import { api, ApiError, type Home, type Draft } from './api'
import { ArrowRight, LockKeyhole } from 'lucide-react'
import { Brand, Sample } from './Common'
import LibraryView from './Library'
import Editor from './Editor'
import type { ImportBatch } from './Import'
import './styles.css'

Object.assign(window, { EXCALIDRAW_ASSET_PATH: '/excalidraw/' })

function SignIn() {
  const local = import.meta.env.DEV && import.meta.env.VITE_DEV_ORIGIN
  return (
    <main className="center dots min-h-dvh p-5">
      <div className="signin">
        <Brand />
        <div className="login-art dots excalidraw">
          <Sample kind="excalidraw" />
        </div>
        <h1>Your diagram library</h1>
        <p className="my-3 text-gray-500">
          Create diagrams, organize blueprints and share your work.
        </p>
        {local && (
          <p className="mt-4 rounded-lg bg-violet-50 p-3 text-sm text-violet-950">
            Use <strong>alice@example.test</strong> or <strong>bob@example.test</strong> with
            password <strong>multigram</strong>.
          </p>
        )}
        <a className="btn primary mt-6 w-full" href="/auth/login">
          <LockKeyhole />
          {local ? 'Sign in locally' : 'Sign in with Authentik'}
          <ArrowRight className="ml-auto" />
        </a>
      </div>
    </main>
  )
}

function App() {
  const [home, setHome] = useState<Home | null>()
  const [draft, setDraft] = useState<Draft>()
  const [batch, setBatch] = useState<ImportBatch>()
  const [error, setError] = useState('')
  async function refresh() {
    try {
      setHome(await api<Home>('/api/library'))
      setError('')
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) setHome(null)
      else setError((e as Error).message)
    }
  }
  useEffect(() => {
    void refresh()
  }, [])
  if (error)
    return (
      <main className="center">
        {error}
        <button className="btn" onClick={refresh}>
          Retry
        </button>
      </main>
    )
  if (home === undefined) return <div className="center">Loading…</div>
  if (home === null) return <SignIn />
  if (draft)
    return (
      <Editor
        draft={draft}
        base={home.drawio}
        remaining={batch?.files.length ?? 0}
        close={(next) => {
          if (!next) setBatch(undefined)
          void refresh()
          setDraft(undefined)
        }}
      />
    )
  return (
    <LibraryView
      home={home}
      refresh={refresh}
      edit={setDraft}
      batch={batch}
      setBatch={setBatch}
      logout={async () => {
        try {
          const endpoint = await api<string | null>('/auth/logout', undefined, 'POST')
          setHome(null)
          if (endpoint) window.location.replace(endpoint)
        } catch {
          setError('Could not sign out')
        }
      }}
    />
  )
}
createRoot(document.getElementById('root')!).render(<App />)
