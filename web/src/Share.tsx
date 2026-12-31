import { useRef, useState } from 'react'
import { Check, Copy, Link2, LockKeyhole } from 'lucide-react'
import { api, displayDate, type Link, type Target } from './api'
import { Modal, PasswordField } from './Common'

const presets = ['Never', '1 day', '7 days', '30 days', '3 months', '1 year'] as const
type Preset = (typeof presets)[number]

// datetime-local expects wall-clock time, including the offset on the chosen date.
function localTime(date: Date) {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16)
}

function expiration(preset: Preset) {
  if (preset === 'Never') return ''
  const date = new Date()
  if (preset === '3 months' || preset === '1 year') {
    // Clamp to the last day of the destination month (including leap years).
    const day = date.getDate()
    date.setMonth(date.getMonth() + (preset === '3 months' ? 3 : 12), 1)
    const last = new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate()
    date.setDate(Math.min(day, last))
  } else {
    date.setDate(date.getDate() + parseInt(preset, 10))
  }
  return localTime(date)
}

export function Share({
  target,
  links,
  close,
  refresh,
  ask,
}: {
  target: Target
  links: Link[]
  close: () => void
  refresh: () => Promise<void>
  ask: (l: Link) => Promise<boolean>
}) {
  const expiryInput = useRef<HTMLInputElement>(null)
  const [preset, setPreset] = useState<Preset | null>('Never')
  const [description, setDescription] = useState('')
  const [password, setPassword] = useState('')
  const [created, setCreated] = useState<{ url: string; link: Link }>()
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  async function create() {
    setError('')
    const expires = expiryInput.current!.value
    const time = expires ? new Date(expires) : null
    if (time && (!Number.isFinite(time.getTime()) || time.getTime() <= Date.now())) {
      setError('Choose a future date and time or select Never.')
      return
    }
    // A clock change can skip the chosen local time. Avoid silently moving the expiry.
    if (time && localTime(time) !== expires) {
      setError('That time does not exist in your time zone. Choose another time.')
      return
    }
    setBusy(true)
    try {
      const result = await api<{ url: string; link: Link }>('/api/links', {
        target: target.id,
        includeSource: true,
        expires: time ? Math.floor(time.getTime() / 1000) : null,
        password: password || undefined,
        description: description.trim(),
      })
      setCreated(result)
      setCopied(false)
      setPassword('')
      setDescription('')
      setPreset('Never')
      await refresh()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal
      title={created ? 'Link ready' : 'Share ' + ('members' in target ? 'blueprint' : 'diagram')}
      close={close}
    >
      <h3 className="truncate font-semibold">{target.title}</h3>
      <p className="mt-1 mb-5 text-sm text-gray-500">
        Anyone with access can edit and download a copy. Your originals stay unchanged.
        {'members' in target
          ? ' Includes every diagram in this blueprint, even ones added later.'
          : ''}
        {('members' in target || target.kind === 'drawio') &&
          ' All pages and hidden layers are included.'}
      </p>
      {!created ? (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void create()
          }}
        >
          <fieldset disabled={busy} className="min-w-0 space-y-4">
            <div>
              <label htmlFor="share-expires">
                Expires at <span className="font-normal text-gray-500">(local time)</span>
              </label>
              <input
                id="share-expires"
                className="field mt-1.5"
                type="datetime-local"
                ref={expiryInput}
                min={localTime(new Date())}
                onBlur={(e) => {
                  if (e.target.validity.badInput) setPreset(null)
                }}
                onChange={(e) => {
                  setPreset(e.target.value || e.target.validity.badInput ? null : 'Never')
                  setError('')
                }}
              />
              <div className="expiry-presets" role="group" aria-label="Expiration shortcuts">
                {presets.map((value) => (
                  <button
                    type="button"
                    key={value}
                    aria-pressed={preset === value}
                    onClick={() => {
                      // An incomplete date reports an empty value. Explicitly clear it for Never.
                      expiryInput.current!.value = expiration(value)
                      setPreset(value)
                      setError('')
                    }}
                  >
                    {value}
                  </button>
                ))}
              </div>
            </div>
            <div>
              <label htmlFor="share-password">
                Password <span className="font-normal text-gray-500">(optional)</span>
              </label>
              <PasswordField
                id="share-password"
                autoComplete="new-password"
                value={password}
                placeholder="Anyone with the link"
                onChange={(e) => setPassword(e.target.value)}
              />
            </div>
            <div>
              <label htmlFor="share-description">
                Description <span className="font-normal text-gray-500">(optional)</span>
              </label>
              <textarea
                id="share-description"
                className="field mt-1.5 h-auto! resize-y"
                rows={2}
                placeholder="Add a note for viewers"
                maxLength={500}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
              />
            </div>
            <div className="flex items-center justify-end gap-2">
              <button type="button" className="btn" onClick={close}>
                Cancel
              </button>
              <button className="btn primary">
                <Link2 />
                Create link
              </button>
            </div>
          </fieldset>
        </form>
      ) : (
        <>
          <div className="flex items-center gap-2">
            <input
              aria-label="Share URL"
              className="field"
              readOnly
              value={created.url}
              onFocus={(e) => e.target.select()}
            />
            <button
              className="btn primary"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(created.url)
                  setCopied(true)
                  setError('')
                } catch {
                  setError('Select the link and copy it manually.')
                }
              }}
            >
              {copied ? <Check /> : <Copy />}
              {copied ? 'Copied' : 'Copy'}
            </button>
          </div>
          <p className="mt-2 text-sm text-gray-500">
            Copy it now. The full URL is shown only once.
            {created.link.protected && ' Send the password separately.'}
          </p>
        </>
      )}
      {error && (
        <div role="alert" className="warning mt-3 rounded-lg">
          {error}
        </div>
      )}
      {links.length > 0 && <h3 className="mt-5 text-sm font-semibold">Shared links</h3>}
      {links.map((l) => (
        <LinkRow
          key={l.id}
          link={l}
          title={'Created ' + displayDate(l.created)}
          revoke={async () => {
            if ((await ask(l)) && l.id === created?.link.id) setCreated(undefined)
          }}
        />
      ))}
    </Modal>
  )
}

export function LinkRow({
  title,
  link,
  revoke,
}: {
  title: string
  link: Link
  revoke: () => void
}) {
  return (
    <div className="link-row">
      {link.protected ? (
        <LockKeyhole size={17} aria-label="Password protected" />
      ) : (
        <Link2 size={17} />
      )}
      <div className="min-w-0 flex-1">
        <strong className="block truncate">{title}</strong>
        {link.description && (
          <p className="truncate text-sm text-gray-600" title={link.description}>
            {link.description}
          </p>
        )}
        <span className="text-xs text-gray-500">
          {link.protected && 'Password protected · '}
          {link.expires
            ? (link.expires * 1000 > Date.now() ? 'Expires ' : 'Expired ') +
              displayDate(link.expires)
            : 'Never expires'}
        </span>
      </div>
      <button className="btn danger" onClick={revoke}>
        Revoke
      </button>
    </div>
  )
}
