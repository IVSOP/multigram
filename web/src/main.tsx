import { createRoot } from 'react-dom/client'
import { useEffect, useState } from 'react'
import { api, ApiError, type Home, type Draft } from './api'
import { SignIn } from './Common'
import { Viewer } from './Viewer'
import LibraryView from './Library'
import Editor from './Editor'
import type { ImportBatch } from './Import'
import './styles.css'

Object.assign(window, { EXCALIDRAW_ASSET_PATH: '/excalidraw/' })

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
        const r = await fetch('/auth/logout', { method: 'POST' })
        if (r.ok) setHome(null)
        else setError('Could not sign out')
      }}
    />
  )
}
const key = location.pathname.match(/^\/share\/([^/]+)$/)?.[1]
createRoot(document.getElementById('root')!).render(key ? <Viewer token={key} /> : <App />)
