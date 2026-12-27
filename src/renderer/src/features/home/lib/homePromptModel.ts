import type { ModelOption, Project } from '../../../types'
import { pickDefaultModelOption } from '../../../useModelSelection'

function findMatchingModel(
  models: readonly ModelOption[],
  target: { providerId: string; modelId: string } | null | undefined
): ModelOption | null {
  if (!target) return null
  return (
    models.find(
      (model) => model.providerId === target.providerId && model.modelId === target.modelId
    ) ?? null
  )
}

export function resolveHomePromptModel(
  models: ModelOption[],
  selectedModel: ModelOption | null,
  selectedProject: Project | null,
  options?: { preferProjectDefault?: boolean }
): { models: ModelOption[]; selectedModel: ModelOption | null } {
  const compatibleModels =
    selectedProject?.location?.kind === 'ssh'
      ? models.filter((model) => model.cursorRichRoutes !== true)
      : models
  const projectDefaultOption = findMatchingModel(compatibleModels, selectedProject?.defaultModel)
  const inRawCatalog = findMatchingModel(models, selectedModel) !== null
  const inCompatible = findMatchingModel(compatibleModels, selectedModel) !== null
  const explicitModel = selectedModel && (!inRawCatalog || inCompatible) ? selectedModel : null
  const firstChoice = options?.preferProjectDefault ? projectDefaultOption : explicitModel
  const secondChoice = options?.preferProjectDefault ? explicitModel : projectDefaultOption
  return {
    models: compatibleModels,
    selectedModel: firstChoice ?? secondChoice ?? pickDefaultModelOption(compatibleModels)
  }
}
