import { homeCopy } from '../lib/homeCopy'
import { useUiLanguage } from '../../../lib/i18n'
import { useMemo, useRef } from 'react'
import { Box } from '@mui/material'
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

export function HomePromptComposer(props: HomePromptComposerProps): React.JSX.Element {
  useUiLanguage()
  const inputRef = useRef<ComposerTextEditorHandle | null>(null)
  const { composerResources, selectedProject } = props
  const isRemoteProject = selectedProject?.location?.kind === 'ssh'
  const cwd = selectedProject?.workingDirectory ?? composerResources?.cwd ?? ''
  const editorResources = useHomeComposerResources(composerResources)

  return (
    <Box>
      <Box
        data-phi-home-project="true"
        data-phi-home-project-id={selectedProject?.id ?? ''}
        sx={{ display: 'flex', mb: 1 }}
      >
        <HomeProjectMenu
          projects={props.projects}
          selectedProject={selectedProject}
          disabled={props.disabled}
          onSelectProject={props.onSelectProject}
          onNewProject={props.onNewProject}
        />
      </Box>
      <Box component="form" onSubmit={(event) => submitPrompt(event, props.onSubmit)}>
        <ChatComposer
          inputRef={inputRef}
          value={props.draft}
          images={props.images}
          onImagesAdded={props.onImagesAdded}
          onRemoveImage={props.onRemoveImage}
          placeholder={homeCopy.promptPlaceholder}
          ariaLabel={homeCopy.promptPlaceholder}
          editorDisabled={props.disabled}
          editorMinHeight={48}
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
          skills={composerResources?.skills}
          promptAgents={composerResources?.promptAgents}
          resources={editorResources}
          cwd={cwd}
          onPickFiles={composerResources?.onPickFiles}
          onGetPathForInputFile={composerResources?.onGetPathForInputFile}
          onInputFilesDropped={composerResources?.onInputFilesDropped}
          onListInputDirectory={
            isRemoteProject ? undefined : composerResources?.onListInputDirectory
          }
          onOpenAddMenu={composerResources?.onOpenAddMenu}
          onOpenWebUrl={composerResources?.onOpenWebUrl}
          onRefreshPromptAgents={composerResources?.onRefreshPromptAgents}
          onChange={props.onDraftChange}
          onKeyDown={submitPromptOnEnter}
          sendLabel={homeCopy.sendPrompt}
        />
      </Box>
    </Box>
  )
}
