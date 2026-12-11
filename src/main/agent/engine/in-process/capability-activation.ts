import type { CustomTool } from '@oh-my-pi/pi-coding-agent'
import type { PhiTool } from '../types'
import {
  DIRECT_NATIVE_MCP_THRESHOLD,
  MAX_ACTIVE_NATIVE_MCP,
  type CapabilityMcpToolSummary
} from '../phi-extension/lib/capabilities-block'
import {
  getDefaultCapabilityDiagnostics,
  recordCapabilityDiagnostic,
  type CapabilityDiagnosticsCollector
} from '../phi-extension/lib/capability-diagnostics'
import {
  buildCapabilityActivateTool,
  buildMcpToolSummaries,
  collectAutoPromoteCandidates,
  collectUnmatchedServersForConnect,
  desktopToolSchemaFingerprint,
  ensureEssentialCustomTool,
  ensureEssentialPhiTool,
  filterPlanRestoredTools,
  hasLeasedOrUnavailableChanged,
  pruneDisconnectedNames,
  pruneUnavailableMcpServers,
  resolveRequestedMcpToolNames,
  sameLeasedSelection,
  stableCompare,
  type CapabilityActivationResult,
  type SyncMcpResult
} from './capability-activation-helpers'
import type { DesktopMcpHostTools } from './desktop-mcp-host-tools'

export {
  ensureEssentialCustomTool,
  ensureEssentialPhiTool,
  filterPlanRestoredTools,
  type CapabilityActivationResult,
  type SyncMcpResult
}

export interface CapabilityActivationControllerOptions {
  /** Maximum MCP tool count exposed directly as top-level native tools without activation. */
  threshold?: number
  /** Soft cap on active top-level native MCP tools enforced on bulk/auto promotions. */
  maxActiveNativeMcp?: number
  /** Registers desktop/extension PhiTools (already marked `essential`) into the live session. */
  registerDesktopTools?: (tools: readonly PhiTool[], signal?: AbortSignal) => Promise<string[]>
  /** Retires desktop MCP tools that disappeared from the connected catalog. */
  retireDesktopTools?: (names: readonly string[], signal?: AbortSignal) => Promise<void>
  /** Replaces the active leased MCP tools in OMP's session registry. */
  refreshLeasedMcpTools?: (tools: CustomTool[], signal?: AbortSignal) => Promise<void>
  /** Optional on-demand connector invoked by `activate()` for configured but not-yet-connected MCP servers. */
  connectMcpServers?: (
    servers: readonly string[],
    signal?: AbortSignal
  ) => Promise<{
    leasedTools?: readonly CustomTool[]
    errors?: Record<string, string>
  }>
  /** Optional callback invoked whenever the active/available MCP catalog changes. */
  onStateChanged?: () => void
  /** Optional predicate indicating whether Plan Mode is currently active (suppresses live MCP tool pushes). */
  isPlanModeActive?: () => boolean
  /** Optional non-blocking diagnostics collector for capability mutation telemetry. */
  diagnostics?: CapabilityDiagnosticsCollector
}

export interface CapabilityActivationController {
  readonly threshold: number
  readonly maxActiveNativeMcp: number
  /** Current revision counter; increments on every state mutation for O(1) prompt caching. */
  getRevision(): number
  /** Bump revision when external capability state (wrappers, skills, agents) changes. */
  markChanged(): void
  /** Stores initial desktop MCP tools before session creation and determines direct exposure. */
  setInitialDesktopMcp(handle: DesktopMcpHostTools | undefined): void
  /** Stores initial leased MCP tools before session creation. */
  setInitialLeasedMcp(tools: readonly CustomTool[]): void
  /** Returns desktop MCP tools that should be included in `createAgentSession`'s initial `customTools`. */
  getInitialActiveDesktopTools(): PhiTool[]
  /** Returns leased MCP tools (wrapped `essential`) to push via `refreshMCPTools` on startup. */
  getInitialActiveLeasedTools(): CustomTool[]
  /** Synchronizes a refreshed desktop MCP binding, optionally auto-promoting specific tools. */
  syncDesktopMcp(
    handle: DesktopMcpHostTools | undefined,
    options?: {
      promoteNewlyAdded?: boolean
      promoteNames?: readonly string[]
      signal?: AbortSignal
    }
  ): Promise<SyncMcpResult>
  /** Synchronizes updated leased MCP tools (e.g. `onToolsChanged` or connector toggle). */
  syncLeasedMcp(
    tools: readonly CustomTool[],
    options?: {
      promoteNewlyAdded?: boolean
      promoteNames?: readonly string[]
      signal?: AbortSignal
    }
  ): Promise<SyncMcpResult>
  /** Records unavailable/failed/backoff MCP server names for `<phi_capabilities>` rendering. */
  setUnavailableMcpServers(servers: readonly string[]): void
  /** Lists unavailable MCP server names in deterministic sorted order. */
  listUnavailableMcpServers(): string[]
  /** Monotonically promotes deferred MCP tools by tool name or server name to top-level native tools. */
  activate(
    request: { tools?: readonly string[]; servers?: readonly string[] },
    signal?: AbortSignal
  ): Promise<CapabilityActivationResult>
  /** Auto-promotes newly installed MCP tools to top-level native tools (subject to `maxActiveNativeMcp`). */
  promoteNewlyInstalled(
    toolNames: readonly string[],
    signal?: AbortSignal
  ): Promise<CapabilityActivationResult>
  /** Current MCP summaries for rendering `<phi_capabilities>`. */
  listMcpSummaries(): CapabilityMcpToolSummary[]
  /** Current desktop MCP tool names (for conflict filtering and diffing). */
  getDesktopToolNames(): Set<string>
  /** Closes the currently held desktop MCP binding, if any. */
  closeDesktopMcp(): Promise<void>
  /** Snapshot & restore of monotonically activated MCP tool names (for Plan Mode transitions). */
  snapshotActivatedNames(): string[]
  restoreActivatedNames(names: readonly string[], signal?: AbortSignal): Promise<void>
  /** Builds the first-class native `capability_activate` tool bound to this controller. */
  buildActivateTool(): PhiTool
}

