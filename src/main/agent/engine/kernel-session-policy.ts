import {
  TOOL_POLICY_SNAPSHOT_PROTOCOL_MINOR,
  type JsonValue
} from '../../../shared/kernel-protocol'
import type { ToolPolicySnapshot } from '../../../shared/tool-policy'
import { sharedDesktopMcpApprovalGate } from './kernel-host/desktop-mcp-approval-gate'
import type { PhiSessionCreateParams } from './types'
import {
  jsonSafeResourceSnapshot,
  kernelRequestOptions,
  record,
  type KernelSessionClient,
  type KernelSessionFactoryOptions
} from './kernel-session-support'

export function resolvePolicySnapshotForKernel(
  protocolMinor: number,
  factoryOptions: Pick<KernelSessionFactoryOptions, 'buildPolicySnapshot'>,
  input: {
    readonly logicalSessionId: string
    readonly kernelSessionId?: string
    readonly params: PhiSessionCreateParams
    readonly peekVersion?: boolean
  }
): ToolPolicySnapshot | undefined {
  if (protocolMinor < TOOL_POLICY_SNAPSHOT_PROTOCOL_MINOR) return undefined
  return factoryOptions.buildPolicySnapshot?.(input) ?? input.params.policySnapshot
}

export function serializePolicySnapshot(snapshot: ToolPolicySnapshot): JsonValue {
  return jsonSafeResourceSnapshot(snapshot) as unknown as JsonValue
}

export function policyVersionKey(
  logicalSessionId: string,
  params: Pick<PhiSessionCreateParams, 'phiSessionId' | 'remoteProject'>
): string {
  return params.remoteProject?.phiSessionId ?? params.phiSessionId ?? logicalSessionId
}

export function parseToolPolicySetOutcome(raw: JsonValue): {
  accepted: boolean
  version: number
  resolvedApprovalIds?: string[]
} {
  const result = record(raw)
  const resolvedApprovalIds = Array.isArray(result?.resolvedApprovalIds)
    ? result.resolvedApprovalIds.filter(
        (id): id is string => typeof id === 'string' && id.length > 0
      )
    : undefined
  return {
    accepted: result?.accepted === true,
    version:
      typeof result?.version === 'number' && Number.isInteger(result.version) ? result.version : 0,
    ...(resolvedApprovalIds && resolvedApprovalIds.length > 0 ? { resolvedApprovalIds } : {})
  }
}

export function shouldRetryRejectedPolicySnapshot(input: {
  readonly snapshotVersion: number
  readonly kernelVersion: number
  readonly previousFloor: number | undefined
  readonly floorAdvanced: boolean
}): boolean {
  if (input.floorAdvanced) return true
  return (
    input.kernelVersion === input.snapshotVersion &&
    (input.previousFloor === undefined ||
      input.previousFloor === 0 ||
      input.snapshotVersion === input.previousFloor)
  )
}

