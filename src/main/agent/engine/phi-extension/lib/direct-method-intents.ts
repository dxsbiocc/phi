import type { PlanCapabilityRef, PlanMethodIntent } from '../../../../../shared/planRunTypes'
import type { ExecutionEvidenceRecord, EvidenceLevel } from './execution-evidence'
import {
  capabilityRefsMatch,
  verifyMethodConstraintsForCompletion,
  type AuthorizedConstraintChange
} from './method-constraints'

export interface KnownDirectCapability {
  readonly kind: 'wrapper' | 'skill' | 'mcp' | 'plugin'
  readonly id: string
  readonly source?: 'builtin' | 'project' | 'plugin' | 'official_package' | 'local_custom'
  readonly packageId?: string
  readonly server?: string
  readonly tool?: string
}

export interface DirectIntentExtractionResult {
  readonly intents: readonly PlanMethodIntent[]
  readonly conflicts: readonly string[]
}

export interface DirectVerificationSummary {
  readonly sessionRunId: string
  readonly timestamp: string
  readonly canComplete: boolean
  readonly highestEvidenceLevel: EvidenceLevel
  readonly intentCount: number
  readonly executionCount: number
  readonly violations: readonly string[]
  readonly intentIds: readonly string[]
}

const PURE_DISCUSSION_RE =
  /^(?:what\s+is\s+the\s+difference\s+between\s+.+|compare\s+.+\s+(?:and|vs\.?)\s+.+|explain\s+.+|how\s+does\s+.+|tell\s+me\s+about\s+.+|is\s+.+\s+installed|.+有什么区别|比较.+和.+的(?:区别|差异)|介绍(?:一下)?.+|解释(?:一下)?.+|请问.+是什么)[?？\s]*$/iu

