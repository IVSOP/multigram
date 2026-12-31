// Executed inside draw.io's opaque sandbox. Only this document and its
// Multigram parent hold the two ends of the channel.
;(function (scripts) {
  const origin = new URL(location.href).origin
  const { port1, port2 } = new MessageChannel()

  // draw.io probes serviceWorker.ready even in offline mode. The sandbox
  // cannot use service workers and Firefox rejects that promise.
  Reflect.deleteProperty(Navigator.prototype, 'serviceWorker')

  // A new sandbox gets a new HTTP cache. Let the parent fetch the large
  // bundles in parallel and pass their bytes over the private channel.
  const downloads = new Map()
  if (urlParams.mgCache === '1' && Promise.withResolvers) {
    const load = window.mxscript
    for (const [path, integrity] of Object.entries(scripts)) {
      downloads.set(path, Promise.withResolvers())
      port1.postMessage({ path, integrity })
    }
    window.mxscript = function (src, onLoad, ...args) {
      const download = downloads.get(src)
      if (!download) return load(src, onLoad, ...args)
      download.promise.then(bytes => {
        downloads.delete(src)
        if (!bytes) return load(src, onLoad, ...args)
        // The iframe CSP allows only the exact hashes from this build.
        const script = document.createElement('script')
        script.textContent = new TextDecoder().decode(bytes)
        document.head.appendChild(script)
        script.remove()
        onLoad?.()
      })
    }
  }

  port1.onmessage = ({ data }) => {
    if (typeof data !== 'string') {
      downloads.get(data.path)?.resolve(data.bytes)
      return
    }
    // Firefox rejects a cross-origin WindowProxy in MessageEventInit.
    // draw.io still requires event.source === parent to accept the message.
    const event = new MessageEvent('message', { origin, data })
    Object.defineProperty(event, 'source', { value: window.parent })
    window.dispatchEvent(event)
  }
  parent.postMessage('multigram:drawio', origin, [port2])
})