export async function pushPolicySnapshotWithRetry(input: {
  readonly client: KernelSessionClient
  readonly kernelSessionId: string
  readonly logicalSessionId: string
  readonly params: PhiSessionCreateParams
  readonly protocolMinor: number
  readonly factoryOptions: Pick<
    KernelSessionFactoryOptions,
    'buildPolicySnapshot' | 'currentPolicyVersion' | 'advancePolicyVersionFloor' | 'rpcTimeouts'
  >
  readonly initialSnapshot?: ToolPolicySnapshot
  readonly rebuildSnapshot?: () => ToolPolicySnapshot | undefined
  readonly signal?: AbortSignal
}): Promise<{ accepted: boolean; version: number; resolvedApprovalIds?: string[] }> {
  const {
    client,
    kernelSessionId,
    logicalSessionId,
    params,
    protocolMinor,
    factoryOptions,
    signal
  } = input
  if (protocolMinor < TOOL_POLICY_SNAPSHOT_PROTOCOL_MINOR) {
    return { accepted: false, version: 0 }
  }
  const buildNext = (): ToolPolicySnapshot | undefined =>
    input.rebuildSnapshot?.() ??
    resolvePolicySnapshotForKernel(protocolMinor, factoryOptions, {
      logicalSessionId,
      kernelSessionId,
      params
    })
  const firstSnapshot = input.initialSnapshot ?? buildNext()
  if (!firstSnapshot) return { accepted: false, version: 0 }
  const send = async (
    snapshot: ToolPolicySnapshot
  ): Promise<{ accepted: boolean; version: number; resolvedApprovalIds?: string[] }> =>
    parseToolPolicySetOutcome(
      await client.request(
        'session.policy.set',
        { snapshot: serializePolicySnapshot(snapshot) },
        { sessionId: kernelSessionId },
        kernelRequestOptions('session.policy.set', factoryOptions.rpcTimeouts, signal)
      )
    )
  const firstOutcome = await send(firstSnapshot)
  if (firstOutcome.accepted || firstOutcome.version < firstSnapshot.version) {
    return firstOutcome
  }
  // Retry when the kernel is ahead of our floor (e.g. Desktop restart or controller takeover)
  // OR on an exact version collision with our latest issued snapshot. An out-of-order stale push
  // (firstSnapshot.version < previousFloor) MUST NOT retry and overwrite a newer policy!
  const versionKey = policyVersionKey(logicalSessionId, params)
  const previousFloor = factoryOptions.currentPolicyVersion?.(versionKey)
  const floorAdvanced =
    factoryOptions.advancePolicyVersionFloor?.(versionKey, firstOutcome.version) === true
  if (
    !shouldRetryRejectedPolicySnapshot({
      snapshotVersion: firstSnapshot.version,
      kernelVersion: firstOutcome.version,
      previousFloor,
      floorAdvanced
    })
  ) {
    return firstOutcome
  }
  const rebuilt = buildNext()
  if (!rebuilt) return firstOutcome
  const retrySnapshot: ToolPolicySnapshot =
    rebuilt.version > firstOutcome.version
      ? rebuilt
      : { ...rebuilt, version: firstOutcome.version + 1 }
  factoryOptions.advancePolicyVersionFloor?.(versionKey, retrySnapshot.version)
  return send(retrySnapshot)
}

export function policySnapshotsEqualIgnoringVersion(
  left: ToolPolicySnapshot | undefined,
  right: ToolPolicySnapshot
): boolean {
  if (!left) return false
  return JSON.stringify({ ...left, version: 0 }) === JSON.stringify({ ...right, version: 0 })
}

export async function reconcileInitialPolicySnapshot(input: {
  readonly client: KernelSessionClient
  readonly kernelSessionId: string
  readonly logicalSessionId: string
  readonly params: PhiSessionCreateParams
  readonly protocolMinor: number
  readonly factoryOptions: Pick<
    KernelSessionFactoryOptions,
    'buildPolicySnapshot' | 'currentPolicyVersion' | 'advancePolicyVersionFloor' | 'rpcTimeouts'
  >
  readonly initialSnapshot?: ToolPolicySnapshot
  readonly wasOpened: boolean
  readonly signal?: AbortSignal
}): Promise<void> {
  const {
    client,
    kernelSessionId,
    logicalSessionId,
    params,
    protocolMinor,
    factoryOptions,
    initialSnapshot,
    wasOpened,
    signal
  } = input
  if (protocolMinor < TOOL_POLICY_SNAPSHOT_PROTOCOL_MINOR) return
  const phiSessionId = params.remoteProject?.phiSessionId ?? params.phiSessionId
  const hasDesktopMcpClassifications =
    Object.keys(
      sharedDesktopMcpApprovalGate.listSessionToolClassifications({
        kernelSessionId,
        ...(phiSessionId ? { phiSessionId } : {}),
        logicalSessionId
      })
    ).length > 0
  if (!wasOpened && !hasDesktopMcpClassifications) {
    const preview = resolvePolicySnapshotForKernel(protocolMinor, factoryOptions, {
      logicalSessionId,
      kernelSessionId,
      params,
      peekVersion: true
    })
    if (!preview || policySnapshotsEqualIgnoringVersion(initialSnapshot, preview)) {
      return
    }
  }
  const candidate = resolvePolicySnapshotForKernel(protocolMinor, factoryOptions, {
    logicalSessionId,
    kernelSessionId,
    params
  })
  if (!candidate) return
  await pushPolicySnapshotWithRetry({
    client,
    kernelSessionId,
    logicalSessionId,
    params,
    protocolMinor,
    factoryOptions,
    initialSnapshot: candidate,
    signal
  })
}
