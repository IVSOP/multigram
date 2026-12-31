import { createRoot } from 'react-dom/client'
import { Viewer } from './Viewer'
import './styles.css'

Object.assign(window, { EXCALIDRAW_ASSET_PATH: '/editor/excalidraw/' })

const token = location.pathname.split('/').pop()!
createRoot(document.getElementById('root')!).render(<Viewer token={token} />)
