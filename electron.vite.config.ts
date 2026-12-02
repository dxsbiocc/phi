import { copyFileSync, cpSync, mkdirSync } from 'fs'
import { dirname, resolve } from 'path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
import { normalizePath, type Plugin } from 'vite'
import { copyOmpWorkerClosure } from './scripts/build/omp-worker-closure.mjs'

const mainBootstrap = normalizePath(resolve('src/main/bootstrap.ts'))

function bootstrapDependencies(
  getModuleInfo: (id: string) => { importedIds: readonly string[] } | null
): Set<string> {
  const pending = new Set([mainBootstrap])
  for (const id of pending) {
    for (const dependency of getModuleInfo(id)?.importedIds ?? []) pending.add(dependency)
  }
  return pending
}

/**
 * `engine/in-process/main.ts` runs as a standalone script (omp-bridge.ts spawns
 * `bun <worker>.ts`), so rollup never bundles it: bun resolves its relative
 * imports at runtime against whatever sits next to the copy in `out/`. This
 * plugin copies the worker plus its full relative-import closure, derived from
 * the import graph by `scripts/build/omp-worker-closure.mjs`, mirroring the
 * `src/` layout under `out/`. `bun run check:asar-unpack` verifies that
 * electron-builder.yml unpacks the same set, since bun cannot read app.asar.
 */
function copyOmpWorkerPlugin(): { name: string; closeBundle(): void } {
  return {
    name: 'copy-omp-in-process-worker',
    closeBundle(): void {
      copyOmpWorkerClosure(resolve('.'))
    }
  }
}

/**
 * Terminal PTYs and cleanup supervision run as standalone Bun processes. Copy
 * their TypeScript sources and public constants verbatim so relative imports
 * keep the same layout in development, unpacked builds, and app.asar.unpacked.
 */
function copyTerminalWorkersPlugin(): { name: string; closeBundle(): void } {
  return {
    name: 'copy-terminal-workers',
    closeBundle(): void {
      const terminalTarget = resolve('out/main/terminal')
      mkdirSync(dirname(terminalTarget), { recursive: true })
      cpSync(resolve('src/main/terminal'), terminalTarget, { recursive: true })

      const sharedTarget = resolve('out/shared/terminalTypes.ts')
      mkdirSync(dirname(sharedTarget), { recursive: true })
      copyFileSync(resolve('src/shared/terminalTypes.ts'), sharedTarget)
    }
  }
}

const DEFERRED_STARTUP_LIBRARIES: ReadonlyArray<{
  label: string
  match: (id: string) => boolean
}> = [
  { label: 'Mol* viewer', match: (id) => id.includes('node_modules/molstar/') },
  { label: 'RDKit chemistry runtime', match: (id) => id.includes('node_modules/@rdkit/rdkit/') },
  { label: 'Cytoscape graph engine', match: (id) => id.includes('node_modules/cytoscape/') },
  {
    label: 'Plotly charting library',
    match: (id) => id.includes('node_modules/plotly.js-dist-min/')
  },
  {
    label: 'Vega charting libraries',
    match: (id) =>
      id.includes('node_modules/vega/') ||
      id.includes('node_modules/vega-lite/') ||
      id.includes('node_modules/vega-embed/')
  },
  { label: 'xterm terminal emulator', match: (id) => id.includes('node_modules/@xterm/') },
  { label: 'React Flow diagram renderer', match: (id) => id.includes('node_modules/@xyflow/') },
  {
    label: 'Dagre graph layout engine',
    match: (id) => id.includes('node_modules/@dagrejs/dagre/')
  },
  {
    label: 'KaTeX / Markdown math renderer',
    match: (id) => id.includes('node_modules/katex/') || id.includes('node_modules/rehype-katex/')
  },
  { label: 'react-markdown renderer', match: (id) => id.includes('node_modules/react-markdown/') },
  {
    label: 'CodeMirror editor runtime',
    match: (id) =>
      id.includes('node_modules/@codemirror/') ||
      id.includes('node_modules/@lezer/') ||
      normalizePath(id).endsWith('/src/renderer/src/components/chat/ComposerCodeMirrorEditor.tsx')
  },
  {
    label: 'Motion animation runtime',
    match: (id) =>
      id.includes('node_modules/motion-dom/') || id.includes('node_modules/framer-motion/')
  },
  {
    label: 'deferred Material icon SVG atlas',
    match: (id) => normalizePath(id).endsWith('/src/renderer/src/lib/materialIconAtlas.ts')
  },
  {
    label: 'full Material icon theme manifest',
    match: (id) => id.includes('node_modules/material-icon-theme/dist/material-icons.json')
  },
  { label: 'Zod schema runtime', match: (id) => id.includes('node_modules/zod/') },
  { label: 'Semver parser runtime', match: (id) => id.includes('node_modules/semver/') },
  {
    label: 'Agent avatar artwork',
    match: (id) =>
      normalizePath(id).includes('/src/renderer/src/assets/agents/') ||
      normalizePath(id).endsWith('/src/renderer/src/lib/agentAvatar.ts')
  },
  {
    label: 'Workspace tab titlebar',
    match: (id) =>
      normalizePath(id).endsWith('/src/renderer/src/components/app-shell/WorkspaceTitlebar.tsx')
  },
  {
    label: 'Analysis notebook view model',
    match: (id) =>
      normalizePath(id).endsWith('/src/renderer/src/features/analysis/lib/notebookViewModel.ts')
  }
]