interface ControllerStateSnapshot {
  desktopHandle: DesktopMcpHostTools | undefined
  desktopTools: Map<string, PhiTool>
  leasedTools: Map<string, CustomTool>
  pinnedActiveNames: Set<string>
  activeNames: Set<string>
  registeredDesktopNames: Set<string>
  registeredDesktopSchemas: Map<string, string>
  lastCommittedLeased: Map<string, CustomTool>
  unavailableMcpServers: string[]
}

interface PartialCommitState {
  newlyRegisteredDesktop: string[]
  previousLastCommittedLeased: Map<string, CustomTool>
  leasedRefreshed: boolean
}

class CapabilityActivationControllerImpl implements CapabilityActivationController {
  readonly threshold: number
  readonly maxActiveNativeMcp: number
  private readonly options: CapabilityActivationControllerOptions
  private readonly diagnostics: CapabilityDiagnosticsCollector
  private revision = 1
  private desktopHandle: DesktopMcpHostTools | undefined
  private readonly desktopTools = new Map<string, PhiTool>()
  private readonly leasedTools = new Map<string, CustomTool>()
  /** Tools explicitly promoted by `capability_activate` or post-install auto-promotion. */
  private readonly pinnedActiveNames = new Set<string>()
  /** Tools currently registered / exposed as top-level native tools in the live session. */
  private readonly activeNames = new Set<string>()
  /** Desktop MCP names already pushed into OMP via initial `customTools` or `registerDesktopTools`. */
  private readonly registeredDesktopNames = new Set<string>()
  /** Schema fingerprints of registered desktop MCP tools for detecting Rebind schema updates. */
  private readonly registeredDesktopSchemas = new Map<string, string>()
  /** Last active leased MCP selection (name -> raw tool reference) successfully committed to OMP. */
  private lastCommittedLeased = new Map<string, CustomTool>()
  /** Deduplicated, sorted unavailable MCP server names. */
  private unavailableMcpServers: string[] = []
  /** Single-session serial mutex queue for all mutating async operations. */
  private mutationQueue: Promise<void> = Promise.resolve()

  constructor(options: CapabilityActivationControllerOptions = {}) {
    this.options = options
    this.threshold = options.threshold ?? DIRECT_NATIVE_MCP_THRESHOLD
    this.maxActiveNativeMcp = Math.max(1, options.maxActiveNativeMcp ?? MAX_ACTIVE_NATIVE_MCP)
    this.diagnostics = options.diagnostics ?? getDefaultCapabilityDiagnostics()
  }

  private runSerialized<T>(task: () => Promise<T>): Promise<T> {
    const result = this.mutationQueue.then(task, task)
    this.mutationQueue = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }

  private captureSnapshot(): ControllerStateSnapshot {
    return {
      desktopHandle: this.desktopHandle,
      desktopTools: new Map(this.desktopTools),
      leasedTools: new Map(this.leasedTools),
      pinnedActiveNames: new Set(this.pinnedActiveNames),
      activeNames: new Set(this.activeNames),
      registeredDesktopNames: new Set(this.registeredDesktopNames),
      registeredDesktopSchemas: new Map(this.registeredDesktopSchemas),
      lastCommittedLeased: new Map(this.lastCommittedLeased),
      unavailableMcpServers: [...this.unavailableMcpServers]
    }
  }

