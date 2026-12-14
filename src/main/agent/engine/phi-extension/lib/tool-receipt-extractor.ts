/**
 * Shared ToolExecutionReceipt extractor for both main-session Direct/Auto
 * execution harness and child PlanStep sessions (§3.3 / §3.4).
 *
 * Pure TypeScript module inside `phi-extension/lib`.
 */

import type { PlanCapabilityRef, PlanMethodIntent } from '../../../../../shared/planRunTypes'
import { parseMcpToolName } from './capabilities-block'
import type { CanonicalCapabilityRef } from './capability-discovery'
import type {
  ExecutionEvidenceRecord,
  ExecutionInputRef,
  ToolExecutionReceipt
} from './execution-evidence'
import { isBackgroundToolInvocation, isUserDeniedOrDeferredToolOutcome } from './execution-harness'
import { capabilityRefsMatch } from './method-constraints'
import { classifyXdevCall } from './rpc-xdev'

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

const SHELL_LAUNCHER_PREFIXES = new Set([
  'env',
  'time',
  'nice',
  'nohup',
  'sudo',
  'xargs',
  'command',
  'exec',
  'eval',
  'timeout',
  'stdbuf',
  'bash',
  'sh',
  'zsh',
  'pwsh',
  'powershell',
  'python',
  'python3',
  'rscript'
])

const LAUNCHER_FLAGS_WITH_VALUE = new Set([
  '-n',
  '-u',
  '-g',
  '-p',
  '-C',
  '-S',
  '-s',
  '-k',
  '-t',
  '-i',
  '-o',
  '-e',
  '--user',
  '--group',
  '--signal',
  '--kill-after',
  '--chdir',
  '--unset'
])

