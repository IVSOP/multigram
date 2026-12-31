import { useEffect, useRef, useState } from 'react'
import {
  Plus,
  PanelsTopLeft,
  Layers,
  Link2,
  LogOut,
  ChevronRight,
  Search,
  Share2,
  Trash2,
  Folder,
  Menu,
  Clock,
  Settings2,
  X,
} from 'lucide-react'
import {
  api,
  displayDate,
  kinds,
  tools,
  type Blueprint,
  type Diagram,
  type Home,
  type Kind,
  type Link,
  type Target,
} from './api'
import { Brand, Modal, Starters } from './Common'
import Import, { type ImportProps } from './Import'
import { Share, LinkRow } from './Share'

function AlbumForm({
  group,
  diagrams,
  save,
  close,
}: {
  group?: Blueprint
  diagrams: Diagram[]
  save: (title: string, members: string[]) => Promise<void>
  close: () => void
}) {
  const [title, setTitle] = useState(group?.title ?? '')
  const [members, setMembers] = useState(group?.members ?? [])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  return (
    <Modal title={group ? 'Edit blueprint' : 'New blueprint'} close={close}>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          setBusy(true)
          save(title, members).catch((e) => {
            setError(e.message)
            setBusy(false)
          })
        }}
      >
        <label>
          Blueprint name
          <input
            autoFocus
            className="field mt-2"
            required
            maxLength={120}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="e.g. Home network"
          />
        </label>
        <p className="mt-6 mb-2 text-sm font-medium">Diagrams · {members.length} selected</p>
        <div className="max-h-64 overflow-auto">
          {!diagrams.length && <p className="text-sm text-gray-500">You can add diagrams later.</p>}
          {diagrams.map((d) => (
            <label key={d.id} className="check-row">
              <input
                type="checkbox"
                checked={members.includes(d.id)}
                onChange={(e) =>
                  setMembers(
                    e.target.checked ? [...members, d.id] : members.filter((m) => m !== d.id),
                  )
                }
              />
              <img
                className="h-10 w-14 rounded border border-gray-200 object-contain"
                src={'/api/preview/' + d.id}
                alt=""
              />
              <span className="truncate">{d.title}</span>
            </label>
          ))}
        </div>
        {error && <div className="warning">{error}</div>}
        <button className="btn primary mt-5 w-full" disabled={!title.trim() || busy}>
          {group ? 'Save changes' : 'Create blueprint'}
        </button>
      </form>
    </Modal>
  )
}

