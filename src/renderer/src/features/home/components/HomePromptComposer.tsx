import { homeCopy } from '../lib/homeCopy'
import { useUiLanguage } from '../../../lib/i18n'
import { memo, useCallback, useMemo, useRef } from 'react'
import { Box } from '@mui/material'
import { alpha, type Theme } from '@mui/material/styles'
import type { PromptImageInput } from '../../../../../shared/promptImageTypes'
import { ChatComposer } from '../../../components/chat/ChatComposer'
import { type ComposerTextEditorHandle } from '../../../components/chat/ComposerTextEditor'
import type { ChatResourceMention } from '../../../lib/chatResourceMentions'
import type { SessionPermissionMode, WorkMode } from '../../../../../shared/sessionMode'
import type { ModelOption, Project, ThinkingLevel } from '../../../types'
import { HomeProjectMenu } from './HomeProjectMenu'
import type { HomeComposerResources } from './HomePrompt'

type HomePromptComposerProps = {
  projects: Project[]
  selectedProject: Project | null
  draft: string
  images?: PromptImageInput[]
  permissionMode: SessionPermissionMode
  workMode: WorkMode
  disabled: boolean
  canSend: boolean
  models: ModelOption[]
  selectedModel: ModelOption | null
  thinkingLevel: ThinkingLevel
  onDraftChange: (value: string) => void
  onImagesAdded?: (images: PromptImageInput[]) => void
  onRemoveImage?: (index: number) => void
  onSelectProject: (projectId: string | null) => void
  onSelectPermissionMode: (mode: SessionPermissionMode) => void
  onSelectWorkMode: (mode: WorkMode) => void
  onSelectModel: (model: ModelOption | null) => void
  onSelectThinkingLevel: (level: ThinkingLevel) => void
  onNewProject: () => void
  onSubmit: () => void
  composerResources?: HomeComposerResources
}

function submitPrompt(event: React.FormEvent, onSubmit: () => void): void {
  event.preventDefault()
  onSubmit()
}

function submitPromptOnEnter(event: KeyboardEvent): boolean {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return false
  event.preventDefault()
  if (event.target instanceof Element) event.target.closest('form')?.requestSubmit()
  return true
}

function useHomeComposerResources(
  composerResources?: HomeComposerResources
): readonly ChatResourceMention[] {
  const resources = composerResources?.resources
  const promptAgents = composerResources?.promptAgents
  return useMemo(() => {
    const base = resources ?? []
    if (!promptAgents?.length) return base
    const agentMentions: ChatResourceMention[] = promptAgents
      .filter(
        (agent) => !base.some((resource) => resource.kind === 'agent' && resource.id === agent.id)
      )
      .map((agent) => ({
        kind: 'agent',
        id: agent.id,
        name: agent.name,
        icon: agent.icon,
        available: agent.available
      }))
    return agentMentions.length ? [...base, ...agentMentions] : base
  }, [promptAgents, resources])
}

function projectRowGlassSx(theme: Theme): Record<string, unknown> {
  const dark = theme.palette.mode === 'dark'
  return {
    display: 'flex',
    mb: 1,
    '& .MuiButtonBase-root': {
      backdropFilter: 'blur(20px) saturate(160%)',
      bgcolor: alpha(theme.palette.background.paper, dark ? 0.26 : 0.42),
      borderColor: dark
        ? alpha(theme.palette.common.white, 0.14)
        : alpha(theme.palette.common.black, 0.09)
    }
  }
}

function composerFormGlassSx(theme: Theme): Record<string, unknown> {
  const dark = theme.palette.mode === 'dark'
  return {
    '& > .MuiPaper-root, & > div > .MuiPaper-root': {
      bgcolor: alpha(theme.palette.background.paper, dark ? 0.28 : 0.44),
      backdropFilter: 'blur(24px) saturate(165%)',
      borderColor: dark
        ? alpha(theme.palette.common.white, 0.14)
        : alpha(theme.palette.common.black, 0.09),
      boxShadow: dark
        ? '0 18px 48px rgba(0, 0, 0, 0.28), inset 0 1px 0 rgba(255, 255, 255, 0.10)'
        : '0 16px 40px rgba(15, 23, 42, 0.08), inset 0 1px 0 rgba(255, 255, 255, 0.65)'
    }
  }
}

function resolveComposerResourceBindings(
  composerResources: HomeComposerResources | undefined,
  selectedProject: Project | null
): Partial<Omit<HomeComposerResources, 'resources'>> & { cwd: string } {
  const isRemote = selectedProject?.location?.kind === 'ssh'
  const cwd = selectedProject?.workingDirectory ?? composerResources?.cwd ?? ''
  if (!composerResources) return { cwd }
  const { resources: _unusedResources, onListInputDirectory, ...rest } = composerResources
  void _unusedResources
  return { ...rest, cwd, onListInputDirectory: isRemote ? undefined : onListInputDirectory }
}

export const HomePromptComposer = memo(function HomePromptComposer(
  props: HomePromptComposerProps
): React.JSX.Element {
  useUiLanguage()
  const inputRef = useRef<ComposerTextEditorHandle | null>(null)
  const { composerResources, onSubmit, selectedProject } = props
  const editorResources = useHomeComposerResources(composerResources)
  const resourceBindings = useMemo(
    () => resolveComposerResourceBindings(composerResources, selectedProject),
    [composerResources, selectedProject]
  )
  const handleSubmit = useCallback(
    (event: React.FormEvent) => submitPrompt(event, onSubmit),
    [onSubmit]
  )

  return (
    <Box>
      <Box
        data-phi-home-project="true"
        data-phi-home-project-id={selectedProject?.id ?? ''}
        sx={projectRowGlassSx}
      >
        <HomeProjectMenu
          projects={props.projects}
          selectedProject={selectedProject}
          disabled={props.disabled}
          onSelectProject={props.onSelectProject}
          onNewProject={props.onNewProject}
        />
      </Box>
      <Box
        component="form"
        data-phi-snow-cap="true"
        onSubmit={handleSubmit}
        sx={composerFormGlassSx}
      >
        <ChatComposer
          inputRef={inputRef}
          value={props.draft}
          images={props.images}
          onImagesAdded={props.onImagesAdded}
          onRemoveImage={props.onRemoveImage}
          placeholder={homeCopy.promptPlaceholder}
          ariaLabel={homeCopy.promptPlaceholder}
          editorDisabled={props.disabled}
          editorMinHeight={52}
          fileDropTarget
          markHomeSend
          sendDisabled={!props.canSend}
          permissionMode={props.permissionMode}
          onSelectPermissionMode={props.onSelectPermissionMode}
          disablePermissionModeSelect={props.disabled}
          workMode={props.workMode}
          onSelectWorkMode={props.onSelectWorkMode}
          disableWorkModeSelect={props.disabled}
          models={props.models}
          selectedModel={props.selectedModel}
          onSelectModel={props.onSelectModel}
          disableModelControls={props.disabled}
          thinkingLevel={props.thinkingLevel}
          onSelectThinkingLevel={props.onSelectThinkingLevel}
          resources={editorResources}
          {...resourceBindings}
          onChange={props.onDraftChange}
          onKeyDown={submitPromptOnEnter}
          sendLabel={homeCopy.sendPrompt}
        />
      </Box>
    </Box>
  )
})
