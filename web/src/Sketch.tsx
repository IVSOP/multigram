import { useMemo, useRef } from 'react'
import {
  Excalidraw,
  serializeAsJSON,
  exportToCanvas,
  getSceneVersion,
} from '@excalidraw/excalidraw'
import '@excalidraw/excalidraw/index.css'
import type { EditorProps } from './EditorCanvas'

export default function Sketch({ draft, change, capture }: EditorProps) {
  const initialData = useMemo(
    () => (draft.source ? { ...JSON.parse(draft.source), scrollToContent: true } : undefined),
    [draft],
  )
  const previous = useRef<string | null>(null)
  return (
    <Excalidraw
      initialData={initialData}
      aiEnabled={false}
      theme="light"
      UIOptions={{ canvasActions: { loadScene: false, saveToActiveFile: false } }}
      onChange={(elements, appState, files) => {
        const state = getSceneVersion(elements) + '|' + appState.viewBackgroundColor
        if (previous.current !== null && state !== previous.current) change()
        previous.current = state
        capture.current = async (includePreview) => {
          const source = serializeAsJSON(elements, appState, files, 'local')
          if (!includePreview) return { source }
          const canvas = await exportToCanvas({
            elements: elements.filter((e) => !e.isDeleted),
            appState: { ...appState, exportBackground: true, exportWithDarkMode: false },
            files,
            maxWidthOrHeight: 2048,
            exportPadding: 32,
          })
          return { source, preview: canvas.toDataURL('image/png').split(',')[1] }
        }
      }}
    />
  )
}
