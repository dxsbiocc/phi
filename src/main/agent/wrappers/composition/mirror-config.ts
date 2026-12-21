import { existsSync, readFileSync } from 'node:fs'

import { stringify } from 'yaml'

import {
  condaChannelMirrorsFromBaseUrl,
  type ResolvedWrapperMirrors
} from '../../../../shared/wrapperMirrorTypes'
import { collectIncludedFiles } from './includes'

const PROCESS_HEADER = /^\s*process\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/gm
const CONTAINER_KEYWORD = /^\s*container\s+/gm
const QUOTED_LITERAL = /(['"])([^'"\n]+)\1/g

export interface ProcessContainerRefs {
  processName: string
  hasHttpSingularityUrl: boolean
  ociRefs: string[]
}

function groovyString(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
}

function isContainerProfile(profile: string): boolean {
  return profile === 'docker' || profile === 'singularity' || profile === 'apptainer'
}

function findMatchingBraceEnd(text: string, openBraceIndex: number): number {
  let depth = 0
  for (let i = openBraceIndex; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return text.length
}

function extractProcessBodies(text: string): Array<{ processName: string; body: string }> {
  const results: Array<{ processName: string; body: string }> = []
  for (const match of text.matchAll(PROCESS_HEADER)) {
    const processName = match[1]
    const openBraceIndex = (match.index ?? 0) + match[0].length - 1
    const endIndex = findMatchingBraceEnd(text, openBraceIndex)
    results.push({ processName, body: text.slice(openBraceIndex + 1, endIndex) })
  }
  return results
}

/**
 * Extracts the full expression following a `container` directive, including
 * multi-line Groovy double/single/triple-quoted strings such as nf-core's
 * `container "${ workflow.containerEngine == 'singularity' ?\n 'https://...' :\n 'quay.io/...' }"`.
 */
function extractContainerExpressions(body: string): string[] {
  const expressions: string[] = []
  for (const match of body.matchAll(CONTAINER_KEYWORD)) {
    const start = (match.index ?? 0) + match[0].length
    const triple = body.slice(start, start + 3)
    if (triple === '"""' || triple === "'''") {
      const end = body.indexOf(triple, start + 3)
      expressions.push(body.slice(start, end === -1 ? body.length : end + 3))
      continue
    }
    const quote = body[start]
    if (quote === '"' || quote === "'") {
      let i = start + 1
      while (i < body.length) {
        if (body[i] === '\\') {
          i += 2
          continue
        }
        if (body[i] === quote) {
          i += 1
          break
        }
        i += 1
      }
      expressions.push(body.slice(start, i))
      continue
    }
    const newline = body.indexOf('\n', start)
    expressions.push(body.slice(start, newline === -1 ? body.length : newline))
  }
  return expressions
}

function looksLikeContainerRef(value: string): boolean {
  const trimmed = value.trim()
  if (!trimmed || /\s/.test(trimmed) || trimmed.includes('${')) return false
  if (/^https?:\/\//i.test(trimmed)) return true
  return trimmed.includes('/') || trimmed.includes(':')
}

function collectRefsFromBody(
  body: string,
  target: { hasHttpSingularityUrl: boolean; ociRefs: Set<string> }
): boolean {
  let found = false
  for (const expr of extractContainerExpressions(body)) {
    for (const literal of expr.matchAll(QUOTED_LITERAL)) {
      const candidate = literal[2].trim()
      if (!looksLikeContainerRef(candidate)) continue
      found = true
      if (/^https?:\/\//i.test(candidate)) {
        target.hasHttpSingularityUrl = true
      } else {
        target.ociRefs.add(candidate)
      }
    }
  }
  return found
}

/**
 * Collects per-process container references declared in a wrapper's `main.nf`
 * and any included `.nf` modules.
 */
export function collectProcessContainerRefs(wrapperMainNf: string): ProcessContainerRefs[] {
  if (!wrapperMainNf || !existsSync(wrapperMainNf)) return []
  const byProcess = new Map<string, { hasHttpSingularityUrl: boolean; ociRefs: Set<string> }>()
  for (const file of collectIncludedFiles(wrapperMainNf)) {
    let text: string
    try {
      text = readFileSync(file, 'utf-8')
    } catch {
      continue
    }
    for (const { processName, body } of extractProcessBodies(text)) {
      const bucket = byProcess.get(processName) ?? {
        hasHttpSingularityUrl: false,
        ociRefs: new Set<string>()
      }
      if (collectRefsFromBody(body, bucket) && !byProcess.has(processName)) {
        byProcess.set(processName, bucket)
      }
    }
  }
  return [...byProcess.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([processName, info]) => ({
      processName,
      hasHttpSingularityUrl: info.hasHttpSingularityUrl,
      ociRefs: [...info.ociRefs]
    }))
}

function rewriteExplicitRegistryRef(
  ref: string,
  mirrors: ResolvedWrapperMirrors
): string | undefined {
  const normalized = ref.replace(/^docker:\/\//i, '')
  const quayMatch = /^quay\.io\/(.+)$/i.exec(normalized)
  if (quayMatch && mirrors.quayRegistry) {
    return `${mirrors.quayRegistry}/${quayMatch[1]}`
  }
  const dockerMatch = /^(?:index\.)?docker\.io\/(.+)$/i.exec(normalized)
  if (dockerMatch && mirrors.dockerRegistry) {
    return `${mirrors.dockerRegistry}/${dockerMatch[1]}`
  }
  return undefined
}

function collectContainerOverrides(
  wrapperMainNf: string,
  engine: 'docker' | 'singularity',
  mirrors: ResolvedWrapperMirrors
): Array<{ processName: string; container: string }> {
  const overrides: Array<{ processName: string; container: string }> = []
  for (const proc of collectProcessContainerRefs(wrapperMainNf)) {
    // Under singularity, preserve native https:// .sif URLs (handled by image staging).
    if (engine === 'singularity' && proc.hasHttpSingularityUrl) continue
    const rewritten = proc.ociRefs
      .map((ref) => rewriteExplicitRegistryRef(ref, mirrors))
      .find((value): value is string => Boolean(value))
    if (rewritten) overrides.push({ processName: proc.processName, container: rewritten })
  }
  return overrides
}

/**
 * Generates Nextflow `-c` configuration lines for container registry mirrors:
 * - `docker.registry` / `singularity.registry` for unqualified Docker Hub images
 *   (e.g. `biocontainers/fastqc:0.12.1`).
 * - Per-process `withName` container overrides for explicit `quay.io/...` and
 *   `docker.io/...` references (which Nextflow's `*.registry` does not rewrite).
 */
export function buildContainerMirrorNextflowConfig(input: {
  profile: string
  mirrors: ResolvedWrapperMirrors | undefined
  wrapperMainNf?: string
}): string {
  const { profile, mirrors, wrapperMainNf } = input
  if (!mirrors || !isContainerProfile(profile)) return ''
  if (!mirrors.dockerRegistry && !mirrors.quayRegistry) return ''

  const lines: string[] = []
  const engine: 'docker' | 'singularity' = profile === 'docker' ? 'docker' : 'singularity'
  if (mirrors.dockerRegistry) {
    lines.push(`${engine}.registry = ${groovyString(mirrors.dockerRegistry)}`)
  }
  if (wrapperMainNf) {
    const overrides = collectContainerOverrides(wrapperMainNf, engine, mirrors)
    if (overrides.length > 0) {
      lines.push('process {')
      for (const item of overrides) {
        lines.push(`  withName: ${groovyString(item.processName)} {`)
        lines.push(`    container = ${groovyString(item.container)}`)
        lines.push('  }')
      }
      lines.push('}')
    }
  }
  if (lines.length === 0) return ''
  return `// Container registry mirror settings applied by Phi.\n${lines.join('\n')}\n`
}

/**
 * Renders a Micromamba RC file (`MAMBARC`) pointing `conda-forge` and `bioconda`
 * at the configured mirror base URL.
 */
export function renderRemoteMambarc(condaMirrorBaseUrl: string): string {
  const channelMirrors = condaChannelMirrorsFromBaseUrl(condaMirrorBaseUrl)
  const trimmedBase = condaMirrorBaseUrl.trim().replace(/\/+$/, '')
  const document: Record<string, unknown> = {
    channel_alias: trimmedBase,
    channels: ['conda-forge', 'bioconda'],
    channel_priority: 'strict'
  }
  if (channelMirrors) {
    document.mirrored_channels = {
      bioconda: [channelMirrors.bioconda],
      'conda-forge': [channelMirrors['conda-forge']]
    }
  }
  return stringify(document, { lineWidth: 0 })
}

/**
 * Renders a standard Conda RC file (`CONDARC`) without micromamba-only keys
 * (`mirrored_channels`), avoiding validation errors under Anaconda/Miniconda.
 */
export function renderRemoteCondarc(condaMirrorBaseUrl: string): string {
  const trimmedBase = condaMirrorBaseUrl.trim().replace(/\/+$/, '')
  return stringify(
    {
      channel_alias: trimmedBase,
      channels: ['conda-forge', 'bioconda'],
      channel_priority: 'strict'
    },
    { lineWidth: 0 }
  )
}
