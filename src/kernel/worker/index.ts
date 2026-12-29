import { randomUUID } from 'node:crypto'

import {
  KERNEL_EVENT_MODELS_CHANGED,
  type ApprovalRespondParams,
  type JsonValue,
  type SessionCreateParams,
  type SessionOpenParams,
  type SessionPolicyParams,
  type SessionPolicySetParams,
  type SessionProbeOlderBuildLockParams,
  type SessionTakeoverOlderBuildParams,
  type ToolPolicySnapshotDto
} from '../../shared/kernel-protocol'
import { makeProtocolError, writerBusyProtocolError } from '../protocol/errors'
import type { KernelModelAccess } from '../model-access'
import type { KernelMethodHandlers, KernelProtocolCore, RunCompletionStatus } from '../protocol'
import {
  KernelSessionRepository,
  SessionWriterBusyError,
  kernelSessionPaths,
  type AcquireProcessLockGuard,
  type DuplicateRun,
  type PersistentSession
} from '../sessions'
import { hostname } from 'node:os'
import {
  countSiblingLocksForHolder,
  probeOlderBuildLock,
  takeoverFromOlderBuild
} from '../sessions/superseded-writer'
import { createHistoryHandlers } from './history-handlers'
import { createResourceHandlers } from './resource-handlers'
import { createSessionForkHandlers } from './session-fork-handlers'
import { createPromptHandlers } from './prompt-handlers'
import { bindWorkerOutbound } from './outbound'
import {
  createModelAccessWorkerHandlers,
  readModelAccessCatalog,
  refreshModelAccessCatalog,
  requireAvailableModel
} from './model-access-handlers'
import { callKernelRuntime } from './runtime-calls'
import { createPlanAgentHandlers } from './plan-agent-handlers'
import {
  assertExistingAbsoluteDirectory,
  hasTrustedSessionResources,
  projectSessionState
} from './session-state'
import { KernelAgentRunCoordinator } from '../agent-runs/coordinator'
import { KernelPlanCoordinator } from '../plans/coordinator'
import { normalizeWrapperJobStatusForReconcile } from '../../main/agent/plan/plan-run-execution-evidence'
import type { KernelRuntimeServices } from '../../main/agent/engine/in-process/kernel-services'
import { createDesktopMemoryHandlers } from './desktop-memory-handlers'
import { updatePersistentSessionSelection } from '../sessions/selection'
import {
  kernelRunCompletionMetadata,
  kernelSessionSelectionFromState,
  updateKernelSessionSelection
} from './completion-metadata'
import { rejectKernelAuthPrompt } from './auth-prompt'
import { readEnabledStepProceduralLessons } from '../../main/agent/memory/step-lessons'

const KERNEL_ABORT_CHILDREN_TIMEOUT_MS = 3_500
const KERNEL_ABORT_CONVERGENCE_TIMEOUT_MS = 5_000
const MAX_TRACKED_CANCELLED_RUNS = 256

async function raceAbortGrace(work: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  const settled = work.catch((error) => {
    if (!timedOut) throw error
  })
  try {
    await Promise.race([
      settled,
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true
          resolve()
        }, timeoutMs)
        timer.unref?.()
      })
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

type WorkerCall = (
  method: string,
  params: unknown,
  services?: KernelRuntimeServices
) => Promise<unknown>

export type WorkerKernelAdapterOptions = {
  agentDir: string
  kernelInstanceId?: string
  callWorker?: WorkerCall
  readSessionState?: (sessionId: string) => unknown | Promise<unknown>
  diagnostic?: (message: string) => void
  /** Deterministic process identity for sandboxed lock tests; production reads the OS. */
  processStartedAt?: string
  acquireSessionLockGuard?: AcquireProcessLockGuard
  modelAccess?: KernelModelAccess
  /** Trusted roots `session.adopt` may copy journals from; empty refuses every adoption. */
  allowedSourceRoots?: readonly string[]
  /** @internal Override child-abort grace timeout for deterministic tests. */
  abortChildrenTimeoutMs?: number
  /** @internal Override active-run convergence wait timeout for deterministic tests. */
  abortConvergenceTimeoutMs?: number
}

export type WorkerKernelAdapter = {
  handlers: KernelMethodHandlers
  bind(core: KernelProtocolCore): () => void
  closeAll(): Promise<void>
}

function requiredSessionId(sessionId: string | undefined): string {
  if (!sessionId) {
    throw makeProtocolError('INVALID_PARAMS', 'The request requires a sessionId.')
  }
  return sessionId
}

async function defaultReadSessionState(sessionId: string): Promise<unknown> {
  const [{ getSession }, { serializeSessionState }, { toJsonSafe }] = await Promise.all([
    import('../../main/agent/engine/in-process/session-runtime'),
    import('../../main/agent/engine/in-process/tool-support'),
    import('../../main/agent/engine/in-process/common')
  ])
  // Snapshots bypass the ipc.ts wrappers, so they need their own JSON-safe pass.
  return toJsonSafe(serializeSessionState(getSession(sessionId)))
}

