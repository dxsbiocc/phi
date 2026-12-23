import { memo, useMemo, useState } from 'react'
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
import {
  useHomeCelestialState,
  useHomeGreetingTimeSignal,
  useHomeWeatherCondition
} from '../hooks/useHomeWeather'
import { useHomePrompt, type HomeProjectSelection } from '../hooks/useHomePrompt'
import { resolveHomeGreeting } from '../lib/homeGreeting'
import { resolveHomePromptModel } from '../lib/homePromptModel'
import type { HomeRecentWorkItem } from '../lib/homeOverview'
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
  recentWork?: readonly HomeRecentWorkItem[]
  onNewProject: () => void
  onStart: (request: HomePromptRequest) => Promise<void>
  composerResources?: HomeComposerResources
}

/**
 * Memoized greeting header subscribed only to coarse sky-phase + 2-hour rotation
 * transitions (0 re-renders on keystrokes in HomePrompt, 0 re-renders on minute ticks).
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
  personaMarkdown,
  recentWork
}: {
  personaMarkdown?: string | null
  recentWork?: readonly HomeRecentWorkItem[]
}): React.JSX.Element {
  const language = useUiLanguage()
  const { skyPhase, rotationSlot } = useHomeGreetingTimeSignal()
  const weatherCondition = useHomeWeatherCondition()
  const greeting = useMemo(
    () =>
      resolveHomeGreeting({ skyPhase }, weatherCondition, {
        language,
        personaMarkdown,
        recentWork,
        rotationSeed: rotationSlot
      }),
    [language, personaMarkdown, recentWork, rotationSlot, skyPhase, weatherCondition]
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

export function HomePrompt(props: HomePromptProps): React.JSX.Element {
  useUiLanguage()
  const prompt = useHomePrompt(props.projects, props.busy, props.projectSelection, (draft) => {
    const project = props.projects.find((item) => item.id === draft.projectId) ?? null
    const current = resolveHomePromptModel(props.models, props.selectedModel, project)
    return props.onStart({
      ...draft,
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

  const resolved = useMemo(
    () => resolveHomePromptModel(props.models, props.selectedModel, prompt.selectedProject),
    [props.models, props.selectedModel, prompt.selectedProject]
  )

  return (
    <Box data-phi-home-prompt="true" sx={HOME_PROMPT_WRAPPER_SX}>
      <HomeGreetingHeader personaMarkdown={props.personaMarkdown} recentWork={props.recentWork} />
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
        onSelectProject={prompt.setProjectId}
        onSelectPermissionMode={prompt.selectPermissionMode}
        onSelectWorkMode={prompt.selectWorkMode}
        onSelectModel={props.onSelectModel}
        onSelectThinkingLevel={props.onSelectThinkingLevel}
        onNewProject={props.onNewProject}
        onSubmit={prompt.submit}
        composerResources={props.composerResources}
      />
    </Box>
  )
}
