import type { WrapperRun } from '../types'
import type { PhiHostRequestContext } from '../../engine/types'
import {
  WRAPPER_CATALOG_HOST_METHODS,
  type ResourceHostContextProvider,
  type WrapperJobControl
} from './job-types'
import { createResourceHostHandlers } from '../../resources/resource-host'
import {
  WRAPPER_JOB_HOST_METHODS,
  type ScopedWrapperJobClient,
  type WrapperJobCancelScopeResult
} from './job-host-client'
import { isAbortError, markPreCommitAbortError } from './job-helpers'
import type { WrapperCompositionDiscoveryOptions } from './discovery'
import { inspectWrapperCompositionCatalog, searchWrapperCompositionCatalog } from './tools'
import { parseWrapperWorkflow } from './workflow-identity'

import { isRecord } from '../../../../shared/guards'
export interface WrapperJobHostScope extends WrapperJobControl {
  executionHost: 'local' | 'ssh'
  originSessionId: string
  ownsRun(runId: string): boolean
}

interface WrapperHostHandlerOptions {
  scopeFor?: (context: PhiHostRequestContext | undefined) => WrapperJobHostScope | undefined
  discovery?: WrapperCompositionDiscoveryOptions
  discoveryFor?: (context: PhiHostRequestContext | undefined) => WrapperCompositionDiscoveryOptions
}

type WrapperHostHandler = (params: unknown, context?: PhiHostRequestContext) => Promise<unknown>
type WrapperScopeResolver = (
  context: PhiHostRequestContext | undefined
) => WrapperJobHostScope | undefined

/** Uses the existing durable job origin and app-lifetime origin resolver; unknown old origins stay unowned. */
export function createWrapperJobHostScope(options: {
  originSessionId: string
  phiSessionId: string
  projectId: string
  hostProfileId: string
  host: string
  workspaceRoot: string
  signal?: AbortSignal
  assertCurrent(): void
  readRun(runId: string): WrapperRun | null | undefined
  resolveOrigin(originSessionId: string | undefined): { phiSessionId: string } | undefined
}): WrapperJobHostScope {
  return {
    executionHost: 'ssh',
    originSessionId: options.originSessionId,
    signal: options.signal,
    assertCurrent: options.assertCurrent,
    ownsRun: (runId) => {
      const run = options.readRun(runId)
      return Boolean(
        run?.origin === 'composition' &&
        run.remote &&
        options.resolveOrigin(run.originSessionId)?.phiSessionId === options.phiSessionId &&
        run.remote.projectId === options.projectId &&
        run.remote.hostProfileId === options.hostProfileId &&
        run.remote.host === options.host &&
        run.remote.workspaceRoot === options.workspaceRoot
      )
    }
  }
}

/**
 * The main-process side of the job boundary: host-request handlers (keyed by
 * method name) that validate what arrived from the worker and delegate to the
 * job manager. The worker is trusted no further than its JSON.
 */

const MAX_WAIT_MS = 10 * 60 * 1000

function requireString(params: unknown, key: string): string {
  const value = isRecord(params) ? params[key] : undefined
  if (typeof value !== 'string' || !value) throw new Error(`Missing required parameter: ${key}`)
  if (key === 'runId' && (value.length > 256 || !/^[A-Za-z0-9_-]+$/.test(value)))
    throw new Error('Invalid Wrapper run identifier')
  return value
}

function requireBoundedString(
  params: unknown,
  key: string,
  maxLength: number,
  allowEmpty = false
): string {
  const value = isRecord(params) ? params[key] : undefined
  if (
    typeof value !== 'string' ||
    value.length > maxLength ||
    (!allowEmpty && value.length === 0)
  ) {
    throw new Error(`Invalid required parameter: ${key}`)
  }
  return value
}

function validatedScopeFor(options: WrapperHostHandlerOptions): WrapperScopeResolver {
  return (context: PhiHostRequestContext | undefined): WrapperJobHostScope | undefined => {
    const scope = options.scopeFor?.(context)
    scope?.signal?.throwIfAborted()
    scope?.assertCurrent?.()
    return scope
  }
}

