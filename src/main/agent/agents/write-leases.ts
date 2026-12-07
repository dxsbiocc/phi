import {
  WRITE_FILE_TOOLS,
  cleanRawPath,
  extractActiveWrapperTargets,
  extractExplicitOutDirs,
  extractExplicitWrapperIds,
  extractWriteToolTargetPaths,
  findOutDirOverlap,
  normalizeDeclaredOutDir,
  parentDirOfNormalized,
  parseOverlapCall,
  pathWritesIntoOutDir,
  type ParsedOverlapCall
} from '../engine/phi-extension/lib/active-wrapper-guard'

export const MAX_HARD_TARGETS_PER_RUN = 64

export interface ActiveWriteLease {
  readonly runId: string
  readonly agentName: string
  readonly displayName?: string
  readonly hardTargets: ReadonlySet<string>
  readonly softTargets: ReadonlySet<string>
  readonly toolTerms: ReadonlySet<string>
  readonly explicitWrapperIds: ReadonlySet<string>
  readonly normalizedTask: string
  readonly steerEpoch: number
}

export interface DispatchConflictInput {
  agentName: string
  task: string
  explicitWritePaths?: readonly string[]
}

export interface RegisterRunLeaseInput extends DispatchConflictInput {
  runId: string
  displayName?: string
}

export interface DispatchConflict {
  runId: string
  agentName: string
  displayName?: string
  reason: string
}

export interface MainOverlapConflictInput {
  toolName: string
  args: unknown
  acknowledgedSoftEpochs?: ReadonlyMap<string, number>
}

export interface MainOverlapConflict {
  runId: string
  tier: 'hard' | 'soft'
  target: string
  steerEpoch: number
  reason: string
}

export interface SiblingOverlapConflictInput {
  selfRunId: string
  toolName: string
  args: unknown
  warnedSoftRunIds?: ReadonlySet<string>
}

export interface SiblingOverlapConflict {
  runId: string
  tier: 'hard' | 'soft'
  target: string
  block: boolean
  message: string
}

type MutableWriteLease = Omit<ActiveWriteLease, 'hardTargets' | 'softTargets' | 'steerEpoch'> & {
  readonly hardTargets: Set<string>
  readonly softTargets: Set<string>
  steerEpoch: number
}

