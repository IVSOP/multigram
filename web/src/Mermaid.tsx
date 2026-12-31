import { useEffect, useState } from 'react'
import mermaid from 'mermaid'
import { rasterize, type EditorProps } from './EditorCanvas'

mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', theme: 'default' })
let serial = 0
async function render(code: string) {
  const { svg } = await mermaid.render('diagram' + ++serial, code)
  const doc = new DOMParser().parseFromString(svg, 'image/svg+xml')
  const root = doc.documentElement
  const box = root.getAttribute('viewBox')?.split(/[ ,]+/).map(Number)
  if (box && box.length === 4) {
    root.setAttribute('width', String(Math.ceil(box[2])))
    root.setAttribute('height', String(Math.ceil(box[3])))
  }
  return (
    'data:image/svg+xml;charset=utf-8,' +
    encodeURIComponent(new XMLSerializer().serializeToString(root))
  )
}
export default function Mermaid({ draft, capture, change }: EditorProps) {
  const [code, setCode] = useState(
    draft.source ||
      'flowchart LR\n    A[Idea] --> B{Ready?}\n    B -->|Yes| C[Build]\n    B -->|No| D[Refine]\n    D --> B',
  )
  const [url, setUrl] = useState('')
  const [error, setError] = useState('')
  useEffect(() => {
    let live = true
    const timeout = setTimeout(
      () =>
        render(code)
          .then((result) => {
            if (live) {
              setUrl(result)
              setError('')
            }
          })
          .catch((e) => {
            if (live) setError(e.message || 'Check your syntax')
          }),
      230,
    )
    capture.current = async (includePreview) => ({
      source: code,
      preview: includePreview ? await rasterize(await render(code)) : undefined,
    })
    return () => {
      live = false
      clearTimeout(timeout)
      capture.current = null
    }
  }, [code, capture])
  return (
    <section className="grid h-full grid-rows-2 md:grid-cols-[35%_1fr] md:grid-rows-1">
      <div className="flex flex-col border-r border-gray-200 bg-white">
        <div className="p-4 text-sm font-semibold">Mermaid source</div>
        <textarea
          className="min-h-0 flex-1 resize-none border-t border-gray-100 p-5 font-mono text-sm leading-7 outline-none"
          spellCheck={false}
          aria-label="Mermaid source"
          value={code}
          onChange={(e) => {
            change()
            setCode(e.target.value)
          }}
        />
      </div>
      <div className="dots grid place-items-center overflow-auto p-6">
        {error ? (
          <pre className="warning whitespace-pre-wrap">{error}</pre>
        ) : (
          url && <img src={url} alt="Diagram preview" className="w-full max-w-4xl" />
        )}
      </div>
    </section>
  )
}
