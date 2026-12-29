import type {
  JsonValue,
  KernelModelDescriptor,
  ModelAccessConfigureParams,
  ModelAccessStatus
} from '../../shared/kernel-protocol'
import type { KernelMethodHandlers } from '../protocol'
import { isSdkCompactionNoOp, KERNEL_COMPACTION_NO_OP_REASON } from '../../shared/errorCodes'
import { makeProtocolError } from '../protocol/errors'
import type { KernelModelAccess } from '../model-access'

type WorkerCall = (method: string, params: unknown) => Promise<unknown>

function requiredSessionId(sessionId: string | undefined): string {
  if (!sessionId) throw makeProtocolError('INVALID_PARAMS', 'The request requires a sessionId.')
  return sessionId
}

export function readModelAccessCatalog(modelAccess?: KernelModelAccess): {
  models: KernelModelDescriptor[]
  providers: Array<{ provider: string; status: ModelAccessStatus }>
} {
  if (!modelAccess) {
    throw makeProtocolError('CAPABILITY_UNAVAILABLE', 'Model access is not configured.')
  }
  const models = modelAccess.catalog().map((model): KernelModelDescriptor => ({
    provider: model.provider,
    id: model.id,
    name: model.name,
    reasoning: model.reasoning,
    input: model.input.filter(
      (input): input is 'text' | 'image' => input === 'text' || input === 'image'
    ),
    contextWindow: model.contextWindow ?? null,
    maxTokens: model.maxTokens ?? null,
    ...(model.cost ? { cost: { ...model.cost } } : {})
  }))
  const statuses = new Map(modelAccess.status().map((entry) => [entry.provider, entry.status]))
  const providers = [...new Set(models.map((model) => model.provider))].sort().map((provider) => ({
    provider,
    status: statuses.get(provider) ?? ('unauthenticated' as const)
  }))
  return { models, providers }
}

/** Refresh the file-backed registry at idle selection/session boundaries. */
export async function refreshModelAccessCatalog(
  modelAccess: KernelModelAccess | undefined
): Promise<void> {
  if (!modelAccess) return
  try {
    await modelAccess.refreshCatalog()
  } catch {
    // Callers apply their normal unavailable/error policy to the retained catalog.
  }
}

export async function requireAvailableModel(
  modelAccess: KernelModelAccess | undefined,
  requested: { provider: string; id: string }
): Promise<void> {
  if (!modelAccess) return
  await modelAccess.authStorage.credentials.revalidate().catch(() => undefined)
  await refreshModelAccessCatalog(modelAccess)
  const providerStatus = modelAccess.status().find((entry) => entry.provider === requested.provider)
  const status = providerStatus?.status
  const throwProviderStatusError = (): never => {
    const code =
      status === 'unreachable'
        ? 'MODEL_UNREACHABLE'
        : status === 'unauthenticated'
          ? 'MODEL_UNAUTHENTICATED'
          : 'MODEL_UNAVAILABLE'
    const message =
      providerStatus?.reason === 'desktop_credential_broker_not_connected'
        ? 'The desktop credential broker is not connected.'
        : code === 'MODEL_UNAUTHENTICATED'
          ? (providerStatus?.disabledCause ?? 'The selected model provider needs authentication.')
          : 'The requested model is unavailable.'
    throw makeProtocolError(
      code,
      message,
      providerStatus?.reason
        ? { reason: providerStatus.reason }
        : providerStatus?.disabledCause
          ? { disabledCause: providerStatus.disabledCause }
          : undefined
    )
  }
  const inCatalog = (): boolean =>
    modelAccess
      .catalog()
      .some((model) => model.provider === requested.provider && model.id === requested.id)
  const present = inCatalog()
  if (!present || !modelAccess.modelRegistry.find(requested.provider, requested.id)) {
    // When a provider's credentials are missing or disabled (e.g. OAuth session revoked),
    // dynamically discovered models are absent from the catalog — report the real auth
    // state instead of masking it as MODEL_UNAVAILABLE.
    if (status === 'unauthenticated' || status === 'unreachable') {
      throwProviderStatusError()
    }
    throw makeProtocolError('MODEL_UNAVAILABLE', 'The requested model is unavailable.')
  }
  if (status === 'available') return
  throwProviderStatusError()
}

