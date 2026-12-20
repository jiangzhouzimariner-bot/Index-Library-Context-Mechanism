/**
 * Build the browser half (`lib/client.js`) in the lazy-CJS factory format the
 * dsh client module system expects:
 *
 *   window.__ModuleLoader__.load({ id, factory: (require) => { ...; return module.exports } })
 *
 * React, the JSX runtime, and the dsh UI primitives stay external: the page's
 * shared module table provides them. Everything else is bundled in.
 */
import { build } from 'esbuild'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const id = 'dsh-plugin-index-library-context-mechanism'
const external = ['react', 'react/jsx-runtime', '@deepseek-ai/dsh-client-ui-primitives/client']

await build({
  entryPoints: [resolve(root, 'src/client/index.tsx')],
  outfile: resolve(root, 'lib/client.js'),
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  jsx: 'automatic',
  external,
  define: { 'process.env.NODE_ENV': '"production"' },
  legalComments: 'none',
  logLevel: 'warning',
  banner: {
    js: `window.__ModuleLoader__.load({ id: ${JSON.stringify(id)}, factory: (require) => {\nvar module = { exports: {} };\nvar exports = module.exports;`,
  },
  footer: { js: 'return module.exports; } });' },
})
