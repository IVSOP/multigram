// Run in the Docker build, with the pinned draw.io distribution in ./static.
import { createHash } from 'node:crypto'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { brotliCompressSync, constants } from 'node:zlib'

const scripts = {}
for (const name of ['app', 'shapes-14-6-5', 'stencils', 'extensions']) {
  const path = 'js/' + name + '.min.js'
  const source = readFileSync('static/' + path)
  scripts[path] = 'sha256-' + createHash('sha256').update(source).digest('base64')
  writeFileSync(
    'static/' + path + '.br',
    brotliCompressSync(source, {
      params: { [constants.BROTLI_PARAM_QUALITY]: 9 },
    }),
  )
}

// The parent uses the same digests for cache keys and fetch integrity checks
// that the sandbox enforces when it runs each script.
writeFileSync(
  'script-hashes',
  Object.values(scripts)
    .map((hash) => "'" + hash + "'")
    .join(' '),
)
const bridge = readFileSync(new URL('./bridge.js', import.meta.url), 'utf8')
appendFileSync('static/js/PreConfig.js', '\n' + bridge + '(' + JSON.stringify(scripts) + ');\n')