const MODE_MARKERS: readonly {
  readonly mode: 'forbidden' | 'preferred' | 'required'
  readonly re: RegExp
}[] = [
  {
    mode: 'forbidden',
    re: /\b(?:do\s+not|don't|never|avoid|forbid|without)(?:\s+[a-z]+){0,6}\s+(?:use|using|run|running|call|calling|invoke|invoking)(?:\s+(?:or|and|nor)\s+(?:use|using|run|running|call|calling|invoke|invoking))*|\b(?:avoid|forbid|without)\b|(?:不要|别|禁止|切勿|不能|不可|无需|不用)(?:[^\s，,。；;]{0,16}(?:使用|用|运行|调用|跑)(?:\s*(?:或|或者|以及|和|与)\s*(?:使用|用|运行|调用|跑))*)?|(?:禁用|跳过)/giu
  },
  {
    mode: 'preferred',
    re: /\b(?:prefer|preferably|ideally\s+use|try\s+to\s+use)\b|(?:最好|优先|尽量|建议)[^\s，,。；;]{0,4}(?:使用|用|运行|调用|跑)/giu
  },
  {
    mode: 'required',
    re: /\b(?:must\s+use|strictly\s+use|use|run|execute|invoke|call|via)\b|(?:必须|务必|请使用|请用|使用|通过|用)(?!于)/giu
  }
]

const INPUT_FILE_RE =
  /(?:^|[\s"'`([,，、])([A-Za-z0-9_./-]+\.(?:csv|tsv|txt|fq|fastq|fa|fasta|bam|sam|vcf|bed|gtf|gff|h5ad|h5|rds|rdata|parquet|json|xlsx|xls|gz|bz2))(?=$|[\s"'`)\],，。、;；:：])/giu

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function splitSentences(prompt: string): string[] {
  return prompt
    .split(/[。！？!?\n;；]+/u)
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
}

function extractMentionedInputPaths(text: string): string[] {
  const seen = new Set<string>()
  const results: string[] = []
  INPUT_FILE_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = INPUT_FILE_RE.exec(text)) !== null) {
    const candidate = match[1]?.trim()
    if (!candidate || seen.has(candidate)) continue
    seen.add(candidate)
    results.push(candidate)
  }
  return results
}

function toCapabilityRef(
  cap: KnownDirectCapability,
  hasAmbiguousSource: boolean
): PlanCapabilityRef {
  if (cap.kind === 'mcp') {
    const slashIdx = cap.id.indexOf('/')
    const parsedServer = slashIdx > 0 ? cap.id.slice(0, slashIdx).trim() : cap.id.trim()
    const parsedTool = slashIdx > 0 ? cap.id.slice(slashIdx + 1).trim() : ''
    return {
      kind: 'mcp',
      server: cap.server?.trim() || parsedServer || cap.id,
      tool: cap.tool?.trim() || parsedTool || '*'
    }
  }
  // Omit packageId (and unambiguous source) because tool execution receipts
  // from wrapper_run/skill_run carry canonical id without catalog packageId.
  return {
    kind: cap.kind,
    id: cap.id,
    ...(hasAmbiguousSource && cap.source ? { source: cap.source } : {})
  }
}

function capabilityTokens(cap: KnownDirectCapability): string[] {
  const tokens = new Set<string>()
  if (cap.id.trim()) tokens.add(cap.id.trim())
  const shortId = cap.id.split('/').pop()?.trim()
  if (shortId && shortId.length >= 3) tokens.add(shortId)
  if (cap.kind === 'mcp' && cap.server && cap.tool) {
    tokens.add(`${cap.server}/${cap.tool}`)
    tokens.add(`mcp__${cap.server}__${cap.tool}`)
    tokens.add(`mcp__${cap.server}_${cap.tool}`)
    if (cap.tool.length >= 3) tokens.add(cap.tool)
  }
  return [...tokens].sort((a, b) => b.length - a.length)
}

function findAllMentions(sentence: string, cap: KnownDirectCapability): number[] {
  const indices: number[] = []
  for (const token of capabilityTokens(cap)) {
    // Exclude `.` from boundaries so filenames like `fastqc.html` never match `fastqc`.
    const re = new RegExp(`(?<![A-Za-z0-9_./-])${escapeRegExp(token)}(?![A-Za-z0-9_./-])`, 'gi')
    let match: RegExpExecArray | null
    while ((match = re.exec(sentence)) !== null) {
      if (!indices.some((existing) => Math.abs(existing - match!.index) < token.length)) {
        indices.push(match.index)
      }
    }
  }
  return indices.sort((a, b) => a - b)
}

function classifyClosestPrecedingMode(
  sentence: string,
  mentionIndex: number
): 'required' | 'preferred' | 'forbidden' | undefined {
  const windowStart = Math.max(0, mentionIndex - 48)
  let prefix = sentence.slice(windowStart, mentionIndex)
  // Stop lookbehind at the nearest comma boundary unless immediately followed by a
  // coordinating conjunction (so "不要使用 fastqc，只看已有 multiqc 报告" never bleeds).
  const commaIdx = Math.max(prefix.lastIndexOf(','), prefix.lastIndexOf('，'))
  if (commaIdx >= 0) {
    const afterComma = prefix.slice(commaIdx + 1)
    if (!/^\s*(?:(?:and|or|nor)\b|以及|和|或|与)/iu.test(afterComma)) {
      prefix = afterComma
    }
  }
  let bestMode: 'forbidden' | 'preferred' | 'required' | undefined
  let bestEnd = -1
  let bestPriority = -1
  const priority = { forbidden: 3, preferred: 2, required: 1 } as const
  for (const { mode, re } of MODE_MARKERS) {
    re.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = re.exec(prefix)) !== null) {
      const end = match.index + match[0].length
      if (end > bestEnd || (end === bestEnd && priority[mode] > bestPriority)) {
        bestEnd = end
        bestMode = mode
        bestPriority = priority[mode]
      }
    }
  }
  return bestMode
}

/**
 * Extracts explicit Direct / Auto method constraints from a user prompt (§3.1).
 * Pure discussions/questions produce zero obligations. Conflicts are resolved
 * deterministically: `forbidden` overrides `preferred`, and `forbidden` + `required`
 * on the same target drops the contradictory `required` obligation while surfacing
 * an explicit conflict for clarification (preventing an unsolvable deadlock).
 */
