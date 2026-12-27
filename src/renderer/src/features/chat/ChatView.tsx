import { useUiLanguage } from '../../lib/i18n'
import { useSessionStore } from '../../stores/sessionStore'
import { agentEventTranscript } from '../../lib/agentEventReducer'
import type { ChatHistoryPagingControls } from './lib/historyPagingUi'
import { Box } from '@mui/material'
import {
  memo,
  useMemo,
  useCallback,
  useLayoutEffect,
  useRef,
  type FormEvent,
  type ReactNode
} from 'react'
import type { PromptImageInput } from '../../../../shared/promptImageTypes'
import type { PlanRunState } from '../../../../shared/planRunTypes'
import type { SaveEmpiricalMemoryInput } from '../../../../shared/projectMemoryTypes'
import type { SessionPermissionMode, WorkMode } from '../../../../shared/sessionMode'
import { ChatCodeActions } from './components/ChatCodeActions'
import { ChatComposerDock } from './components/ChatComposerDock'
import type { ContextUsageTarget } from './hooks/useContextUsage'
import { useChatResourceCatalog } from './hooks/useChatResourceCatalog'
import { type LocalPathKind } from '../../components/MarkdownContent'
import ChatMessageList from '../../components/chat/ChatMessageList'
import type { OlderKernelResumePromptParams } from './components/OlderKernelBusyCard'
import type { TabViewStateStore } from '../../lib/tabViewState'
import { ResourceMentionsProvider } from '../../components/ResourceMention'
import type { ChatResourceMention } from '../../lib/chatResourceMentions'
import type { UserMessageRetryTarget } from '../../components/chat/ChatUserMessage'
import { chatLayoutVariables, type ChatPlacement } from './lib/chatLayout'
import type { RemoteConnectionBannerProps } from './components/ChatComposerNotifications'
import type { PromptQueueItem } from './components/PromptQueuePanel'
import type { ChatTranscriptSource } from './lib/chatTranscriptSource'
import type {
  AgentExecutionItem,
  AgentUserInteractionRequest,
  AgentUserInteractionResponse,
  DirectoryListing,
  ModelOption,
  NotebookCellJumpTarget,
  PromptAgentSummary,
  SkillSummary,
  ThinkingLevel,
  ToolApprovalRequest,
  ToolApprovalResponseOptions
} from '../../types'

export { ThinkingBlock } from '../../components/chat/ThinkingBlock'