const keepHeavyRendererLibsDeferred: Plugin = {
  name: 'keep-heavy-renderer-libs-deferred',
  generateBundle(_, bundle) {
    const startupFiles = new Set(
      Object.values(bundle).flatMap((file) =>
        file.type === 'chunk' && file.isEntry ? [file.fileName] : []
      )
    )
    for (const name of startupFiles) {
      const chunk = bundle[name]
      if (chunk?.type !== 'chunk') continue
      for (const { label, match } of DEFERRED_STARTUP_LIBRARIES) {
        if (chunk.moduleIds.some(match)) {
          this.error(`The renderer loads the ${label} during startup via ${name}`)
        }
      }
      for (const dependency of chunk.imports) startupFiles.add(dependency)
    }
  }
}

export default defineConfig({
  main: {
    plugins: [copyOmpWorkerPlugin(), copyTerminalWorkersPlugin()],
    build: {
      rollupOptions: {
        input: {
          index: mainBootstrap,
          'environment-worker': resolve('src/main/agent/environment/scan-worker.ts')
        },
        output: {
          format: 'es',
          entryFileNames: '[name].mjs',
          chunkFileNames: '[name].mjs',
          manualChunks(id, { getModuleInfo }): string | undefined {
            // Keep shared logging and preferences out of the workbench runtime's
            // static imports so that bootstrap can catch failures loading that runtime.
            if (id !== mainBootstrap && bootstrapDependencies(getModuleInfo).has(id)) {
              return 'startup-support'
            }
            // Keep the mutually dependent environment modules in the same chunk.
            if (id.includes('/src/main/agent/envs/')) return 'environment-runtime'
            return undefined
          }
        }
      }
    }
  },
  preload: {
    build: {
      rollupOptions: {
        output: {
          format: 'es',
          entryFileNames: '[name].mjs',
          chunkFileNames: '[name].mjs'
        }
      }
    }
  },
  renderer: {
    resolve: {
      alias: {
        '@renderer': resolve('src/renderer/src')
      }
    },
    plugins: [react(), keepHeavyRendererLibsDeferred],
    build: {
      minify: 'esbuild',
      assetsInlineLimit(filePath: string): boolean | undefined {
        if (normalizePath(filePath).includes('/src/renderer/src/assets/agents/')) {
          return false
        }
        return undefined
      },
      rollupOptions: {
        output: {
          // Keep shared dependencies such as React out of optional viewer chunks.
          // Otherwise the home screen imports optional chunks just to load React.
          onlyExplicitManualChunks: true,
          manualChunks(id): string | undefined {
            if (id.includes('node_modules/molstar/')) {
              return 'molstar'
            }
            if (id.includes('node_modules/@rdkit/rdkit/')) {
              return 'rdkit'
            }
            if (id.includes('node_modules/cytoscape/')) {
              return 'cytoscape'
            }
            if (id.includes('node_modules/plotly.js-dist-min/')) {
              return 'plotly'
            }
            if (id.includes('node_modules/vega-embed/') || id.includes('node_modules/vega-lite/')) {
              return 'vega-embed'
            }
            if (id.includes('node_modules/vega/') || id.includes('node_modules/vega-')) {
              return 'vega'
            }
            if (id.includes('node_modules/@xterm/')) {
              return 'xterm'
            }
            if (id.includes('node_modules/@xyflow/') || id.includes('node_modules/@dagrejs/')) {
              return 'xyflow'
            }
            if (
              id.includes('node_modules/@codemirror/lang-') ||
              id.includes('node_modules/@codemirror/legacy-modes/') ||
              id.includes('node_modules/@lezer/markdown/') ||
              id.includes('node_modules/@lezer/python/') ||
              id.includes('node_modules/@lezer/javascript/') ||
              id.includes('node_modules/@lezer/html/') ||
              id.includes('node_modules/@lezer/css/')
            ) {
              return 'codemirror-langs'
            }
            if (
              id.includes('node_modules/@codemirror/') ||
              id.includes('node_modules/@lezer/') ||
              id.includes('node_modules/style-mod/') ||
              id.includes('node_modules/w3c-keyname/') ||
              id.includes('node_modules/crelt/') ||
              id.includes('node_modules/@marijn/find-cluster-break/')
            ) {
              return 'codemirror'
            }
            if (id.includes('node_modules/katex/') || id.includes('node_modules/rehype-katex/')) {
              return 'katex'
            }
            if (
              id.includes('node_modules/motion-dom/') ||
              id.includes('node_modules/framer-motion/') ||
              id.includes('node_modules/motion/')
            ) {
              return 'motion'
            }
            return undefined
          }
        }
      }
    }
  }
})