function recordSentenceCapMention(input: {
  sentence: string
  cap: KnownDirectCapability
  idx: number
  key: string
  hasAmbiguousSource: boolean
  collidingCaps: readonly KnownDirectCapability[]
  handledAmbiguous: Set<string>
  conflicts: string[]
  rawIntents: PlanMethodIntent[]
  sentenceInputs: readonly string[]
  promptInputs: readonly string[]
  sessionRunId: string
  nextSeq: () => number
}): void {
  const mode = classifyClosestPrecedingMode(input.sentence, input.idx)
  if (!mode) return
  const isSpanAmbiguous = input.collidingCaps.length > 1
  if ((input.hasAmbiguousSource || isSpanAmbiguous) && mode !== 'forbidden') {
    const ambKey = isSpanAmbiguous ? `span:${input.idx}` : input.key
    if (!input.handledAmbiguous.has(ambKey)) {
      input.handledAmbiguous.add(ambKey)
      const candidates = input.collidingCaps.map((c) => c.id).join(', ')
      input.conflicts.push(
        `Ambiguous capability mention matches multiple entries (${candidates || input.cap.id}); clarify which capability to use before execution.`
      )
    }
    return
  }
  const ref = toCapabilityRef(input.cap, false)
  if (ref.kind === 'mcp' && ref.tool !== '*' && ref.tool !== '') {
    const wildcardIdx = input.rawIntents.findIndex(
      (existing) =>
        existing.mode === mode &&
        existing.target.kind === 'mcp' &&
        (existing.target.tool === '*' || existing.target.tool === '') &&
        capabilityRefsMatch(existing.target, ref, 'broad')
    )
    if (wildcardIdx >= 0) {
      input.rawIntents[wildcardIdx] = { ...input.rawIntents[wildcardIdx]!, target: ref }
      return
    }
  }
  const duplicate = input.rawIntents.some(
    (existing) =>
      existing.mode === mode &&
      existing.target.kind !== 'methodology' &&
      (capabilityRefsMatch(existing.target, ref, 'broad') ||
        (ref.kind === 'mcp' &&
          (ref.tool === '*' || ref.tool === '') &&
          capabilityRefsMatch(ref, existing.target, 'broad')))
  )
  if (duplicate) return
  const scopedInputs =
    mode === 'required' && ref.kind !== 'mcp'
      ? input.sentenceInputs.length > 0
        ? input.sentenceInputs
        : input.promptInputs
      : []
  input.rawIntents.push({
    id: `direct:${input.sessionRunId}:${input.nextSeq()}`,
    mode,
    target: ref,
    ...(scopedInputs.length > 0 ? { scope: { inputPaths: [...scopedInputs] } } : {}),
    source: 'user',
    sourceRef: `sessionRun:${input.sessionRunId}`
  })
}