function isScopeOrContextAborted(
  scope: WrapperJobHostScope | undefined,
  context: PhiHostRequestContext | undefined
): boolean {
  return Boolean(scope?.signal?.aborted || context?.signal?.aborted)
}

function resolveStartScope(
  options: WrapperHostHandlerOptions,
  context: PhiHostRequestContext | undefined
): WrapperJobHostScope | undefined {
  let scope: WrapperJobHostScope | undefined
  try {
    scope = options.scopeFor?.(context)
    scope?.signal?.throwIfAborted()
    context?.signal?.throwIfAborted()
  } catch (error) {
    if (isScopeOrContextAborted(scope, context) || isAbortError(error)) {
      throw markPreCommitAbortError(error)
    }
    throw error
  }
  scope?.assertCurrent?.()
  return scope
}

function catalogHostHandlers(
  scopeFor: ReturnType<typeof validatedScopeFor>,
  options: WrapperHostHandlerOptions
): Record<string, WrapperHostHandler> {
  const discovery = (
    context: PhiHostRequestContext | undefined
  ): WrapperCompositionDiscoveryOptions => ({
    ...options.discovery,
    ...options.discoveryFor?.(context)
  })
  return {
    [WRAPPER_CATALOG_HOST_METHODS.search]: async (params, context) => {
      scopeFor(context)
      return searchWrapperCompositionCatalog(
        requireBoundedString(params, 'query', 500, true),
        discovery(context)
      )
    },
    [WRAPPER_CATALOG_HOST_METHODS.inspect]: async (params, context) => {
      scopeFor(context)
      return inspectWrapperCompositionCatalog(
        requireBoundedString(params, 'id', 512),
        discovery(context)
      )
    }
  }
}

function readOptionalAgentRunId(params: unknown): string | undefined {
  if (params === undefined || params === null) return undefined
  if (!isRecord(params)) throw new Error('Invalid required parameter: agentRunId')
  if (params.agentRunId === undefined) return undefined
  const value = requireBoundedString(params, 'agentRunId', 512).trim()
  if (!value) throw new Error('Invalid required parameter: agentRunId')
  return value
}

function readOptionalRequestId(params: unknown): string | undefined {
  if (!isRecord(params) || params.requestId === undefined) return undefined
  const value = requireBoundedString(params, 'requestId', 512).trim()
  if (!value) throw new Error('Invalid required parameter: requestId')
  return value
}

function cancelScopeHostHandler(
  jobs: ScopedWrapperJobClient,
  scopeFor: WrapperScopeResolver
): WrapperHostHandler {
  return async (params, context): Promise<WrapperJobCancelScopeResult> => {
    const scope = scopeFor(context)
    const agentRunId = readOptionalAgentRunId(params)
    const originSessionId = scope?.originSessionId ?? context?.originSessionId
    if (!jobs.cancelScope) return { cancelledRunIds: [] }
    return jobs.cancelScope({
      ...(originSessionId ? { originSessionId } : {}),
      ...(agentRunId ? { agentRunId } : {})
    })
  }
}

function owned(scope: WrapperJobHostScope | undefined, runId: string): void {
  if (scope && !scope.ownsRun(runId))
    throw new Error('Wrapper run is not owned by this Phi session/project')
}

function controlFor(
  scope: WrapperJobHostScope | undefined,
  context: PhiHostRequestContext | undefined
): WrapperJobControl | undefined {
  if (scope) return scope
  return context?.signal ? { signal: context.signal } : undefined
}