  private restoreSnapshot(snapshot: ControllerStateSnapshot): void {
    this.desktopHandle = snapshot.desktopHandle
    this.desktopTools.clear()
    for (const [name, tool] of snapshot.desktopTools) this.desktopTools.set(name, tool)
    this.leasedTools.clear()
    for (const [name, tool] of snapshot.leasedTools) this.leasedTools.set(name, tool)
    this.pinnedActiveNames.clear()
    for (const name of snapshot.pinnedActiveNames) this.pinnedActiveNames.add(name)
    this.activeNames.clear()
    for (const name of snapshot.activeNames) this.activeNames.add(name)
    this.registeredDesktopNames.clear()
    for (const name of snapshot.registeredDesktopNames) this.registeredDesktopNames.add(name)
    this.registeredDesktopSchemas.clear()
    for (const [name, schema] of snapshot.registeredDesktopSchemas) {
      this.registeredDesktopSchemas.set(name, schema)
    }
    this.lastCommittedLeased = new Map(snapshot.lastCommittedLeased)
    this.unavailableMcpServers = [...snapshot.unavailableMcpServers]
  }

  private bump(): void {
    this.revision += 1
    this.options.onStateChanged?.()
  }

  private recordMutationDiagnostic(
    op: 'activate' | 'syncDesktop' | 'syncLeased',
    counts: {
      activatedCount: number
      deferredDueToCapCount: number
      skippedCount: number
      rolledBack: boolean
    }
  ): void {
    recordCapabilityDiagnostic(
      {
        kind: 'capability_mutation',
        op,
        activatedCount: counts.activatedCount,
        deferredDueToCapCount: counts.deferredDueToCapCount,
        skippedCount: counts.skippedCount,
        rolledBack: counts.rolledBack
      },
      this.diagnostics
    )
  }

  private countNewlyActivated(previousActiveNames: ReadonlySet<string>): number {
    let added = 0
    for (const name of this.activeNames) {
      if (!previousActiveNames.has(name)) added += 1
    }
    return added
  }

  /**
   * Wraps a Desktop MCP tool with a session-level indirect delegate so reconnecting
   * with a fresh `bindingId` transparently routes calls to the latest handler.
   */
  private wrapDesktopDelegateTool(tool: PhiTool): PhiTool {
    const essential = ensureEssentialPhiTool(tool)
    const toolName = essential.name
    const desktopTools = this.desktopTools
    return {
      ...essential,
      loadMode: 'essential',
      async execute(toolCallId, params, onUpdate, ctx, signal) {
        const current = desktopTools.get(toolName)
        if (!current) {
          throw new Error(`MCP tool "${toolName}" is no longer connected`)
        }
        return current.execute(toolCallId, params, onUpdate, ctx, signal)
      }
    }
  }

  private effectiveLeasedEntries(): Array<[string, CustomTool]> {
    const entries: Array<[string, CustomTool]> = []
    for (const [name, tool] of this.leasedTools) {
      if (!this.desktopTools.has(name)) entries.push([name, tool])
    }
    return entries.sort(([a], [b]) => stableCompare(a, b))
  }

  private totalDistinctMcpCount(): number {
    let count = this.desktopTools.size
    for (const name of this.leasedTools.keys()) {
      if (!this.desktopTools.has(name)) count += 1
    }
    return count
  }

  private shouldAutoExposeAll(): boolean {
    return this.totalDistinctMcpCount() <= this.threshold
  }

  private recomputeActiveNames(): void {
    const exposeAll = this.shouldAutoExposeAll()
    const available = new Set<string>([...this.desktopTools.keys(), ...this.leasedTools.keys()])
    // Drop tools that disconnected, but keep monotonic activation for still-present tools.
    for (const name of [...this.activeNames]) {
      if (!available.has(name)) this.activeNames.delete(name)
    }
    for (const name of [...this.pinnedActiveNames]) {
      if (!available.has(name)) this.pinnedActiveNames.delete(name)
    }
    for (const name of available) {
      if (exposeAll || this.pinnedActiveNames.has(name) || this.registeredDesktopNames.has(name)) {
        this.activeNames.add(name)
      }
    }
  }

  private collectActiveLeasedRawEntries(): Array<[string, CustomTool]> {
    const result: Array<[string, CustomTool]> = []
    for (const [name, tool] of this.effectiveLeasedEntries()) {
      if (this.activeNames.has(name)) {
        result.push([name, tool])
      }
    }
    return result
  }

  private collectDesktopToolsToCommit(): PhiTool[] {
    const result: PhiTool[] = []
    for (const [name, tool] of this.desktopTools) {
      if (!this.activeNames.has(name)) continue
      const nextFingerprint = desktopToolSchemaFingerprint(tool)
      if (
        !this.registeredDesktopNames.has(name) ||
        this.registeredDesktopSchemas.get(name) !== nextFingerprint
      ) {
        result.push(this.wrapDesktopDelegateTool(tool))
      }
    }
    return result.sort((a, b) => stableCompare(a.name, b.name))
  }

