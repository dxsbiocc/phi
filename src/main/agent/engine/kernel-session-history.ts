import { join } from 'node:path'

import type { JsonValue } from '../../../shared/kernel-protocol'
import type { ToolPolicySnapshot } from '../../../shared/tool-policy'
import { getSessionDir, type PhiSessionManifest } from '../session/session-store'
import type { KernelRequestOptions } from './kernel-client'
import type { KernelExecutionHost } from './kernel-execution-host'
import {
  readAndPlanKernelHistory,
  recordKernelHistoryAdoption,
  type KernelHistoryPlan
} from './kernel-history'
import { KernelEngineError, type KernelSessionClient } from './kernel-session-support'
import type { PhiSessionCreateParams } from './types'

export function kernelHistoryAdoptionRequest(
  params: PhiSessionCreateParams,
  manifest: PhiSessionManifest,
  plan: Extract<KernelHistoryPlan, { action: 'adopt-local' | 'adopt-remote' }>
): JsonValue {
  return {
    source: plan.source,
    ...(manifest.title ? { title: manifest.title } : {}),
    ...(params.model ? { model: { provider: params.model.provider, id: params.model.id } } : {}),
    ...(manifest.thinkingLevel ? { thinkingLevel: manifest.thinkingLevel } : {})
  }
}

export function verifiedKernelAdoption(value: JsonValue): {
  adoptedId: string
  sourceSha256: string
} {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Kernel adoption returned a non-object result.')
  }
  const adoptedId = typeof value.sessionId === 'string' ? value.sessionId : undefined
  if (!adoptedId) throw new TypeError('Kernel adoption omitted sessionId.')
  const migration = value.migration
  const sourceSha256 =
    migration && typeof migration === 'object' && !Array.isArray(migration)
      ? migration.sourceSha256
      : undefined
  if (typeof sourceSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(sourceSha256)) {
    throw new TypeError('Kernel adoption omitted the verified source SHA256.')
  }
  return { adoptedId, sourceSha256 }
}

/** Publishes rollback ownership only after the kernel has verified and opened its adopted copy. */
export async function publishKernelHistoryAdoption(input: {
  readonly params: PhiSessionCreateParams & { phiSessionId: string }
  readonly plan: Extract<KernelHistoryPlan, { action: 'adopt-local' | 'adopt-remote' }>
  readonly adoptedId: string
  readonly runtimeAgentDir: string
  readonly sourceSha256: string
}): Promise<void> {
  const { params, plan, adoptedId, runtimeAgentDir, sourceSha256 } = input
  const phiSessionDirectory = getSessionDir(params.phiSessionId)
  await recordKernelHistoryAdoption({
    plan,
    phiSessionDirectory,
    // RPC diagnostics are desktop evidence, so remote adoption stores them beside the Phi record.
    adoptedSessionDirectory: params.remoteProject
      ? phiSessionDirectory
      : join(runtimeAgentDir, 'phi-kernel', 'sessions', adoptedId),
    kernelSessionId: adoptedId,
    host: params.remoteProject ? params.remoteProject.location.hostProfileId : 'local',
    // Rollback resolves the kernel journal below the trusted kernel agent directory.
    runtimeRoot: runtimeAgentDir,
    sourceSha256
  })
}

export async function adoptKernelSessionHistory(input: {
  readonly params: PhiSessionCreateParams & { phiSessionId: string }
  readonly host: KernelExecutionHost
  readonly client: KernelSessionClient
  readonly resources: JsonValue
  readonly manifest: PhiSessionManifest
  readonly policySnapshot?: ToolPolicySnapshot
  readonly signal?: AbortSignal
  readonly requestOptions: (
    method: string,
    signal?: AbortSignal
  ) => KernelRequestOptions | undefined
  readonly openKernelSession: (
    host: KernelExecutionHost,
    client: KernelSessionClient,
    sessionId: string,
    resources: JsonValue,
    signal?: AbortSignal,
    policySnapshot?: ToolPolicySnapshot
  ) => Promise<void>
}): Promise<string> {
  const { params, host, client, resources, manifest, policySnapshot, signal } = input
  const plan = params.remoteProject
    ? await host.currentConnection()?.planHistory?.(params)
    : await readAndPlanKernelHistory({
        phiSessionDirectory: getSessionDir(params.phiSessionId),
        phiSessionId: params.phiSessionId
      })
  if (!plan) {
    throw new KernelEngineError(
      'CAPABILITY_UNAVAILABLE',
      'Remote RPC-era history needs ownership verification before kernel adoption.',
      { reason: 'remote_history_probe_required', action: 'reopen' }
    )
  }
  if (plan.action === 'read-only') {
    throw new KernelEngineError('CAPABILITY_UNAVAILABLE', plan.reason, {
      reason: 'history_read_only',
      action: 'reopen'
    })
  }
  const { adoptedId, sourceSha256 } = verifiedKernelAdoption(
    await client.request(
      'session.adopt',
      kernelHistoryAdoptionRequest(params, manifest, plan),
      {},
      input.requestOptions('session.adopt', signal)
    )
  )
  await input.openKernelSession(host, client, adoptedId, resources, signal, policySnapshot)
  const connection = host.currentConnection()
  const runtimeAgentDir = connection?.greeting.runtime.agentDir
  if (!runtimeAgentDir) throw new Error('Kernel adoption runtime identity is incomplete.')
  await publishKernelHistoryAdoption({ params, plan, adoptedId, runtimeAgentDir, sourceSha256 })
  return adoptedId
}
