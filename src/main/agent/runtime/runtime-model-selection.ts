import type { ModelSelection } from '../projects'
import type { ModelRuntime, RuntimeModel } from './runtime-adapter'

const KIMI_CODE_REPLACEMENT_MODEL_IDS = [
  'kimi-for-coding',
  'k3',
  'k3-256k',
  'kimi-for-coding-highspeed'
] as const

function isRetiredKimiCodeModel(providerId: string, modelId: string): boolean {
  return providerId === 'kimi-code' && /^kimi-k2(?:$|[.-])/.test(modelId)
}

export function isSelectableRuntimeModel(model: { provider: string; id: string }): boolean {
  return !isRetiredKimiCodeModel(model.provider, model.id)
}

export function selectableRuntimeModels(runtime: ModelRuntime): RuntimeModel[] {
  return runtime.getModels().filter(isSelectableRuntimeModel)
}

export function pickPreferredRuntimeModel(
  models: readonly RuntimeModel[]
): RuntimeModel | undefined {
  const nonCursor = models.filter((model) => model.provider !== 'cursor')
  const cursor = models.filter((model) => model.provider === 'cursor')
  for (const group of [nonCursor, cursor]) {
    const providerDefault = group.find((model) => model.isProviderDefault)
    if (providerDefault) return providerDefault
    const recommended = group.find((model) => model.isRecommended)
    if (recommended) return recommended
    if (group[0]) return group[0]
  }
  return models[0]
}

export async function resolveAutomaticInitialModel(
  runtime: ModelRuntime,
  options: { remote?: boolean } = {}
): Promise<RuntimeModel | undefined> {
  if (typeof runtime.getModels !== 'function' || typeof runtime.getProviders !== 'function') {
    return undefined
  }
  const configured = new Set<string>()
  for (const provider of runtime.getProviders()) {
    if (runtime.getProviderAuthStatus?.(provider.id)?.configured) {
      configured.add(provider.id)
    }
  }
  if (typeof runtime.listCredentials === 'function') {
    const credentials = await runtime.listCredentials()
    for (const credential of credentials) configured.add(credential.providerId)
  }
  if (configured.size === 0) return undefined

  const eligible = selectableRuntimeModels(runtime).filter(
    (model) =>
      configured.has(model.provider) && (!options.remote || model.cursorRichRoutes !== true)
  )
  return pickPreferredRuntimeModel(eligible)
}

export async function resolveSessionCreateModel(options: {
  model?: RuntimeModel
  modelRuntime?: ModelRuntime
  noTools?: 'all' | boolean
  remoteProject?: unknown
}): Promise<RuntimeModel | undefined> {
  if (options.model) return options.model
  if (options.noTools || !options.modelRuntime) return undefined
  return resolveAutomaticInitialModel(options.modelRuntime, {
    remote: Boolean(options.remoteProject)
  })
}

export function resolveRuntimeModelSelection(
  runtime: ModelRuntime,
  selection: ModelSelection
): { model: RuntimeModel; selection: ModelSelection; migratedFrom?: ModelSelection } | null {
  const exact = runtime.getModel(selection.providerId, selection.modelId)
  if (exact && isSelectableRuntimeModel(exact)) {
    return { model: exact, selection }
  }

  if (!isRetiredKimiCodeModel(selection.providerId, selection.modelId)) {
    return null
  }

  for (const modelId of KIMI_CODE_REPLACEMENT_MODEL_IDS) {
    const replacement = runtime.getModel(selection.providerId, modelId)
    if (replacement && isSelectableRuntimeModel(replacement)) {
      return {
        model: replacement,
        selection: { providerId: replacement.provider, modelId: replacement.id },
        migratedFrom: selection
      }
    }
  }

  return null
}