type ViewProps = {
  sessionId?: string
  /** Omit for the active session; child-run views supply their own timeline. */
  messages?: ChatTranscriptSource
  recoveryNotice?: ReactNode
  remoteConnection?: RemoteConnectionBannerProps | null
  legacyRemoteSession?: boolean
  onCreateSessionInProject?: () => void
  /** Direct composer value for child-run tabs or standalone tests; omit when `draftKey` subscribes to the store. */
  input?: string
  /** Session draft key subscribed directly inside ChatComposerDock so App shell and transcript skip keystroke re-renders. */
  draftKey?: string
  images?: PromptImageInput[]
  onImagesAdded?: (images: PromptImageInput[]) => void
  onRemoveImage?: (index: number) => void
  messagesContainerRef?: (node: HTMLDivElement | null) => void
  scrollResetKey?: string
  scrollPositionStore?: Map<string, number>
  tabViewStateStore?: TabViewStateStore
  historyPaging?: ChatHistoryPagingControls
  historyPrependRevision?: number
  canSend: boolean
  inputDisabled?: boolean
  showStopControl?: boolean
  canQueue?: boolean
  isGenerating: boolean
  isQueued?: boolean
  queuePosition?: number
  currentRunId?: string
  maxConcurrentRuns?: number
  currentRunStartedAt?: string
  models: ModelOption[]
  selectedModel: ModelOption | null
  contextUsageTarget?: ContextUsageTarget
  contextUsageRefreshKey?: number
  contextCompacting?: boolean
  compactDisabled?: boolean
  onCompactContext?: () => void
  skills?: SkillSummary[]
  resourceMentions?: readonly ChatResourceMention[]
  promptAgents?: PromptAgentSummary[]
  onSelectModel: (model: ModelOption | null) => void
  thinkingLevel: ThinkingLevel
  onSelectThinkingLevel: (level: ThinkingLevel) => void | Promise<void>
  onInputChange: (value: string) => void
  onRetryUserMessage?: (message: UserMessageRetryTarget) => Promise<void> | void
  onResumeOlderKernelPrompt?: (params: OlderKernelResumePromptParams) => Promise<boolean> | void
  sessionTitle?: string
  onForkUserMessage?: (messageId: string) => Promise<void> | void
  onOpenInputAddMenu?: () => void
  onRefreshPromptAgents?: () => Promise<void>
  onPickInputFiles?: () => Promise<string[]>
  onGetPathForInputFile?: (file: File) => string
  onInputFilesDropped?: (
    cb: (
      paths: string[],
      target: { kind: 'chat-composer' | 'wrapper-input' | 'remote-file-tree'; path?: string }
    ) => void
  ) => () => void
  onListInputDirectory?: (path: string) => Promise<DirectoryListing>
  onChatSubmit: (event: FormEvent<HTMLFormElement>) => Promise<void>
  planRunPanel?: ReactNode
  onStopGeneration: () => Promise<void>
  onAcknowledgeActiveSession?: () => void
  onGoSettings: () => void
  onOpenBackgroundJobs: () => void
  onOpenAgentSession?: (item: AgentExecutionItem, options?: { title?: string }) => void
  permissionMode: SessionPermissionMode
  onSelectPermissionMode: (mode: SessionPermissionMode) => void
  disablePermissionModeSelect?: boolean
  workMode: WorkMode
  onSelectWorkMode: (mode: WorkMode) => void
  disableWorkModeSelect?: boolean
  disableModelControls?: boolean
  compactComposerControls?: boolean
  placement?: ChatPlacement
  pendingApproval: ToolApprovalRequest | null
  pendingUserInteraction: AgentUserInteractionRequest | null
  queuedPrompts?: readonly PromptQueueItem[]
  queuedPromptsPaused?: boolean
  sendQueuedPromptDisabled?: boolean
  onQueueDraggingChange?: (dragging: boolean) => void
  onRespondApproval: (
    requestId: string,
    approved: boolean,
    options?: ToolApprovalResponseOptions
  ) => void
  onRespondUserInteraction: (
    requestId: string,
    response: AgentUserInteractionResponse,
    cancelled?: boolean
  ) => void
  onReorderQueuedPrompt?: (fromId: string, toId: string) => void
  onSendQueuedPrompt?: (id: string) => Promise<void> | void
  /** Returns the original text after App removes the prompt and restores its images. */
  onEditQueuedPrompt?: (id: string) => string | undefined
  onRemoveQueuedPrompt?: (id: string) => void
  onClearQueuedPrompts?: () => void
  onOpenLocalPath?: (path: string, pathKind: LocalPathKind) => void
  onOpenWebUrl?: (url: string) => void
  onJumpToNotebookCell?: (target: NotebookCellJumpTarget) => void
  onRunBash?: (source: string) => void
  onCreateCodeNotebook?: (source: string) => Promise<void>
  cwd?: string
  loadPlanRun?: (runId: string) => Promise<PlanRunState | null>
  onAuditPlanRun?: (prompt: string) => void
  auditPlanRunDisabled?: boolean
  onSteerNextRound?: (prompt: string) => void
  steerDisabled?: boolean
  onArchiveFindings?: (entries: readonly SaveEmpiricalMemoryInput[]) => Promise<number>
}

const EMPTY_IMAGES: PromptImageInput[] = []
const EMPTY_SKILLS: SkillSummary[] = []
const EMPTY_PROMPT_AGENTS: PromptAgentSummary[] = []
const EMPTY_QUEUED_PROMPTS: readonly PromptQueueItem[] = []

function ActiveChatMessageList(
  props: Omit<React.ComponentProps<typeof ChatMessageList>, 'messages'> & {
    providedMessages?: ViewProps['messages']
  }
): React.JSX.Element {
  const { providedMessages, ...rest } = props
  const messages = useSessionStore(
    (state) => providedMessages ?? agentEventTranscript(state.agentEventState)
  )
  return <ChatMessageList {...rest} messages={messages} />
}

