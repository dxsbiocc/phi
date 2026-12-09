import { raceWithAbort } from '../../host-requests/missing-tool-prompt'
import {
  WRAPPER_CATALOG_HOST_METHODS,
  WRAPPER_JOB_HOST_METHODS as BASE_WRAPPER_JOB_HOST_METHODS,
  type CancelJobResult,
  type StartJobResult,
  type WrapperHostClient,
  type WrapperJobClient,
  type WrapperJobControl,
  type WrapperJobStatus,
  type WrapperJobSummary
} from './job-types'

export const WRAPPER_JOB_HOST_METHODS = {
  ...BASE_WRAPPER_JOB_HOST_METHODS,
  cancelScope: 'wrappers.cancelScope'
} as const

export type WrapperJobStartInput = Parameters<WrapperJobClient['start']>[0] & {
  originAgentRunId?: string
  requestId?: string
}

export interface WrapperJobCancelScopeInput {
  originSessionId?: string
  agentRunId?: string
  matchesOriginSession?: (originSessionId: string) => boolean
}

export interface WrapperJobCancelScopeResult {
  cancelledRunIds: string[]
}

export interface ScopedWrapperJobClient extends WrapperJobClient {
  start(input: WrapperJobStartInput, control?: WrapperJobControl): Promise<StartJobResult>
  cancelScope?(scope: WrapperJobCancelScopeInput): Promise<WrapperJobCancelScopeResult>
}

export type ScopedWrapperHostClient = WrapperHostClient & {
  start(input: WrapperJobStartInput, control?: WrapperJobControl): Promise<StartJobResult>
  cancelScope(scope?: { agentRunId?: string }): Promise<WrapperJobCancelScopeResult>
}

/**
 * The worker's side of the job boundary: every call becomes a host request to
 * the main process, where the single `WrapperJobManager` lives (see
 * `job-host-handlers.ts`).
 */
export function createHostJobClient(
  request: (
    method: string,
    params: unknown,
    context?: { originSessionId?: string; agentRunId?: string }
  ) => Promise<unknown>,
  options: {
    originSessionId?: string
    agentRunId?: string
    observeStatus?: (status: WrapperJobStatus) => void
  } = {}
): ScopedWrapperHostClient {
  const context = {
    ...(options.originSessionId ? { originSessionId: options.originSessionId } : {}),
    ...(options.agentRunId ? { agentRunId: options.agentRunId } : {})
  }
  const call = (method: string, params: unknown): Promise<unknown> =>
    request(method, params, context)
  const observedStatus = async (
    runId: string,
    pending: Promise<unknown>
  ): Promise<WrapperJobStatus | undefined> => {
    const status = (await pending) as WrapperJobStatus | undefined
    if (status?.runId === runId) options.observeStatus?.(status)
    return status
  }
  return {
    start: async (input, control) => {
      control?.signal?.throwIfAborted()
      control?.assertCurrent?.()
      const { requestId, ...rest } = input
      const normalizedRequestId =
        typeof requestId === 'string' && requestId.trim()
          ? requestId.trim().slice(0, 512)
          : undefined
      const pending = call(WRAPPER_JOB_HOST_METHODS.start, {
        ...rest,
        ...(normalizedRequestId ? { requestId: normalizedRequestId } : {}),
        ...(options.originSessionId ? { originSessionId: options.originSessionId } : {})
      }) as Promise<StartJobResult>
      const result = await raceWithAbort(pending, control?.signal)
      control?.signal?.throwIfAborted()
      control?.assertCurrent?.()
      return result
    },
    status: (runId) => observedStatus(runId, call(WRAPPER_JOB_HOST_METHODS.status, { runId })),
    list: (limit) => call(WRAPPER_JOB_HOST_METHODS.list, { limit }) as Promise<WrapperJobSummary[]>,
    cancel: (runId) => call(WRAPPER_JOB_HOST_METHODS.cancel, { runId }) as Promise<CancelJobResult>,
    cancelScope: (scope) =>
      call(
        WRAPPER_JOB_HOST_METHODS.cancelScope,
        scope ?? {}
      ) as Promise<WrapperJobCancelScopeResult>,
    wait: (runId, timeoutMs) =>
      observedStatus(runId, call(WRAPPER_JOB_HOST_METHODS.wait, { runId, timeoutMs })),
    search: (query) =>
      call(WRAPPER_CATALOG_HOST_METHODS.search, { query }) as ReturnType<
        WrapperHostClient['search']
      >,
    inspect: (id) =>
      call(WRAPPER_CATALOG_HOST_METHODS.inspect, { id }) as ReturnType<WrapperHostClient['inspect']>
  }
}
