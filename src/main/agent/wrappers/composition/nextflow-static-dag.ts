import type { ReadComponentFile } from './module-files'

const STEP_NAME_RE = /^[A-Z][A-Z0-9_]*$/
const IGNORED_STEP_NAMES = new Set([
  'PIPELINE_INITIALISATION',
  'PIPELINE_COMPLETION',
  'CUSTOM_DUMPSOFTWAREVERSIONS'
])
const IGNORED_VARS = new Set(['ch_versions', 'versions'])

interface ParsedInclude {
  alias: string
  source: string
}

function isEscaped(text: string, index: number): boolean {
  let backslashes = 0
  for (let pos = index - 1; pos >= 0 && text[pos] === '\\'; pos -= 1) {
    backslashes += 1
  }
  return backslashes % 2 === 1
}

function stripNextflowComments(source: string): string {
  // Remove block comments and line comments while keeping string literals intact.
  let out = ''
  let i = 0
  let inSingle = false
  let inDouble = false
  while (i < source.length) {
    const ch = source[i]
    const next = source[i + 1]
    if (!inSingle && !inDouble) {
      if (ch === '/' && next === '/') {
        i += 2
        while (i < source.length && source[i] !== '\n') i += 1
        continue
      }
      if (ch === '/' && next === '*') {
        i += 2
        while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
          if (source[i] === '\n') out += '\n'
          i += 1
        }
        i += 2
        continue
      }
    }
    if (ch === "'" && !inDouble && !isEscaped(source, i)) inSingle = !inSingle
    else if (ch === '"' && !inSingle && !isEscaped(source, i)) inDouble = !inDouble
    out += ch
    i += 1
  }
  return out
}

function parseIncludes(cleaned: string): ParsedInclude[] {
  const includes: ParsedInclude[] = []
  const re = /include\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g
  let match: RegExpExecArray | null
  while ((match = re.exec(cleaned)) !== null) {
    const namesBlock = match[1]
    const source = match[2].trim()
    for (const part of namesBlock.split(/[;\n,]/)) {
      const trimmed = part.trim()
      if (!trimmed) continue
      const aliasMatch = /^([A-Za-z_][A-Za-z0-9_]*)(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?$/.exec(
        trimmed
      )
      if (!aliasMatch) continue
      const alias = aliasMatch[2] ?? aliasMatch[1]
      includes.push({ alias, source })
    }
  }
  return includes
}

function resolveWorkflowFile(read: ReadComponentFile, relativeSource: string): string | undefined {
  const normalized = relativeSource.replace(/^\.\//, '').replace(/\/+$/, '')
  const candidates = normalized.endsWith('.nf')
    ? [normalized]
    : [`${normalized}.nf`, `${normalized}/main.nf`]
  for (const candidate of candidates) {
    const content = read(candidate)
    if (content !== undefined) return content
  }
  return undefined
}

function extractBalancedParen(text: string, openIndex: number): { content: string; end: number } {
  let depth = 0
  let inSingle = false
  let inDouble = false
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === "'" && !inDouble && !isEscaped(text, i)) inSingle = !inSingle
    else if (ch === '"' && !inSingle && !isEscaped(text, i)) inDouble = !inDouble
    if (inSingle || inDouble) continue
    if (ch === '(') depth += 1
    else if (ch === ')') {
      depth -= 1
      if (depth === 0) {
        return { content: text.slice(openIndex + 1, i), end: i }
      }
    }
  }
  return { content: text.slice(openIndex + 1), end: text.length - 1 }
}

function collectReferencedProducers(
  expr: string,
  knownSteps: ReadonlySet<string>,
  varProducers: ReadonlyMap<string, Set<string>>
): Set<string> {
  const found = new Set<string>()
  // Direct STEP.out references
  const outRe = /\b([A-Z][A-Z0-9_]*)\s*\.out\b/g
  let m: RegExpExecArray | null
  while ((m = outRe.exec(expr)) !== null) {
    if (knownSteps.has(m[1])) found.add(m[1])
  }
  // Channel variable references
  const identRe = /\b([a-zA-Z_][a-zA-Z0-9_]*)\b/g
  while ((m = identRe.exec(expr)) !== null) {
    const name = m[1]
    if (IGNORED_VARS.has(name)) continue
    const producers = varProducers.get(name)
    if (producers) {
      for (const p of producers) found.add(p)
    }
  }
  return found
}