function ChatView({
  sessionId,
  messages: providedMessages,
  recoveryNotice,
  remoteConnection = null,
  legacyRemoteSession = false,
  onCreateSessionInProject,
  input: providedInput,
  draftKey,
  images = EMPTY_IMAGES,
  onImagesAdded,
  onRemoveImage,
  messagesContainerRef,
  scrollResetKey,
  scrollPositionStore,
  tabViewStateStore,
  historyPaging,
  historyPrependRevision,
  canSend,
  inputDisabled = false,
  showStopControl,
  canQueue = false,
  isGenerating,
  isQueued = false,
  queuePosition,
  currentRunId,
  maxConcurrentRuns,
  currentRunStartedAt,
  models,
  selectedModel,
  contextUsageTarget,
  contextUsageRefreshKey = 0,
  contextCompacting = false,
  compactDisabled = false,
  onCompactContext,
  skills = EMPTY_SKILLS,
  resourceMentions,
  promptAgents = EMPTY_PROMPT_AGENTS,
  onSelectModel,
  thinkingLevel,
  onSelectThinkingLevel,
  onInputChange,
  onRetryUserMessage,
  onResumeOlderKernelPrompt,
  sessionTitle,
  onForkUserMessage,
  onOpenInputAddMenu,
  onRefreshPromptAgents,
  onPickInputFiles,
  onGetPathForInputFile,
  onInputFilesDropped,
  onListInputDirectory,
  onChatSubmit,
  planRunPanel,
  onStopGeneration,
  onAcknowledgeActiveSession,
  onGoSettings,
  onOpenBackgroundJobs,
  onOpenAgentSession,
  permissionMode,
  onSelectPermissionMode,
  disablePermissionModeSelect = false,
  workMode,
  onSelectWorkMode,
  disableWorkModeSelect = false,
  disableModelControls = false,
  compactComposerControls = false,
  placement = 'tab',
  pendingApproval,
  pendingUserInteraction,
  queuedPrompts = EMPTY_QUEUED_PROMPTS,
  queuedPromptsPaused = false,
  sendQueuedPromptDisabled = false,
  onQueueDraggingChange,
  onRespondApproval,
  onRespondUserInteraction,
  onReorderQueuedPrompt,
  onSendQueuedPrompt,
  onEditQueuedPrompt,
  onRemoveQueuedPrompt,
  onClearQueuedPrompts,
  onOpenLocalPath,
  onOpenWebUrl,
  onJumpToNotebookCell,
  onRunBash,
  onCreateCodeNotebook,
  cwd = '',
  loadPlanRun,
  onAuditPlanRun,
  auditPlanRunDisabled = false,
  onSteerNextRound,
  steerDisabled = false,
  onArchiveFindings
}: ViewProps): React.JSX.Element {
  useUiLanguage()
  const loadPlanRunRef = useRef(loadPlanRun)
  useLayoutEffect(() => {
    loadPlanRunRef.current = loadPlanRun
  }, [loadPlanRun])
  const stableLoadPlanRun = useCallback(
    (runId: string) => loadPlanRunRef.current?.(runId) ?? Promise.resolve(null),
    []
  )
  const { resources: messageResources, details: agentDetails } = useChatResourceCatalog({
    resources: resourceMentions,
    skills,
    agents: promptAgents
  })
  const retryUserMessage = useCallback(
    async (message: UserMessageRetryTarget): Promise<void> => {
      await onRetryUserMessage?.(message)
    },
    [onRetryUserMessage]
  )
  const messageListQueuedRun = useMemo(
    () => (isQueued ? { position: queuePosition } : null),
    [isQueued, queuePosition]
  )
  const olderKernelSessionId = contextUsageTarget?.phiSessionId
  const olderKernelSessionPath = contextUsageTarget?.sessionPath ?? null
  const olderKernelSession = useMemo(
    () =>
      olderKernelSessionId
        ? {
            sessionId: olderKernelSessionId,
            sessionPath: olderKernelSessionPath,
            sessionTitle,
            onResumePrompt: onResumeOlderKernelPrompt
          }
        : undefined,
    [olderKernelSessionId, olderKernelSessionPath, sessionTitle, onResumeOlderKernelPrompt]
  )

  return (
    <Box
      data-phi-chat-placement={placement}
      data-phi-chat-session-id={sessionId}
      onPointerDownCapture={onAcknowledgeActiveSession}
      onFocusCapture={onAcknowledgeActiveSession}
      onWheelCapture={onAcknowledgeActiveSession}
      onKeyDownCapture={onAcknowledgeActiveSession}
      sx={{
        flex: 1,
        minWidth: 0,
        display: 'flex',
        flexDirection: 'column',
        minHeight: 0,
        containerType: 'inline-size',
        containerName: 'phi-chat',
        ...chatLayoutVariables(placement)
      }}
    >
      {agentDetails}
      <ResourceMentionsProvider resources={messageResources}>
        <Box sx={{ flex: 1, minHeight: 0, minWidth: 0, position: 'relative', display: 'flex' }}>
          <ChatCodeActions onRunBash={onRunBash} onCreateNotebook={onCreateCodeNotebook}>
            <ActiveChatMessageList
              providedMessages={providedMessages}
              messagesContainerRef={messagesContainerRef}
              scrollResetKey={scrollResetKey}
              scrollPositionStore={scrollPositionStore}
              tabViewStateStore={tabViewStateStore}
              historyPaging={historyPaging}
              historyPrependRevision={historyPrependRevision}
              isGenerating={isGenerating}
              queuedRun={messageListQueuedRun}
              awaitingUser={Boolean(pendingApproval) || Boolean(pendingUserInteraction)}
              currentRunStartedAt={currentRunStartedAt}
              onGoSettings={onGoSettings}
              onOpenBackgroundJobs={onOpenBackgroundJobs}
              onOpenAgentSession={onOpenAgentSession}
              onOpenLocalPath={onOpenLocalPath}
              onOpenWebUrl={onOpenWebUrl}
              onJumpToNotebookCell={onJumpToNotebookCell}
              onEditUserMessage={retryUserMessage}
              onRetryUserMessage={retryUserMessage}
              onForkUserMessage={onForkUserMessage}
              cwd={cwd}
              olderKernelSession={olderKernelSession}
              openPlanReviewId={
                pendingUserInteraction?.planReview ? pendingUserInteraction.requestId : null
              }
              loadPlanRun={stableLoadPlanRun}
              onAuditPlanRun={onAuditPlanRun}
              auditPlanRunDisabled={auditPlanRunDisabled}
              onSteerNextRound={onSteerNextRound}
              steerDisabled={steerDisabled}
              onArchiveFindings={onArchiveFindings}
            />
          </ChatCodeActions>
          {recoveryNotice ? (
            <Box
              data-phi-recovery-notice="true"
              sx={{
                position: 'absolute',
                inset: 0,
                zIndex: 2,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                p: 2,
                pointerEvents: 'none',
                '& > *': { maxWidth: '100%', pointerEvents: 'auto' }
              }}
            >
              {recoveryNotice}
            </Box>
          ) : null}
        </Box>
      </ResourceMentionsProvider>
      <ChatComposerDock
        sessionId={sessionId}
        providedMessages={providedMessages}
        remoteConnection={remoteConnection}
        legacyRemoteSession={legacyRemoteSession}
        onCreateSessionInProject={onCreateSessionInProject}
        providedInput={providedInput}
        draftKey={draftKey}
        images={images}
        onImagesAdded={onImagesAdded}
        onRemoveImage={onRemoveImage}
        scrollResetKey={scrollResetKey}
        historyPaging={historyPaging}
        canSend={canSend}
        inputDisabled={inputDisabled}
        showStopControl={showStopControl}
        canQueue={canQueue}
        isGenerating={isGenerating}
        isQueued={isQueued}
        queuePosition={queuePosition}
        currentRunId={currentRunId}
        maxConcurrentRuns={maxConcurrentRuns}
        models={models}
        selectedModel={selectedModel}
        contextUsageTarget={contextUsageTarget}
        contextUsageRefreshKey={contextUsageRefreshKey}
        contextCompacting={contextCompacting}
        compactDisabled={compactDisabled}
        onCompactContext={onCompactContext}
        skills={skills}
        messageResources={messageResources}
        promptAgents={promptAgents}
        onSelectModel={onSelectModel}
        thinkingLevel={thinkingLevel}
        onSelectThinkingLevel={onSelectThinkingLevel}
        onInputChange={onInputChange}
        onOpenInputAddMenu={onOpenInputAddMenu}
        onRefreshPromptAgents={onRefreshPromptAgents}
        onPickInputFiles={onPickInputFiles}
        onGetPathForInputFile={onGetPathForInputFile}
        onInputFilesDropped={onInputFilesDropped}
        onListInputDirectory={onListInputDirectory}
        onChatSubmit={onChatSubmit}
        planRunPanel={planRunPanel}
        onStopGeneration={onStopGeneration}
        onGoSettings={onGoSettings}
        permissionMode={permissionMode}
        onSelectPermissionMode={onSelectPermissionMode}
        disablePermissionModeSelect={disablePermissionModeSelect}
        workMode={workMode}
        onSelectWorkMode={onSelectWorkMode}
        disableWorkModeSelect={disableWorkModeSelect}
        disableModelControls={disableModelControls}
        compactComposerControls={compactComposerControls}
        pendingApproval={pendingApproval}
        pendingUserInteraction={pendingUserInteraction}
        queuedPrompts={queuedPrompts}
        queuedPromptsPaused={queuedPromptsPaused}
        sendQueuedPromptDisabled={sendQueuedPromptDisabled}
        onQueueDraggingChange={onQueueDraggingChange}
        onRespondApproval={onRespondApproval}
        onRespondUserInteraction={onRespondUserInteraction}
        onReorderQueuedPrompt={onReorderQueuedPrompt}
        onSendQueuedPrompt={onSendQueuedPrompt}
        onEditQueuedPrompt={onEditQueuedPrompt}
        onRemoveQueuedPrompt={onRemoveQueuedPrompt}
        onClearQueuedPrompts={onClearQueuedPrompts}
        onOpenWebUrl={onOpenWebUrl}
        cwd={cwd}
      />
    </Box>
  )
}

export default memo(ChatView)