interface Props extends ImportProps {
  home: Home
  refresh: () => Promise<void>
  logout: () => void
}
export default function LibraryView({ home, refresh, edit, logout, batch, setBatch }: Props) {
  const { diagrams, blueprints, links } = home.library
  const [view, setView] = useState(location.hash.slice(1) || 'library')
  const [filter, setFilter] = useState('all')
  const [search, setSearch] = useState('')
  const [modal, setModal] = useState<'new' | 'album' | 'editAlbum' | Target>()
  const [drawer, setDrawer] = useState(false)
  const [error, setError] = useState('')
  const searchBox = useRef<HTMLInputElement>(null)
  const group = blueprints.find((b) => b.id === view)
  const albums = view === 'blueprints'
  const sharing = view === 'links'
  const title = group?.title ?? (albums ? 'Blueprints' : sharing ? 'Shared links' : 'All diagrams')
  const all = [...diagrams, ...blueprints]
  const matches = (s: string) => s.toLowerCase().includes(search.trim().toLowerCase())
  const items: Target[] = (
    albums
      ? blueprints
      : diagrams.filter(
          (d) =>
            (!group || group.members.includes(d.id)) && (filter === 'all' || filter === d.kind),
        )
  ).filter((d) => matches(d.title))
  const visibleLinks = links.filter(
    (l) => matches(all.find((d) => d.id === l.target)?.title ?? '') || matches(l.description ?? ''),
  )
  useEffect(() => {
    function navigate() {
      setView(location.hash.slice(1) || 'library')
      setDrawer(false)
      setSearch('')
      setFilter('all')
      setError('')
    }
    function shortcut(e: KeyboardEvent) {
      if (e.key === '/' && !modal && !batch && document.activeElement === document.body) {
        e.preventDefault()
        searchBox.current?.focus()
      }
    }
    window.addEventListener('hashchange', navigate)
    window.addEventListener('keydown', shortcut)
    return () => {
      window.removeEventListener('hashchange', navigate)
      window.removeEventListener('keydown', shortcut)
    }
  }, [modal, batch])
  const close = () => setModal(undefined)
  function fail(e: Error) {
    close()
    setError(e.message)
  }
  async function open(d: Diagram) {
    try {
      const data = await api<{ diagram: Diagram; source: string }>('/api/diagrams/' + d.id)
      edit({ ...data, title: data.diagram.title, kind: d.kind })
    } catch (e) {
      fail(e as Error)
    }
  }
  function create(kind: Kind) {
    edit({ kind, source: '', title: 'Untitled diagram', blueprint: group?.id })
  }
  async function saveGroup(title: string, members: string[]) {
    const existing = modal === 'editAlbum' ? group : undefined
    const saved = await api<Blueprint>('/api/blueprints', {
      id: existing?.id,
      title,
      members,
      revision: existing?.revision ?? 0,
    })
    await refresh()
    close()
    location.hash = saved.id
  }
  async function remove(d: Target) {
    if (
      !confirm(
        'Delete “' +
          d.title +
          '” and revoke its links?' +
          ('members' in d ? ' Its diagrams will be kept.' : ''),
      )
    )
      return
    try {
      await api('/api/items/' + d.id + '/' + d.revision, undefined, 'DELETE')
      if (group?.id === d.id) location.hash = 'blueprints'
      await refresh()
    } catch (e) {
      fail(e as Error)
    }
  }
  async function revoke(l: Link) {
    if (!confirm('Revoke this link for everyone?')) return false
    try {
      await api('/api/links/' + l.id, undefined, 'DELETE')
      await refresh()
      return true
    } catch (e) {
      fail(e as Error)
      return false
    }
  }
  return (
    <div className="shell">
      {drawer && (
        <button className="scrim" onClick={() => setDrawer(false)} aria-label="Close navigation" />
      )}
      <aside className={drawer ? 'shown' : ''}>
        <Brand />
        <nav onClick={() => setDrawer(false)}>
          <a href="#library" className={view === 'library' ? 'active' : ''}>
            <PanelsTopLeft />
            All diagrams<span>{diagrams.length}</span>
          </a>
          <a href="#blueprints" className={albums ? 'active' : ''}>
            <Layers />
            Blueprints<span>{blueprints.length}</span>
          </a>
          <a href="#links" className={sharing ? 'active' : ''}>
            <Link2 />
            Shared links
          </a>
        </nav>
        <div className="side-label">
          My blueprints
          <button
            aria-label="New blueprint"
            className="icon"
            onClick={() => {
              setDrawer(false)
              setModal('album')
            }}
          >
            <Plus />
          </button>
        </div>
        <nav className="grow overflow-y-auto" onClick={() => setDrawer(false)}>
          {blueprints.map((b) => (
            <a href={'#' + b.id} key={b.id} className={view === b.id ? 'active' : ''}>
              <Folder />
              <div className="truncate">{b.title}</div>
            </a>
          ))}
          {!blueprints.length && (
            <button className="side-create" onClick={() => setModal('album')}>
              Create a blueprint
            </button>
          )}
        </nav>
        <div className="profile">
          <div className="avatar">{home.user[0].toUpperCase()}</div>
          <span className="truncate">{home.user}</span>
          <button aria-label="Sign out" title="Sign out" onClick={logout} className="icon ml-auto">
            <LogOut />
          </button>
        </div>
      </aside>
      <main className="min-w-0">
        <header className="toolbar">
          <button className="icon md:hidden!" aria-label="Menu" onClick={() => setDrawer(true)}>
            <Menu />
          </button>
          <div className="hidden min-w-0 items-center gap-2 text-sm text-gray-500 sm:flex">
            <a href="#library">Library</a>
            <ChevronRight size={14} />
            <strong className="truncate text-gray-800">{title}</strong>
          </div>
          <div className="ml-auto flex gap-2">
            <Import
              batch={batch}
              setBatch={setBatch}
              edit={edit}
              blueprint={group}
              maxDiagramMiB={home.maxDiagramMiB}
              blocked={!!modal}
            />
            <button className="btn primary" onClick={() => setModal(albums ? 'album' : 'new')}>
              <Plus />
              {albums ? 'New blueprint' : 'New diagram'}
            </button>
          </div>
        </header>
        <section className="content">
          {error && (
            <div className="warning flex justify-between" role="alert">
              {error}
              <button onClick={() => setError('')}>
                <X size={16} />
              </button>
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-4">
            <h1 className="max-w-full break-words">{title}</h1>
            {group && (
              <div className="flex gap-2">
                <button className="btn" onClick={() => setModal('editAlbum')}>
                  <Settings2 />
                  Edit blueprint
                </button>
                <button className="btn" onClick={() => setModal(group)}>
                  <Share2 />
                  Share
                </button>
                <button
                  className="icon danger"
                  title="Delete blueprint"
                  aria-label="Delete blueprint"
                  onClick={() => remove(group)}
                >
                  <Trash2 />
                </button>
              </div>
            )}
          </div>
          {sharing && (
            <p className="subtitle">
              People with a link can edit and download copies. Your originals stay unchanged.
            </p>
          )}
          {albums && (
            <p className="subtitle">
              Group related diagrams into albums. A diagram can belong to several blueprints.
            </p>
          )}
          {!diagrams.length && !albums && !sharing ? (
            <>
              <p className="subtitle">Choose an editor to create your first diagram.</p>
              <Starters select={create} />
            </>
          ) : (
            <>
              <div className="filters">
                <label className="search">
                  <Search size={17} />
                  <input
                    ref={searchBox}
                    placeholder={
                      albums ? 'Search blueprints' : sharing ? 'Search links' : 'Search diagrams'
                    }
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                  />
                  <kbd>/</kbd>
                </label>
                {!sharing && !albums && (
                  <select
                    className="field w-auto!"
                    aria-label="Editor"
                    value={filter}
                    onChange={(e) => setFilter(e.target.value)}
                  >
                    <option value="all">All editors</option>
                    {kinds.map((k) => (
                      <option key={k} value={k}>
                        {tools[k].name}
                      </option>
                    ))}
                  </select>
                )}
              </div>
              {sharing ? (
                visibleLinks.map((l) => (
                  <LinkRow
                    key={l.id}
                    link={l}
                    title={all.find((d) => d.id === l.target)?.title ?? ''}
                    revoke={() => revoke(l)}
                  />
                ))
              ) : (
                <div className="cards">
                  {items.map((item) => {
                    const d = 'kind' in item ? item : undefined
                    const preview =
                      'members' in item ? diagrams.find((d) => item.members.includes(d.id)) : item
                    return (
                      <article className="card" key={item.id}>
                        <button
                          className="block w-full text-left"
                          onClick={() => (d ? open(d) : (location.hash = item.id))}
                        >
                          <div className="thumbnail dots">
                            {preview ? (
                              <img
                                loading="lazy"
                                src={'/api/preview/' + preview.id + '?v=' + preview.revision}
                                alt=""
                              />
                            ) : (
                              <Layers size={38} className="text-indigo-300" />
                            )}
                          </div>
                          <div className="px-4 pt-4">
                            <h3 className="truncate font-semibold">{item.title}</h3>
                          </div>
                        </button>
                        <div className="flex items-center gap-1 px-3 pb-3 pt-1.5">
                          {'members' in item ? (
                            <span className="tag">{item.members.length} diagrams</span>
                          ) : (
                            <span className={'tag ' + item.kind}>{tools[item.kind].name}</span>
                          )}
                          <span
                            className="ml-1 flex items-center gap-1 text-xs text-gray-500"
                            title={displayDate(item.updated)}
                          >
                            <Clock size={12} />
                            {new Date(item.updated * 1000).toLocaleDateString(undefined, {
                              month: 'short',
                              day: 'numeric',
                            })}
                          </span>
                          <button
                            className="icon ml-auto"
                            aria-label={'Share ' + item.title}
                            title="Share"
                            onClick={() => setModal(item)}
                          >
                            <Share2 />
                          </button>
                          <button
                            className="icon danger"
                            aria-label={'Delete ' + item.title}
                            title="Delete"
                            onClick={() => remove(item)}
                          >
                            <Trash2 />
                          </button>
                        </div>
                      </article>
                    )
                  })}
                </div>
              )}
              {!(sharing ? visibleLinks : items).length && (
                <div className="empty">
                  {search || filter !== 'all'
                    ? 'No matches found.'
                    : sharing
                      ? 'No links yet. Share a diagram or blueprint to create one.'
                      : albums
                        ? 'Create a blueprint to organize your diagrams.'
                        : 'Edit this blueprint to add diagrams.'}
                </div>
              )}
            </>
          )}
        </section>
      </main>
      {modal === 'new' && (
        <Modal wide title="New diagram" close={close}>
          <Starters select={create} />
        </Modal>
      )}
      {(modal === 'album' || modal === 'editAlbum') && (
        <AlbumForm
          group={modal === 'editAlbum' ? group : undefined}
          diagrams={diagrams}
          close={close}
          save={saveGroup}
        />
      )}
      {typeof modal === 'object' && (
        <Share
          target={modal}
          links={links.filter((l) => l.target === modal.id)}
          close={close}
          refresh={refresh}
          ask={revoke}
        />
      )}
    </div>
  )
}
