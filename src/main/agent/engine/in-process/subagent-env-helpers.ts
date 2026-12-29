import type { ExtensionFactory } from '@oh-my-pi/pi-coding-agent'

import type { PlanMethodIntent } from '../../../../shared/planRunTypes'
import type { ScriptToolDescriptor } from '../../content/skill-tool-types'
import {
  ManagedEnvShimController,
  classifyBindingEcosystem,
  deriveManagedEnvExtensionFromBinding,
  managedResolutionToEnvRef,
  mergeCrossEcosystemSshBinding,
  type ExecutionEvidenceRecord,
  type PhiExtensionEnvironmentBinding,
  type ToolExecutionReceipt
} from '../phi-extension'
import { createPlanStepReceiptExtension } from './plan-step-receipts'
import { requestHost } from './ipc'
import { terminateOwnedBackgroundProcesses } from './process-cleanup'
import { type PhiAgentDefinition } from '../../agents/definition'
import { agentRunDisplayName, type AgentRunSnapshot } from '../../agents/registry'
import { controlAgentRun } from '../../agents/run-control'
import { isRecord, stringValue } from './common'
import { runtimeThinkingLevel } from './runtime-context'
import { sessions, type RuntimeThinkingLevel } from './state'
import { cancelPendingToolApprovals } from './tool-support'

export interface SubagentDirectRunContext {
  readonly sessionRunId: string
  readonly intents: readonly PlanMethodIntent[]
  readonly onReceipt: (receipt: ToolExecutionReceipt) => void
  readonly findExecutionByWrapperRunId?: (
    wrapperRunId: string
  ) => ExecutionEvidenceRecord | undefined
}

export interface SubagentReceiptExtensionInput {
  planStep?: true
  planRunId?: string
  stepId?: string
  agentRunId?: string
  planForbiddenIntents?: readonly PlanMethodIntent[]
  onPlanStepToolReceipt?: (receipt: ToolExecutionReceipt) => void
  directRunContext?: () => SubagentDirectRunContext | undefined
  skillTools?: ScriptToolDescriptor[]
  getSkillTools?: () => ScriptToolDescriptor[] | undefined
  findExecutionByWrapperRunId?: (
    planRunId: string | undefined,
    wrapperRunId: string
  ) => ExecutionEvidenceRecord | undefined
}

export function buildSubagentPlanStepReceiptExtension(
  deps: SubagentReceiptExtensionInput
): ExtensionFactory | undefined {
  const resolveScriptToolSkill = (toolName: string): string | undefined =>
    (deps.getSkillTools?.() ?? deps.skillTools)?.find((tool) => tool.name === toolName)?.skill
  if (deps.planStep === true && deps.planRunId && deps.stepId && deps.onPlanStepToolReceipt) {
    return createPlanStepReceiptExtension({
      planRunId: deps.planRunId,
      stepId: deps.stepId,
      ...(deps.agentRunId ? { agentRunId: deps.agentRunId } : {}),
      ...(deps.planForbiddenIntents?.length ? { forbiddenIntents: deps.planForbiddenIntents } : {}),
      onReceipt: deps.onPlanStepToolReceipt,
      resolveScriptToolSkill,
      ...(deps.findExecutionByWrapperRunId
        ? { findExecutionByWrapperRunId: deps.findExecutionByWrapperRunId }
        : {})
    })
  }
  const activeDirectRun = deps.planStep !== true ? deps.directRunContext?.() : undefined
  if (!activeDirectRun) return undefined
  return createPlanStepReceiptExtension({
    sessionRunId: activeDirectRun.sessionRunId,
    ...(deps.agentRunId ? { agentRunId: deps.agentRunId } : {}),
    forbiddenIntents: activeDirectRun.intents.filter((i) => i.mode === 'forbidden'),
    onReceipt: activeDirectRun.onReceipt,
    resolveScriptToolSkill,
    ...(activeDirectRun.findExecutionByWrapperRunId
      ? {
          findExecutionByWrapperRunId: (_planRunId, wrapperRunId) =>
            activeDirectRun.findExecutionByWrapperRunId?.(wrapperRunId)
        }
      : {})
  })
}

export type SubagentEnvironmentBinding = PhiExtensionEnvironmentBinding

const inFlightRunCleanups = new Map<string, Promise<void>>()

export function cleanupSpecialistRunResources(sessionId: string, runId: string): Promise<void> {
  const key = `${sessionId}\0${runId}`
  const existing = inFlightRunCleanups.get(key)
  if (existing) return existing
  const cleanup = Promise.all([
    terminateOwnedBackgroundProcesses({ sessionId, agentRunId: runId }).catch(() => undefined),
    Promise.resolve()
      .then(() =>
        requestHost(
          'wrappers.cancelScope',
          { agentRunId: runId },
          { originSessionId: sessionId, agentRunId: runId }
        )
      )
      .catch(() => undefined)
  ])
    .then(() => undefined)
    .finally(() => {
      if (inFlightRunCleanups.get(key) === cleanup) inFlightRunCleanups.delete(key)
    })
  inFlightRunCleanups.set(key, cleanup)
  return cleanup
}