export function createWorkerKernelAdapter(
  options: WorkerKernelAdapterOptions
): WorkerKernelAdapter {
  if (!options.agentDir) throw new Error('PI_CODING_AGENT_DIR is required by the kernel entry')

  const readSessionState = options.readSessionState ?? defaultReadSessionState
  const diagnostic =
    options.diagnostic ??
    ((message: string) => process.stderr.write(`[kernel-worker] ${message}\n`))
  const kernelServices: KernelRuntimeServices = {}
  const callWorker = options.callWorker
    ? (method: string, params: unknown) => options.callWorker!(method, params, kernelServices)
    : (method: string, params: unknown) =>
        callKernelRuntime(method, params, options.modelAccess, kernelServices)
  const agentRuns = new KernelAgentRunCoordinator(options.agentDir, callWorker, diagnostic)
  const plans = new KernelPlanCoordinator(
    options.agentDir,
    callWorker,
    diagnostic,
    (id, request) => agentRuns.launchSettled(id, request),
    (sessionId) => {
      const inputCwd = sessionCreateInputs.get(sessionId)?.cwd
      if (typeof inputCwd === 'string' && inputCwd.length > 0) return inputCwd
      const persistentCwd = durableSessions.get(sessionId)?.manifest.cwd
      return typeof persistentCwd === 'string' && persistentCwd.length > 0 ? persistentCwd : null
    },
    (sessionId) =>
      readEnabledStepProceduralLessons({
        // The session's effective Project Memory policy is captured at session
        // creation/open, exactly as for main-agent memory injection and ingest.
        memoryPolicy: () => sessionCreateInputs.get(sessionId)?.memory,
        readSnapshot: async () => {
          const cwd = sessionCreateInputs.get(sessionId)?.cwd
          if (!boundCore || typeof cwd !== 'string' || !cwd) return undefined
          return boundCore.requestHost(
            'memory.read',
            { runtimeSessionId: sessionId, cwd },
            { sessionId }
          )
        }
      }),
    (sessionId, requestId, runId) => agentRuns.childSettled(sessionId, requestId, runId),
    (sessionId, requestId, runId) => agentRuns.childCompletion(sessionId, requestId, runId),
    async (sessionId, wrapperRunId) => {
      if (!boundCore) return undefined
      const raw = await boundCore
        .requestHost('wrapperJob.status', { runId: wrapperRunId }, { sessionId })
        .catch(() => null)
      return normalizeWrapperJobStatusForReconcile(raw)
    }
  )
  kernelServices.agentRuns = agentRuns
  kernelServices.plans = plans
  const diagnosedEvents = new Set<string>()
  const durableSessions = new KernelSessionRepository(
    options.agentDir,
    options.kernelInstanceId,
    options.acquireSessionLockGuard ??
      (async (path) =>
        (
          await import('../../main/agent/engine/in-process/session-factory')
        ).acquireKernelSessionLockGuard(path)),
    options.processStartedAt
  )
  // Without trusted staging roots the method is not offered at all, so clients see it is
  // unavailable from the advertised capabilities instead of a failing call.
  const adoptRoots = options.allowedSourceRoots ?? []
  const historyHandlers =
    adoptRoots.length > 0
      ? createHistoryHandlers({ repository: durableSessions, allowedSourceRoots: adoptRoots })
      : {}
  const activeRuns = new Map<string, string>()
  const activeRunCompletions = new Map<string, Promise<unknown>>()
  const admittingRuns = new Set<string>()
  const abortChildrenTimeoutMs = options.abortChildrenTimeoutMs ?? KERNEL_ABORT_CHILDREN_TIMEOUT_MS
  const abortConvergenceTimeoutMs =
    options.abortConvergenceTimeoutMs ?? KERNEL_ABORT_CONVERGENCE_TIMEOUT_MS
  const cancelledRuns = new Set<string>()
  const forkingSessions = new Set<string>()
  const sessionKinds = new Map<string, 'memory' | 'persistent'>()
  const sessionCreateInputs = new Map<string, Record<string, unknown>>()
  const memoryClientRuns = new Map<string, Map<string, DuplicateRun>>()
  const openingSessions = new Map<string, Promise<PersistentSession>>()
  const sessionApprovalChains = new Map<string, Promise<void>>()
  const admissions = new Set<Promise<void>>()
  let boundCore: KernelProtocolCore | undefined
  let clearOutboundSession: ((sessionId: string) => void) | undefined
  let closing = false
  let closeAllPromise: Promise<void> | undefined

  const modelCatalog = (): ReturnType<typeof readModelAccessCatalog> =>
    readModelAccessCatalog(options.modelAccess)

  const withAdmission = async <T>(operation: () => Promise<T>): Promise<T> => {
    if (closing) throw makeProtocolError('INTERNAL', 'The kernel is shutting down.')
    let finish!: () => void
    const admitted = new Promise<void>((resolve) => {
      finish = resolve
    })
    admissions.add(admitted)
    try {
      return await operation()
    } finally {
      admissions.delete(admitted)
      finish()
    }
  }

  const sessionNotFound = (): ReturnType<typeof makeProtocolError> =>
    makeProtocolError('SESSION_NOT_FOUND', 'The requested session is not loaded.')

  const requireLoadedSession = (sessionId: string): 'memory' | 'persistent' => {
    const kind = sessionKinds.get(sessionId)
    if (!kind) throw sessionNotFound()
    return kind
  }

  const serializeSessionApprovalOp = async <T>(
    sessionId: string,
    operation: () => Promise<T>
  ): Promise<T> => {
    const previous = sessionApprovalChains.get(sessionId) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous.then(() => current)
    sessionApprovalChains.set(sessionId, tail)
    await previous
    try {
      return await operation()
    } finally {
      release()
      if (sessionApprovalChains.get(sessionId) === tail) {
        sessionApprovalChains.delete(sessionId)
      }
    }
  }

  const applySessionPolicySnapshot = async (
    sessionId: string,
    snapshot: ToolPolicySnapshotDto
  ): Promise<{ accepted: boolean; version: number; resolvedApprovalIds?: string[] }> =>
    serializeSessionApprovalOp(sessionId, async () => {
      requireLoadedSession(sessionId)
      const skipApprovalIds = boundCore?.deliveringApprovalIdsForSession(sessionId) ?? []
      const shouldSkipApprovalId = (approvalId: string): boolean =>
        boundCore?.deliveringApprovalIdsForSession(sessionId).includes(approvalId) === true
      const raw = await callWorker('session.policy.set', {
        sessionId,
        snapshot,
        ...(skipApprovalIds.length > 0 ? { skipApprovalIds } : {}),
        ...(boundCore ? { shouldSkipApprovalId } : {})
      })
      const resultRecord =
        raw && typeof raw === 'object' && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : {}
      const accepted = resultRecord.accepted === true
      const version =
        typeof resultRecord.version === 'number' && Number.isInteger(resultRecord.version)
          ? resultRecord.version
          : 0
      const resolvedApprovalIds = Array.isArray(resultRecord.resolvedApprovalIds)
        ? resultRecord.resolvedApprovalIds.filter(
            (id): id is string => typeof id === 'string' && id.length > 0
          )
        : []
      const deniedApprovalIds = Array.isArray(resultRecord.deniedApprovalIds)
        ? resultRecord.deniedApprovalIds.filter(
            (id): id is string => typeof id === 'string' && id.length > 0
          )
        : []
      if (accepted && resolvedApprovalIds.length > 0) {
        const deniedSet = new Set(deniedApprovalIds)
        for (const approvalId of resolvedApprovalIds) {
          boundCore?.cancelApprovalById(
            approvalId,
            deniedSet.has(approvalId) ? 'policy_updated_deny' : 'policy_updated_allow'
          )
        }
      }
      return {
        accepted,
        version,
        ...(resolvedApprovalIds.length > 0 ? { resolvedApprovalIds } : {})
      }
    })

  const openPersistentSession = async (
    sessionId: string,
    resources?: SessionPolicyParams,
    hostCapabilities: ReadonlySet<string> = new Set(),
    policySnapshot?: ToolPolicySnapshotDto
  ): Promise<PersistentSession> => {
    const loaded = durableSessions.get(sessionId)
    if (loaded && sessionKinds.get(sessionId) === 'persistent') {
      if (policySnapshot) {
        await applySessionPolicySnapshot(sessionId, policySnapshot)
      }
      if (resources) {
        const input = sessionCreateInputs.get(sessionId)
        if (
          typeof resources.resourceVersion === 'string' &&
          resources.resourceVersion === input?.resourceVersion
        ) {
          return loaded
        }
        if (
          activeRuns.has(sessionId) ||
          admittingRuns.has(sessionId) ||
          forkingSessions.has(sessionId) ||
          plans.hasActiveWork(sessionId) ||
          (await agentRuns.hasActive(sessionId))
        ) {
          // Never refuse to reopen a busy session; the next open retries the refresh.
          return loaded
        }
        const refreshed = await callWorker('resources.reload', {
          ...resources,
          agentDir: options.agentDir,
          sessionId
        })
        const result =
          refreshed && typeof refreshed === 'object' && !Array.isArray(refreshed)
            ? (refreshed as Record<string, unknown>)
            : undefined
        const agents =
          result?.agents && typeof result.agents === 'object' && !Array.isArray(result.agents)
            ? (result.agents as Record<string, unknown>)
            : undefined
        // Agent changes that cannot be applied in place wait for a full session refresh;
        // the session stays usable with its current agents meanwhile.
        if (agents?.applied === false) return loaded
        if (input) Object.assign(input, structuredClone(resources))
      }
      return loaded
    }
    const pending = openingSessions.get(sessionId)
    if (pending) {
      const opened = await pending
      if (policySnapshot && sessionKinds.get(sessionId) === 'persistent') {
        await applySessionPolicySnapshot(sessionId, policySnapshot)
      }
      return opened
    }
    const opening = (async () => {
      const session = await durableSessions.open(sessionId)
      const persistedPolicy = session.manifest.policy?.sessionPolicy
      const createInput = {
        cwd: session.manifest.cwd,
        ...(session.manifest.thinkingLevel
          ? { thinkingLevel: session.manifest.thinkingLevel }
          : {}),
        sessionManager: { kind: 'persistent' as const },
        ...(resources ?? {}),
        ...(persistedPolicy
          ? {
              ...persistedPolicy,
              ...(persistedPolicy.autoCompaction
                ? { autoCompaction: { ...persistedPolicy.autoCompaction } }
                : {})
            }
          : {}),
        ...(session.manifest.policy?.projectBound ? { projectBound: true } : {})
      }
      try {
        if (session.manifest.policy?.requiresTrustedResources && !resources) {
          throw makeProtocolError(
            'CAPABILITY_UNAVAILABLE',
            'The persistent session requires a trusted resource snapshot.',
            { reason: 'resource_snapshot_required' }
          )
        }
        await refreshModelAccessCatalog(options.modelAccess)
        await agentRuns.openSession(sessionId, session.directory)
        const created = await callWorker('session.create', {
          ...createInput,
          ...(policySnapshot ? { policySnapshot } : {}),
          desktopServices: true,
          desktopHostCapabilities: [...hostCapabilities],
          sessionId,
          agentDir: options.agentDir,
          sessionManager: {
            kind: 'open',
            path: session.journalPath,
            cwd: session.manifest.cwd,
            requireExisting: true,
            suppressBreadcrumb: true
          }
        })
        const restoredSelection = kernelSessionSelectionFromState(created)
        sessionKinds.set(sessionId, 'persistent')
        sessionCreateInputs.set(sessionId, {
          ...createInput,
          ...restoredSelection,
          desktopServices: true,
          desktopHostCapabilities: [...hostCapabilities]
        })
        await plans.openSession(sessionId)
        return session
      } catch (error) {
        const wasLoaded = sessionKinds.delete(sessionId)
        sessionCreateInputs.delete(sessionId)
        memoryClientRuns.delete(sessionId)
        if (wasLoaded) {
          await callWorker('session.dispose', { sessionId }).catch(() => undefined)
        }
        plans.closeSession(sessionId)
        await agentRuns.closeSession(sessionId).catch(() => undefined)
        await durableSessions.close(sessionId)
        throw error
      }
    })()
    openingSessions.set(sessionId, opening)
    try {
      return await opening
    } finally {
      if (openingSessions.get(sessionId) === opening) openingSessions.delete(sessionId)
    }
  }

  const duplicateRequest = (duplicate: DuplicateRun): ReturnType<typeof makeProtocolError> =>
    makeProtocolError(
      'DUPLICATE_REQUEST',
      'The client run key was already accepted for this session.',
      duplicate
    )

  const resourceHandlers = createResourceHandlers({
    agentDir: options.agentDir,
    callWorker,
    requireLoadedSession
  })
  const sessionForkHandlers = createSessionForkHandlers({
    agentDir: options.agentDir,
    callWorker,
    repository: durableSessions,
    activeRuns,
    admittingRuns,
    forkingSessions,
    sessionKinds,
    sessionCreateInputs,
    initializeMemorySession: (sessionId) => memoryClientRuns.set(sessionId, new Map()),
    prepareTarget: (sessionId, directory) => agentRuns.openSession(sessionId, directory),
    activateTarget: (sessionId) => plans.openSession(sessionId),
    cleanupTarget: async (sessionId) => {
      plans.closeSession(sessionId)
      await agentRuns.closeSession(sessionId)
    },
    hasActiveSubagentsOrPlans: async (sessionId) =>
      plans.hasActiveWork(sessionId) || (await agentRuns.hasActive(sessionId)),
    withAdmission,
    requireLoadedSession
  })
  const promptHandlers = createPromptHandlers({
    agentDir: options.agentDir,
    callWorker,
    repository: durableSessions,
    activeRuns,
    activeRunCompletions,
    admittingRuns,
    cancelledRuns,
    forkingSessions,
    memoryClientRuns,
    requireLoadedSession,
    sessionNotFound,
    duplicateRequest,
    withAdmission
  })
  const desktopMemoryHandlers = createDesktopMemoryHandlers({
    core: () => boundCore,
    sessionCreateInputs,
    persistentSession: (sessionId) => durableSessions.get(sessionId),
    requireLoadedSession
  })

  const finishActiveRun = async (
    sessionId: string,
    runId: string,
    status: RunCompletionStatus
  ): Promise<void> => {
    clearOutboundSession?.(sessionId)
    const persistent = durableSessions.get(sessionId)
    if (persistent) {
      await durableSessions.finishRun(persistent, runId, status)
      return
    }
    const clientRuns = memoryClientRuns.get(sessionId)
    if (!clientRuns) return
    for (const [clientRunKey, run] of clientRuns) {
      if (run.runId === runId && run.status === 'running') {
        clientRuns.set(clientRunKey, { runId, status })
      }
    }
  }

  const markRunCancelled = (runId: string): void => {
    cancelledRuns.delete(runId)
    cancelledRuns.add(runId)
    while (cancelledRuns.size > MAX_TRACKED_CANCELLED_RUNS) {
      const oldest = cancelledRuns.values().next().value
      if (oldest === undefined) break
      cancelledRuns.delete(oldest)
    }
  }

  const convergeAbortedRun = async (
    sessionId: string,
    activeRunId: string | undefined,
    activeCompletion: Promise<unknown> | undefined
  ): Promise<void> => {
    if (!activeRunId) return
    let settled = false
    if (activeCompletion) {
      const watched = activeCompletion.then(
        () => {
          settled = true
        },
        () => {
          settled = true
        }
      )
      await raceAbortGrace(watched, abortConvergenceTimeoutMs)
    }
    if (settled) {
      // Allow KernelProtocolCore's completion handler microtask to emit run.completed and clear activeRuns.
      await Promise.resolve()
      return
    }
    if (!activeCompletion) cancelledRuns.delete(activeRunId)
    if (activeRunCompletions.get(activeRunId) === activeCompletion) {
      activeRunCompletions.delete(activeRunId)
    }
    await finishActiveRun(sessionId, activeRunId, 'cancelled')
    if (activeRuns.get(sessionId) === activeRunId) activeRuns.delete(sessionId)
    boundCore?.forceCompleteRun(sessionId, activeRunId, 'cancelled')
  }

  const diagnoseDroppedEvent = (name: string, reason: string): void => {
    if (diagnosedEvents.has(name)) return
    diagnosedEvents.add(name)
    diagnostic(`Dropped legacy worker event ${name}: ${reason}`)
  }

  const modelAccessHandlers = createModelAccessWorkerHandlers({
    agentDir: options.agentDir,
    modelAccess: options.modelAccess,
    callWorker,
    requireLoadedSession,
    async updateSelection(sessionId, patch) {
      updateKernelSessionSelection(sessionCreateInputs, sessionId, patch)
      if (patch.autoCompaction !== undefined) {
        const input = sessionCreateInputs.get(sessionId)
        if (input) {
          if (patch.autoCompaction && Object.keys(patch.autoCompaction).length > 0) {
            input.autoCompaction = { ...patch.autoCompaction }
          } else {
            delete input.autoCompaction
          }
        }
      }
      await updatePersistentSessionSelection(durableSessions.get(sessionId), patch)
    },
    snapshot: async (sessionId) =>
      projectSessionState(
        sessionId,
        await readSessionState(sessionId),
        activeRuns.get(sessionId),
        durableSessions.get(sessionId)?.manifest.lastRun
      )
  })

  const handlers: KernelMethodHandlers = {
    ...modelAccessHandlers,
    ...historyHandlers,
    ...resourceHandlers,
    ...sessionForkHandlers,
    ...promptHandlers,
    ...createPlanAgentHandlers({ callWorker, plans, agentRuns, requireLoadedSession }),
    ...desktopMemoryHandlers,
    'session.create'(params, callContext) {
      return withAdmission(async () => {
        const create = params as SessionCreateParams
        if (!callContext.trusted && hasTrustedSessionResources(create)) {
          throw makeProtocolError(
            'CAPABILITY_UNAVAILABLE',
            'Session resources require a trusted host connection.',
            { reason: 'trusted_host_required' }
          )
        }
        await assertExistingAbsoluteDirectory(create.cwd)
        await requireAvailableModel(options.modelAccess, create.model)
        const sessionId = randomUUID()
        const desktopHostCapabilities = [...(callContext.hostCapabilities ?? [])]
        if (create.sessionManager.kind === 'memory') {
          await agentRuns.openSession(sessionId)
          try {
            await callWorker('session.create', {
              ...create,
              desktopServices: true,
              desktopHostCapabilities,
              sessionId,
              agentDir: options.agentDir,
              sessionManager: { kind: 'memory', cwd: create.cwd }
            })
            sessionKinds.set(sessionId, 'memory')
            sessionCreateInputs.set(sessionId, {
              ...(create as unknown as Record<string, unknown>),
              desktopServices: true,
              desktopHostCapabilities
            })
            memoryClientRuns.set(sessionId, new Map())
            await plans.openSession(sessionId)
            return { sessionId } as JsonValue
          } catch (error) {
            const wasLoaded = sessionKinds.delete(sessionId)
            sessionCreateInputs.delete(sessionId)
            memoryClientRuns.delete(sessionId)
            if (wasLoaded) {
              await callWorker('session.dispose', { sessionId }).catch(() => undefined)
            }
            plans.closeSession(sessionId)
            await agentRuns.closeSession(sessionId).catch(() => undefined)
            throw error
          }
        }

        const persistent = await durableSessions.create(sessionId, create)
        try {
          await agentRuns.openSession(sessionId, persistent.directory)
          await callWorker('session.create', {
            ...create,
            desktopServices: true,
            desktopHostCapabilities,
            sessionId,
            agentDir: options.agentDir,
            sessionManager: {
              kind: 'persistent',
              path: persistent.journalPath,
              cwd: create.cwd
            }
          })
          sessionKinds.set(sessionId, 'persistent')
          sessionCreateInputs.set(sessionId, {
            ...(create as unknown as Record<string, unknown>),
            desktopServices: true,
            desktopHostCapabilities
          })
          await plans.openSession(sessionId)
          return { sessionId, sessionFile: persistent.journalPath } as JsonValue
        } catch (error) {
          const wasLoaded = sessionKinds.delete(sessionId)
          sessionCreateInputs.delete(sessionId)
          memoryClientRuns.delete(sessionId)
          if (wasLoaded) {
            await callWorker('session.dispose', { sessionId }).catch(() => undefined)
          }
          plans.closeSession(sessionId)
          await agentRuns.closeSession(sessionId).catch(() => undefined)
          await durableSessions.abandonNew(sessionId)
          throw error
        }
      })
    },
    'session.open'(params, callContext) {
      return withAdmission(async () => {
        const { sessionId, resources, policySnapshot } = params as SessionOpenParams
        if ((resources || policySnapshot) && !callContext.trusted) {
          throw makeProtocolError(
            'CAPABILITY_UNAVAILABLE',
            'Session resources require a trusted host connection.',
            { reason: 'trusted_host_required' }
          )
        }
        try {
          const wasLoaded = sessionKinds.get(sessionId) === 'persistent'
          await openPersistentSession(
            sessionId,
            resources,
            callContext.hostCapabilities,
            policySnapshot
          )
          // A warm rebind may have lost an earlier event before desktop binding.
          // The desktop's durable receipt index suppresses already delivered plans.
          if (wasLoaded) await plans.replayRecoverableEvents(sessionId)
          // Cold-attach / reopen must also receive any still-pending approvals for this session
          // directly on the opening connection without polluting the global replay buffer.
          boundCore?.replayPendingApprovalsForSession(sessionId, callContext.connectionId)
          return { sessionId }
        } catch (error) {
          if (error instanceof SessionWriterBusyError) {
            throw writerBusyProtocolError(error)
          }
          if (
            error &&
            typeof error === 'object' &&
            'code' in error &&
            (error as { code?: unknown }).code === 'ENOENT'
          ) {
            throw makeProtocolError('SESSION_NOT_FOUND', 'The persistent session does not exist.')
          }
          throw error
        }
      })
    },
    'session.takeoverOlderBuild'(params, callContext) {
      return withAdmission(async () => {
        if (!callContext.trusted) {
          throw makeProtocolError(
            'CAPABILITY_UNAVAILABLE',
            'Taking over an older kernel requires a trusted host connection.',
            { reason: 'trusted_host_required' }
          )
        }
        const { sessionId, expectedPid, expectedStartedAt, force } =
          params as SessionTakeoverOlderBuildParams
        const lockPath = kernelSessionPaths(options.agentDir, sessionId).lock
        const outcome = await takeoverFromOlderBuild(lockPath, {
          pid: expectedPid,
          startedAt: expectedStartedAt,
          force
        })
        return {
          outcome,
          ...(outcome === 'terminated' ? { terminatedPid: expectedPid } : {})
        } as JsonValue
      })
    },
    'session.probeOlderBuildLock'(params, callContext) {
      return withAdmission(async () => {
        if (!callContext.trusted) {
          throw makeProtocolError(
            'CAPABILITY_UNAVAILABLE',
            'Probing an older kernel lock requires a trusted host connection.',
            { reason: 'trusted_host_required' }
          )
        }
        const { sessionId, expectedPid, expectedStartedAt } =
          params as SessionProbeOlderBuildLockParams
        const lockPath = kernelSessionPaths(options.agentDir, sessionId).lock
        const probeStatus = await probeOlderBuildLock(lockPath, {
          pid: expectedPid,
          startedAt: expectedStartedAt
        })
        if (probeStatus === 'busy') {
          const otherLockedSessions = await countSiblingLocksForHolder(lockPath, {
            pid: expectedPid,
            startedAt: expectedStartedAt,
            hostname: hostname()
          })
          return { status: 'still_busy', otherLockedSessions } as JsonValue
        }
        return { status: probeStatus } as JsonValue
      })
    },
    'sessions.list'() {
      return durableSessions.list()
    },
    async 'session.abort'(_params, callContext, request) {
      const sessionId = requiredSessionId(request.sessionId)
      requireLoadedSession(sessionId)
      if (admittingRuns.has(sessionId)) {
        throw makeProtocolError('SESSION_BUSY', 'The session is admitting a run.')
      }
      const activeRunId =
        callContext.connectionId === 'kernel-lifecycle' && request.runId
          ? request.runId
          : activeRuns.get(sessionId)
      const activeCompletion = activeRunId ? activeRunCompletions.get(activeRunId) : undefined
      if (activeRunId) markRunCancelled(activeRunId)
      // Pause the Plan before requesting cancellation. Keep child ownership
      // until its terminal receipt so an unconfirmed stop cannot free the session.
      // Start the main abort concurrently and bound child cancellation waits so a
      // stuck child process cannot stall Stop for 30+ seconds.
      const stopChildren = plans
        .interruptRunningSteps(sessionId, { actor: 'session_abort' })
        .catch(() => undefined)
        .then(() => agentRuns.stopAll(sessionId, { actor: 'session_abort' }))
      const [childAbort, mainAbort] = await Promise.allSettled([
        raceAbortGrace(stopChildren, abortChildrenTimeoutMs),
        callWorker('session.abort', { sessionId })
      ])
      if (childAbort.status === 'rejected') {
        diagnostic(
          `Child abort during session.abort failed for ${sessionId}: ${String(childAbort.reason)}`
        )
      }
      if (mainAbort.status === 'rejected') {
        if (activeRunId) cancelledRuns.delete(activeRunId)
        if (activeRunId && callContext.connectionId === 'kernel-lifecycle') {
          await finishActiveRun(sessionId, activeRunId, 'unknown')
        }
        throw mainAbort.reason
      }
      await convergeAbortedRun(sessionId, activeRunId, activeCompletion)
      clearOutboundSession?.(sessionId)
      if (!activeRunId && childAbort.status === 'rejected') {
        throw childAbort.reason
      }
      return { cancelled: true }
    },
    async 'session.snapshot'(_params, _context, request) {
      const sessionId = requiredSessionId(request.sessionId)
      requireLoadedSession(sessionId)
      if (admittingRuns.has(sessionId)) {
        throw makeProtocolError('SESSION_BUSY', 'The session is admitting a run.')
      }
      return projectSessionState(
        sessionId,
        await readSessionState(sessionId),
        activeRuns.get(sessionId),
        durableSessions.get(sessionId)?.manifest.lastRun
      )
    },
    'session.close'(_params, _context, request) {
      return withAdmission(async () => {
        const sessionId = requiredSessionId(request.sessionId)
        requireLoadedSession(sessionId)
        if (
          activeRuns.has(sessionId) ||
          admittingRuns.has(sessionId) ||
          forkingSessions.has(sessionId) ||
          plans.hasActiveWork(sessionId) ||
          (await agentRuns.hasActive(sessionId))
        ) {
          throw makeProtocolError('SESSION_BUSY', 'The session has an active operation.')
        }
        return serializeSessionApprovalOp(sessionId, async () => {
          requireLoadedSession(sessionId)
          if (
            activeRuns.has(sessionId) ||
            admittingRuns.has(sessionId) ||
            forkingSessions.has(sessionId) ||
            plans.hasActiveWork(sessionId) ||
            (await agentRuns.hasActive(sessionId))
          ) {
            throw makeProtocolError('SESSION_BUSY', 'The session has an active operation.')
          }
          await callWorker('session.dispose', { sessionId })
          plans.closeSession(sessionId)
          await agentRuns.closeSession(sessionId)
          await durableSessions.close(sessionId)
          activeRuns.delete(sessionId)
          sessionKinds.delete(sessionId)
          sessionCreateInputs.delete(sessionId)
          memoryClientRuns.delete(sessionId)
          clearOutboundSession?.(sessionId)
          return { closed: true }
        })
      })
    },
    'events.subscribe': () => ({ subscribed: true, lastSeq: 0 }),
    async 'session.policy.set'(params, _callContext, request) {
      const sessionId = requiredSessionId(request.sessionId)
      requireLoadedSession(sessionId)
      const { snapshot } = params as SessionPolicySetParams
      return (await applySessionPolicySnapshot(sessionId, snapshot)) as JsonValue
    },
    async 'approval.respond'(params, callContext, request) {
      const response = params as ApprovalRespondParams & { reason?: unknown }
      if (callContext.connectionId === 'kernel-lifecycle' && request.runId) {
        cancelledRuns.add(request.runId)
      }
      const deliver = async (): Promise<{ accepted: true }> => {
        const result =
          response.decision === 'approved'
            ? null
            : {
                block: true,
                reason:
                  typeof response.reason === 'string' && response.reason
                    ? response.reason
                    : 'User denied tool execution'
              }
        const accepted = await callWorker('toolApproval.result', {
          requestId: response.approvalId,
          result
        })
        if (accepted !== true) {
          throw makeProtocolError('INVALID_PARAMS', 'The approval is unknown or already answered.')
        }
        return { accepted: true }
      }
      const sessionId = request.sessionId ?? boundCore?.sessionIdForApproval(response.approvalId)
      return sessionId ? serializeSessionApprovalOp(sessionId, deliver) : deliver()
    },
    runCompletionMetadata: (sessionId) =>
      kernelRunCompletionMetadata(sessionCreateInputs, sessionId),
    async onRunCompleted(sessionId, runId, status) {
      clearOutboundSession?.(sessionId)
      await desktopMemoryHandlers.onRunCompleted?.(sessionId, runId, status)
    },
    onControllerDetached() {
      // A controller detaching is not an approval decision or a cancellation request.
      options.modelAccess?.controllerDetached?.()
    }
  }

  return {
    handlers,
    closeAll() {
      closeAllPromise ??= (async () => {
        closing = true
        await Promise.allSettled([...admissions, ...openingSessions.values()])
        const failures: unknown[] = []
        await Promise.all(
          [...sessionKinds].map(async ([sessionId, kind]) => {
            await plans
              .interruptRunningSteps(sessionId, { actor: 'session_dispose' })
              .catch((error: unknown) => {
                failures.push(error)
              })
            await plans.suspendSession(sessionId).catch((error: unknown) => {
              failures.push(error)
            })
            const activeRunId = activeRuns.get(sessionId)
            if (activeRunId) {
              cancelledRuns.add(activeRunId)
              try {
                await callWorker('session.abort', { sessionId, cancelActor: 'session_dispose' })
                await finishActiveRun(sessionId, activeRunId, 'cancelled')
              } catch (error) {
                failures.push(error)
                await finishActiveRun(sessionId, activeRunId, 'unknown').catch((finishError) => {
                  failures.push(finishError)
                })
              }
            }
            try {
              await agentRuns.stopAll(sessionId, { actor: 'session_dispose' })
            } catch (error) {
              failures.push(error)
            }
            await serializeSessionApprovalOp(sessionId, async () => {
              try {
                await callWorker('session.dispose', { sessionId })
              } catch (error) {
                failures.push(error)
              } finally {
                plans.closeSession(sessionId)
                await agentRuns.closeSession(sessionId).catch((error: unknown) => {
                  failures.push(error)
                })
                if (kind === 'persistent') {
                  await durableSessions.close(sessionId).catch((error: unknown) => {
                    failures.push(error)
                  })
                }
                activeRuns.delete(sessionId)
                sessionKinds.delete(sessionId)
                sessionCreateInputs.delete(sessionId)
                memoryClientRuns.delete(sessionId)
                clearOutboundSession?.(sessionId)
              }
            })
          })
        )
        try {
          await agentRuns.flush().catch((error: unknown) => failures.push(error))
        } finally {
          await Promise.resolve()
            .then(() => options.modelAccess?.close?.())
            .catch((error: unknown) => failures.push(error))
        }
        if (failures.length > 0) throw failures[0]
      })()
      return closeAllPromise
    },
    bind(core) {
      agentRuns.bind(core)
      plans.bind(core)
      boundCore = core
      const unbindOutbound = bindWorkerOutbound({
        agentDir: options.agentDir,
        core,
        activeRunId: (sessionId) => activeRuns.get(sessionId),
        persistentSession: (sessionId) => durableSessions.get(sessionId),
        projectSessionState,
        diagnoseDroppedEvent,
        rejectAuthPrompt: (requestId) => rejectKernelAuthPrompt(requestId, diagnostic),
        registerSessionCleanup: (clearSession) => {
          clearOutboundSession = clearSession
        }
      })
      const unbindModelAccess = options.modelAccess?.onChange(() => {
        try {
          core.emitEvent(KERNEL_EVENT_MODELS_CHANGED, modelCatalog())
        } catch {
          // A transient broker read failure is already represented by provider status.
        }
      })
      return () => {
        if (boundCore === core) boundCore = undefined
        clearOutboundSession = undefined
        unbindModelAccess?.()
        unbindOutbound()
        durableSessions.releaseAllSync()
      }
    }
  }
}
