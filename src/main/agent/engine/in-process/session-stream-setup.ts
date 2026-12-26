import type { CreateAgentSessionResult } from '@oh-my-pi/pi-coding-agent'
import { mergeCustomModelSamplingOptions } from '../../../../shared/customProviderTypes'
import { resolveCustomModelSampling } from '../../custom-providers'
import { createThinkingLoopGuardStreamFn } from '../phi-extension/lib/thinking-loop-stream'
import { createModelAccessStreamFn } from './cursor-stream-reconnect'
import { registerNativeProxyFetchRoute } from './native-wire-stream'

export interface SessionModelAccessLike {
  modelRegistry: { getAll(): Array<{ transport?: string; baseUrl?: string }> }
  requestFetch?: Parameters<typeof registerNativeProxyFetchRoute>[0]
  cursorBaseUrl?: () => string | undefined
  waitUntilReady?: (signal?: AbortSignal) => Promise<unknown>
  onChange?: (listener: () => void) => () => void
}

/**
 * Installs model-access route syncing, custom per-model sampling defaults, and
 * the thinking-loop guard stream wrapper on a newly created session.
 */
export function configureSessionModelStreams(input: {
  session: CreateAgentSessionResult['session']
  access?: SessionModelAccessLike
  agentDir: string
}): (() => void) | undefined {
  const { session, access, agentDir } = input
  let stopModelAccessSync: (() => void) | undefined

  if (access?.requestFetch || access?.cursorBaseUrl || access?.waitUntilReady) {
    const upstream = session.agent.streamFn
    const requestFetch = access.requestFetch
    const proxyRoute = requestFetch ? registerNativeProxyFetchRoute(requestFetch) : undefined
    const syncModelRoutes = (): void => {
      if (proxyRoute) {
        for (const candidate of access.modelRegistry.getAll()) {
          if (candidate.transport === 'pi-native' && candidate.baseUrl) {
            proxyRoute.addEndpoint(`${candidate.baseUrl.replace(/\/+$/, '')}/v1/pi/stream`)
          }
        }
      }
      const cursorUrl = access.cursorBaseUrl?.()
      const activeModel = session.agent.state.model
      if (cursorUrl && activeModel?.provider === 'cursor' && activeModel.baseUrl !== cursorUrl) {
        activeModel.baseUrl = cursorUrl
      }
    }
    syncModelRoutes()
    const unbindAccessChange = access.onChange?.(syncModelRoutes)
    stopModelAccessSync = () => {
      unbindAccessChange?.()
      proxyRoute?.dispose()
    }
    session.agent.streamFn = createModelAccessStreamFn(upstream, {
      ...(requestFetch ? { requestFetch } : {}),
      ...(access.cursorBaseUrl ? { cursorBaseUrl: () => access.cursorBaseUrl?.() } : {}),
      ...(access.waitUntilReady
        ? { waitUntilReady: (signal) => access.waitUntilReady!(signal) }
        : {}),
      ...(access.onChange ? { onChange: (listener) => access.onChange!(listener) } : {})
    })
  }

  const baseStreamFn = session.agent.streamFn
  const samplingAwareStreamFn: typeof baseStreamFn = (model, context, options) => {
    const savedSampling = resolveCustomModelSampling(model.provider, model.id, agentDir)
    if (!savedSampling) return baseStreamFn(model, context, options)
    return baseStreamFn(
      model,
      context,
      mergeCustomModelSamplingOptions(
        savedSampling,
        options as Record<string, unknown> | undefined
      ) as typeof options
    )
  }
  // Phi's main-session execution harness owns incomplete-todo continuations (respecting
  // explicit user approval denials, plan/ask wait tools, and 1->2->stop thinking-loop
  // escalation); disable OMP's pre-session_stop TodoTracker reminders to prevent double-nudging
  // or hijacking thinking-loop / user-denied stops.
  ;(session as { disableStopTimeTodoReminders?: () => void }).disableStopTimeTodoReminders?.()
  session.agent.streamFn = createThinkingLoopGuardStreamFn(samplingAwareStreamFn)

  return stopModelAccessSync
}