function addVarProducers(
  varProducers: Map<string, Set<string>>,
  varName: string,
  producers: Iterable<string>
): void {
  if (IGNORED_VARS.has(varName)) return
  let bucket = varProducers.get(varName)
  for (const producer of producers) {
    if (!bucket) {
      bucket = new Set()
      varProducers.set(varName, bucket)
    }
    bucket.add(producer)
  }
}

interface ExtractedDag {
  steps: string[]
  edges: Array<[string, string]>
}

function extractDagFromSource(source: string): ExtractedDag | undefined {
  const cleaned = stripNextflowComments(source)
  const includes = parseIncludes(cleaned)
  const knownSteps = new Set<string>()
  for (const item of includes) {
    if (item.source.startsWith('plugin/')) continue
    if (!STEP_NAME_RE.test(item.alias)) continue
    if (IGNORED_STEP_NAMES.has(item.alias)) continue
    knownSteps.add(item.alias)
  }
  if (knownSteps.size < 2) return undefined

  const varProducers = new Map<string, Set<string>>()
  const activeSteps: string[] = []
  const activeStepSet = new Set<string>()
  const edgeSet = new Set<string>()

  const recordStep = (name: string): void => {
    if (!activeStepSet.has(name)) {
      activeStepSet.add(name)
      activeSteps.push(name)
    }
  }

  // Scan the body line by line (with multi-line statement buffering for calls & assignments).
  const lines = cleaned.split('\n')
  let idx = 0
  while (idx < lines.length) {
    const raw = lines[idx]
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith('include ')) {
      idx += 1
      continue
    }

    // 1. Check for step invocation: STEP_NAME ( ... )
    const callMatch = /^([A-Z][A-Z0-9_]*)\s*\(/.exec(trimmed)
    if (callMatch && knownSteps.has(callMatch[1])) {
      const stepName = callMatch[1]
      const openOffset = raw.indexOf('(')
      const restOfFile = lines.slice(idx).join('\n')
      const { content: argsText, end } = extractBalancedParen(restOfFile, openOffset)
      recordStep(stepName)

      const producers = collectReferencedProducers(argsText, knownSteps, varProducers)
      for (const producer of producers) {
        if (producer !== stepName) {
          recordStep(producer)
          edgeSet.add(`${producer}->${stepName}`)
        }
      }

      // Advance line index past the closing paren
      const consumedNewlines = restOfFile.slice(0, end + 1).split('\n').length - 1
      idx += Math.max(1, consumedNewlines + 1)
      continue
    }

    // 2. Collect a multi-line expression/assignment/chained statement until balanced
    //    parens/braces and no leading-dot continuation on the following line.
    let stmt = trimmed
    let parenBalance = (stmt.match(/\(/g)?.length ?? 0) - (stmt.match(/\)/g)?.length ?? 0)
    let braceBalance = (stmt.match(/\{/g)?.length ?? 0) - (stmt.match(/\}/g)?.length ?? 0)
    let cursor = idx
    while (cursor + 1 < lines.length) {
      const nextTrimmed = lines[cursor + 1].trim()
      const continuesChain = nextTrimmed.startsWith('.')
      const continuesBalanced =
        parenBalance > 0 ||
        (braceBalance > 0 &&
          (/\.(?:map|filter|mix|join|combine|branch|flatMap|groupTuple|set)\s*[({]/.test(stmt) ||
            /^[a-zA-Z_][a-zA-Z0-9_]*\s*=/.test(stmt)))
      if (!continuesChain && !continuesBalanced) break
      cursor += 1
      stmt += '\n' + nextTrimmed
      parenBalance +=
        (nextTrimmed.match(/\(/g)?.length ?? 0) - (nextTrimmed.match(/\)/g)?.length ?? 0)
      braceBalance +=
        (nextTrimmed.match(/\{/g)?.length ?? 0) - (nextTrimmed.match(/\}/g)?.length ?? 0)
    }

    // Check assignment: `lhs = rhs` (excluding `==`, `!=`, `<=`, `>=`)
    const assignMatch = /^(?:def\s+)?([a-zA-Z_][a-zA-Z0-9_]*)\s*=(?!=)\s*([\s\S]+)$/.exec(stmt)
    if (assignMatch) {
      const lhs = assignMatch[1]
      const rhs = assignMatch[2]
      const producers = collectReferencedProducers(rhs, knownSteps, varProducers)
      // Also capture direct call assignment like `ch_foo = STEP_A(x)`
      const rhsCallMatch = /^([A-Z][A-Z0-9_]*)\s*\(/.exec(rhs.trim())
      if (rhsCallMatch && knownSteps.has(rhsCallMatch[1])) {
        producers.add(rhsCallMatch[1])
      }
      if (producers.size > 0) {
        addVarProducers(varProducers, lhs, producers)
      }
    }

    // Check `.set { varName }`
    const setRe = /\.set\s*\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}/g
    let setMatch: RegExpExecArray | null
    while ((setMatch = setRe.exec(stmt)) !== null) {
      const targetVar = setMatch[1]
      const producers = collectReferencedProducers(stmt, knownSteps, varProducers)
      if (producers.size > 0) {
        addVarProducers(varProducers, targetVar, producers)
      }
    }

    // Also detect inline step calls inside expressions (e.g. `if (x) STEP(a)`)
    const inlineCallRe = /\b([A-Z][A-Z0-9_]*)\s*\(/g
    let inlineMatch: RegExpExecArray | null
    while ((inlineMatch = inlineCallRe.exec(stmt)) !== null) {
      const stepName = inlineMatch[1]
      if (!knownSteps.has(stepName)) continue
      const openPos = inlineMatch.index + inlineMatch[0].length - 1
      const { content: argsText } = extractBalancedParen(stmt, openPos)
      recordStep(stepName)
      const producers = collectReferencedProducers(argsText, knownSteps, varProducers)
      for (const producer of producers) {
        if (producer !== stepName) {
          recordStep(producer)
          edgeSet.add(`${producer}->${stepName}`)
        }
      }
    }

    idx = cursor + 1
  }

  if (activeSteps.length < 2) return undefined
  const edges: Array<[string, string]> = [...edgeSet].map((key) => {
    const [from, to] = key.split('->')
    return [from, to]
  })
  return { steps: activeSteps, edges }
}

function toMermaidDag(dag: ExtractedDag): string {
  const idByStep = new Map<string, string>()
  const lines = ['flowchart LR']
  dag.steps.forEach((step, index) => {
    const id = `v${index}`
    idByStep.set(step, id)
    lines.push(`    ${id}(["${step}"])`)
  })
  for (const [from, to] of dag.edges) {
    const fromId = idByStep.get(from)
    const toId = idByStep.get(to)
    if (fromId && toId) {
      lines.push(`    ${fromId} --> ${toId}`)
    }
  }
  return `${lines.join('\n')}\n`
}

/**
 * Statically derives a Mermaid process/subworkflow DAG from a Nextflow DSL2
 * workflow's `main.nf` / `workflows/*.nf` when a pre-generated `dag.mmd` is
 * absent. Returns `undefined` for single-process modules or non-DSL2 files so
 * callers cleanly fall back to the declared I/O contract graph.
 */
export function extractStaticNextflowDag(readComponentFile: ReadComponentFile): string | undefined {
  const entry = readComponentFile('main.nf')
  if (!entry) return undefined

  const cleanedEntry = stripNextflowComments(entry)
  const entryIncludes = parseIncludes(cleanedEntry)

  // Standard nf-core pipelines put their main DAG in `./workflows/<name>.nf`
  // imported by root `main.nf`. Prefer that file when present.
  for (const item of entryIncludes) {
    if (!item.source.includes('workflows/')) continue
    if (item.source.includes('subworkflows/')) continue
    const workflowSource = resolveWorkflowFile(readComponentFile, item.source)
    if (!workflowSource) continue
    const dag = extractDagFromSource(workflowSource)
    if (dag) return toMermaidDag(dag)
  }

  // Otherwise try parsing `main.nf` directly (handles subworkflows and flat workflows).
  const direct = extractDagFromSource(entry)
  return direct ? toMermaidDag(direct) : undefined
}
