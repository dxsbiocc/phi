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
  desktopToolSchemaFingerprint,
  ensureEssentialCustomTool,
  ensureEssentialPhiTool,
  filterPlanRestoredTools,
  resolveMcpToolIdentity,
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
}

export function createCapabilityActivationController(
  options: CapabilityActivationControllerOptions = {}
): CapabilityActivationController {
  const threshold = options.threshold ?? DIRECT_NATIVE_MCP_THRESHOLD
  const maxActiveNativeMcp = Math.max(1, options.maxActiveNativeMcp ?? MAX_ACTIVE_NATIVE_MCP)
  const diagnostics = options.diagnostics ?? getDefaultCapabilityDiagnostics()
  let revision = 1
  let desktopHandle: DesktopMcpHostTools | undefined
  const desktopTools = new Map<string, PhiTool>()
  const leasedTools = new Map<string, CustomTool>()
  /** Tools explicitly promoted by `capability_activate` or post-install auto-promotion. */
  const pinnedActiveNames = new Set<string>()
  /** Tools currently registered / exposed as top-level native tools in the live session. */
  const activeNames = new Set<string>()
  /** Desktop MCP names already pushed into OMP via initial `customTools` or `registerDesktopTools`. */
  const registeredDesktopNames = new Set<string>()
  /** Schema fingerprints of registered desktop MCP tools for detecting Rebind schema updates. */
  const registeredDesktopSchemas = new Map<string, string>()
  /** Last active leased MCP selection (name -> raw tool reference) successfully committed to OMP. */
  let lastCommittedLeased = new Map<string, CustomTool>()
  /** Deduplicated, sorted unavailable MCP server names. */
  let unavailableMcpServers: string[] = []
  /** Single-session serial mutex queue for all mutating async operations. */
  let mutationQueue: Promise<void> = Promise.resolve()

  function runSerialized<T>(task: () => Promise<T>): Promise<T> {
    const result = mutationQueue.then(task, task)
    mutationQueue = result.then(
      () => undefined,
      () => undefined
    )
    return result
  }

  function captureSnapshot(): ControllerStateSnapshot {
    return {
      desktopHandle,
      desktopTools: new Map(desktopTools),
      leasedTools: new Map(leasedTools),
      pinnedActiveNames: new Set(pinnedActiveNames),
      activeNames: new Set(activeNames),
      registeredDesktopNames: new Set(registeredDesktopNames),
      registeredDesktopSchemas: new Map(registeredDesktopSchemas),
      lastCommittedLeased: new Map(lastCommittedLeased)
    }
  }

  function restoreSnapshot(snapshot: ControllerStateSnapshot): void {
    desktopHandle = snapshot.desktopHandle
    desktopTools.clear()
    for (const [name, tool] of snapshot.desktopTools) desktopTools.set(name, tool)
    leasedTools.clear()
    for (const [name, tool] of snapshot.leasedTools) leasedTools.set(name, tool)
    pinnedActiveNames.clear()
    for (const name of snapshot.pinnedActiveNames) pinnedActiveNames.add(name)
    activeNames.clear()
    for (const name of snapshot.activeNames) activeNames.add(name)
    registeredDesktopNames.clear()
    for (const name of snapshot.registeredDesktopNames) registeredDesktopNames.add(name)
    registeredDesktopSchemas.clear()
    for (const [name, schema] of snapshot.registeredDesktopSchemas) {
      registeredDesktopSchemas.set(name, schema)
    }
    lastCommittedLeased = new Map(snapshot.lastCommittedLeased)
  }

  function bump(): void {
    revision += 1
    options.onStateChanged?.()
  }

  function recordMutationDiagnostic(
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
      diagnostics
    )
  }

  function countNewlyActivated(previousActiveNames: ReadonlySet<string>): number {
    let added = 0
    for (const name of activeNames) {
      if (!previousActiveNames.has(name)) added += 1
    }
    return added
  }

  /**
   * Wraps a Desktop MCP tool with a session-level indirect delegate so reconnecting
   * with a fresh `bindingId` transparently routes calls to the latest handler.
   */
  function wrapDesktopDelegateTool(tool: PhiTool): PhiTool {
    const essential = ensureEssentialPhiTool(tool)
    const toolName = essential.name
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

  function effectiveLeasedEntries(): Array<[string, CustomTool]> {
    const entries: Array<[string, CustomTool]> = []
    for (const [name, tool] of leasedTools) {
      if (!desktopTools.has(name)) entries.push([name, tool])
    }
    return entries.sort(([a], [b]) => stableCompare(a, b))
  }

  function totalDistinctMcpCount(): number {
    let count = desktopTools.size
    for (const name of leasedTools.keys()) {
      if (!desktopTools.has(name)) count += 1
    }
    return count
  }

  function shouldAutoExposeAll(): boolean {
    return totalDistinctMcpCount() <= threshold
  }

  function recomputeActiveNames(): void {
    const exposeAll = shouldAutoExposeAll()
    const available = new Set<string>([...desktopTools.keys(), ...leasedTools.keys()])
    // Drop tools that disconnected, but keep monotonic activation for still-present tools.
    for (const name of [...activeNames]) {
      if (!available.has(name)) activeNames.delete(name)
    }
    for (const name of [...pinnedActiveNames]) {
      if (!available.has(name)) pinnedActiveNames.delete(name)
    }
    for (const name of available) {
      if (exposeAll || pinnedActiveNames.has(name) || registeredDesktopNames.has(name)) {
        activeNames.add(name)
      }
    }
  }

  function collectActiveLeasedRawEntries(): Array<[string, CustomTool]> {
    const result: Array<[string, CustomTool]> = []
    for (const [name, tool] of effectiveLeasedEntries()) {
      if (activeNames.has(name)) {
        result.push([name, tool])
      }
    }
    return result
  }

  function collectDesktopToolsToCommit(): PhiTool[] {
    const result: PhiTool[] = []
    for (const [name, tool] of desktopTools) {
      if (!activeNames.has(name)) continue
      const nextFingerprint = desktopToolSchemaFingerprint(tool)
      if (
        !registeredDesktopNames.has(name) ||
        registeredDesktopSchemas.get(name) !== nextFingerprint
      ) {
        result.push(wrapDesktopDelegateTool(tool))
      }
    }
    return result.sort((a, b) => stableCompare(a.name, b.name))
  }

  function hasUncommittedActiveDiffs(): boolean {
    if (collectDesktopToolsToCommit().length > 0) return true
    return !sameLeasedSelection(collectActiveLeasedRawEntries(), lastCommittedLeased)
  }

  function applyCappedPromotion(candidates: readonly string[]): {
    promoted: string[]
    deferredDueToCap: string[]
  } {
    const uniqueSorted = [...new Set(candidates)]
      .filter((name) => !activeNames.has(name))
      .sort(stableCompare)
    if (uniqueSorted.length === 0) return { promoted: [], deferredDueToCap: [] }
    const remainingQuota = Math.max(0, maxActiveNativeMcp - activeNames.size)
    const promoted = uniqueSorted.slice(0, remainingQuota)
    const deferredDueToCap = uniqueSorted.slice(remainingQuota)
    for (const name of promoted) {
      pinnedActiveNames.add(name)
      activeNames.add(name)
    }
    return { promoted, deferredDueToCap }
  }

  function resolveRequestedToolNames(request: {
    tools?: readonly string[]
    servers?: readonly string[]
  }): { explicitMatched: string[]; serverMatched: string[]; notFound: string[] } {
    return resolveRequestedMcpToolNames(desktopTools, leasedTools, request)
  }

  async function commitPromotions(
    signal?: AbortSignal,
    retiredDesktopNames: readonly string[] = []
  ): Promise<{ skipped: string[] }> {
    signal?.throwIfAborted()

    // While Plan Mode is active, do not push new desktop registrations or leased MCP
    // refreshes into OMP; keep uncommitted state deferred until Plan Mode exits, while
    // still retiring disconnected desktop tools.
    if (options.isPlanModeActive?.() === true) {
      if (retiredDesktopNames.length > 0 && options.retireDesktopTools) {
        await options.retireDesktopTools(retiredDesktopNames, signal)
        signal?.throwIfAborted()
      }
      return { skipped: [] }
    }

    const skipped: string[] = []
    const newlyRegisteredDesktop: string[] = []
    const previousLastCommittedLeased = new Map(lastCommittedLeased)
    let leasedRefreshed = false

    const rollbackPartialCommits = async (): Promise<void> => {
      if (leasedRefreshed && options.refreshLeasedMcpTools) {
        await options
          .refreshLeasedMcpTools(
            [...previousLastCommittedLeased.values()].map(ensureEssentialCustomTool)
          )
          .catch(() => undefined)
      }
      if (newlyRegisteredDesktop.length > 0 && options.retireDesktopTools) {
        await options.retireDesktopTools(newlyRegisteredDesktop).catch(() => undefined)
      }
    }

    // 1) FIRST: register/update active desktop tools
    const toCommitDesktop = collectDesktopToolsToCommit()
    if (toCommitDesktop.length > 0 && options.registerDesktopTools) {
      const previouslyRegistered = new Set(registeredDesktopNames)
      const added = new Set(await options.registerDesktopTools(toCommitDesktop, signal))
      for (const tool of toCommitDesktop) {
        if (added.has(tool.name)) {
          registeredDesktopNames.add(tool.name)
          registeredDesktopSchemas.set(tool.name, desktopToolSchemaFingerprint(tool))
          if (!previouslyRegistered.has(tool.name)) {
            newlyRegisteredDesktop.push(tool.name)
          }
        } else {
          // Isolate conflicting tool without failing the session.
          activeNames.delete(tool.name)
          pinnedActiveNames.delete(tool.name)
          if (!previouslyRegistered.has(tool.name)) {
            registeredDesktopNames.delete(tool.name)
            registeredDesktopSchemas.delete(tool.name)
          }
          skipped.push(tool.name)
        }
      }
      if (signal?.aborted) {
        await rollbackPartialCommits()
        signal.throwIfAborted()
      }
    }

    // 2) SECOND: refresh active leased MCP tools
    const activeLeasedRaw = collectActiveLeasedRawEntries()
    if (!sameLeasedSelection(activeLeasedRaw, lastCommittedLeased)) {
      if (options.refreshLeasedMcpTools) {
        try {
          await options.refreshLeasedMcpTools(
            activeLeasedRaw.map(([, tool]) => ensureEssentialCustomTool(tool)),
            signal
          )
          leasedRefreshed = true
          if (signal?.aborted) {
            await rollbackPartialCommits()
            signal.throwIfAborted()
          }
        } catch (error) {
          await rollbackPartialCommits()
          throw error
        }
      }
      lastCommittedLeased = new Map(activeLeasedRaw)
    }

    // 3) THIRD: retire disconnected desktop tools after register + refresh succeed
    if (retiredDesktopNames.length > 0 && options.retireDesktopTools) {
      try {
        await options.retireDesktopTools(retiredDesktopNames, signal)
        if (signal?.aborted) {
          await rollbackPartialCommits()
          signal.throwIfAborted()
        }
      } catch (error) {
        await rollbackPartialCommits()
        throw error
      }
    }

    return { skipped }
  }

  function currentSyncResult(
    skipped: string[] = [],
    deferredDueToCap: string[] = []
  ): SyncMcpResult {
    const available = [...new Set([...desktopTools.keys(), ...leasedTools.keys()])].sort(
      stableCompare
    )
    const active = available.filter((name) => activeNames.has(name))
    const deferred = available.filter((name) => !activeNames.has(name))
    return {
      total: available.length,
      active,
      deferred,
      skipped,
      ...(deferredDueToCap.length > 0 ? { deferredDueToCap } : {})
    }
  }

  async function activateUnlocked(
    request: { tools?: readonly string[]; servers?: readonly string[] },
    signal: AbortSignal | undefined,
    activationOptions: { enforceCapForTools: boolean; recordDiagnostic?: boolean }
  ): Promise<CapabilityActivationResult> {
    const shouldRecord = activationOptions.recordDiagnostic !== false
    signal?.throwIfAborted()
    const snapshot = captureSnapshot()
    let deferredDueToCap: string[] = []
    try {
      const { explicitMatched, serverMatched, notFound } = resolveRequestedToolNames(request)
      const alreadyActive: string[] = []
      const newlyActivated: string[] = []

      if (activationOptions.enforceCapForTools) {
        const allMatched = [...new Set([...explicitMatched, ...serverMatched])].sort(stableCompare)
        const pending: string[] = []
        for (const name of allMatched) {
          if (activeNames.has(name)) {
            alreadyActive.push(name)
          } else {
            pending.push(name)
          }
        }
        const capped = applyCappedPromotion(pending)
        newlyActivated.push(...capped.promoted)
        deferredDueToCap = capped.deferredDueToCap
      } else {
        for (const name of explicitMatched) {
          if (activeNames.has(name)) {
            alreadyActive.push(name)
          } else {
            pinnedActiveNames.add(name)
            activeNames.add(name)
            newlyActivated.push(name)
          }
        }

        const pendingServerTools: string[] = []
        for (const name of serverMatched) {
          if (activeNames.has(name)) {
            alreadyActive.push(name)
          } else {
            pendingServerTools.push(name)
          }
        }
        const capped = applyCappedPromotion(pendingServerTools)
        newlyActivated.push(...capped.promoted)
        deferredDueToCap = capped.deferredDueToCap
      }

      alreadyActive.sort(stableCompare)
      if (newlyActivated.length > 0) {
        const { skipped } = await commitPromotions(signal)
        signal?.throwIfAborted()
        const skippedSet = new Set(skipped)
        const finalActivated = newlyActivated
          .filter((name) => !skippedSet.has(name))
          .sort(stableCompare)
        bump()
        if (shouldRecord) {
          recordMutationDiagnostic('activate', {
            activatedCount: finalActivated.length,
            deferredDueToCapCount: deferredDueToCap.length,
            skippedCount: skipped.length,
            rolledBack: false
          })
        }
        return {
          activated: finalActivated,
          alreadyActive,
          notFound: [...notFound, ...skipped],
          ...(deferredDueToCap.length > 0 ? { deferredDueToCap } : {})
        }
      }
      if (shouldRecord) {
        recordMutationDiagnostic('activate', {
          activatedCount: 0,
          deferredDueToCapCount: deferredDueToCap.length,
          skippedCount: 0,
          rolledBack: false
        })
      }
      return {
        activated: [],
        alreadyActive,
        notFound,
        ...(deferredDueToCap.length > 0 ? { deferredDueToCap } : {})
      }
    } catch (error) {
      restoreSnapshot(snapshot)
      if (shouldRecord) {
        recordMutationDiagnostic('activate', {
          activatedCount: 0,
          deferredDueToCapCount: deferredDueToCap.length,
          skippedCount: 0,
          rolledBack: true
        })
      }
      throw error
    }
  }

  const controller: CapabilityActivationController = {
    threshold,
    maxActiveNativeMcp,

    getRevision() {
      return revision
    },

    markChanged() {
      bump()
    },

    setInitialDesktopMcp(handle) {
      desktopHandle = handle
      desktopTools.clear()
      for (const tool of handle?.tools ?? []) {
        desktopTools.set(tool.name, ensureEssentialPhiTool(tool))
      }
      activeNames.clear()
      recomputeActiveNames()
      bump()
    },

    setInitialLeasedMcp(tools) {
      leasedTools.clear()
      for (const tool of tools) {
        leasedTools.set(tool.name, tool)
      }
      activeNames.clear()
      recomputeActiveNames()
      bump()
    },

    getInitialActiveDesktopTools() {
      recomputeActiveNames()
      const initial: PhiTool[] = []
      for (const [name, tool] of desktopTools) {
        if (activeNames.has(name)) {
          initial.push(wrapDesktopDelegateTool(tool))
          registeredDesktopNames.add(name)
          registeredDesktopSchemas.set(name, desktopToolSchemaFingerprint(tool))
        }
      }
      return initial.sort((a, b) => stableCompare(a.name, b.name))
    },

    getInitialActiveLeasedTools() {
      recomputeActiveNames()
      const activeRaw = collectActiveLeasedRawEntries()
      lastCommittedLeased = new Map(activeRaw)
      return activeRaw.map(([, tool]) => ensureEssentialCustomTool(tool))
    },

    syncDesktopMcp(handle, syncOptions = {}) {
      return runSerialized(async () => {
        const signal = syncOptions.signal
        signal?.throwIfAborted()
        const snapshot = captureSnapshot()
        let deferredDueToCapCount = 0
        try {
          const previousNames = new Set(desktopTools.keys())
          const previousRegisteredDesktop = new Set(registeredDesktopNames)
          desktopHandle = handle
          desktopTools.clear()
          for (const tool of handle?.tools ?? []) {
            desktopTools.set(tool.name, ensureEssentialPhiTool(tool))
          }
          // Identify registered desktop tools that disappeared and need OMP retirement.
          const retiredDesktopNames = [...previousRegisteredDesktop]
            .filter((name) => !desktopTools.has(name))
            .sort(stableCompare)
          for (const name of retiredDesktopNames) {
            registeredDesktopNames.delete(name)
            registeredDesktopSchemas.delete(name)
            activeNames.delete(name)
            pinnedActiveNames.delete(name)
          }
          recomputeActiveNames()

          const autoPromoteCandidates: string[] = []
          if (syncOptions.promoteNewlyAdded) {
            for (const name of desktopTools.keys()) {
              if (!previousNames.has(name)) autoPromoteCandidates.push(name)
            }
          }
          for (const name of syncOptions.promoteNames ?? []) {
            if (desktopTools.has(name)) autoPromoteCandidates.push(name)
          }
          const { deferredDueToCap } = applyCappedPromotion(autoPromoteCandidates)
          deferredDueToCapCount = deferredDueToCap.length

          const { skipped } = await commitPromotions(signal, retiredDesktopNames)
          signal?.throwIfAborted()
          bump()
          recordMutationDiagnostic('syncDesktop', {
            activatedCount: countNewlyActivated(snapshot.activeNames),
            deferredDueToCapCount,
            skippedCount: skipped.length,
            rolledBack: false
          })
          return currentSyncResult(skipped, deferredDueToCap)
        } catch (error) {
          restoreSnapshot(snapshot)
          recordMutationDiagnostic('syncDesktop', {
            activatedCount: 0,
            deferredDueToCapCount,
            skippedCount: 0,
            rolledBack: true
          })
          throw error
        }
      })
    },

    syncLeasedMcp(tools, syncOptions = {}) {
      return runSerialized(async () => {
        const signal = syncOptions.signal
        signal?.throwIfAborted()
        const snapshot = captureSnapshot()
        let deferredDueToCapCount = 0
        try {
          const previousNames = new Set(leasedTools.keys())
          leasedTools.clear()
          for (const tool of tools) {
            leasedTools.set(tool.name, tool)
          }
          recomputeActiveNames()

          const autoPromoteCandidates: string[] = []
          if (syncOptions.promoteNewlyAdded) {
            for (const name of leasedTools.keys()) {
              if (!previousNames.has(name) && !desktopTools.has(name)) {
                autoPromoteCandidates.push(name)
              }
            }
          }
          for (const name of syncOptions.promoteNames ?? []) {
            if (leasedTools.has(name) && !desktopTools.has(name)) {
              autoPromoteCandidates.push(name)
            }
          }
          const { deferredDueToCap } = applyCappedPromotion(autoPromoteCandidates)
          deferredDueToCapCount = deferredDueToCap.length

          const { skipped } = await commitPromotions(signal)
          signal?.throwIfAborted()
          bump()
          recordMutationDiagnostic('syncLeased', {
            activatedCount: countNewlyActivated(snapshot.activeNames),
            deferredDueToCapCount,
            skippedCount: skipped.length,
            rolledBack: false
          })
          return currentSyncResult(skipped, deferredDueToCap)
        } catch (error) {
          restoreSnapshot(snapshot)
          recordMutationDiagnostic('syncLeased', {
            activatedCount: 0,
            deferredDueToCapCount,
            skippedCount: 0,
            rolledBack: true
          })
          throw error
        }
      })
    },

    setUnavailableMcpServers(servers) {
      const normalized = [
        ...new Set(servers.map((server) => server.trim()).filter((server) => server.length > 0))
      ].sort(stableCompare)
      if (
        normalized.length === unavailableMcpServers.length &&
        normalized.every((server, index) => server === unavailableMcpServers[index])
      ) {
        return
      }
      unavailableMcpServers = normalized
      bump()
    },

    listUnavailableMcpServers() {
      const desktopSkipped = (desktopHandle?.skipped ?? [])
        .map((entry) => entry.name.trim())
        .filter((name) => name.length > 0)
      return [...new Set([...unavailableMcpServers, ...desktopSkipped])].sort(stableCompare)
    },

    activate(request, signal) {
      return runSerialized(() => activateUnlocked(request, signal, { enforceCapForTools: false }))
    },

    promoteNewlyInstalled(toolNames, signal) {
      return runSerialized(async () => {
        if (toolNames.length === 0) {
          return { activated: [], alreadyActive: [], notFound: [] }
        }
        return activateUnlocked({ tools: toolNames }, signal, { enforceCapForTools: true })
      })
    },

    listMcpSummaries() {
      const summaries: CapabilityMcpToolSummary[] = []
      const seen = new Set<string>()
      for (const [name, tool] of desktopTools) {
        seen.add(name)
        const identity = resolveMcpToolIdentity(tool)
        summaries.push({
          name,
          active: activeNames.has(name),
          server: identity.server,
          tool: identity.tool
        })
      }
      for (const [name, tool] of leasedTools) {
        if (seen.has(name)) continue
        seen.add(name)
        const identity = resolveMcpToolIdentity(
          tool as unknown as {
            name: string
            label?: string
            mcpServerName?: unknown
            mcpToolName?: unknown
          }
        )
        summaries.push({
          name,
          active: activeNames.has(name),
          server: identity.server,
          tool: identity.tool
        })
      }
      return summaries.sort((a, b) => stableCompare(a.name, b.name))
    },

    getDesktopToolNames() {
      return new Set(desktopTools.keys())
    },

    closeDesktopMcp() {
      return runSerialized(async () => {
        const current = desktopHandle
        desktopHandle = undefined
        if (current) await current.close()
      })
    },

    snapshotActivatedNames() {
      return [...activeNames].sort(stableCompare)
    },

    restoreActivatedNames(names, signal) {
      return runSerialized(async () => {
        signal?.throwIfAborted()
        let restoredCount = 0
        let skippedCount = 0
        if (names.length > 0) {
          try {
            const restored = await activateUnlocked({ tools: names }, signal, {
              enforceCapForTools: false,
              recordDiagnostic: false
            })
            restoredCount += restored.activated.length
          } catch (error) {
            recordMutationDiagnostic('activate', {
              activatedCount: 0,
              deferredDueToCapCount: 0,
              skippedCount: 0,
              rolledBack: true
            })
            throw error
          }
        }
        let flushedUncommitted = false
        if (hasUncommittedActiveDiffs()) {
          flushedUncommitted = true
          const snapshot = captureSnapshot()
          try {
            const { skipped } = await commitPromotions(signal)
            signal?.throwIfAborted()
            skippedCount += skipped.length
            if (skipped.length > 0) bump()
          } catch (error) {
            restoreSnapshot(snapshot)
            recordMutationDiagnostic('activate', {
              activatedCount: 0,
              deferredDueToCapCount: 0,
              skippedCount: 0,
              rolledBack: true
            })
            throw error
          }
        }
        if (restoredCount > 0 || flushedUncommitted) {
          recordMutationDiagnostic('activate', {
            activatedCount: restoredCount,
            deferredDueToCapCount: 0,
            skippedCount,
            rolledBack: false
          })
        }
      })
    },

    buildActivateTool(): PhiTool {
      return buildCapabilityActivateTool({
        maxActiveNativeMcp,
        activate: (request, signal) => controller.activate(request, signal)
      })
    }
  }

  return controller
}