export function extractDirectMethodIntents(options: {
  prompt: string
  sessionRunId: string
  knownCapabilities?: readonly KnownDirectCapability[]
}): DirectIntentExtractionResult {
  const prompt = options.prompt.trim()
  if (!prompt) {
    return { intents: [], conflicts: [] }
  }
  const known = options.knownCapabilities ?? []
  if (known.length === 0) {
    return { intents: [], conflicts: [] }
  }

  const sentences = splitSentences(prompt)
  const promptInputs = extractMentionedInputPaths(prompt)
  const rawIntents: PlanMethodIntent[] = []
  const conflicts: string[] = []
  let seq = 0

  const idCounts = new Map<string, number>()
  for (const cap of known) {
    const key = `${cap.kind}:${cap.id.toLowerCase()}`
    idCounts.set(key, (idCounts.get(key) ?? 0) + 1)
  }

  const ACTION_OR_CONSTRAINT_MARKER_RE =
    /\b(?:must\s+use|must\s+run|do\s+not\s+use|don't\s+use|never\s+use|forbid|forbidden|avoid|without)\b|(?:必须|务必|请用|请使用|不要用|不要使用|禁止|严禁|不得使用)/iu

  for (const sentence of sentences) {
    const sentenceInputs = extractMentionedInputPaths(sentence)
    if (
      PURE_DISCUSSION_RE.test(sentence) &&
      sentenceInputs.length === 0 &&
      !ACTION_OR_CONSTRAINT_MARKER_RE.test(sentence)
    ) {
      continue
    }
    const handledAmbiguous = new Set<string>()
    // Pre-scan all (cap, mentionIndex) hits in this sentence so short-name collisions
    // across distinct capability IDs at the same span are caught as ambiguity conflicts.
    const hitsByIndex = new Map<number, KnownDirectCapability[]>()
    const capMentions: Array<{ cap: KnownDirectCapability; mentions: number[] }> = []
    for (const cap of known) {
      const mentions = findAllMentions(sentence, cap)
      if (mentions.length === 0) continue
      capMentions.push({ cap, mentions })
      for (const idx of mentions) {
        const list = hitsByIndex.get(idx) ?? []
        list.push(cap)
        hitsByIndex.set(idx, list)
      }
    }
    for (const { cap, mentions } of capMentions) {
      const key = `${cap.kind}:${cap.id.toLowerCase()}`
      const hasAmbiguousSource = (idCounts.get(key) ?? 0) > 1
      for (const idx of mentions) {
        recordSentenceCapMention({
          sentence,
          cap,
          idx,
          key,
          hasAmbiguousSource,
          collidingCaps: hitsByIndex.get(idx) ?? [],
          handledAmbiguous,
          conflicts,
          rawIntents,
          sentenceInputs,
          promptInputs,
          sessionRunId: options.sessionRunId,
          nextSeq: () => {
            seq += 1
            return seq
          }
        })
      }
    }
  }

  // Resolve conflicts (§3.1): forbidden overrides preferred; forbidden + required
  // keeps forbidden and surfaces conflict (avoiding an unsolvable execution deadlock).
  const forbiddenIntents = rawIntents.filter((i) => i.mode === 'forbidden')
  const resolved: PlanMethodIntent[] = []
  for (const intent of rawIntents) {
    if (intent.mode === 'preferred' && intent.target.kind !== 'methodology') {
      const blockedBy = forbiddenIntents.find(
        (f) =>
          f.target.kind !== 'methodology' &&
          capabilityRefsMatch(f.target, intent.target as PlanCapabilityRef, 'broad')
      )
      if (blockedBy) {
        conflicts.push(
          `Preferred intent "${intent.id}" overridden by forbidden intent "${blockedBy.id}".`
        )
        continue
      }
    }
    if (intent.mode === 'required' && intent.target.kind !== 'methodology') {
      const blockedBy = forbiddenIntents.find(
        (f) =>
          f.target.kind !== 'methodology' &&
          capabilityRefsMatch(f.target, intent.target as PlanCapabilityRef, 'broad')
      )
      if (blockedBy) {
        conflicts.push(
          `Conflict between required intent "${intent.id}" and forbidden intent "${blockedBy.id}" — clarify before execution.`
        )
        continue
      }
    }
    resolved.push(intent)
  }

  return { intents: resolved, conflicts }
}

const EVIDENCE_RANK: Record<EvidenceLevel, number> = { L0: 0, L1: 1, L2: 2, L3: 3, L4: 4 }

export function buildDirectVerificationSummary(input: {
  sessionRunId: string
  intents: readonly PlanMethodIntent[]
  executions: readonly ExecutionEvidenceRecord[]
  authorizedChanges?: readonly AuthorizedConstraintChange[]
  now?: string
}): DirectVerificationSummary {
  const verdict = verifyMethodConstraintsForCompletion({
    intents: input.intents,
    executions: input.executions,
    authorizedChanges: input.authorizedChanges
  })
  let highest: EvidenceLevel = 'L0'
  for (const exec of input.executions) {
    const validTerminalSuccess =
      exec.terminalReceived && exec.status === 'succeeded' && exec.schemaValid !== false
    const hasVerifiedArtifact =
      validTerminalSuccess &&
      exec.artifacts.some((art) => art.verified !== false && !art.overwrittenOrUnattributed)
    const lvl: EvidenceLevel = hasVerifiedArtifact
      ? 'L3'
      : validTerminalSuccess
        ? 'L2'
        : exec.submitted
          ? 'L1'
          : 'L0'
    if (EVIDENCE_RANK[lvl] > EVIDENCE_RANK[highest]) highest = lvl
  }
  return {
    sessionRunId: input.sessionRunId,
    timestamp: input.now ?? new Date().toISOString(),
    canComplete: verdict.canComplete,
    highestEvidenceLevel: highest,
    intentCount: input.intents.length,
    executionCount: input.executions.length,
    violations: verdict.violations,
    intentIds: input.intents.map((i) => i.id)
  }
}