export function wrapperJobHostHandlers(
  jobs: ScopedWrapperJobClient & Partial<ResourceHostContextProvider>,
  options: WrapperHostHandlerOptions = {}
): Record<string, WrapperHostHandler> {
  const scopeFor = validatedScopeFor(options)
  const resourceHandlers = jobs.resolveResourceHostContext
    ? createResourceHostHandlers({
        resolveContext: (context) => {
          const scope = scopeFor(context)
          const resolved = jobs.resolveResourceHostContext!(
            scope?.originSessionId ?? context?.originSessionId
          )
          if (scope?.executionHost === 'ssh' && !resolved.remote) {
            throw new Error('An SSH project cannot access the desktop shared reference store')
          }
          return resolved
        }
      })
    : {}
  return {
    ...catalogHostHandlers(scopeFor, options),
    ...resourceHandlers,
    [WRAPPER_JOB_HOST_METHODS.start]: (params, context) => {
      const scope = resolveStartScope(options, context)
      if (scope?.executionHost === 'ssh' && isRecord(params) && params.target === 'local')
        throw new Error('An SSH project cannot run a wrapper on the desktop')
      const overrides = isRecord(params) && isRecord(params.overrides) ? params.overrides : {}
      const origin =
        scope?.originSessionId ?? (isRecord(params) ? params.originSessionId : undefined)
      const originAgentRunId =
        typeof context?.agentRunId === 'string' && context.agentRunId.trim()
          ? context.agentRunId.trim()
          : undefined
      const requestId = readOptionalRequestId(params)
      const workflowInput = isRecord(params) ? params.workflow : undefined
      const workflow = workflowInput === undefined ? undefined : parseWrapperWorkflow(workflowInput)
      if (workflowInput !== undefined && !workflow)
        throw new Error('Invalid Wrapper workflow identity')
      return jobs.start(
        {
          id: requireString(params, 'id'),
          overrides,
          ...(isRecord(params) && typeof params.profile === 'string' && params.profile
            ? { profile: params.profile }
            : {}),
          ...(isRecord(params) && (params.target === 'local' || params.target === 'remote')
            ? { target: params.target }
            : {}),
          ...(typeof origin === 'string' && origin ? { originSessionId: origin } : {}),
          ...(originAgentRunId ? { originAgentRunId } : {}),
          ...(requestId ? { requestId } : {}),
          ...(isRecord(params) && params.continueWhenDone === false
            ? { continueWhenDone: false }
            : {}),
          ...(isRecord(params) && params.resources !== undefined
            ? { resources: params.resources }
            : {}),
          ...(workflow ? { workflow } : {})
        },
        controlFor(scope, context)
      )
    },
    [WRAPPER_JOB_HOST_METHODS.status]: (params, context) => {
      const scope = scopeFor(context),
        runId = requireString(params, 'runId')
      owned(scope, runId)
      return jobs.status(runId)
    },
    [WRAPPER_JOB_HOST_METHODS.list]: async (params, context) => {
      const scope = scopeFor(context)
      const control = controlFor(scope, context)
      control?.signal?.throwIfAborted()
      const limit = isRecord(params) && typeof params.limit === 'number' ? params.limit : undefined
      const runs = await jobs.list(limit, scope?.ownsRun)
      control?.signal?.throwIfAborted()
      control?.assertCurrent?.()
      return runs
    },
    [WRAPPER_JOB_HOST_METHODS.cancel]: (params, context) => {
      const scope = scopeFor(context),
        runId = requireString(params, 'runId')
      owned(scope, runId)
      return jobs.cancel(runId, controlFor(scope, context))
    },
    [WRAPPER_JOB_HOST_METHODS.cancelScope]: cancelScopeHostHandler(jobs, scopeFor),
    [WRAPPER_JOB_HOST_METHODS.wait]: (params, context) => {
      const scope = scopeFor(context),
        runId = requireString(params, 'runId')
      owned(scope, runId)
      const requested =
        isRecord(params) && typeof params.timeoutMs === 'number' ? params.timeoutMs : 0
      return jobs.wait(
        runId,
        Math.min(Math.max(0, requested), MAX_WAIT_MS),
        controlFor(scope, context)
      )
    }
  }
}