  private hasUncommittedActiveDiffs(): boolean {
    if (this.collectDesktopToolsToCommit().length > 0) return true
    return !sameLeasedSelection(this.collectActiveLeasedRawEntries(), this.lastCommittedLeased)
  }

  private applyCappedPromotion(candidates: readonly string[]): {
    promoted: string[]
    deferredDueToCap: string[]
  } {
    const uniqueSorted = [...new Set(candidates)]
      .filter((name) => !this.activeNames.has(name))
      .sort(stableCompare)
    if (uniqueSorted.length === 0) return { promoted: [], deferredDueToCap: [] }
    const remainingQuota = Math.max(0, this.maxActiveNativeMcp - this.activeNames.size)
    const promoted = uniqueSorted.slice(0, remainingQuota)
    const deferredDueToCap = uniqueSorted.slice(remainingQuota)
    for (const name of promoted) {
      this.pinnedActiveNames.add(name)
      this.activeNames.add(name)
    }
    return { promoted, deferredDueToCap }
  }

  private resolveRequestedToolNames(request: {
    tools?: readonly string[]
    servers?: readonly string[]
  }): { explicitMatched: string[]; serverMatched: string[]; notFound: string[] } {
    return resolveRequestedMcpToolNames(this.desktopTools, this.leasedTools, request)
  }

  private async rollbackPartialCommits(commitState: PartialCommitState): Promise<void> {
    if (commitState.leasedRefreshed && this.options.refreshLeasedMcpTools) {
      await this.options
        .refreshLeasedMcpTools(
          [...commitState.previousLastCommittedLeased.values()].map(ensureEssentialCustomTool)
        )
        .catch(() => undefined)
    }
    if (commitState.newlyRegisteredDesktop.length > 0 && this.options.retireDesktopTools) {
      await this.options
        .retireDesktopTools(commitState.newlyRegisteredDesktop)
        .catch(() => undefined)
    }
  }

  private applyDesktopRegistrationOutcome(
    tool: PhiTool,
    wasAdded: boolean,
    wasPreviouslyRegistered: boolean,
    newlyRegisteredDesktop: string[],
    skipped: string[]
  ): void {
    if (wasAdded) {
      this.registeredDesktopNames.add(tool.name)
      this.registeredDesktopSchemas.set(tool.name, desktopToolSchemaFingerprint(tool))
      if (!wasPreviouslyRegistered) newlyRegisteredDesktop.push(tool.name)
      return
    }
    // Isolate conflicting tool without failing the session.
    this.activeNames.delete(tool.name)
    this.pinnedActiveNames.delete(tool.name)
    if (!wasPreviouslyRegistered) {
      this.registeredDesktopNames.delete(tool.name)
      this.registeredDesktopSchemas.delete(tool.name)
    }
    skipped.push(tool.name)
  }

  private async commitDesktopRegistrations(
    signal: AbortSignal | undefined,
    commitState: PartialCommitState,
    skipped: string[]
  ): Promise<void> {
    const toCommitDesktop = this.collectDesktopToolsToCommit()
    if (toCommitDesktop.length === 0 || !this.options.registerDesktopTools) return
    const previouslyRegistered = new Set(this.registeredDesktopNames)
    const added = new Set(await this.options.registerDesktopTools(toCommitDesktop, signal))
    for (const tool of toCommitDesktop) {
      this.applyDesktopRegistrationOutcome(
        tool,
        added.has(tool.name),
        previouslyRegistered.has(tool.name),
        commitState.newlyRegisteredDesktop,
        skipped
      )
    }
    if (signal?.aborted) {
      await this.rollbackPartialCommits(commitState)
      signal.throwIfAborted()
    }
  }

  private async commitLeasedRefresh(
    signal: AbortSignal | undefined,
    commitState: PartialCommitState
  ): Promise<void> {
    const activeLeasedRaw = this.collectActiveLeasedRawEntries()
    if (sameLeasedSelection(activeLeasedRaw, this.lastCommittedLeased)) return
    if (this.options.refreshLeasedMcpTools) {
      try {
        await this.options.refreshLeasedMcpTools(
          activeLeasedRaw.map(([, tool]) => ensureEssentialCustomTool(tool)),
          signal
        )
        commitState.leasedRefreshed = true
        if (signal?.aborted) {
          await this.rollbackPartialCommits(commitState)
          signal.throwIfAborted()
        }
      } catch (error) {
        await this.rollbackPartialCommits(commitState)
        throw error
      }
    }
    this.lastCommittedLeased = new Map(activeLeasedRaw)
  }