function commandInvokesForbiddenToken(cmd: string, tokens: readonly string[], depth = 0): boolean {
  if (depth > 3) return false
  const lowerTokens = tokens.map((t) => t.toLowerCase())
  const matchesToken = (candidate: string): boolean => {
    const cleaned = candidate
      .replace(/^["']+|["']+$/g, '')
      .trim()
      .toLowerCase()
    if (!cleaned) return false
    const base = cleaned.split(/[\\/]/).pop() ?? cleaned
    const baseNoExecExt = base.replace(/\.(?:exe|cmd|bat|ps1)$/i, '')
    return lowerTokens.some((tok) => cleaned === tok || base === tok || baseNoExecExt === tok)
  }

  // Pre-scan full command before splitting on `;` so multi-statement inline payloads like
  // `python3 -c "import os; os.system('fastqc a.fq')"` or `Rscript -e "system('fastqc a.fq')"`
  // are never broken across statement separators (§3.1).
  const preInlineRe =
    /(?:^|[\s;&|(])(?:(?:[A-Za-z0-9_./\\-]+[\\/])?(python3?|rscript|bash|sh|zsh|pwsh|powershell))\s+(?:--?[A-Za-z][A-Za-z0-9_-]*(?:\s+[^-\s'";&|][^\s'";&|]*)?\s+)*?(?:-c|-lc|-e|-command)\s+(['"])([\s\S]+?)\2/giu
  let inlineMatch: RegExpExecArray | null
  while ((inlineMatch = preInlineRe.exec(cmd)) !== null) {
    const launcher = inlineMatch[1]!.toLowerCase()
    const payload = inlineMatch[3]!.trim()
    if (!payload) continue
    if (launcher === 'python' || launcher === 'python3' || launcher === 'rscript') {
      if (evalCodeInvokesForbiddenToken(payload, tokens)) return true
    } else if (commandInvokesForbiddenToken(payload, tokens, depth + 1)) {
      return true
    }
  }

  // Split shell command into pipeline/statement segments; check ONLY executable positions
  // (or launcher target args like `nextflow run <target>` / `conda run ... <exec>`),
  // so reading existing reports (`cat results/fastqc.html`) NEVER triggers a false positive (§3.1).
  const segments = cmd.split(/(?:\r?\n|&&|\|\||[;|]|`|\$\()/u)
  for (const rawSegment of segments) {
    const trimmedSeg = rawSegment.trim()
    if (!trimmedSeg) continue
    const words = trimmedSeg.split(/\s+/u).filter(Boolean)
    let i = 0
    while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!)) i += 1
    if (i >= words.length) continue
    const first = words[i]!
    if (matchesToken(first)) return true
    const firstBase =
      first
        .replace(/^["']+|["']+$/g, '')
        .split(/[\\/]/)
        .pop()
        ?.toLowerCase() ?? ''
    if (firstBase === 'nextflow' && words[i + 1]?.toLowerCase() === 'run' && words[i + 2]) {
      const target = words[i + 2]!.replace(/^\.\//, '')
      if (
        matchesToken(target) ||
        lowerTokens.some((tok) => target.toLowerCase().endsWith(`/${tok}`))
      ) {
        return true
      }
    }
    if (
      (firstBase === 'conda' || firstBase === 'micromamba' || firstBase === 'mamba') &&
      words[i + 1]?.toLowerCase() === 'run'
    ) {
      let j = i + 2
      while (j < words.length && words[j]!.startsWith('-')) {
        const flag = words[j]!
        j += flag === '-n' || flag === '--name' || flag === '-p' || flag === '--prefix' ? 2 : 1
      }
      if (j < words.length && matchesToken(words[j]!)) return true
    }
    if (SHELL_LAUNCHER_PREFIXES.has(firstBase)) {
      // Handle `bash -c ' ... '` / `python3 -c "..."` inline code payloads
      const inlineFlagMatch = /\s(?:-c|-lc|-command)\s+(['"])([\s\S]+?)\1/iu.exec(trimmedSeg)
      if (inlineFlagMatch?.[2]) {
        const inner = inlineFlagMatch[2].trim()
        if (firstBase === 'python' || firstBase === 'python3') {
          if (evalCodeInvokesForbiddenToken(inner, tokens)) return true
        } else if (commandInvokesForbiddenToken(inner, tokens, depth + 1)) {
          return true
        }
      }
      let j = i + 1
      while (
        j < words.length &&
        (words[j]!.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[j]!))
      ) {
        const flag = words[j]!
        j += LAUNCHER_FLAGS_WITH_VALUE.has(flag) ? 2 : 1
      }
      if (
        firstBase === 'timeout' &&
        j < words.length &&
        /^\d+(?:\.\d+)?[smhd]?$/i.test(words[j]!)
      ) {
        j += 1
      }
      if (j < words.length) {
        if (matchesToken(words[j]!)) return true
        const rest = words
          .slice(j)
          .join(' ')
          .replace(/^["']+|["']+$/g, '')
          .trim()
        if (rest && rest !== trimmedSeg && commandInvokesForbiddenToken(rest, tokens, depth + 1)) {
          return true
        }
      }
    }
  }
  return false
}

function evalCodeInvokesForbiddenToken(code: string, tokens: readonly string[]): boolean {
  const hasExecSink =
    /(?:subprocess\.[A-Za-z_]+|os\.system|os\.popen|system2?|processx::run|execSync|execFileSync|spawn(?:Sync)?)\s*\(/i.test(
      code
    )
  // Strip read-only file-open/path calls before scanning indirect string variables
  // so `subprocess.run(['ls']); open('results/fastqc').read()` never false-positives.
  const codeWithoutFileReads = code.replace(
    /\b(?:open|Path|read_csv|read_table|read_excel|readLines|read\.csv|read\.table|readFileSync|readFile)\s*\([^)\n]*\)/giu,
    ' __FILE_READ__ '
  )
  for (const token of tokens) {
    const escaped = escapeRegExp(token)
    // Match subprocess/system/exec/spawn, dynamic import, or R library/processx sinks,
    // NOT reading existing files like `open('fastqc.html')`.
    const sinkRe = new RegExp(
      `(?:subprocess\\.[A-Za-z_]+|os\\.system|os\\.popen|system2?|processx::run|execSync|execFileSync|spawn(?:Sync)?)\\s*\\([^\\n)]{0,160}(?<![A-Za-z0-9_.-])${escaped}(?![A-Za-z0-9_.-])|(?:^|[;\\n])\\s*(?:import|from)\\s+${escaped}\\b|(?:importlib\\.import_module|__import__|library|require)\\s*\\(\\s*['"]?${escaped}['"]?\\s*[,)]`,
      'im'
    )
    if (sinkRe.test(code)) return true
    if (
      hasExecSink &&
      new RegExp(`['"](?:[^'"\\n]*[\\/])?${escaped}(?:\\s[^'"\\n]*)?['"]`, 'i').test(
        codeWithoutFileReads
      )
    ) {
      return true
    }
  }
  return false
}

/**
 * Checks whether a tool invocation violates any `forbidden` method constraint (§3.1),
 * including direct shell/eval command invocations of a forbidden wrapper or skill
 * while allowing read-only inspection of existing report files.
 */
export function findForbiddenIntentViolation(options: {
  readonly effectiveToolName: string
  readonly effectiveArgs: unknown
  readonly intents: readonly PlanMethodIntent[]
  readonly resolveScriptToolSkill?: (toolName: string) => string | undefined
}): PlanMethodIntent | undefined {
  const forbiddenIntents = options.intents.filter((i) => i.mode === 'forbidden')
  if (forbiddenIntents.length === 0) return undefined
  const cap = inferReceiptCapability(
    options.effectiveToolName,
    options.effectiveArgs,
    options.resolveScriptToolSkill
  )
  if (cap && cap.kind !== 'specialist') {
    const planCap = cap as PlanCapabilityRef
    const direct = forbiddenIntents.find(
      (intent) =>
        intent.target.kind !== 'methodology' && capabilityRefsMatch(intent.target, planCap, 'broad')
    )
    if (direct) return direct
  }
  // §3.1: Also catch direct shell/eval invocations of a forbidden wrapper or skill
  if (
    options.effectiveToolName === 'bash' ||
    options.effectiveToolName === 'powershell' ||
    options.effectiveToolName === 'eval'
  ) {
    const rec =
      options.effectiveArgs && typeof options.effectiveArgs === 'object'
        ? (options.effectiveArgs as Record<string, unknown>)
        : undefined
    const text =
      typeof rec?.command === 'string' ? rec.command : typeof rec?.code === 'string' ? rec.code : ''
    if (text.trim()) {
      for (const intent of forbiddenIntents) {
        if (
          intent.target.kind !== 'wrapper' &&
          intent.target.kind !== 'skill' &&
          intent.target.kind !== 'script'
        ) {
          continue
        }
        const fullId = intent.target.id?.trim() ?? ''
        if (!fullId) continue
        const shortId = fullId.split('/').pop()?.trim() ?? ''
        const tokens = [fullId, ...(shortId.length >= 3 ? [shortId] : [])]
        const hit =
          options.effectiveToolName === 'eval'
            ? evalCodeInvokesForbiddenToken(text, tokens)
            : commandInvokesForbiddenToken(text, tokens)
        if (hit) return intent
      }
    }
  }
  return undefined
}

export function unwrapXdevToolArgs(
  toolName: string,
  args: unknown
): { effectiveToolName: string; effectiveArgs: unknown } {
  const xdev = classifyXdevCall(toolName, args)
  if (xdev?.kind !== 'dispatch') return { effectiveToolName: toolName, effectiveArgs: args }
  let effectiveArgs: unknown = undefined
  if (
    args &&
    typeof args === 'object' &&
    typeof (args as { content?: unknown }).content === 'string'
  ) {
    try {
      const parsed = JSON.parse((args as { content: string }).content)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        effectiveArgs = parsed
      }
    } catch {
      // Leave effectiveArgs undefined when the xdev payload is not valid JSON object.
    }
  }
  return { effectiveToolName: xdev.name, effectiveArgs }
}

export function inferReceiptCapability(
  toolName: string,
  args: unknown,
  resolveScriptToolSkill?: (name: string) => string | undefined
): CanonicalCapabilityRef | undefined {
  const rec = args && typeof args === 'object' ? (args as Record<string, unknown>) : undefined
  const str = (key: string): string | undefined =>
    rec && typeof rec[key] === 'string' && rec[key].trim().length > 0
      ? (rec[key] as string).trim()
      : undefined
  // Only `wrapper_run` directly executes a wrapper; `Wrapper` is a specialist delegation tool.
  // Check `id` first to match `wrapper_run`'s actual execution target (`tools.ts`) so decoy
  // `wrapper`/`wrapperId` fields cannot spoof capability attribution or bypass forbidden checks.
  if (toolName === 'wrapper_run') {
    const id = str('id') ?? str('wrapper') ?? str('wrapperId') ?? str('name') ?? toolName
    return { kind: 'wrapper', id }
  }
  if (toolName === 'skill_run') {
    const id = str('skill') ?? str('skillId') ?? str('name') ?? toolName
    return { kind: 'skill', id }
  }
  if (toolName === 'inspect_dataset') {
    return { kind: 'inspect', id: 'inspect_dataset' }
  }
  if (toolName.startsWith('mcp__')) {
    const parsed = parseMcpToolName(toolName)
    return {
      kind: 'mcp',
      id: toolName,
      ...(parsed.server ? { server: parsed.server } : {}),
      ...(parsed.tool ? { tool: parsed.tool } : {})
    }
  }
  if (toolName === 'bash' || toolName === 'powershell' || toolName === 'eval') {
    return { kind: 'script', id: toolName }
  }
  const declaredSkill = resolveScriptToolSkill?.(toolName)
  if (declaredSkill) {
    return { kind: 'skill', id: declaredSkill }
  }
  return undefined
}

export function inferActualInputs(args: unknown): ExecutionInputRef[] | undefined {
  if (!args || typeof args !== 'object') return undefined
  const entries: Array<{ host: string; canonicalPath: string }> = []
  const seenObjects = new WeakSet<object>()
  const pushValue = (value: unknown, depth: number): void => {
    if (depth > 6 || value === null || value === undefined) return
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (trimmed.length > 0) entries.push({ host: 'local', canonicalPath: trimmed })
      return
    }
    if (typeof value !== 'object') return
    if (seenObjects.has(value)) return
    seenObjects.add(value)
    if (Array.isArray(value)) {
      for (const item of value) pushValue(item, depth + 1)
      return
    }
    const obj = value as Record<string, unknown>
    if (typeof obj.path === 'string' && obj.path.trim().length > 0) {
      const host = obj.source === 'remote' ? 'remote' : 'local'
      entries.push({ host, canonicalPath: obj.path.trim() })
      return
    }
    for (const v of Object.values(obj)) {
      if (typeof v === 'string') {
        const trimmed = v.trim()
        // Only treat nested strings as file paths when they contain a path separator or file extension
        if (/[\\/]|\.[A-Za-z0-9]{1,8}$/u.test(trimmed)) {
          entries.push({ host: 'local', canonicalPath: trimmed })
        }
      } else {
        pushValue(v, depth + 1)
      }
    }
  }
  const scanRecord = (rec: Record<string, unknown>, depth: number): void => {
    if (seenObjects.has(rec) || depth > 4) return
    seenObjects.add(rec)
    for (const key of [
      'input',
      'inputs',
      'inputPath',
      'inputPaths',
      'path',
      'file',
      'filePath',
      'files',
      'reads',
      'samplesheet',
      'sample_sheet',
      'samples',
      'fastq',
      'fastq_1',
      'fastq_2',
      'r1',
      'r2',
      'bam',
      'cram',
      'vcf',
      'bed',
      'gtf',
      'gff',
      'fasta',
      'counts',
      'matrix',
      'table',
      'dataset',
      'data',
      'tsv',
      'csv'
    ]) {
      if (key in rec) pushValue(rec[key], depth + 1)
    }
    // Support `skill_run({ args: ["--input", "data.csv"] })` path extraction
    if (Array.isArray(rec.args)) {
      for (const item of rec.args) {
        if (typeof item !== 'string') continue
        const trimmed = item.trim()
        if (!trimmed || trimmed.startsWith('-')) continue
        if (/[\\/]|\.[A-Za-z0-9]{1,8}$/u.test(trimmed)) {
          entries.push({ host: 'local', canonicalPath: trimmed })
        }
      }
    }
  }
  const root = args as Record<string, unknown>
  scanRecord(root, 0)
  if (root.params && typeof root.params === 'object' && !Array.isArray(root.params)) {
    scanRecord(root.params as Record<string, unknown>, 1)
  }
  if (entries.length === 0) return undefined
  const dedup = new Map<string, { host: string; canonicalPath: string }>()
  for (const entry of entries) {
    dedup.set(`${entry.host}\0${entry.canonicalPath}`, entry)
  }
  return [...dedup.values()].map(({ host, canonicalPath }) => ({
    host,
    canonicalPath,
    contentDigest: 'unverified'
  }))
}

export interface ExtractToolResultReceiptInput {
  readonly rawToolName: string
  readonly rawArgs: unknown
  readonly effectiveToolName: string
  readonly effectiveArgs: unknown
  readonly toolCallId?: string
  readonly fallbackSeq?: number
  readonly resultText: string
  readonly details?: unknown
  readonly isError: boolean
  readonly planRunId?: string
  readonly stepId?: string
  readonly agentRunId?: string
  /** Optional resolver mapping a declared skill script tool name to its owning skill ID. */
  readonly resolveScriptToolSkill?: (toolName: string) => string | undefined
  /** Lookup existing execution record by wrapperRunId for async wrapper_wait/status/cancel transitions. */
  readonly findByWrapperRunId?: (runId: string) => ExecutionEvidenceRecord | undefined
}

function inferProducedArtifacts(
  execId: string,
  details: unknown
): import('./execution-evidence').ArtifactEvidenceRecord[] | undefined {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return undefined
  const rec = details as Record<string, unknown>
  const rawList: unknown[] = []
  for (const key of ['artifacts', 'producedArtifacts', 'outputs', 'deliverables', 'files']) {
    const val = rec[key]
    if (Array.isArray(val)) rawList.push(...val)
    else if (typeof val === 'string' && val.trim()) rawList.push(val.trim())
  }
  if (typeof rec.outputPath === 'string' && rec.outputPath.trim()) {
    rawList.push(rec.outputPath.trim())
  }
  if (rawList.length === 0) return undefined
  const seen = new Set<string>()
  const out: import('./execution-evidence').ArtifactEvidenceRecord[] = []
  let idx = 0
  for (const item of rawList) {
    let pathVal = ''
    let digest = 'unverified'
    let host = 'local'
    if (typeof item === 'string') {
      pathVal = item.trim()
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const o = item as Record<string, unknown>
      if (o.exists === false) continue
      pathVal =
        typeof o.path === 'string'
          ? o.path.trim()
          : typeof o.filePath === 'string'
            ? o.filePath.trim()
            : ''
      if (typeof o.contentDigest === 'string' && o.contentDigest.trim()) {
        digest = o.contentDigest.trim()
      } else if (typeof o.sha256 === 'string' && o.sha256.trim()) {
        digest = o.sha256.trim()
      }
      if (o.location === 'remote') {
        host =
          typeof o.connectionId === 'string' && o.connectionId.trim()
            ? o.connectionId.trim()
            : 'remote'
      }
    }
    if (!pathVal || seen.has(pathVal)) continue
    seen.add(pathVal)
    idx += 1
    out.push({
      artifactId: `${execId}:art:${idx}`,
      path: pathVal,
      host,
      role: 'primary',
      contentDigest: digest,
      producedByExecutionId: execId,
      ...(digest !== 'unverified' ? { verified: true } : {})
    })
  }
  return out.length > 0 ? out : undefined
}

export function extractToolResultReceipt(
  input: ExtractToolResultReceiptInput
): ToolExecutionReceipt | undefined {
  const detailsRec =
    input.details && typeof input.details === 'object'
      ? (input.details as Record<string, unknown>)
      : undefined
  const detailState = typeof detailsRec?.state === 'string' ? detailsRec.state : undefined
  const wrapperRunId =
    typeof detailsRec?.runId === 'string' && detailsRec.runId.trim().length > 0
      ? detailsRec.runId.trim()
      : undefined

  const capability = inferReceiptCapability(
    input.effectiveToolName,
    input.effectiveArgs,
    input.resolveScriptToolSkill
  )
  if (capability) {
    const isBackground = isBackgroundToolInvocation(
      input.effectiveToolName,
      input.effectiveArgs,
      input.resultText,
      input.details
    )
    const isUserDeniedOrDeferred = isUserDeniedOrDeferredToolOutcome({
      isError: input.isError,
      resultText: input.resultText,
      details: input.details
    })
    const rawExecId = input.toolCallId || `${input.effectiveToolName}-${input.fallbackSeq ?? 1}`
    const execId = input.agentRunId ? `${input.agentRunId}:${rawExecId}` : rawExecId
    const actualInputs = inferActualInputs(input.effectiveArgs)
    let kind: ToolExecutionReceipt['kind'] = 'terminal'
    let status: ToolExecutionReceipt['status'] = input.isError ? 'failed' : 'succeeded'
    if (isUserDeniedOrDeferred) {
      kind = 'terminal'
      status = 'cancelled'
    } else if (input.effectiveToolName === 'wrapper_run' || isBackground) {
      if (!input.isError && (detailState === 'completed' || detailState === 'succeeded')) {
        kind = 'terminal'
        status = 'succeeded'
      } else if (detailState === 'failed' || detailState === 'cancelled') {
        kind = 'terminal'
        status = detailState
      } else if (detailState === 'lost') {
        kind = 'terminal'
        status = 'failed'
      } else if (input.isError) {
        kind = 'terminal'
        status = 'failed'
      } else {
        kind = 'submit'
        status = 'submitted_only'
      }
    }
    const producedArtifacts =
      kind === 'terminal' && status === 'succeeded'
        ? inferProducedArtifacts(execId, input.details)
        : undefined
    const mcpResultRef =
      capability.kind === 'mcp' && kind === 'terminal' && status === 'succeeded'
        ? typeof detailsRec?.resultRef === 'string' && detailsRec.resultRef.trim()
          ? detailsRec.resultRef.trim()
          : input.toolCallId || rawExecId
        : undefined
    return {
      eventId: `receipt:${execId}:${kind}`,
      executionId: execId,
      seq: 1,
      kind,
      timestamp: new Date().toISOString(),
      toolCallId: input.toolCallId || rawExecId,
      ...(input.planRunId ? { planRunId: input.planRunId } : {}),
      ...(input.stepId ? { stepId: input.stepId } : {}),
      ...(input.agentRunId ? { agentRunId: input.agentRunId } : {}),
      ...(wrapperRunId ? { wrapperRunId } : {}),
      ...(actualInputs ? { actualInputs } : {}),
      ...(producedArtifacts ? { artifacts: producedArtifacts } : {}),
      ...(mcpResultRef ? { resultRef: mcpResultRef } : {}),
      capability,
      status,
      schemaValid: kind === 'terminal' && status === 'succeeded'
    }
  }

  if (
    wrapperRunId &&
    (input.effectiveToolName === 'wrapper_wait' ||
      input.effectiveToolName === 'wrapper_status' ||
      input.effectiveToolName === 'wrapper_cancel')
  ) {
    const existing = input.findByWrapperRunId?.(wrapperRunId)
    if (!existing) return undefined
    let terminalStatus: ToolExecutionReceipt['status'] | undefined
    if (!input.isError && (detailState === 'completed' || detailState === 'succeeded')) {
      terminalStatus = 'succeeded'
    } else if (
      detailState === 'cancelled' ||
      (input.effectiveToolName === 'wrapper_cancel' && !input.isError)
    ) {
      terminalStatus = 'cancelled'
    } else if (detailState === 'failed' || detailState === 'lost') {
      terminalStatus = 'failed'
    }
    if (!terminalStatus) return undefined
    const resolvedAgentRunId =
      input.agentRunId && (!input.stepId || !existing.stepId || existing.stepId === input.stepId)
        ? input.agentRunId
        : existing.agentRunId
    const producedArtifacts =
      terminalStatus === 'succeeded'
        ? inferProducedArtifacts(existing.executionId, input.details)
        : undefined
    return {
      eventId: `receipt:${existing.executionId}:terminal:${terminalStatus}`,
      executionId: existing.executionId,
      seq: existing.lastSeq + 1,
      kind: 'terminal',
      timestamp: new Date().toISOString(),
      ...(existing.planRunId ? { planRunId: existing.planRunId } : {}),
      ...(existing.stepId ? { stepId: existing.stepId } : {}),
      ...(existing.sessionRunId ? { sessionRunId: existing.sessionRunId } : {}),
      ...(resolvedAgentRunId ? { agentRunId: resolvedAgentRunId } : {}),
      wrapperRunId,
      ...(existing.capability ? { capability: existing.capability } : {}),
      ...(producedArtifacts ? { artifacts: producedArtifacts } : {}),
      status: terminalStatus,
      schemaValid: terminalStatus === 'succeeded'
    }
  }

  return undefined
}
