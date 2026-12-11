import { copyFile, mkdir } from 'node:fs/promises'
import { build } from 'esbuild'

const rendererSource = 'src/desktop/renderer'
const rendererOutput = 'dist/desktop/renderer'

await mkdir(rendererOutput, { recursive: true })

await Promise.all([
  build({
    entryPoints: ['src/desktop/main/bootstrap.ts'],
    outfile: 'dist/desktop/main/bootstrap.js',
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    packages: 'external',
  }),
  // The sandboxed preloads can require Electron, so bundle their local imports.
  build({
    entryPoints: ['src/desktop/preload/index.ts'],
    outfile: 'dist/desktop/preload/index.cjs',
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node24',
    external: ['electron'],
  }),
  build({
    entryPoints: ['src/desktop/preload/web-preview.ts'],
    outfile: 'dist/desktop/preload/web-preview.cjs',
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node24',
    external: ['electron'],
  }),
  build({
    entryPoints: ['src/desktop/preload/web-preview-popout.ts'],
    outfile: 'dist/desktop/preload/web-preview-popout.cjs',
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node24',
    external: ['electron'],
  }),
  build({
    entryPoints: [rendererSource + '/index.ts'],
    outfile: rendererOutput + '/index.js',
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'es2024',
  }),
  build({
    entryPoints: [rendererSource + '/web-preview-inspector.ts'],
    outfile: rendererOutput + '/web-preview-inspector.js',
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'es2024',
  }),
  build({
    entryPoints: [rendererSource + '/web-preview-popout.ts'],
    outfile: rendererOutput + '/web-preview-popout.js',
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'es2024',
  }),
  copyFile(rendererSource + '/index.html', rendererOutput + '/index.html'),
  copyFile(rendererSource + '/web-preview-popout.html', rendererOutput + '/web-preview-popout.html'),
  copyFile(rendererSource + '/styles.css', rendererOutput + '/styles.css'),
])
