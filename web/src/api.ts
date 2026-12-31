export type Kind = 'drawio' | 'mermaid' | 'excalidraw'
export interface Item {
  id: string
  title: string
  revision: number
  updated: number
}
export interface Diagram extends Item {
  kind: Kind
}
export interface Blueprint extends Item {
  members: string[]
}
export type Target = Diagram | Blueprint
export interface Link {
  id: string
  target: string
  created: number
  expires: number | null
  description: string
  protected: boolean
}
export interface Library {
  diagrams: Diagram[]
  blueprints: Blueprint[]
  links: Link[]
}
export interface Home {
  user: string
  drawio: string
  maxDiagramMiB: number
  library: Library
}
export interface Draft {
  diagram?: Diagram
  kind: Kind
  title: string
  source: string
  blueprint?: string
}

export const tools = {
  drawio: { name: 'draw.io', extension: 'drawio', hint: 'Architecture and flowcharts' },
  excalidraw: { name: 'Excalidraw', extension: 'excalidraw', hint: 'Freehand sketches and ideas' },
  mermaid: { name: 'Mermaid', extension: 'mmd', hint: 'Diagrams from text' },
}
export const kinds = Object.keys(tools) as Kind[]
export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message)
  }
}
export async function api<T>(
  url: string,
  body?: unknown,
  method = body === undefined ? 'GET' : 'POST',
): Promise<T> {
  const r = await fetch(url, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!r.ok)
    throw new ApiError(
      r.status,
      r.status === 401
        ? 'Session expired. Sign in in another tab, then try again.'
        : (await r.text()).slice(0, 200) || 'Request failed',
    )
  return r.status === 204 || r.headers.get('content-length') === '0'
    ? (undefined as T)
    : await r.json()
}
export function displayDate(t: number) {
  return new Date(t * 1000).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}
export function download(title: string, kind: Kind, source: string) {
  const link = document.createElement('a')
  link.download = title + '.' + tools[kind].extension
  link.href = URL.createObjectURL(new Blob([source], { type: 'application/octet-stream' }))
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 30000)
}
