import type {
  OlderKernelProbeRequest,
  OlderKernelProbeResult,
  OlderKernelTakeoverRequest,
  OlderKernelTakeoverResult
} from '../../../shared/olderKernelWaitJobTypes'
import type { PhiSessionCreateParams } from './types'
import type { KernelRequestOptions } from './kernel-client'
import { findPhiSessionById } from '../session/session-store'
import type { KernelExecutionHost } from './kernel-execution-host'
import {
  KernelEngineError,
  engineError,
  kernelForkSourceParams,
  record,
  type KernelSessionConnection,
  type LocalKernelRuntimeRef
} from './kernel-session-support'

export interface OlderBuildControlHostDeps {
  readonly hosts: ReadonlyMap<string, KernelExecutionHost>
  readonly localAgentDir?: () => string | undefined
  readonly currentLocalReference: (
    phiSessionId: string,
    reference: LocalKernelRuntimeRef
  ) => LocalKernelRuntimeRef
  readonly hostFor: (params: PhiSessionCreateParams) => KernelExecutionHost
  readonly cancelIdleClose: (hostKey: string) => void
  readonly scheduleIdleClose: (hostKey: string) => void
  readonly requestOptions: (method: string) => KernelRequestOptions | undefined
}

export function rethrowOlderKernelBusyError(
  host: KernelExecutionHost,
  sessionId: string,
  error: unknown
): never {
  const wrapped = engineError(error)
  if (wrapped instanceof KernelEngineError && wrapped.code === 'SESSION_BUSY') {
    const detail = record(wrapped.detail)
    if (detail?.reason === 'older_kernel_busy') {
      const capabilities = host.currentConnection()?.greeting.capabilities ?? []
      const canTakeover = capabilities.includes('session.takeoverOlderBuild')
      throw new KernelEngineError(
        'SESSION_BUSY',
        wrapped.message.replace(/^\[PHI_KERNEL:SESSION_BUSY\]\s*/, ''),
        {
          ...detail,
          canTakeover,
          kernelSessionId: sessionId
        }
      )
    }
  }
  throw error
}

function resolveHostKey(
  manifest: ReturnType<typeof findPhiSessionById>,
  reference: NonNullable<ReturnType<typeof findPhiSessionById>>['kernelRuntimeRef'],
  deps: OlderBuildControlHostDeps
): string | undefined {
  if (reference?.host.kind === 'ssh') return `ssh:${reference.host.hostProfileId}`
  if (manifest?.projectLocation?.kind === 'ssh')
    return `ssh:${manifest.projectLocation.hostProfileId}`
  const agentDir =
    deps.localAgentDir?.() ??
    (reference?.host.kind === 'local' ? reference.host.agentDir : undefined)
  return agentDir ? `local:${agentDir}` : undefined
}

async function resolveOlderBuildControlClient(
  deps: OlderBuildControlHostDeps,
  request: {
    phiSessionId: string
    kernelSessionId?: string
  }
): Promise<{
  host: KernelExecutionHost
  connection: KernelSessionConnection
  kernelSessionId: string
}> {
  const manifest = findPhiSessionById(request.phiSessionId)
  const reference = manifest?.kernelRuntimeRef
  const kernelSessionId = reference?.kernelSessionId ?? request.kernelSessionId
  if (!kernelSessionId) {
    throw new KernelEngineError('SESSION_NOT_FOUND', '无法定位该会话的内核标识。')
  }
  const hostKey = resolveHostKey(manifest, reference, deps)
  if (!hostKey) {
    throw new KernelEngineError('CAPABILITY_UNAVAILABLE', '无法定位该会话对应的内核主机。')
  }
  let host = deps.hosts.get(hostKey)
  if ((!host || !host.currentConnection()) && manifest && reference?.host.kind === 'local') {
    const localRef = deps.currentLocalReference(
      request.phiSessionId,
      reference as LocalKernelRuntimeRef
    )
    const sourceParams = kernelForkSourceParams(
      request.phiSessionId,
      `phi-session:${request.phiSessionId}`,
      manifest,
      localRef
    )
    host = deps.hostFor(sourceParams)
    await host.client(sourceParams, new AbortController().signal)
  }
  if (!host) {
    throw new KernelEngineError(
      'CAPABILITY_UNAVAILABLE',
      '远程会话尚未连接，请直接重试发送以重新连接。'
    )
  }
  deps.cancelIdleClose(host.key)
  const connection = host.currentConnection()
  if (!connection) {
    deps.scheduleIdleClose(host.key)
    throw new KernelEngineError(
      'CAPABILITY_UNAVAILABLE',
      '内核连接尚未就绪，请直接重试发送以重新连接。'
    )
  }
  return { host, connection, kernelSessionId }
}

export function createOlderBuildController(deps: OlderBuildControlHostDeps): {
  takeover: (request: OlderKernelTakeoverRequest) => Promise<OlderKernelTakeoverResult>
  probe: (request: OlderKernelProbeRequest) => Promise<OlderKernelProbeResult>
} {
  return {
    takeover: (request) => takeoverOlderBuildForFactory(deps, request),
    probe: (request) => probeOlderBuildLockForFactory(deps, request)
  }
}

export async function takeoverOlderBuildForFactory(
  deps: OlderBuildControlHostDeps,
  request: OlderKernelTakeoverRequest
): Promise<OlderKernelTakeoverResult> {
  const { host, connection, kernelSessionId } = await resolveOlderBuildControlClient(deps, request)
  try {
    if (!connection.greeting.capabilities.includes('session.takeoverOlderBuild')) {
      throw new KernelEngineError('CAPABILITY_UNAVAILABLE', '当前内核版本不支持接管旧内核。')
    }
    const raw = await connection.client.request(
      'session.takeoverOlderBuild',
      {
        sessionId: kernelSessionId,
        expectedPid: request.expectedPid,
        expectedStartedAt: request.expectedStartedAt,
        ...(request.force ? { force: true } : {})
      },
      {},
      deps.requestOptions('session.takeoverOlderBuild')
    )
    return raw as unknown as OlderKernelTakeoverResult
  } finally {
    deps.scheduleIdleClose(host.key)
  }
}

export async function probeOlderBuildLockForFactory(
  deps: OlderBuildControlHostDeps,
  request: OlderKernelProbeRequest
): Promise<OlderKernelProbeResult> {
  const { host, connection, kernelSessionId } = await resolveOlderBuildControlClient(deps, request)
  try {
    if (!connection.greeting.capabilities.includes('session.probeOlderBuildLock')) {
      throw new KernelEngineError('CAPABILITY_UNAVAILABLE', '当前内核版本不支持探测锁状态。')
    }
    const raw = await connection.client.request(
      'session.probeOlderBuildLock',
      {
        sessionId: kernelSessionId,
        expectedPid: request.expectedPid,
        expectedStartedAt: request.expectedStartedAt
      },
      {},
      deps.requestOptions('session.probeOlderBuildLock')
    )
    return raw as unknown as OlderKernelProbeResult
  } finally {
    deps.scheduleIdleClose(host.key)
  }
}
