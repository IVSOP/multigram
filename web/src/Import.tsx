import { useEffect, useRef, useState } from 'react'
import { FileUp, LoaderCircle, Upload } from 'lucide-react'
import { kinds, tools, type Blueprint, type Draft, type Kind } from './api'
import { Modal } from './Common'
import { readDiagram, validateSource } from './importDiagram'

export interface ImportBatch {
  files: File[]
  blueprint?: Blueprint
}
export interface ImportProps {
  batch?: ImportBatch
  setBatch: (batch: ImportBatch | undefined) => void
  edit: (draft: Draft) => void
}

function remaining(batch: ImportBatch) {
  return batch.files.length > 1 ? { ...batch, files: batch.files.slice(1) } : undefined
}

function ReadFile({
  batch,
  setBatch,
  edit,
  maxDiagramMiB,
}: ImportProps & { batch: ImportBatch; maxDiagramMiB: number }) {
  const file = batch.files[0]
  const [unrecognized, setUnrecognized] = useState<Pick<Draft, 'title' | 'source'>>()
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    readDiagram(file, maxDiagramMiB).then(
      ({ title, source, kind }) => {
        if (!active) return
        if (!kind) {
          setUnrecognized({ title, source })
          return
        }
        edit({ title, source, kind, blueprint: batch.blueprint?.id })
        setBatch(remaining(batch))
      },
      (e: Error) => {
        if (active) setError(e.message)
      },
    )
    return () => {
      active = false
    }
  }, [batch, file, edit, setBatch, maxDiagramMiB])

  function choose(kind: Kind) {
    if (!unrecognized) return
    try {
      validateSource(kind, unrecognized.source)
      edit({ ...unrecognized, kind, blueprint: batch.blueprint?.id })
      setBatch(remaining(batch))
    } catch (e) {
      setError((e as Error).message)
    }
  }

  return (
    <>
      <p className="truncate font-medium" title={file.name}>
        {file.name}
      </p>
      {unrecognized ? (
        <>
          <p className="subtitle">We couldn’t identify this file. Which editor should open it?</p>
          <div className="my-4 flex flex-wrap gap-2">
            {kinds.map((kind) => (
              <button className="btn" key={kind} onClick={() => choose(kind)}>
                {tools[kind].name}
              </button>
            ))}
          </div>
        </>
      ) : (
        !error && (
          <p className="mt-3 flex items-center gap-2 text-sm" role="status">
            <LoaderCircle className="animate-spin" size={16} /> Reading file…
          </p>
        )
      )}
      {error && (
        <p className="warning my-3 rounded-lg" role="alert">
          {error}
        </p>
      )}
      {(error || unrecognized) && (
        <button
          className="btn mt-2"
          onClick={() => setBatch(remaining(batch) ?? { ...batch, files: [] })}
        >
          {batch.files.length > 1 ? 'Skip file' : 'Choose another file'}
        </button>
      )}
    </>
  )
}

export default function Import({
  batch,
  setBatch,
  edit,
  blueprint,
  blocked,
  maxDiagramMiB,
}: ImportProps & { blueprint?: Blueprint; blocked: boolean; maxDiagramMiB: number }) {
  const input = useRef<HTMLInputElement>(null)
  const [dragging, setDragging] = useState(false)
  useEffect(() => {
    let depth = 0
    const enabled = !blocked && !batch?.files.length
    function drag(event: DragEvent) {
      const transfer = event.dataTransfer
      if (!transfer?.types.includes('Files')) return
      event.preventDefault()
      transfer.dropEffect = enabled ? 'copy' : 'none'
      if (!enabled) return
      if (event.type === 'dragenter') depth++
      setDragging(true)
    }
    function leave() {
      if (--depth <= 0) {
        depth = 0
        setDragging(false)
      }
    }
    function drop(event: DragEvent) {
      const transfer = event.dataTransfer
      if (!transfer?.types.includes('Files')) return
      event.preventDefault()
      depth = 0
      setDragging(false)
      if (enabled && transfer.files.length)
        setBatch({ files: Array.from(transfer.files), blueprint: batch?.blueprint ?? blueprint })
    }
    window.addEventListener('dragenter', drag)
    window.addEventListener('dragover', drag)
    window.addEventListener('dragleave', leave)
    window.addEventListener('drop', drop)
    return () => {
      window.removeEventListener('dragenter', drag)
      window.removeEventListener('dragover', drag)
      window.removeEventListener('dragleave', leave)
      window.removeEventListener('drop', drop)
    }
  }, [batch, blueprint, blocked, setBatch])
  return (
    <>
      <button className="btn" onClick={() => setBatch({ files: [], blueprint })}>
        <Upload /> Import
      </button>
      {dragging && !batch && (
        <div className="pointer-events-none fixed inset-0 z-30 grid place-items-center bg-indigo-950/25 p-5 backdrop-blur-xs">
          <div role="status" className="max-w-full rounded-2xl bg-white p-2 shadow-xl">
            <div className="import-zone active">
              <FileUp size={32} />
              <strong>Drop to import diagrams</strong>
              <span className="max-w-full truncate text-sm">
                {blueprint?.title ?? 'All diagrams'}
              </span>
            </div>
          </div>
        </div>
      )}
      {batch && (
        <Modal title="Import diagrams" close={() => setBatch(undefined)}>
          {batch.files.length ? (
            <ReadFile
              key={batch.files.length}
              batch={batch}
              edit={edit}
              setBatch={setBatch}
              maxDiagramMiB={maxDiagramMiB}
            />
          ) : (
            <>
              <input
                ref={input}
                type="file"
                hidden
                multiple
                onChange={(e) => {
                  const files = Array.from(e.currentTarget.files ?? [])
                  if (files.length) setBatch({ ...batch, files })
                }}
              />
              <button
                aria-label="Browse files"
                className={'import-zone' + (dragging ? ' active' : '')}
                onClick={() => input.current?.click()}
              >
                <FileUp size={32} />
                <strong>Drop diagrams here</strong>
                <span className="text-sm text-gray-500">
                  draw.io, Excalidraw or Mermaid · {maxDiagramMiB} MiB per file
                </span>
                <span className="btn mt-2">Browse files</span>
              </button>
              <p className="subtitle">
                Each file opens in its editor as a draft. Save to add it to{' '}
                <strong className="break-all">{batch.blueprint?.title ?? 'All diagrams'}</strong>.
              </p>
            </>
          )}
        </Modal>
      )}
    </>
  )
}
