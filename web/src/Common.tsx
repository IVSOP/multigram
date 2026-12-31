import { useEffect, useRef, useState, type InputHTMLAttributes, type ReactNode } from 'react'
import { X, ArrowRight, LockKeyhole, Eye, EyeOff } from 'lucide-react'
import { kinds, tools, type Kind } from './api'

export function Brand() {
  return (
    <div className="brand">
      <svg width="32" height="32" viewBox="0 0 32 32" fill="none" aria-hidden="true">
        <path
          d="M3 11 15 4a2 2 0 0 1 2 0l12 7v12l-6 3.5V14.6l-7-4.1-7 4.1v11.9L3 23Z"
          fill="#6248ea"
        />
        <path d="m3 11 6 3.6v11.9L3 23Z" fill="#a590ff" />
        <path d="m16 13 5 3v11l-5 3-5-3V16Z" fill="#8670ff" />
        <path d="m16 13 5 3v11l-5 3Z" fill="#4a32ba" />
      </svg>
      Multigram
    </div>
  )
}

export function Sample({ kind }: { kind: Kind }) {
  return (
    <svg viewBox="0 0 280 148" fill="none" className={'sample ' + kind} aria-hidden="true">
      {kind === 'drawio' ? (
        <g strokeWidth="1.7" strokeLinejoin="round">
          <path d="M54 74h42m42 0h19q7 0 7-7V42q0-6 7-6h27m-34 31v41q0 6 6 6h27" stroke="#958274" />
          <path d="m91 70 5 4-5 4m102-46 5 4-5 4m0 70 5 4-5 4" stroke="#958274" />
          <rect x="22" y="62" width="50" height="24" rx="12" fill="#fff" stroke="#968175" />
          <path d="m118 50 24 24-24 24-24-24Z" fill="#ffdcaf" stroke="#ea823a" />
          <rect x="198" y="22" width="58" height="28" rx="5" stroke="#ea823a" fill="#ffead2" />
          <rect x="198" y="100" width="58" height="28" rx="5" fill="#fff" stroke="#968175" />
          <path
            d="M36 74h22m156-38h26m-26 78h26"
            stroke="#af8972"
            strokeWidth="3"
            strokeLinecap="round"
          />
        </g>
      ) : kind === 'excalidraw' ? (
        <g stroke="#52498c" strokeLinecap="round" strokeLinejoin="round" strokeWidth="2">
          <path d="M42 54 100 31l23 41-62 21Z" fill="#d9ceff" />
          <path d="m45 55 56-23 23 39-63 23Z" />
          <path d="M135 39c37-20 56-6 68 19l-15-9m15 9 2-17" />
          <path d="M164 95q-1-26 31-23t36 23q-1 22-38 24t-29-24Z" fill="#fff" />
          <path d="M163 99c-5-25 34-34 56-23s11 37-6 40" />
          <path d="M150 109q-38 25-63-4l4 15m-4-15 17 2M65 66l27-11m-20 18 18-7m95 27 23-1m-21 8 12-1" />
        </g>
      ) : (
        <g stroke="#237f77" strokeWidth="1.7" strokeLinecap="round">
          <rect x="105" y="16" width="70" height="26" rx="6" fill="#adede0" />
          <path d="M140 42v46m0-26H56q-6 0-6 6v20m90-26h84q6 0 6 6v20M46 83l4 5 4-5m82 0 4 5 4-5m82 0 4 5 4-5" />
          {[50, 140, 230].map((x) => (
            <g key={x}>
              <rect x={x - 31} y="93" width="62" height="31" rx="6" fill="#fff" />
              <path d={`M${x - 12} 109h24`} stroke="#96c7c1" strokeWidth="3" />
            </g>
          ))}
          <path d="M126 29h28" strokeWidth="3" />
        </g>
      )}
    </svg>
  )
}

export function Starters({ select }: { select: (kind: Kind) => void }) {
  return (
    <div className="starters">
      {kinds.map((k) => (
        <button key={k} className="starter" onClick={() => select(k)}>
          <div className={'art dots ' + k}>
            <Sample kind={k} />
          </div>
          <div className="flex items-center justify-between p-4 text-left">
            <div>
              <strong>{tools[k].name}</strong>
              <p className="mt-1 text-xs text-gray-500">{tools[k].hint}</p>
            </div>
            <ArrowRight size={17} />
          </div>
        </button>
      ))}
    </div>
  )
}

export function SignIn() {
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

export function Modal({
  title,
  children,
  close,
  wide = false,
}: {
  title: string
  children: ReactNode
  close: () => void
  wide?: boolean
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const el = dialog.current!
    el.showModal()
    return () => el.close()
  }, [])
  return (
    <dialog
      ref={dialog}
      className={wide ? 'wide' : ''}
      onCancel={close}
      aria-label={title}
      onClick={(e) => {
        if (e.target === dialog.current) close()
      }}
    >
      <div className="p-6">
        <div className="mb-5 flex items-center justify-between">
          <h2>{title}</h2>
          <button className="icon" aria-label="Close" onClick={close}>
            <X />
          </button>
        </div>
        {children}
      </div>
    </dialog>
  )
}

export function PasswordField(props: InputHTMLAttributes<HTMLInputElement>) {
  const [visible, setVisible] = useState(false)
  return (
    <div className="relative mt-1.5">
      <input
        {...props}
        className="field pr-11!"
        type={visible ? 'text' : 'password'}
        maxLength={256}
      />
      <button
        type="button"
        className="icon absolute top-1 right-1"
        aria-label={visible ? 'Hide password' : 'Show password'}
        onClick={() => setVisible(!visible)}
      >
        {visible ? <EyeOff /> : <Eye />}
      </button>
    </div>
  )
}