export function createModelAccessWorkerHandlers(options: {
  agentDir: string
  modelAccess?: KernelModelAccess
  callWorker: WorkerCall
  requireLoadedSession(sessionId: string): unknown
  snapshot(sessionId: string): Promise<JsonValue>
  updateSelection?(
    sessionId: string,
    patch: {
      model?: { provider: string; id: string }
      thinkingLevel?: string
      autoCompaction?: { enabled?: boolean; thresholdPercent?: 70 | 80 | 90 } | null
    }
  ): void | Promise<void>
}): KernelMethodHandlers {
  const configure = options.modelAccess?.configure?.bind(options.modelAccess)
  return {
    async 'session.setModel'(params, _context, request) {
      const id = loadedSessionId(options, request.sessionId)
      const requested = (params as { model: { provider: string; id: string } }).model
      await requireAvailableModel(options.modelAccess, requested)
      await options.callWorker('session.setModel', {
        sessionId: id,
        model: requested,
        agentDir: options.agentDir
      })
      await options.updateSelection?.(id, { model: requested })
      return options.snapshot(id)
    },
    async 'session.setThinkingLevel'(params, _context, request) {
      const id = loadedSessionId(options, request.sessionId)
      const selection = params as { level?: string }
      await options.callWorker('session.setThinkingLevel', {
        sessionId: id,
        ...(selection.level ? { level: selection.level } : {})
      })
      await options.updateSelection?.(id, { thinkingLevel: selection.level })
      return options.snapshot(id)
    },
    async 'session.contextUsage'(_params, _context, request) {
      return (await options.callWorker('session.contextUsage', {
        sessionId: loadedSessionId(options, request.sessionId)
      })) as JsonValue
    },
    async 'session.compact'(_params, _context, request) {
      const id = loadedSessionId(options, request.sessionId)
      const compacted = (await options
        .callWorker('session.compact', { sessionId: id })
        .catch(rethrowCompactionNoOp)) as { summary: JsonValue }
      return { summary: compacted.summary, state: await options.snapshot(id) }
    },
    async 'session.getAutoCompaction'(_params, _context, request) {
      return (await options.callWorker('session.getAutoCompaction', {
        sessionId: loadedSessionId(options, request.sessionId)
      })) as JsonValue
    },
    async 'session.setAutoCompaction'(params, _context, request) {
      const id = loadedSessionId(options, request.sessionId)
      const overrides = params as { enabled?: boolean; thresholdPercent?: 70 | 80 | 90 }
      const result = (await options.callWorker('session.setAutoCompaction', {
        sessionId: id,
        overrides
      })) as JsonValue
      await options.updateSelection?.(id, {
        autoCompaction: Object.keys(overrides).length > 0 ? { ...overrides } : null
      })
      return result
    },
    async 'models.catalog'() {
      await options.modelAccess?.authStorage.credentials.revalidate().catch(() => undefined)
      await refreshModelAccessCatalog(options.modelAccess)
      return readModelAccessCatalog(options.modelAccess)
    },
    ...(configure
      ? {
          async 'modelAccess.configure'(params, callContext) {
            if (!callContext.trusted) {
              throw makeProtocolError(
                'CAPABILITY_UNAVAILABLE',
                'Model access cannot be configured here.'
              )
            }
            await configure(params as unknown as ModelAccessConfigureParams)
            return { configured: true as const }
          }
        }
      : {})
  }
}

/** A short session is a normal answer, not the internal failure an unmapped throw becomes. */
function rethrowCompactionNoOp(error: unknown): never {
  const message = error instanceof Error ? error.message : String(error)
  if (isSdkCompactionNoOp(message)) {
    throw makeProtocolError('CAPABILITY_UNAVAILABLE', message.slice(0, 200), {
      reason: KERNEL_COMPACTION_NO_OP_REASON
    })
  }
  throw error
}

function loadedSessionId(
  options: Pick<Parameters<typeof createModelAccessWorkerHandlers>[0], 'requireLoadedSession'>,
  value: string | undefined
): string {
  const id = requiredSessionId(value)
  options.requireLoadedSession(id)
  return id
}