const CONCRETE_SINGLE_FILE_RE = /^[^/\\:*?"<>|]+\.[a-z0-9]{1,10}$/i

function stripExecutionContext(task: string): string {
  const marker = '\nDelegated task:\n'
  const idx = task.indexOf(marker)
  return idx >= 0 ? task.slice(idx + marker.length) : task
}

function normalizeTaskForDedup(task: string): string {
  return stripExecutionContext(task).replace(/\s+/g, ' ').trim().toLowerCase()
}

function normalizeExplicitWritePath(raw: string): string | undefined {
  const declared = normalizeDeclaredOutDir(raw)
  if (declared) return declared
  const cleaned = cleanRawPath(raw, true)
  return cleaned && !/[$*?<>{}]/.test(cleaned) && CONCRETE_SINGLE_FILE_RE.test(cleaned)
    ? cleaned
    : undefined
}

function hasCoveringTarget(targets: Iterable<string>, candidate: string): boolean {
  for (const existing of targets) if (pathWritesIntoOutDir(candidate, existing)) return true
  return false
}

function findOverlappingPair(
  incoming: Iterable<string>,
  existing: Iterable<string>
): string | undefined {
  for (const candidate of incoming) {
    for (const target of existing) {
      if (pathWritesIntoOutDir(candidate, target) || pathWritesIntoOutDir(target, candidate)) {
        return target
      }
    }
  }
  return undefined
}

function compactByParentDepth(targets: Set<string>, incoming: string, depth: number): boolean {
  const groups = new Map<string, string[]>()
  for (const entry of [...targets, incoming]) {
    let ancestor: string | undefined = entry
    for (let step = 0; step < depth && ancestor; step += 1) {
      ancestor = parentDirOfNormalized(ancestor)
    }
    if (!ancestor) continue
    const list = groups.get(ancestor) ?? []
    list.push(entry)
    groups.set(ancestor, list)
  }
  let compacted = false
  for (const [ancestor, members] of groups) {
    if (members.length < 2) continue
    for (const member of members) targets.delete(member)
    targets.add(ancestor)
    compacted = true
  }
  return compacted
}

function addHardTarget(targets: Set<string>, candidate: string): void {
  if (hasCoveringTarget(targets, candidate)) return
  for (const existing of [...targets]) {
    if (pathWritesIntoOutDir(existing, candidate)) targets.delete(existing)
  }
  if (targets.size >= MAX_HARD_TARGETS_PER_RUN) {
    if (!compactByParentDepth(targets, candidate, 1)) compactByParentDepth(targets, candidate, 2)
    if (hasCoveringTarget(targets, candidate) || targets.size >= MAX_HARD_TARGETS_PER_RUN) return
  }
  targets.add(candidate)
}

function collectHardTargets(
  explicitWritePaths: readonly string[] | undefined,
  task: string,
  includeOutDirFlags: boolean
): Set<string> {
  const hardTargets = new Set<string>()
  for (const raw of explicitWritePaths ?? []) {
    const normalized = normalizeExplicitWritePath(raw)
    if (normalized) addHardTarget(hardTargets, normalized)
  }
  if (includeOutDirFlags) {
    for (const outDir of extractExplicitOutDirs(task)) addHardTarget(hardTargets, outDir)
  }
  return hardTargets
}

function ownerLabel(lease: ActiveWriteLease): string {
  return lease.displayName && lease.displayName !== lease.agentName
    ? `${lease.displayName} (${lease.agentName})`
    : lease.agentName
}

function buildDispatchConflict(lease: ActiveWriteLease, detail: string): DispatchConflict {
  return {
    runId: lease.runId,
    agentName: lease.agentName,
    ...(lease.displayName ? { displayName: lease.displayName } : {}),
    reason:
      `An active ${ownerLabel(lease)} run (\`${lease.runId}\`) already owns ${detail}. ` +
      `Do not dispatch an overlapping subagent run: use \`agent_status(id="${lease.runId}")\`, ` +
      `\`agent_steer(id="${lease.runId}", ...)\`, or \`agent_stop(id="${lease.runId}")\` first.`
  }
}

function buildMainConflict(
  lease: ActiveWriteLease,
  toolName: string,
  target: string,
  tier: 'hard' | 'soft',
  isToolTerm = false
): MainOverlapConflict {
  const label = ownerLabel(lease)
  const reason =
    tier === 'hard'
      ? `Phi blocked \`${toolName}\` because active ${label} run \`${lease.runId}\` holds an exclusive write lease on \`${target}\`. ` +
        `Work on an unrelated directory, wait for \`${lease.runId}\` to finish, or call \`agent_stop(id="${lease.runId}")\` first.`
      : isToolTerm
        ? `Phi paused \`${toolName}\` because active Wrapper run \`${lease.runId}\` already owns the \`${target}\` subtask. ` +
          `Work on an independent subtask, coordinate via \`agent_steer(id="${lease.runId}", ...)\`, wait, or call \`agent_stop(id="${lease.runId}")\` first.`
        : `Phi paused \`${toolName}\` because active ${label} run \`${lease.runId}\` appears to target \`${target}\`. ` +
          `Work on an unrelated directory, coordinate via \`agent_steer(id="${lease.runId}", ...)\`, wait, or call \`agent_stop(id="${lease.runId}")\` first.`
  return { runId: lease.runId, tier, target, steerEpoch: lease.steerEpoch, reason }
}

function buildSiblingConflict(
  lease: ActiveWriteLease,
  toolName: string,
  target: string,
  tier: 'hard' | 'soft'
): SiblingOverlapConflict {
  const label = ownerLabel(lease)
  const block = tier === 'hard'
  const message = block
    ? `Phi blocked \`${toolName}\` because active sibling ${label} (\`${lease.runId}\`) holds an exclusive write lease on \`${target}\`. ` +
      'Work only within your own assigned output paths, or stop and return `status: "blocked"` explaining the conflict.'
    : `Heads up: active sibling ${label} (\`${lease.runId}\`) appears to target \`${target}\`. ` +
      'Avoid overwriting sibling files; keep outputs isolated to your own assigned paths.'
  return { runId: lease.runId, tier, target, block, message }
}

function matchLeaseForDispatch(
  lease: MutableWriteLease,
  agentName: string,
  incoming: { normTask: string; wrapperIds: string[]; hard: Set<string>; soft: Set<string> }
): DispatchConflict | undefined {
  if (
    lease.agentName === agentName &&
    incoming.normTask &&
    incoming.normTask === lease.normalizedTask
  ) {
    return buildDispatchConflict(lease, 'the same task')
  }
  const bothWrapper = agentName === 'Wrapper' && lease.agentName === 'Wrapper'
  if (bothWrapper) {
    const dupId = incoming.wrapperIds.find((id) => lease.explicitWrapperIds.has(id))
    if (dupId) return buildDispatchConflict(lease, `wrapper \`${dupId}\``)
  }
  const hardHit =
    findOverlappingPair(incoming.hard, lease.hardTargets) ??
    findOverlappingPair(incoming.hard, lease.softTargets) ??
    findOverlappingPair(incoming.soft, lease.hardTargets)
  if (hardHit) return buildDispatchConflict(lease, `write target \`${hardHit}\``)
  if (bothWrapper) {
    const softHit = findOverlappingPair(incoming.soft, lease.softTargets)
    if (softHit) return buildDispatchConflict(lease, `output target \`${softHit}\``)
  }
  return undefined
}

function findSoftMainOverlap(
  lease: MutableWriteLease,
  call: ParsedOverlapCall,
  mutating: boolean
): MainOverlapConflict | undefined {
  if (mutating) {
    const softHit = findOutDirOverlap(call, lease.softTargets)
    if (softHit) return buildMainConflict(lease, call.toolName, softHit, 'soft')
  }
  if (lease.agentName !== 'Wrapper' || !call.isBashOrEnv || call.normalizedCallTerms.size === 0) {
    return undefined
  }
  for (const term of lease.toolTerms) {
    if (call.normalizedCallTerms.has(term)) {
      return buildMainConflict(lease, call.toolName, term, 'soft', true)
    }
  }
  return undefined
}

function isMutatingCall(call: ParsedOverlapCall): boolean {
  return call.isWriteFileTool || call.bashWrites || call.evalWrites
}

/**
 * Pure in-memory, per-session two-tier active write lease store.
 * Pre-computes normalized paths and wrapper identifiers once per run registration
 * so hot-path tool_call checks stay O(activeRuns * targets) with zero regex re-scanning.
 */
export class WriteLeaseStore {
  private readonly leases = new Map<string, MutableWriteLease>()

  registerRun(input: RegisterRunLeaseInput): ActiveWriteLease {
    const rawTask = typeof input.task === 'string' ? input.task : ''
    const task = stripExecutionContext(rawTask)
    const hardTargets = collectHardTargets(
      input.explicitWritePaths,
      task,
      input.agentName === 'Wrapper'
    )
    const extracted = extractActiveWrapperTargets({
      id: input.runId,
      task,
      agentName: input.agentName
    })
    const softTargets = new Set(
      extracted.outDirs.filter((dir) => !hasCoveringTarget(hardTargets, dir))
    )
    const lease: MutableWriteLease = {
      runId: input.runId,
      agentName: input.agentName,
      ...(input.displayName ? { displayName: input.displayName } : {}),
      hardTargets,
      softTargets,
      toolTerms: new Set(extracted.toolTerms),
      explicitWrapperIds: new Set(extractExplicitWrapperIds(task)),
      normalizedTask: normalizeTaskForDedup(task),
      steerEpoch: 0
    }
    this.leases.set(input.runId, lease)
    return lease
  }

  observeWritePaths(runId: string, toolName: string, args: unknown): void {
    if (!WRITE_FILE_TOOLS.has(toolName)) return
    const lease = this.leases.get(runId)
    if (!lease) return
    for (const path of extractWriteToolTargetPaths(toolName, args)) {
      addHardTarget(lease.hardTargets, path)
    }
  }

  bumpSteerEpoch(runId: string): number {
    const lease = this.leases.get(runId)
    if (!lease) return 0
    lease.steerEpoch += 1
    return lease.steerEpoch
  }

  releaseRun(runId: string): void {
    this.leases.delete(runId)
  }

  get(runId: string): ActiveWriteLease | undefined {
    return this.leases.get(runId)
  }

  list(): readonly ActiveWriteLease[] {
    return [...this.leases.values()]
  }

  findDispatchConflict(input: DispatchConflictInput): DispatchConflict | undefined {
    if (this.leases.size === 0) return undefined
    const rawTask = typeof input.task === 'string' ? input.task : ''
    const task = stripExecutionContext(rawTask)
    const hard = collectHardTargets(input.explicitWritePaths, task, true)
    const extracted = extractActiveWrapperTargets({
      id: '__dispatch__',
      task,
      agentName: input.agentName
    })
    const incoming = {
      normTask: normalizeTaskForDedup(task),
      wrapperIds: input.agentName === 'Wrapper' ? extractExplicitWrapperIds(task) : [],
      hard,
      soft: new Set(extracted.outDirs.filter((dir) => !hard.has(dir)))
    }
    for (const lease of this.leases.values()) {
      const conflict = matchLeaseForDispatch(lease, input.agentName, incoming)
      if (conflict) return conflict
    }
    return undefined
  }

  findMainOverlapConflict(input: MainOverlapConflictInput): MainOverlapConflict | undefined {
    if (this.leases.size === 0) return undefined
    const call = parseOverlapCall(input.toolName, input.args)
    if (!call) return undefined
    const mutating = isMutatingCall(call)
    if (mutating) {
      for (const lease of this.leases.values()) {
        const hardHit = findOutDirOverlap(call, lease.hardTargets)
        if (hardHit) return buildMainConflict(lease, call.toolName, hardHit, 'hard')
      }
    }
    for (const lease of this.leases.values()) {
      const coordinated =
        lease.steerEpoch > 0 && input.acknowledgedSoftEpochs?.get(lease.runId) === lease.steerEpoch
      if (coordinated) continue
      const soft = findSoftMainOverlap(lease, call, mutating)
      if (soft) return soft
    }
    return undefined
  }

  findSiblingOverlapConflict(
    input: SiblingOverlapConflictInput
  ): SiblingOverlapConflict | undefined {
    if (this.leases.size === 0) return undefined
    const call = parseOverlapCall(input.toolName, input.args)
    if (!call || !isMutatingCall(call)) return undefined
    for (const lease of this.leases.values()) {
      if (lease.runId === input.selfRunId) continue
      const hardHit = findOutDirOverlap(call, lease.hardTargets)
      if (hardHit) return buildSiblingConflict(lease, call.toolName, hardHit, 'hard')
    }
    for (const lease of this.leases.values()) {
      if (lease.runId === input.selfRunId || input.warnedSoftRunIds?.has(lease.runId)) continue
      const softHit = findOutDirOverlap(call, lease.softTargets)
      if (softHit) return buildSiblingConflict(lease, call.toolName, softHit, 'soft')
    }
    return undefined
  }
}