  private async commitDesktopRetirements(
    retiredDesktopNames: readonly string[],
    signal: AbortSignal | undefined,
    commitState: PartialCommitState
  ): Promise<void> {
    if (retiredDesktopNames.length === 0 || !this.options.retireDesktopTools) return
    try {
      await this.options.retireDesktopTools(retiredDesktopNames, signal)
      if (signal?.aborted) {
        await this.rollbackPartialCommits(commitState)
        signal.throwIfAborted()
      }
    } catch (error) {
      await this.rollbackPartialCommits(commitState)
      throw error
    }
  }

  private async commitPromotions(
    signal?: AbortSignal,
    retiredDesktopNames: readonly string[] = []
  ): Promise<{ skipped: string[] }> {
    signal?.throwIfAborted()

    // While Plan Mode is active, do not push new desktop registrations or leased MCP
    // refreshes into OMP; keep uncommitted state deferred until Plan Mode exits, while
    // still retiring disconnected desktop tools.
    if (this.options.isPlanModeActive?.() === true) {
      if (retiredDesktopNames.length > 0 && this.options.retireDesktopTools) {
        await this.options.retireDesktopTools(retiredDesktopNames, signal)
        signal?.throwIfAborted()
      }
      return { skipped: [] }
    }

    const skipped: string[] = []
    const commitState: PartialCommitState = {
      newlyRegisteredDesktop: [],
      previousLastCommittedLeased: new Map(this.lastCommittedLeased),
      leasedRefreshed: false
    }

    // 1) FIRST: register/update active desktop tools
    await this.commitDesktopRegistrations(signal, commitState, skipped)
    // 2) SECOND: refresh active leased MCP tools
    await this.commitLeasedRefresh(signal, commitState)
    // 3) THIRD: retire disconnected desktop tools after register + refresh succeed
    await this.commitDesktopRetirements(retiredDesktopNames, signal, commitState)

    return { skipped }
  }

  private currentSyncResult(
    skipped: string[] = [],
    deferredDueToCap: string[] = []
  ): SyncMcpResult {
    const available = [...new Set([...this.desktopTools.keys(), ...this.leasedTools.keys()])].sort(
      stableCompare
    )
    const active = available.filter((name) => this.activeNames.has(name))
    const deferred = available.filter((name) => !this.activeNames.has(name))
    return {
      total: available.length,
      active,
      deferred,
      skipped,
      ...(deferredDueToCap.length > 0 ? { deferredDueToCap } : {})
    }
  }

  private partitionActiveNames(names: readonly string[]): {
    alreadyActive: string[]
    pending: string[]
  } {
    const alreadyActive: string[] = []
    const pending: string[] = []
    for (const name of names) {
      if (this.activeNames.has(name)) alreadyActive.push(name)
      else pending.push(name)
    }
    return { alreadyActive, pending }
  }

  private selectActivationCandidates(
    explicitMatched: readonly string[],
    serverMatched: readonly string[],
    enforceCapForTools: boolean
  ): { alreadyActive: string[]; newlyActivated: string[]; deferredDueToCap: string[] } {
    if (enforceCapForTools) {
      const allMatched = [...new Set([...explicitMatched, ...serverMatched])].sort(stableCompare)
      const { alreadyActive, pending } = this.partitionActiveNames(allMatched)
      const capped = this.applyCappedPromotion(pending)
      return {
        alreadyActive: alreadyActive.sort(stableCompare),
        newlyActivated: capped.promoted,
        deferredDueToCap: capped.deferredDueToCap
      }
    }
    const alreadyActive: string[] = []
    const newlyActivated: string[] = []
    for (const name of explicitMatched) {
      if (this.activeNames.has(name)) {
        alreadyActive.push(name)
      } else {
        this.pinnedActiveNames.add(name)
        this.activeNames.add(name)
        newlyActivated.push(name)
      }
    }
    const server = this.partitionActiveNames(serverMatched)
    alreadyActive.push(...server.alreadyActive)
    const capped = this.applyCappedPromotion(server.pending)
    newlyActivated.push(...capped.promoted)
    return {
      alreadyActive: alreadyActive.sort(stableCompare),
      newlyActivated,
      deferredDueToCap: capped.deferredDueToCap
    }
  }

  private pruneConnectedFromUnavailable(): void {
    this.unavailableMcpServers = pruneUnavailableMcpServers(
      this.unavailableMcpServers,
      this.desktopTools,
      this.leasedTools
    )
  }

