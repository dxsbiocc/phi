import { memo, useCallback, useMemo, useRef, useState } from 'react'
import { BRAND_FONT_STACK } from '../../../minimalTheme/tokens'
import { useUiLanguage } from '../../../lib/i18n'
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
import { useHomeCelestialState, useHomeGreetingRotationSlot } from '../hooks/useHomeWeather'
import { useHomePrompt, type HomeProjectSelection } from '../hooks/useHomePrompt'
import { resolveHomeGreeting } from '../lib/homeGreeting'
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

export type HomeExternalDraft = {
  key: number
  text: string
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
  externalDraft?: HomeExternalDraft | null
  personaMarkdown?: string | null
  onNewProject: () => void
  onStart: (request: HomePromptRequest) => Promise<void>
  composerResources?: HomeComposerResources
}

/**
 * Memoized greeting header subscribed only to 2-hour rotation transitions
 * (0 re-renders on keystrokes in HomePrompt, 0 re-renders on minute ticks).
 */
const GREETING_WRAPPER_SX = {
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  textAlign: 'center',
  mb: 3.75
} as const

const GREETING_TITLE_ROW_SX = {
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 1.5
} as const

const GREETING_SUBTITLE_SX = {
  mt: 0.85,
  color: 'text.secondary',
  fontSize: '0.88rem',
  letterSpacing: '0.02em',
  opacity: 0.84,
  maxWidth: 540
} as const

const CLOCK_WHISPER_SX = {
  mt: 0.6,
  fontSize: '0.76rem',
  letterSpacing: '0.18em',
  color: 'text.secondary',
  opacity: 0.52,
  fontVariantNumeric: 'tabular-nums',
  userSelect: 'none'
} as const

const HOME_PROMPT_WRAPPER_SX = {
  width: '100%',
  maxWidth: HOME_COLUMN_MAX_WIDTH,
  mx: 'auto'
} as const

const HomeGreetingHeader = memo(function HomeGreetingHeader({
  personaMarkdown
}: {
  personaMarkdown?: string | null
}): React.JSX.Element {
  const language = useUiLanguage()
  const rotationSlot = useHomeGreetingRotationSlot()
  const greeting = useMemo(
    () =>
      resolveHomeGreeting({
        language,
        personaMarkdown,
        rotationSeed: rotationSlot
      }),
    [language, personaMarkdown, rotationSlot]
  )

  return (
    <Box sx={GREETING_WRAPPER_SX}>
      <Box sx={GREETING_TITLE_ROW_SX}>
        <PhiMark />
        <Typography
          id="home-heading"
          component="h1"
          variant="h4"
          data-phi-home-greeting={greeting.key}
          data-phi-home-greeting-source={greeting.source}
          sx={{
            fontFamily: BRAND_FONT_STACK,
            letterSpacing: '-0.02em',
            fontSize: { xs: '1.55rem', sm: '1.95rem' },
            fontWeight: 650,
            textShadow: (theme) =>
              theme.palette.mode === 'dark'
                ? '0 2px 24px rgba(0, 0, 0, 0.34)'
                : '0 1px 16px rgba(255, 255, 255, 0.55)'
          }}
        >
          {greeting.title}
        </Typography>
      </Box>
      <Typography variant="body2" data-phi-home-subtitle="true" sx={GREETING_SUBTITLE_SX}>
        {greeting.subtitle}
      </Typography>
      <HomeClockWhisper />
    </Box>
  )
})

const HomeClockWhisper = memo(function HomeClockWhisper(): React.JSX.Element {
  const { clockText } = useHomeCelestialState()
  return (
    <Typography component="div" variant="caption" data-phi-home-clock="true" sx={CLOCK_WHISPER_SX}>
      {clockText}
    </Typography>
  )
})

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
  const [appliedExternalKey, setAppliedExternalKey] = useState<number | null>(null)
  if (props.externalDraft && props.externalDraft.key !== appliedExternalKey) {
    setAppliedExternalKey(props.externalDraft.key)
    prompt.setDraft(props.externalDraft.text)
  }

  const override = useHomeModelOverride(prompt.setProjectId, props.onSelectModel)
  const resolved = useMemo(
    () =>
      resolveHomePromptModel(props.models, props.selectedModel, prompt.selectedProject, {
        preferProjectDefault: !override.explicitModelOverride
      }),
    [override.explicitModelOverride, props.models, props.selectedModel, prompt.selectedProject]
  )
  const handleSubmit = useCallback((): void => {
    isExplicitRef.current = override.isExplicitOverride
    prompt.submit()
  }, [override, prompt])

  return (
    <Box data-phi-home-prompt="true" sx={HOME_PROMPT_WRAPPER_SX}>
      <HomeGreetingHeader personaMarkdown={props.personaMarkdown} />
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