/** A delegation card steers or stops the agent run it shows (see agent/agents/run-control.ts). */
export async function controlSessionAgentRun(
  action: 'steer' | 'stop',
  params: unknown
): Promise<{ ok: true }> {
  const record = isRecord(params) ? params : {}
  const sessionId = stringValue(record.sessionId)
  const runId = stringValue(record.runId).trim()
  const result = await controlAgentRun(sessions.get(sessionId)?.agentRuns, action, record)
  if (action === 'stop' && sessionId && runId) {
    cancelPendingToolApprovals({ sessionId, agentRunId: runId, reason: 'Agent run stopped' })
    await cleanupSpecialistRunResources(sessionId, runId)
  }
  return result
}

export async function listSessionAgentRuns(params?: unknown): Promise<unknown[]> {
  const record = isRecord(params) ? params : {}
  const requestedSessionId = stringValue(record.sessionId)
  if (requestedSessionId) {
    return sessions.get(requestedSessionId)?.agentRuns?.list() ?? []
  }
  return [...sessions.entries()].flatMap(([agentSessionId, entry]) =>
    (entry.agentRuns?.list() ?? []).map((run) => ({
      agentSessionId,
      agentRunId: run.id,
      agentName: agentRunDisplayName(run),
      task: run.task,
      state: run.state,
      background: run.background,
      origin: run.origin ?? 'tool',
      startedAt: run.startedAt,
      ...(run.completedAt !== undefined ? { completedAt: run.completedAt } : {}),
      ...(run.lastStep ? { lastStep: run.lastStep } : {}),
      ...(run.recentSteps?.length ? { recentSteps: run.recentSteps } : {}),
      ...(run.toolCalls !== undefined ? { toolCalls: run.toolCalls } : {}),
      ...(run.toolCallId ? { toolCallId: run.toolCallId } : {})
    }))
  )
}

export async function waitSessionAgentRun(params: unknown): Promise<{
  run: AgentRunSnapshot
  timedOut: boolean
}> {
  const record = isRecord(params) ? params : {}
  const sessionId = stringValue(record.sessionId)
  const runId = stringValue(record.runId)
  const entry = sessions.get(sessionId)
  if (!entry?.agentRuns) throw new Error(`Unknown session: ${sessionId}`)
  const timeoutMs =
    typeof record.timeoutMs === 'number' && Number.isFinite(record.timeoutMs)
      ? Math.max(0, Math.min(record.timeoutMs, 10 * 60_000))
      : 120_000
  const result = await entry.agentRuns.wait([runId], { timeoutMs })
  const run = result.runs[0] ?? entry.agentRuns.get(runId)
  if (!run) throw new Error(`Unknown run: ${runId}`)
  return { run, timedOut: result.timedOut }
}

export function logAuditWorkspaceDrift(
  sessionCwd: string,
  drift: {
    drifted: boolean
    added: readonly string[]
    modified: readonly string[]
    removed: readonly string[]
    truncated?: boolean
  }
): void {
  const sample = [...drift.added, ...drift.modified, ...drift.removed].slice(0, 5)
  console.warn(
    `[ScientificAudit] Detected workspace drift in ${sessionCwd} ` +
      `(added=${drift.added.length}, modified=${drift.modified.length}, removed=${drift.removed.length}` +
      `${drift.truncated ? ', truncated=true' : ''}): ${sample.join(', ')}`
  )
}

export function attachSubagentAbortCleanup(
  adapted: { dispose: () => Promise<void> },
  sessionId: string,
  runId: string,
  signal: AbortSignal
): void {
  const onAbort = (): void => {
    cancelPendingToolApprovals({ sessionId, agentRunId: runId, reason: 'Agent run stopped' })
    const cleanup = cleanupSpecialistRunResources(sessionId, runId)
    sessions.get(sessionId)?.agentRuns?.trackCleanup(runId, cleanup)
  }
  if (signal.aborted) onAbort()
  else signal.addEventListener('abort', onAbort, { once: true })
  const originalDispose = adapted.dispose.bind(adapted)
  adapted.dispose = async (): Promise<void> => {
    signal.removeEventListener('abort', onAbort)
    await originalDispose()
  }
}

export function stringRecord(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined
  const record: Record<string, string> = {}
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== 'string') return undefined
    record[key] = item
  }
  return record
}

const ENVIRONMENT_BINDING_ERROR_PREFIX = 'Environment binding failed:'

function environmentBindingError(message: string): Error {
  const trimmed = message.trim()
  if (/^Environment binding failed:/i.test(trimmed)) return new Error(trimmed)
  return new Error(`${ENVIRONMENT_BINDING_ERROR_PREFIX} ${trimmed}`)
}