  private async activateUnlocked(
    request: { tools?: readonly string[]; servers?: readonly string[] },
    signal: AbortSignal | undefined,
    activationOptions: { enforceCapForTools: boolean; recordDiagnostic?: boolean }
  ): Promise<CapabilityActivationResult> {
    const shouldRecord = activationOptions.recordDiagnostic !== false
    signal?.throwIfAborted()
    const snapshot = this.captureSnapshot()
    let deferredDueToCap: string[] = []
    try {
      let resolved = this.resolveRequestedToolNames(request)
      let connectErrors: Record<string, string> | undefined
      let catalogMutated = false
      const unmatchedServers = collectUnmatchedServersForConnect(request, resolved.notFound)
      if (
        unmatchedServers.length > 0 &&
        this.options.connectMcpServers &&
        this.options.isPlanModeActive?.() !== true
      ) {
        const connected = await this.options.connectMcpServers(unmatchedServers, signal)
        signal?.throwIfAborted()
        if (connected.leasedTools) {
          this.leasedTools.clear()
          for (const tool of connected.leasedTools) {
            this.leasedTools.set(tool.name, tool)
          }
          pruneDisconnectedNames(this.desktopTools, this.leasedTools, this.activeNames, this.pinnedActiveNames)
          this.pruneConnectedFromUnavailable()
          catalogMutated = hasLeasedOrUnavailableChanged(
            { leasedTools: this.leasedTools, unavailableMcpServers: this.unavailableMcpServers, activeNames: this.activeNames },
            snapshot
          )
        }
        if (connected.errors && Object.keys(connected.errors).length > 0) {
          connectErrors = connected.errors
        }
        resolved = this.resolveRequestedToolNames(request)
      }
      const { explicitMatched, serverMatched, notFound } = resolved
      const selected = this.selectActivationCandidates(
        explicitMatched,
        serverMatched,
        activationOptions.enforceCapForTools
      )
      deferredDueToCap = selected.deferredDueToCap
      if (selected.newlyActivated.length === 0) {
        if (this.hasUncommittedActiveDiffs()) {
          await this.commitPromotions(signal)
          signal?.throwIfAborted()
        }
        if (catalogMutated) this.bump()
        if (shouldRecord) {
          this.recordMutationDiagnostic('activate', {
            activatedCount: 0,
            deferredDueToCapCount: deferredDueToCap.length,
            skippedCount: 0,
            rolledBack: false
          })
        }
        return {
          activated: [],
          alreadyActive: selected.alreadyActive,
          notFound,
          ...(deferredDueToCap.length > 0 ? { deferredDueToCap } : {}),
          ...(connectErrors ? { connectErrors } : {})
        }
      }
      const { skipped } = await this.commitPromotions(signal)
      signal?.throwIfAborted()
      const skippedSet = new Set(skipped)
      const finalActivated = selected.newlyActivated
        .filter((name) => !skippedSet.has(name))
        .sort(stableCompare)
      this.bump()
      if (shouldRecord) {
        this.recordMutationDiagnostic('activate', {
          activatedCount: finalActivated.length,
          deferredDueToCapCount: deferredDueToCap.length,
          skippedCount: skipped.length,
          rolledBack: false
        })
      }
      return {
        activated: finalActivated,
        alreadyActive: selected.alreadyActive,
        notFound: [...notFound, ...skipped],
        ...(deferredDueToCap.length > 0 ? { deferredDueToCap } : {}),
        ...(connectErrors ? { connectErrors } : {})
      }
    } catch (error) {
      this.restoreSnapshot(snapshot)
      if (shouldRecord) {
        this.recordMutationDiagnostic('activate', {
          activatedCount: 0,
          deferredDueToCapCount: deferredDueToCap.length,
          skippedCount: 0,
          rolledBack: true
        })
      }
      throw error
    }
  }

  getRevision(): number {
    return this.revision
  }

  markChanged(): void {
    this.bump()
  }

  setInitialDesktopMcp(handle: DesktopMcpHostTools | undefined): void {
    this.desktopHandle = handle
    this.desktopTools.clear()
    for (const tool of handle?.tools ?? []) {
      this.desktopTools.set(tool.name, ensureEssentialPhiTool(tool))
    }
    this.activeNames.clear()
    this.recomputeActiveNames()
    this.bump()
  }

  setInitialLeasedMcp(tools: readonly CustomTool[]): void {
    this.leasedTools.clear()
    for (const tool of tools) {
      this.leasedTools.set(tool.name, tool)
    }
    this.activeNames.clear()
    this.recomputeActiveNames()
    this.bump()
  }

  getInitialActiveDesktopTools(): PhiTool[] {
    this.recomputeActiveNames()
    const initial: PhiTool[] = []
    for (const [name, tool] of this.desktopTools) {
      if (this.activeNames.has(name)) {
        initial.push(this.wrapDesktopDelegateTool(tool))
        this.registeredDesktopNames.add(name)
        this.registeredDesktopSchemas.set(name, desktopToolSchemaFingerprint(tool))
      }
    }
    return initial.sort((a, b) => stableCompare(a.name, b.name))
  }

  getInitialActiveLeasedTools(): CustomTool[] {
    this.recomputeActiveNames()
    const activeRaw = this.collectActiveLeasedRawEntries()
    this.lastCommittedLeased = new Map(activeRaw)
    return activeRaw.map(([, tool]) => ensureEssentialCustomTool(tool))
  }

