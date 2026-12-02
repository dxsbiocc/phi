import type { ModelOption, Project } from '../../../types'
import { pickDefaultModelOption } from '../../../useModelSelection'

export function resolveHomePromptModel(
  models: ModelOption[],
  selectedModel: ModelOption | null,
  selectedProject: Project | null
): { models: ModelOption[]; selectedModel: ModelOption | null } {
  const isRemoteProject = selectedProject?.location?.kind === 'ssh'
  const compatibleModels = isRemoteProject
    ? models.filter((model) => model.cursorRichRoutes !== true)
    : models
  const projectDefault = selectedProject?.defaultModel
  const projectDefaultOption = projectDefault
    ? (compatibleModels.find(
        (model) =>
          model.providerId === projectDefault.providerId && model.modelId === projectDefault.modelId
      ) ?? null)
    : null
  const inRawCatalog = selectedModel
    ? models.some(
        (model) =>
          model.providerId === selectedModel.providerId && model.modelId === selectedModel.modelId
      )
    : false
  const explicitModel =
    selectedModel &&
    (!inRawCatalog ||
      compatibleModels.some(
        (model) =>
          model.providerId === selectedModel.providerId && model.modelId === selectedModel.modelId
      ))
      ? selectedModel
      : null
  return {
    models: compatibleModels,
    selectedModel: explicitModel ?? projectDefaultOption ?? pickDefaultModelOption(compatibleModels)
  }
}