export async function bindSpecialistEnvironment(
  definition: PhiAgentDefinition,
  deps: {
    sessionId: string
    cwd: string
    agentRunId?: string
  }
): Promise<{ ref: string; variables: Record<string, string>; pluginId?: string } | undefined> {
  const ref = definition.environment
  if (!ref) return undefined
  let result: unknown
  try {
    result = await requestHost(
      'environments.bindSession',
      {
        runtimeSessionId: deps.sessionId,
        ref,
        agent: definition.name,
        cwd: deps.cwd,
        ...(definition.pluginId ? { pluginId: definition.pluginId } : {})
      },
      deps.agentRunId ? { agentRunId: deps.agentRunId } : undefined
    )
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw error
    throw environmentBindingError(error instanceof Error ? error.message : String(error))
  }
  if (!isRecord(result)) {
    throw environmentBindingError('environments.bindSession returned an unexpected result')
  }
  if (isRecord(result.notReady)) {
    const message = result.notReady.message
    if (typeof message !== 'string' || message.length === 0) {
      throw environmentBindingError('environments.bindSession returned an unexpected result')
    }
    throw environmentBindingError(message)
  }
  const boundRef = result.ref
  const variables = stringRecord(result.variables)
  if (typeof boundRef !== 'string' || boundRef.length === 0 || !variables) {
    throw environmentBindingError('environments.bindSession returned an unexpected result')
  }
  return {
    ref: boundRef,
    variables,
    ...(definition.pluginId ? { pluginId: definition.pluginId } : {})
  }
}

export async function resolveSpecialistEnvironmentBinding(
  definition: PhiAgentDefinition,
  deps: { sessionId: string; cwd: string; agentRunId?: string },
  parent?: PhiExtensionEnvironmentBinding
): Promise<PhiExtensionEnvironmentBinding | undefined> {
  return definition.environment ? bindSpecialistEnvironment(definition, deps) : parent
}

export function specialistThinkingLevel(
  definition: PhiAgentDefinition,
  parent?: RuntimeThinkingLevel
): RuntimeThinkingLevel | undefined {
  return definition.thinkingLevel ? runtimeThinkingLevel(definition.thinkingLevel) : parent
}

export function resolveSubagentEcosystemRef(
  controller: ManagedEnvShimController | undefined,
  ecosystem: 'python' | 'r',
  executionHost?: 'local' | 'ssh'
): string | undefined {
  if (executionHost === 'ssh') {
    const extRef = controller?.getLocalExtensions()[ecosystem]?.envName
    if (extRef && /^(?:phi:|project:|plugin:)/i.test(extRef)) return extRef
    return undefined
  }
  const localRef = managedResolutionToEnvRef(
    controller?.sync().resolutions.find((r) => r.ecosystem === ecosystem),
    ecosystem
  )
  if (localRef) return localRef
  return undefined
}

export function computeNextSubagentBinding(input: {
  next: PhiExtensionEnvironmentBinding
  current: PhiExtensionEnvironmentBinding | undefined
  initiallyBound: boolean
  owningPluginId: string | undefined
  executionHost?: 'local' | 'ssh'
  sshBindings: Partial<Record<'python' | 'r', PhiExtensionEnvironmentBinding>>
}): {
  binding: PhiExtensionEnvironmentBinding | undefined
  adoptedPrimary: boolean
  updatedSsh: boolean
} {
  const { next, current, initiallyBound, owningPluginId, executionHost, sshBindings } = input
  const nextEco = classifyBindingEcosystem(next.ref, next.variables)
  const sameAsCurrent =
    !current || classifyBindingEcosystem(current.ref, current.variables) === nextEco
  const canAdopt = (initiallyBound || !owningPluginId) && sameAsCurrent
  if (executionHost === 'ssh' && !owningPluginId) {
    sshBindings[nextEco] = next
    const other = sshBindings[nextEco === 'python' ? 'r' : 'python']
    const primary = other ?? current
    const binding = canAdopt
      ? other
        ? mergeCrossEcosystemSshBinding(next, other)
        : next
      : primary
        ? mergeCrossEcosystemSshBinding(primary, next)
        : next
    return { binding, adoptedPrimary: canAdopt, updatedSsh: true }
  }
  return { binding: canAdopt ? next : current, adoptedPrimary: canAdopt, updatedSsh: false }
}

export function registerBindingOnShimController(
  controller: ManagedEnvShimController | undefined,
  binding: PhiExtensionEnvironmentBinding | undefined,
  skipIfPresentIn?: Partial<Record<'python' | 'r', unknown>>
): boolean {
  if (!controller || !binding) return false
  const ext = deriveManagedEnvExtensionFromBinding(binding)
  if (!ext || skipIfPresentIn?.[ext.ecosystem]) return false
  controller.setLocalExtension(ext.ecosystem, {
    envName: ext.envName,
    prefix: ext.prefix,
    source: ext.source,
    ...(ext.rLibs ? { rLibs: ext.rLibs } : {})
  })
  return true
}