  syncDesktopMcp(
    handle: DesktopMcpHostTools | undefined,
    syncOptions: {
      promoteNewlyAdded?: boolean
      promoteNames?: readonly string[]
      signal?: AbortSignal
    } = {}
  ): Promise<SyncMcpResult> {
    return this.runSerialized(async () => {
      const signal = syncOptions.signal
      signal?.throwIfAborted()
      const snapshot = this.captureSnapshot()
      let deferredDueToCapCount = 0
      try {
        const previousNames = new Set(this.desktopTools.keys())
        const previousRegisteredDesktop = new Set(this.registeredDesktopNames)
        this.desktopHandle = handle
        this.desktopTools.clear()
        for (const tool of handle?.tools ?? []) {
          this.desktopTools.set(tool.name, ensureEssentialPhiTool(tool))
        }
        // Identify registered desktop tools that disappeared and need OMP retirement.
        const retiredDesktopNames = [...previousRegisteredDesktop]
          .filter((name) => !this.desktopTools.has(name))
          .sort(stableCompare)
        for (const name of retiredDesktopNames) {
          this.registeredDesktopNames.delete(name)
          this.registeredDesktopSchemas.delete(name)
          this.activeNames.delete(name)
          this.pinnedActiveNames.delete(name)
        }
        this.recomputeActiveNames()

        const autoPromoteCandidates = collectAutoPromoteCandidates(
          this.desktopTools,
          previousNames,
          syncOptions
        )
        const { deferredDueToCap } = this.applyCappedPromotion(autoPromoteCandidates)
        deferredDueToCapCount = deferredDueToCap.length

        const { skipped } = await this.commitPromotions(signal, retiredDesktopNames)
        signal?.throwIfAborted()
        this.bump()
        this.recordMutationDiagnostic('syncDesktop', {
          activatedCount: this.countNewlyActivated(snapshot.activeNames),
          deferredDueToCapCount,
          skippedCount: skipped.length,
          rolledBack: false
        })
        return this.currentSyncResult(skipped, deferredDueToCap)
      } catch (error) {
        this.restoreSnapshot(snapshot)
        this.recordMutationDiagnostic('syncDesktop', {
          activatedCount: 0,
          deferredDueToCapCount,
          skippedCount: 0,
          rolledBack: true
        })
        throw error
      }
    })
  }

  syncLeasedMcp(
    tools: readonly CustomTool[],
    syncOptions: {
      promoteNewlyAdded?: boolean
      promoteNames?: readonly string[]
      signal?: AbortSignal
    } = {}
  ): Promise<SyncMcpResult> {
    return this.runSerialized(async () => {
      const signal = syncOptions.signal
      signal?.throwIfAborted()
      const snapshot = this.captureSnapshot()
      let deferredDueToCapCount = 0
      try {
        const previousNames = new Set(this.leasedTools.keys())
        this.leasedTools.clear()
        for (const tool of tools) {
          this.leasedTools.set(tool.name, tool)
        }
        this.recomputeActiveNames()
        this.pruneConnectedFromUnavailable()

        const autoPromoteCandidates = collectAutoPromoteCandidates(
          this.leasedTools,
          previousNames,
          syncOptions,
          this.desktopTools
        )
        const { deferredDueToCap } = this.applyCappedPromotion(autoPromoteCandidates)
        deferredDueToCapCount = deferredDueToCap.length

        const { skipped } = await this.commitPromotions(signal)
        signal?.throwIfAborted()
        if (hasLeasedOrUnavailableChanged({ leasedTools: this.leasedTools, unavailableMcpServers: this.unavailableMcpServers, activeNames: this.activeNames }, snapshot)) {
          this.bump()
        }
        this.recordMutationDiagnostic('syncLeased', {
          activatedCount: this.countNewlyActivated(snapshot.activeNames),
          deferredDueToCapCount,
          skippedCount: skipped.length,
          rolledBack: false
        })
        return this.currentSyncResult(skipped, deferredDueToCap)
      } catch (error) {
        this.restoreSnapshot(snapshot)
        this.recordMutationDiagnostic('syncLeased', {
          activatedCount: 0,
          deferredDueToCapCount,
          skippedCount: 0,
          rolledBack: true
        })
        throw error
      }
    })
  }

  setUnavailableMcpServers(servers: readonly string[]): void {
    const normalized = [...new Set(servers.map((s) => s.trim()).filter(Boolean))].sort(stableCompare)
    if (
      normalized.length === this.unavailableMcpServers.length &&
      normalized.every((server, index) => server === this.unavailableMcpServers[index])
    ) return
    this.unavailableMcpServers = normalized
    this.bump()
  }

  listUnavailableMcpServers(): string[] {
    const desktopSkipped = (this.desktopHandle?.skipped ?? []).map((e) => e.name.trim()).filter(Boolean)
    return [...new Set([...this.unavailableMcpServers, ...desktopSkipped])].sort(stableCompare)
  }

