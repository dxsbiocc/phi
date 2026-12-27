import { execSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { resolve } from 'path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
import { normalizePath, searchForWorkspaceRoot, type Plugin } from 'vite'

export function resolveRendererFsAllow(workspaceDir = resolve()): string[] {
  const rootDir = resolve(workspaceDir)
  const allowed = new Set<string>([searchForWorkspaceRoot(rootDir), rootDir])
  for (const candidate of [rootDir, resolve(rootDir, 'node_modules')]) {
    try {
      allowed.add(realpathSync(candidate))
    } catch {
      // Missing node_modules before install can be skipped safely.
    }
  }
  return [...allowed]
}

function resolveBuildCommit(): string {
  try {
    return (
      execSync('git rev-parse --short HEAD', {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore']
      }).trim() || 'unknown'
    )
  } catch {
    return 'unknown'
  }
}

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

const LEGACY_KATEX_FONT_ASSET_RE = /(?:^|\/)KaTeX_[^/]*\.(?:ttf|woff)$/i
const LEGACY_KATEX_FONT_URL_RE =
  /url\(\s*(['"]?)[^)'"]*KaTeX_[^)'"]*\.(?:ttf|woff)(?:[?#][^)'"]*)?\1\s*\)/i

function splitCssSrcList(value: string): string[] {
  const entries: string[] = []
  let depth = 0
  let quote: '"' | "'" | null = null
  let start = 0
  for (let index = 0; index < value.length; index += 1) {
    const ch = value[index]
    if (quote) {
      if (ch === '\\') {
        index += 1
      } else if (ch === quote) {
        quote = null
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '(') {
      depth += 1
    } else if (ch === ')') {
      depth = Math.max(0, depth - 1)
    } else if (ch === ',' && depth === 0) {
      entries.push(value.slice(start, index).trim())
      start = index + 1
    }
  }
  entries.push(value.slice(start).trim())
  return entries.filter((entry) => entry.length > 0)
}

function findDeclarationEnd(block: string, start: number): number {
  let depth = 0
  let quote: '"' | "'" | null = null
  for (let index = start; index < block.length; index += 1) {
    const ch = block[index]
    if (quote) {
      if (ch === '\\') {
        index += 1
      } else if (ch === quote) {
        quote = null
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '(') {
      depth += 1
    } else if (ch === ')') {
      depth = Math.max(0, depth - 1)
    } else if (depth === 0 && (ch === ';' || ch === '}')) {
      return index
    }
  }
  return block.length
}

/**
 * Strips legacy `.woff` and `.ttf` fallback entries from KaTeX `@font-face` `src`
 * declarations while keeping `.woff2` intact. Electron's Chromium supports WOFF2
 * natively, so shipping legacy fallbacks adds ~800 KB of dead weight.
 */
export function stripLegacyKatexFontSources(css: string): string {
  return css.replace(/@font-face\s*\{[^}]*\}/gi, (block) => {
    if (!block.includes('KaTeX_')) return block
    const match = /\bsrc\s*:\s*/i.exec(block)
    if (!match) return block
    const valueStart = match.index + match[0].length
    const valueEnd = findDeclarationEnd(block, valueStart)
    const value = block.slice(valueStart, valueEnd)
    const kept = splitCssSrcList(value).filter((entry) => !LEGACY_KATEX_FONT_URL_RE.test(entry))
    if (kept.length === 0) return block
    return `${block.slice(0, valueStart)}${kept.join(',')}${block.slice(valueEnd)}`
  })
}

const stripLegacyKatexFonts: Plugin = {
  name: 'strip-legacy-katex-fonts',
  generateBundle(_, bundle) {
    for (const [fileName, output] of Object.entries(bundle)) {
      if (output.type !== 'asset') continue
      if (LEGACY_KATEX_FONT_ASSET_RE.test(fileName)) {
        delete bundle[fileName]
        continue
      }
      if (!fileName.endsWith('.css')) continue
      const source =
        typeof output.source === 'string'
          ? output.source
          : Buffer.from(output.source).toString('utf8')
      if (!source.includes('KaTeX_')) continue
      output.source = stripLegacyKatexFontSources(source)
    }
  }
}

export default defineConfig({
  main: {
    define: {
      __PHI_BUILD_COMMIT__: JSON.stringify(resolveBuildCommit()),
      __PHI_BUILD_TIME__: JSON.stringify(new Date().toISOString())
    },
    build: {
      minify: 'esbuild',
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
      minify: 'esbuild',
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
    server: {
      fs: {
        allow: resolveRendererFsAllow()
      }
    },
    resolve: {
      alias: {
        '@renderer': resolve('src/renderer/src')
      }
    },
    plugins: [react(), keepHeavyRendererLibsDeferred, stripLegacyKatexFonts],
    build: {
      minify: 'esbuild',
      assetsInlineLimit(filePath: string): boolean | undefined {
        const normalized = normalizePath(filePath)
        if (
          normalized.includes('/src/renderer/src/assets/agents/') ||
          normalized.includes('/node_modules/katex/dist/fonts/')
        ) {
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
