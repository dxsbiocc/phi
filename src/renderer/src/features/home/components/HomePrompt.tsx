import { homeCopy } from '../lib/homeCopy'
import { BRAND_FONT_STACK } from '../../../minimalTheme/tokens'
import { useUiLanguage } from '../../../lib/i18n'
import { useCallback, useRef, useState } from 'react'
import { Box, Typography } from '@mui/material'
import type { PromptImageInput } from '../../../../../shared/promptImageTypes'
import type { ComposerFileDropCallback } from '../../../components/chat/useComposerInteractions'
import type { ChatResourceMention } from '../../../lib/chatResourceMentions'
import type {
  DirectoryListing,
  ModelOption,
  Project,
  PromptAgentSummary,
  SkillSummary,
  ThinkingLevel
} from '../../../types'
import { useHomePrompt, type HomeProjectSelection } from '../hooks/useHomePrompt'
import { resolveHomePromptModel } from '../lib/homePromptModel'
import type { SessionPermissionMode, WorkMode } from '../../../../../shared/sessionMode'
import { HomePromptComposer } from './HomePromptComposer'
import { PhiMark } from './PhiMark'
import { HOME_COLUMN_MAX_WIDTH } from '../lib/homeColumn'

export type HomePromptRequest = {
  text: string
  images?: PromptImageInput[]
  projectId: string | null
  permissionMode: SessionPermissionMode
  workMode: WorkMode
  model?: { providerId: string; modelId: string } | null
  explicitModelOverride?: boolean
}

export type HomeComposerResources = {
  skills: SkillSummary[]
  promptAgents: PromptAgentSummary[]
  resources: readonly ChatResourceMention[]
  cwd: string
  onPickFiles?: () => Promise<string[]>
  onGetPathForInputFile?: (file: File) => string
  onInputFilesDropped?: ComposerFileDropCallback
  onListInputDirectory?: (path: string) => Promise<DirectoryListing>
  onOpenAddMenu?: () => void
  onOpenWebUrl?: (url: string) => void
  onRefreshPromptAgents?: () => Promise<void>
}

type HomePromptProps = {
  projects: Project[]
  models: ModelOption[]
  selectedModel: ModelOption | null
  thinkingLevel: ThinkingLevel
  busy: boolean
  onSelectModel: (model: ModelOption | null) => void
  onSelectThinkingLevel: (level: ThinkingLevel) => void
  projectSelection: HomeProjectSelection | null
  onNewProject: () => void
  onStart: (request: HomePromptRequest) => Promise<void>
  composerResources?: HomeComposerResources
}

function useHomeModelOverride(
  onSelectProject: (projectId: string | null) => void,
  onSelectModel: (model: ModelOption | null) => void
): {
  explicitModelOverride: boolean
  isExplicitOverride: () => boolean
  handleSelectProject: (projectId: string | null) => void
  handleSelectModel: (model: ModelOption | null) => void
} {
  const [explicitModelOverride, setExplicitModelOverride] = useState(false)
  const explicitModelOverrideRef = useRef(false)
  const handleSelectProject = useCallback(
    (nextProjectId: string | null): void => {
      explicitModelOverrideRef.current = false
      setExplicitModelOverride(false)
      onSelectProject(nextProjectId)
    },
    [onSelectProject]
  )
  const handleSelectModel = useCallback(
    (model: ModelOption | null): void => {
      explicitModelOverrideRef.current = model !== null
      setExplicitModelOverride(model !== null)
      onSelectModel(model)
    },
    [onSelectModel]
  )
  return {
    explicitModelOverride,
    isExplicitOverride: () => explicitModelOverrideRef.current,
    handleSelectProject,
    handleSelectModel
  }
}

export function HomePrompt(props: HomePromptProps): React.JSX.Element {
  useUiLanguage()
  const isExplicitRef = useRef<() => boolean>(() => false)
  const prompt = useHomePrompt(props.projects, props.busy, props.projectSelection, (draft) => {
    const project = props.projects.find((item) => item.id === draft.projectId) ?? null
    const hasExplicitOverride = isExplicitRef.current()
    const current = resolveHomePromptModel(props.models, props.selectedModel, project, {
      preferProjectDefault: !hasExplicitOverride
    })
    return props.onStart({
      ...draft,
      explicitModelOverride: hasExplicitOverride,
      model: current.selectedModel
        ? {
            providerId: current.selectedModel.providerId,
            modelId: current.selectedModel.modelId
          }
        : null
    })
  })
  const override = useHomeModelOverride(prompt.setProjectId, props.onSelectModel)
  const resolved = resolveHomePromptModel(
    props.models,
    props.selectedModel,
    prompt.selectedProject,
    { preferProjectDefault: !override.explicitModelOverride }
  )
  const handleSubmit = (): void => {
    isExplicitRef.current = override.isExplicitOverride
    prompt.submit()
  }

  return (
    <Box
      data-phi-home-prompt="true"
      sx={{ width: '100%', maxWidth: HOME_COLUMN_MAX_WIDTH, mx: 'auto', mb: { xs: 4, sm: 5 } }}
    >
      <Box
        sx={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 1.5,
          mb: 5
        }}
      >
        <PhiMark />
        <Typography
          id="home-heading"
          component="h1"
          variant="h4"
          sx={{ fontFamily: BRAND_FONT_STACK, letterSpacing: '-0.025em' }}
        >
          {homeCopy.continueYourWork}
        </Typography>
      </Box>
      <HomePromptComposer
        projects={props.projects}
        selectedProject={prompt.selectedProject}
        draft={prompt.draft}
        images={prompt.images}
        permissionMode={prompt.permissionMode}
        workMode={prompt.workMode}
        disabled={prompt.disabled}
        canSend={prompt.canSend}
        models={resolved.models}
        selectedModel={resolved.selectedModel}
        thinkingLevel={props.thinkingLevel}
        onDraftChange={prompt.setDraft}
        onImagesAdded={prompt.addImages}
        onRemoveImage={prompt.removeImage}
        onSelectProject={override.handleSelectProject}
        onSelectPermissionMode={prompt.selectPermissionMode}
        onSelectWorkMode={prompt.selectWorkMode}
        onSelectModel={override.handleSelectModel}
        onSelectThinkingLevel={props.onSelectThinkingLevel}
        onNewProject={props.onNewProject}
        onSubmit={handleSubmit}
        composerResources={props.composerResources}
      />
    </Box>
  )
}