  activate(
    request: { tools?: readonly string[]; servers?: readonly string[] },
    signal?: AbortSignal
  ): Promise<CapabilityActivationResult> {
    return this.runSerialized(() => this.activateUnlocked(request, signal, { enforceCapForTools: false }))
  }

  promoteNewlyInstalled(
    toolNames: readonly string[],
    signal?: AbortSignal
  ): Promise<CapabilityActivationResult> {
    return this.runSerialized(async () =>
      toolNames.length === 0
        ? { activated: [], alreadyActive: [], notFound: [] }
        : this.activateUnlocked({ tools: toolNames }, signal, { enforceCapForTools: true })
    )
  }

  listMcpSummaries(): CapabilityMcpToolSummary[] {
    return buildMcpToolSummaries(this.desktopTools, this.leasedTools, this.activeNames)
  }

  getDesktopToolNames(): Set<string> {
    return new Set(this.desktopTools.keys())
  }

  closeDesktopMcp(): Promise<void> {
    return this.runSerialized(async () => {
      const current = this.desktopHandle
      this.desktopHandle = undefined
      if (current) await current.close()
    })
  }

  snapshotActivatedNames(): string[] {
    return [...this.activeNames].sort(stableCompare)
  }

  restoreActivatedNames(names: readonly string[], signal?: AbortSignal): Promise<void> {
    return this.runSerialized(async () => {
      signal?.throwIfAborted()
      let restoredCount = 0
      let skippedCount = 0
      if (names.length > 0) {
        try {
          const restored = await this.activateUnlocked({ tools: names }, signal, {
            enforceCapForTools: false,
            recordDiagnostic: false
          })
          restoredCount += restored.activated.length
        } catch (error) {
          this.recordMutationDiagnostic('activate', {
            activatedCount: 0,
            deferredDueToCapCount: 0,
            skippedCount: 0,
            rolledBack: true
          })
          throw error
        }
      }
      let flushedUncommitted = false
      if (this.hasUncommittedActiveDiffs()) {
        flushedUncommitted = true
        const snapshot = this.captureSnapshot()
        try {
          const { skipped } = await this.commitPromotions(signal)
          signal?.throwIfAborted()
          skippedCount += skipped.length
          if (skipped.length > 0) this.bump()
        } catch (error) {
          this.restoreSnapshot(snapshot)
          this.recordMutationDiagnostic('activate', {
            activatedCount: 0,
            deferredDueToCapCount: 0,
            skippedCount: 0,
            rolledBack: true
          })
          throw error
        }
      }
      if (restoredCount > 0 || flushedUncommitted) {
        this.recordMutationDiagnostic('activate', {
          activatedCount: restoredCount,
          deferredDueToCapCount: 0,
          skippedCount,
          rolledBack: false
        })
      }
    })
  }

  buildActivateTool(): PhiTool {
    return buildCapabilityActivateTool({
      maxActiveNativeMcp: this.maxActiveNativeMcp,
      activate: (request, signal) => this.activate(request, signal)
    })
  }
}

export function createCapabilityActivationController(
  options: CapabilityActivationControllerOptions = {}
): CapabilityActivationController {
  const impl = new CapabilityActivationControllerImpl(options)
  return {
    threshold: impl.threshold,
    maxActiveNativeMcp: impl.maxActiveNativeMcp,
    getRevision: () => impl.getRevision(),
    markChanged: () => impl.markChanged(),
    setInitialDesktopMcp: (handle) => impl.setInitialDesktopMcp(handle),
    setInitialLeasedMcp: (tools) => impl.setInitialLeasedMcp(tools),
    getInitialActiveDesktopTools: () => impl.getInitialActiveDesktopTools(),
    getInitialActiveLeasedTools: () => impl.getInitialActiveLeasedTools(),
    syncDesktopMcp: (handle, syncOptions) => impl.syncDesktopMcp(handle, syncOptions),
    syncLeasedMcp: (tools, syncOptions) => impl.syncLeasedMcp(tools, syncOptions),
    setUnavailableMcpServers: (servers) => impl.setUnavailableMcpServers(servers),
    listUnavailableMcpServers: () => impl.listUnavailableMcpServers(),
    activate: (request, signal) => impl.activate(request, signal),
    promoteNewlyInstalled: (toolNames, signal) => impl.promoteNewlyInstalled(toolNames, signal),
    listMcpSummaries: () => impl.listMcpSummaries(),
    getDesktopToolNames: () => impl.getDesktopToolNames(),
    closeDesktopMcp: () => impl.closeDesktopMcp(),
    snapshotActivatedNames: () => impl.snapshotActivatedNames(),
    restoreActivatedNames: (names, signal) => impl.restoreActivatedNames(names, signal),
    buildActivateTool: () => impl.buildActivateTool()
  }
}
