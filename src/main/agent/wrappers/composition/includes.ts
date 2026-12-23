import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'

/**
 * The Nextflow files a wrapper actually loads: its `wrapper/main.nf` and every
 * file reached through `include { ... } from '...'`, followed recursively.
 * Wrappers include vendored modules across the tree by relative path, so this
 * is the part of the bundle a run depends on.
 */

const INCLUDE = /include\s*\{[\s\S]*?\}\s*from\s*['"]([^'"]+)['"]/g
const IMAGE_REF = /(?:\.\.\/)+images\/([A-Za-z0-9._-]+)/g

function pluginIncludeId(target: string): string | undefined {
  return /^plugin\/([a-zA-Z0-9][a-zA-Z0-9_.-]*)$/.exec(target)?.[1]
}

function resolveInclude(fromFile: string, target: string): string | undefined {
  if (target.startsWith('plugin/')) return undefined
  const base = resolve(dirname(fromFile), target)
  for (const candidate of [base, `${base}.nf`, join(base, 'main.nf')]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
  }
  return undefined
}

export interface WrapperIncludeReference {
  /** Absolute path of the Nextflow source containing the include. */
  fromFile: string
  /** Include target exactly as written in the source. */
  target: string
  /** A Nextflow plugin import resolved by the runtime, rather than the wrapper filesystem. */
  pluginId?: string
  /** Absolute resolved file path, when the target exists locally. */
  resolvedFile?: string
}

/**
 * Every include reached from `mainNf`, including targets that cannot be
 * resolved. The unresolved entries let package builders report a dependency
 * they cannot attribute instead of silently publishing an incomplete graph.
 */
export function collectIncludeReferences(mainNf: string): WrapperIncludeReference[] {
  const references: WrapperIncludeReference[] = []
  const seen = new Set<string>()
  const visit = (file: string): void => {
    if (seen.has(file)) return
    seen.add(file)
    for (const match of readFileSync(file, 'utf-8').matchAll(INCLUDE)) {
      const target = match[1]
      const pluginId = pluginIncludeId(target)
      const resolvedFile = resolveInclude(file, target)
      references.push({
        fromFile: file,
        target,
        ...(pluginId ? { pluginId } : {}),
        ...(resolvedFile ? { resolvedFile } : {})
      })
      if (resolvedFile) visit(resolvedFile)
    }
  }
  visit(resolve(mainNf))
  return references
}

/** Absolute paths of `mainNf` and every file it includes, each once, in visit order. */
export function collectIncludedFiles(mainNf: string): string[] {
  const seen = new Set<string>()
  const visit = (file: string): void => {
    if (seen.has(file)) return
    seen.add(file)
    for (const match of readFileSync(file, 'utf-8').matchAll(INCLUDE)) {
      const included = resolveInclude(file, match[1])
      if (included) visit(included)
    }
  }
  visit(resolve(mainNf))
  return [...seen]
}

/**
 * The bundle directories (POSIX, relative to `wrappersRoot`) a run of this
 * component reads: the component itself plus the directory of every included
 * file. Used to limit remote bundle verification to what the run uses.
 */
export function componentBundleScope(componentDir: string, wrappersRoot: string): string[] {
  const root = resolve(wrappersRoot)
  const toRelative = (dir: string): string | undefined => {
    const path = relative(root, dir)
    return path && !path.startsWith('..') ? path.split(sep).join('/') : undefined
  }
  const dirs = new Set<string>()
  const component = toRelative(resolve(componentDir))
  if (component) dirs.add(component)
  const includedFiles = collectIncludedFiles(join(componentDir, 'wrapper', 'main.nf'))
  for (const file of includedFiles) {
    const dir = toRelative(dirname(file))
    if (dir) dirs.add(dir)
    // Also capture relative references into shared `images/<name>/...` directories (e.g. conda env files).
    try {
      const content = readFileSync(file, 'utf-8')
      for (const match of content.matchAll(IMAGE_REF)) {
        const imageDir = `images/${match[1]}`
        if (existsSync(join(root, imageDir))) dirs.add(imageDir)
      }
    } catch {
      // ignore unreadable files
    }
  }
  const wrapperConfig = join(componentDir, 'wrapper', 'nextflow.config')
  if (existsSync(wrapperConfig)) {
    try {
      const content = readFileSync(wrapperConfig, 'utf-8')
      for (const match of content.matchAll(IMAGE_REF)) {
        const imageDir = `images/${match[1]}`
        if (existsSync(join(root, imageDir))) dirs.add(imageDir)
      }
    } catch {
      // ignore unreadable files
    }
  }
  // A directory inside another one in the set is already covered by it.
  return [...dirs]
    .filter((dir) => ![...dirs].some((other) => other !== dir && dir.startsWith(`${other}/`)))
    .sort()
}
