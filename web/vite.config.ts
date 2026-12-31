import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwind from '@tailwindcss/vite'

// Excalidraw 0.18 appends a CDN source even with EXCALIDRAW_ASSET_PATH set.
// Keep its fallback on the same origin. Fail the production build on drift.
function localFonts(check = true) {
  let replaced = false
  return {
    name: 'local-excalidraw-fonts',
    enforce: 'pre' as const,
    transform(code: string, id: string) {
      if (
        !id.includes('@excalidraw/excalidraw/dist/') ||
        !id.endsWith('.js') ||
        !code.includes('ASSETS_FALLBACK_URL')
      )
        return
      const local = code.replace(
        /("ASSETS_FALLBACK_URL",\s*)`https:\/\/esm\.sh\/.*?\/dist\/prod\/`/g,
        '$1new URL(window.EXCALIDRAW_ASSET_PATH || "/excalidraw/",window.location.origin).href',
      )
      if (local !== code) replaced = true
      return local
    },
    generateBundle() {
      if (check && !replaced)
        throw new Error('Review Excalidraw font hosting after upgrading the editor.')
    },
  }
}
export default defineConfig({
  plugins: [
    localFonts(),
    react(),
    tailwind(),
    {
      name: 'dev-login-origin',
      configureServer(server) {
        // Vite prints localhost, but the OIDC flow cookie belongs to the exact callback host.
        const origin = process.env.VITE_DEV_ORIGIN
        if (!origin) return
        server.middlewares.use((req, res, next) => {
          if (
            req.method === 'GET' &&
            req.url === '/' &&
            req.headers.host !== new URL(origin).host
          ) {
            res.writeHead(302, { Location: origin })
            res.end()
            return
          }
          next()
        })
      },
    },
  ],
  // Prebundle Excalidraw with its CommonJS dependencies and use local fonts in dev too.
  optimizeDeps: { rolldownOptions: { plugins: [localFonts(false)] } },
  build: {
    chunkSizeWarningLimit: 3000,
    // The owner entry is served only by the library listener. Both pages can
    // load the same editor chunks, fonts and styles from /assets.
    rolldownOptions: {
      input: { library: 'index.html', share: 'share.html' },
      output: {
        entryFileNames: (chunk) =>
          chunk.name === 'library' ? 'library/[name]-[hash].js' : 'assets/[name]-[hash].js',
      },
    },
  },
  server: {
    host: '127.0.0.1',
    proxy: Object.fromEntries(
      ['/auth', '/api', '/excalidraw', '/drawio/'].map((path) => [
        path,
        process.env.DEV_API_URL || 'http://127.0.0.1:8080',
      ]),
    ),
  },
})
