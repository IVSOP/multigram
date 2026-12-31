import type { Kind } from './api'

function isDrawing(source: string) {
  const xml = new DOMParser().parseFromString(source.trim(), 'application/xml')
  return (
    ['mxfile', 'mxGraphModel'].includes(xml.documentElement.nodeName) &&
    !xml.querySelector('parsererror')
  )
}

function isSketch(source: string) {
  try {
    const scene = JSON.parse(source)
    return (
      (!scene?.type || scene.type === 'excalidraw') &&
      Array.isArray(scene?.elements) &&
      scene.elements.every(
        (element: unknown) =>
          element !== null &&
          typeof element === 'object' &&
          'type' in element &&
          typeof element.type === 'string',
      )
    )
  } catch {
    return false
  }
}

export function validateSource(kind: Kind, source: string) {
  if (kind === 'drawio' && !isDrawing(source))
    throw Error('Invalid draw.io XML. Choose a .drawio or .xml file.')
  if (kind === 'excalidraw' && !isSketch(source))
    throw Error('Invalid Excalidraw scene. Choose a .excalidraw or .json file.')
}

async function detectKind(name: string, source: string): Promise<Kind | undefined> {
  const first = source.trimStart()[0]
  if (first === '<') return 'drawio'
  if (first === '{') return 'excalidraw'
  // An incomplete Mermaid draft can still be fixed in the text editor.
  if (/\.(mmd|mermaid)$/i.test(name)) return 'mermaid'
  const { detectType } = await import('mermaid')
  try {
    if (detectType(source)) return 'mermaid'
  } catch {
    // Mermaid throws on unrecognized text.
  }
  if (/\.(drawio|xml)$/i.test(name)) return 'drawio'
  if (/\.(excalidraw|json)$/i.test(name)) return 'excalidraw'
}

export async function readDiagram(file: File, maxDiagramMiB: number) {
  if (file.size > maxDiagramMiB * 1024 * 1024)
    throw Error(`The maximum file size is ${maxDiagramMiB} MiB.`)
  const bytes = await file.arrayBuffer()
  let source: string
  try {
    source = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw Error('Choose an editable diagram source file in UTF-8.')
  }
  if (source.includes('\0')) throw Error('Choose an editable diagram source file in UTF-8.')
  if (!source.trim()) throw Error('This file is empty.')
  const title =
    file.name
      .replace(/\.[^.]+$/, '')
      .trim()
      .slice(0, 120) || 'Untitled diagram'
  const kind = await detectKind(file.name, source)
  if (kind) validateSource(kind, source)
  return { title, source, kind }
}
