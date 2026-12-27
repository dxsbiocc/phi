import type { ManagedProviderModel } from '../../../../../shared/modelAvailabilityTypes'
import {
  buildBigramPostingCorpus,
  queryBigramPostingCorpus,
  type BigramPostingCorpus
} from '../../../lib/fastSubstringFilter'
import type { ProviderAuthStatus } from '../../../types'
import { providerManagementUi as copy } from './providerManagementUi'

export function providerCapabilityLabel(provider: Pick<ProviderAuthStatus, 'modelKinds'>): string {
  return (provider.modelKinds ?? ['chat'])
    .map((kind) => (kind === 'decision' ? copy.decision : copy.chat))
    .join(' · ')
}

const providerCorpusCache = new WeakMap<
  readonly ProviderAuthStatus[],
  BigramPostingCorpus<ProviderAuthStatus>
>()

const providerModelCorpusCache = new WeakMap<
  readonly ManagedProviderModel[],
  BigramPostingCorpus<ManagedProviderModel>
>()

function getProviderCorpus(
  providers: readonly ProviderAuthStatus[]
): BigramPostingCorpus<ProviderAuthStatus> {
  let corpus = providerCorpusCache.get(providers)
  if (!corpus) {
    corpus = buildBigramPostingCorpus(providers, (provider) => {
      const kinds = provider.modelKinds ?? ['chat']
      const capabilities = kinds
        .map((kind) =>
          kind === 'decision' ? 'decision judgment JEV 决策 判断' : 'chat conversation 对话 聊天'
        )
        .join(' ')
      return `${provider.name} ${provider.providerId} ${capabilities}`.toLowerCase()
    })
    providerCorpusCache.set(providers, corpus)
  }
  return corpus
}

function getProviderModelCorpus(
  models: readonly ManagedProviderModel[]
): BigramPostingCorpus<ManagedProviderModel> {
  let corpus = providerModelCorpusCache.get(models)
  if (!corpus) {
    corpus = buildBigramPostingCorpus(models, (model) =>
      `${model.name} ${model.modelId} ${model.kind === 'decision' ? 'JEV decision 判断 决策' : 'chat 对话 聊天'}`.toLowerCase()
    )
    providerModelCorpusCache.set(models, corpus)
  }
  return corpus
}

export function filterProviders(
  providers: ProviderAuthStatus[],
  query: string
): ProviderAuthStatus[] {
  const normalized = query.trim().toLowerCase()
  if (!normalized) return [...providers]
  return queryBigramPostingCorpus(getProviderCorpus(providers), normalized)
}

export function filterProviderModels(
  models: ManagedProviderModel[],
  query: string
): ManagedProviderModel[] {
  const normalized = query.trim().toLowerCase()
  if (!normalized) return [...models]
  return queryBigramPostingCorpus(getProviderModelCorpus(models), normalized)
}
