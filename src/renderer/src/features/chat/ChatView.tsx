import { chatCopy } from './lib/chatCopy'
import { useUiLanguage } from '../../lib/i18n'
import { useSessionStore } from '../../stores/sessionStore'
import { agentEventTranscript } from '../../lib/agentEventReducer'
import type { ChatHistoryPagingControls } from './lib/historyPagingUi'
import { Box, CircularProgress, Typography } from '@mui/material'
import {
  memo,
  useMemo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode
} from 'react'
import type { PromptImageInput } from '../../../../shared/promptImageTypes'
import type { PlanRunState } from '../../../../shared/planRunTypes'
import type { SaveEmpiricalMemoryInput } from '../../../../shared/projectMemoryTypes'
import type { SessionPermissionMode, WorkMode } from '../../../../shared/sessionMode'
import { LegacyRemoteSessionNotice } from './components/LegacyRemoteSessionNotice'
import { ContextUsageIndicator } from './components/ContextUsageIndicator'
import { ChatCodeActions } from './components/ChatCodeActions'
import { useContextUsage, type ContextUsageTarget } from './hooks/useContextUsage'
import { useChatResourceCatalog } from './hooks/useChatResourceCatalog'
import { ChatComposer } from '../../components/chat/ChatComposer'
import { type ComposerTextEditorHandle } from '../../components/chat/ComposerTextEditor'
import { type LocalPathKind } from '../../components/MarkdownContent'
import ToolApprovalDialog from '../../components/ToolApprovalDialog'
import UserInteractionPanel from '../../components/UserInteractionPanel'
import ChatMessageList from '../../components/chat/ChatMessageList'
import type { OlderKernelResumePromptParams } from './components/OlderKernelBusyCard'
import type { TabViewStateStore } from '../../lib/tabViewState'
import { ResourceMentionsProvider } from '../../components/ResourceMention'
import type { ChatResourceMention } from '../../lib/chatResourceMentions'
import type { UserMessageRetryTarget } from '../../components/chat/ChatUserMessage'
import { chatComposerLayoutSx, chatLayoutVariables, type ChatPlacement } from './lib/chatLayout'
import {
  canNavigatePromptHistory,
  nextPromptHistoryCursor,
  type PromptHistoryDirection
} from '../../lib/promptHistory'
import { isTextInputAtHistoryBoundary } from './lib/promptHistoryBoundary'
import { memoizedPromptHistory } from './lib/chatTranscriptProjection'
import { parseInputFileReferences } from '../../lib/inputReferences'
import {
  suggestedNextActionPlaceholderFromMessages,
  suggestedNextActionToAccept
} from '../../lib/suggestedNextAction'
import {
  ChatComposerNotifications,
  type RemoteConnectionBannerProps
} from './components/ChatComposerNotifications'
import { PromptQueuePanel, type PromptQueueItem } from './components/PromptQueuePanel'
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
  /** Session draft key subscribed directly inside ChatView so App shell skips keystroke re-renders. */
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

function ChatView({
  sessionId,
  messages: providedMessages,
  recoveryNotice,
  remoteConnection = null,
  legacyRemoteSession = false,
  onCreateSessionInProject,
  input: providedInput,
  draftKey,
  images = [],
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
  skills = [],
  resourceMentions,
  promptAgents = [],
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
  queuedPrompts = [],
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
  const messages = useSessionStore(
    (state) => providedMessages ?? agentEventTranscript(state.agentEventState)
  )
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
  const contextUsage = useContextUsage(
    contextUsageTarget,
    selectedModel ? `${selectedModel.providerId}/${selectedModel.modelId}` : null,
    isGenerating ||
      contextCompacting ||
      Boolean(pendingApproval) ||
      Boolean(pendingUserInteraction),
    contextUsageRefreshKey
  )
  const retryUserMessage = useCallback(
    async (message: UserMessageRetryTarget): Promise<void> => {
      await onRetryUserMessage?.(message)
    },
    [onRetryUserMessage]
  )
  const [stoppingTargetKey, setStoppingTargetKey] = useState<string | null>(null)
  const stopScopeKey = scrollResetKey ?? '__default__'
  const effectiveShowStop = showStopControl ?? (isGenerating || contextCompacting)
  const isStopping = effectiveShowStop && stoppingTargetKey === stopScopeKey
  const handleStopGeneration = useCallback((): void => {
    setStoppingTargetKey(stopScopeKey)
    void Promise.resolve(onStopGeneration()).finally(() => {
      setStoppingTargetKey((current) => (current === stopScopeKey ? null : current))
    })
  }, [onStopGeneration, stopScopeKey])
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
            <ChatMessageList
              messages={messages}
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
      <Box sx={chatComposerLayoutSx}>
        {planRunPanel ? (
          <Box sx={{ maxWidth: 'var(--phi-chat-content-max-width)', mx: 'auto' }}>
            {planRunPanel}
          </Box>
        ) : null}
        {legacyRemoteSession ? (
          <Box sx={{ maxWidth: 'var(--phi-chat-content-max-width)', mx: 'auto' }}>
            <LegacyRemoteSessionNotice onCreateSession={onCreateSessionInProject} />
          </Box>
        ) : (
          <Box
            component="form"
            onSubmit={onChatSubmit}
            sx={{ maxWidth: 'var(--phi-chat-content-max-width)', mx: 'auto' }}
          >
            <ToolApprovalDialog request={pendingApproval} onRespond={onRespondApproval} />
            <UserInteractionPanel
              request={pendingUserInteraction}
              onRespond={onRespondUserInteraction}
            />
            {contextCompacting ? (
              <Box
                role="status"
                aria-live="polite"
                sx={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 0.75,
                  px: 1,
                  pb: 0.75,
                  color: 'text.secondary'
                }}
              >
                <CircularProgress size={14} aria-hidden />
                <Typography component="span" variant="body2">
                  {chatCopy.compacting}
                </Typography>
              </Box>
            ) : null}
            <ChatComposerSection
              providedInput={providedInput}
              draftKey={draftKey}
              messages={messages}
              remoteConnection={remoteConnection}
              sessionId={sessionId}
              scrollResetKey={scrollResetKey}
              contextUsage={contextUsage}
              contextUsageTarget={contextUsageTarget}
              contextCompacting={contextCompacting}
              compactDisabled={compactDisabled}
              isQueued={isQueued}
              currentRunId={currentRunId}
              queuePosition={queuePosition}
              maxConcurrentRuns={maxConcurrentRuns}
              isGenerating={isGenerating}
              canSend={canSend}
              canQueue={canQueue}
              inputDisabled={inputDisabled}
              images={images}
              onImagesAdded={onImagesAdded}
              onRemoveImage={onRemoveImage}
              messageResources={messageResources}
              compactComposerControls={compactComposerControls}
              queuedPrompts={queuedPrompts}
              queuedPromptsPaused={queuedPromptsPaused}
              sendQueuedPromptDisabled={sendQueuedPromptDisabled}
              onQueueDraggingChange={onQueueDraggingChange}
              onReorderQueuedPrompt={onReorderQueuedPrompt}
              onSendQueuedPrompt={onSendQueuedPrompt}
              onEditQueuedPrompt={onEditQueuedPrompt}
              onRemoveQueuedPrompt={onRemoveQueuedPrompt}
              onClearQueuedPrompts={onClearQueuedPrompts}
              showStopControl={showStopControl}
              isStopping={isStopping}
              onStopGeneration={handleStopGeneration}
              permissionMode={permissionMode}
              onSelectPermissionMode={onSelectPermissionMode}
              disablePermissionModeSelect={disablePermissionModeSelect}
              workMode={workMode}
              onSelectWorkMode={onSelectWorkMode}
              disableWorkModeSelect={disableWorkModeSelect}
              models={models}
              selectedModel={selectedModel}
              onSelectModel={onSelectModel}
              disableModelControls={disableModelControls}
              thinkingLevel={thinkingLevel}
              onSelectThinkingLevel={onSelectThinkingLevel}
              onInputChange={onInputChange}
              historyPaging={historyPaging}
              onCompactContext={onCompactContext}
              onGoSettings={onGoSettings}
              onOpenWebUrl={onOpenWebUrl}
              skills={skills}
              promptAgents={promptAgents}
              cwd={cwd}
              onPickInputFiles={onPickInputFiles}
              onGetPathForInputFile={onGetPathForInputFile}
              onInputFilesDropped={onInputFilesDropped}
              onListInputDirectory={onListInputDirectory}
              onRefreshPromptAgents={onRefreshPromptAgents}
              onOpenInputAddMenu={onOpenInputAddMenu}
            />
          </Box>
        )}
      </Box>
    </Box>
  )
}

/** Leaf `draftInputs[draftKey]` subscriber isolating composer keystrokes from ChatMessageList. */
const ChatComposerSection = memo(function ChatComposerSection({
  providedInput,
  draftKey,
  messages,
  remoteConnection,
  sessionId,
  scrollResetKey,
  contextUsage,
  contextUsageTarget,
  contextCompacting,
  compactDisabled,
  isQueued,
  currentRunId,
  queuePosition,
  maxConcurrentRuns,
  isGenerating,
  canSend,
  canQueue,
  inputDisabled,
  images,
  onImagesAdded,
  onRemoveImage,
  messageResources,
  compactComposerControls,
  queuedPrompts,
  queuedPromptsPaused,
  sendQueuedPromptDisabled,
  onQueueDraggingChange,
  onReorderQueuedPrompt,
  onSendQueuedPrompt,
  onEditQueuedPrompt,
  onRemoveQueuedPrompt,
  onClearQueuedPrompts,
  showStopControl,
  isStopping,
  onStopGeneration,
  permissionMode,
  onSelectPermissionMode,
  disablePermissionModeSelect,
  workMode,
  onSelectWorkMode,
  disableWorkModeSelect,
  models,
  selectedModel,
  onSelectModel,
  disableModelControls,
  thinkingLevel,
  onSelectThinkingLevel,
  onInputChange,
  historyPaging,
  onCompactContext,
  onGoSettings,
  onOpenWebUrl,
  skills,
  promptAgents,
  cwd,
  onPickInputFiles,
  onGetPathForInputFile,
  onInputFilesDropped,
  onListInputDirectory,
  onRefreshPromptAgents,
  onOpenInputAddMenu
}: {
  providedInput?: string
  draftKey?: string
  messages: NonNullable<ViewProps['messages']>
  remoteConnection: ViewProps['remoteConnection']
  sessionId?: string | null
  scrollResetKey?: string
  contextUsage: ReturnType<typeof useContextUsage>
  contextUsageTarget: ViewProps['contextUsageTarget']
  contextCompacting: boolean
  compactDisabled: boolean
  isQueued: boolean
  currentRunId: ViewProps['currentRunId']
  queuePosition: ViewProps['queuePosition']
  maxConcurrentRuns: ViewProps['maxConcurrentRuns']
  isGenerating: boolean
  canSend: boolean
  canQueue: boolean
  inputDisabled: boolean
  images: NonNullable<ViewProps['images']>
  onImagesAdded: ViewProps['onImagesAdded']
  onRemoveImage: ViewProps['onRemoveImage']
  messageResources: ReturnType<typeof useChatResourceCatalog>['resources']
  compactComposerControls: boolean
  queuedPrompts: NonNullable<ViewProps['queuedPrompts']>
  queuedPromptsPaused: boolean
  sendQueuedPromptDisabled: boolean
  onQueueDraggingChange: ViewProps['onQueueDraggingChange']
  onReorderQueuedPrompt: ViewProps['onReorderQueuedPrompt']
  onSendQueuedPrompt: ViewProps['onSendQueuedPrompt']
  onEditQueuedPrompt: ViewProps['onEditQueuedPrompt']
  onRemoveQueuedPrompt: ViewProps['onRemoveQueuedPrompt']
  onClearQueuedPrompts: ViewProps['onClearQueuedPrompts']
  showStopControl: ViewProps['showStopControl']
  isStopping: boolean
  onStopGeneration: () => void
  permissionMode: ViewProps['permissionMode']
  onSelectPermissionMode: ViewProps['onSelectPermissionMode']
  disablePermissionModeSelect: boolean
  workMode: ViewProps['workMode']
  onSelectWorkMode: ViewProps['onSelectWorkMode']
  disableWorkModeSelect: boolean
  models: ViewProps['models']
  selectedModel: ViewProps['selectedModel']
  onSelectModel: ViewProps['onSelectModel']
  disableModelControls: boolean
  thinkingLevel: ViewProps['thinkingLevel']
  onSelectThinkingLevel: ViewProps['onSelectThinkingLevel']
  onInputChange: ViewProps['onInputChange']
  historyPaging: ViewProps['historyPaging']
  onCompactContext: ViewProps['onCompactContext']
  onGoSettings: ViewProps['onGoSettings']
  onOpenWebUrl: ViewProps['onOpenWebUrl']
  skills: ViewProps['skills']
  promptAgents: ViewProps['promptAgents']
  cwd: string
  onPickInputFiles: ViewProps['onPickInputFiles']
  onGetPathForInputFile: ViewProps['onGetPathForInputFile']
  onInputFilesDropped: ViewProps['onInputFilesDropped']
  onListInputDirectory: ViewProps['onListInputDirectory']
  onRefreshPromptAgents: ViewProps['onRefreshPromptAgents']
  onOpenInputAddMenu: ViewProps['onOpenInputAddMenu']
}): React.JSX.Element {
  const input = useSessionStore((state) =>
    providedInput !== undefined
      ? providedInput
      : draftKey
        ? (state.draftInputs[draftKey] ?? '')
        : ''
  )
  const inputRef = useRef<ComposerTextEditorHandle | null>(null)
  const latestInputRef = useRef(input)
  useLayoutEffect(() => {
    latestInputRef.current = input
  }, [input])
  const promptHistory = useMemo(() => memoizedPromptHistory(messages), [messages])
  const promptHistoryKey = useMemo(() => promptHistory.join('\u0000'), [promptHistory])
  const promptHistoryCursorRef = useRef<number | null>(null)
  const promptHistoryDraftRef = useRef('')
  const promptHistoryKeyRef = useRef(promptHistoryKey)
  const suggestedNextAction = useMemo(
    () => (!isGenerating ? suggestedNextActionPlaceholderFromMessages(messages) : null),
    [isGenerating, messages]
  )
  const hasTrimmedInput = input.trim().length > 0
  const hasAnyComposerDraft = input.length > 0 || images.length > 0
  const showComposerNotifications =
    !isGenerating && canSend && !hasTrimmedInput && images.length === 0 && !inputDisabled
  const composerFocusRafRef = useRef<number | null>(null)
  const scheduleComposerFocus = useCallback((cursor: number): void => {
    if (composerFocusRafRef.current !== null) {
      window.cancelAnimationFrame(composerFocusRafRef.current)
    }
    composerFocusRafRef.current = window.requestAnimationFrame(() => {
      composerFocusRafRef.current = null
      const inputElement = inputRef.current
      inputElement?.focus({ preventScroll: true })
      inputElement?.setSelectionRange(cursor, cursor)
    })
  }, [])
  useEffect(
    () => () => {
      if (composerFocusRafRef.current !== null) {
        window.cancelAnimationFrame(composerFocusRafRef.current)
        composerFocusRafRef.current = null
      }
    },
    []
  )
  const prefillComposerPrompt = useCallback(
    (prompt: string): void => {
      onInputChange(prompt)
      scheduleComposerFocus(prompt.length)
    },
    [onInputChange, scheduleComposerFocus]
  )
  const defaultInputPlaceholder = compactComposerControls
    ? chatCopy.message
    : isGenerating && canQueue
      ? chatCopy.messageEnterToQueueShiftEnterForANewLine
      : chatCopy.messageEnterToSendShiftEnterForANewLine
  const inputPlaceholder = suggestedNextAction ?? defaultInputPlaceholder
  const editableComposerTextFromInput = useCallback(
    (value: string): string => parseInputFileReferences(value).body,
    []
  )

  const resetPromptHistoryNavigation = useCallback((): void => {
    promptHistoryKeyRef.current = promptHistoryKey
    promptHistoryCursorRef.current = null
    promptHistoryDraftRef.current = ''
  }, [promptHistoryKey])

  const handleComposerInputChange = useCallback(
    (nextValue: string): void => {
      resetPromptHistoryNavigation()
      promptHistoryDraftRef.current = nextValue
      onInputChange(nextValue)
    },
    [onInputChange, resetPromptHistoryNavigation]
  )

  const syncPromptHistoryKey = useCallback((): void => {
    if (promptHistoryKeyRef.current !== promptHistoryKey) {
      resetPromptHistoryNavigation()
    }
  }, [promptHistoryKey, resetPromptHistoryNavigation])

  const navigatePromptHistory = useCallback(
    (direction: PromptHistoryDirection): boolean => {
      syncPromptHistoryKey()
      const currentInput = latestInputRef.current
      const currentCursor = promptHistoryCursorRef.current
      if (!canNavigatePromptHistory(currentInput, currentCursor, direction)) return false
      // The keyboard history is a whole-conversation feature (up to 100 prompts),
      // not just the visible page. Restore before starting recall, keeping the
      // unedited composer draft intact while the authority read is pending.
      if (
        direction === 'previous' &&
        historyPaging &&
        currentCursor === null &&
        !historyPaging.blocked
      ) {
        if (!historyPaging.loading) historyPaging.onLoadAll()
        return true
      }
      if (promptHistory.length === 0) return false

      const nextCursor = nextPromptHistoryCursor(promptHistory.length, currentCursor, direction)
      if (currentCursor === null) {
        promptHistoryDraftRef.current = currentInput
      }

      promptHistoryCursorRef.current = nextCursor
      const nextValue =
        nextCursor === null ? promptHistoryDraftRef.current : promptHistory[nextCursor]
      onInputChange(nextValue)

      scheduleComposerFocus(nextValue.length)

      return true
    },
    [historyPaging, onInputChange, promptHistory, scheduleComposerFocus, syncPromptHistoryKey]
  )
  const editQueuedPrompt = useCallback(
    (content: string): void => {
      resetPromptHistoryNavigation()
      promptHistoryDraftRef.current = content
      onInputChange(content)

      const nextComposerText = editableComposerTextFromInput(content)
      scheduleComposerFocus(nextComposerText.length)
    },
    [
      editableComposerTextFromInput,
      onInputChange,
      resetPromptHistoryNavigation,
      scheduleComposerFocus
    ]
  )
  const handleEditQueuedPromptItem = useCallback(
    (id: string): void => {
      if (!onEditQueuedPrompt) return
      const content = onEditQueuedPrompt(id)
      if (content !== undefined) editQueuedPrompt(content)
    },
    [editQueuedPrompt, onEditQueuedPrompt]
  )
  const queuedRunNotice = useMemo(
    () => (isQueued ? { runId: currentRunId, position: queuePosition, maxConcurrentRuns } : null),
    [currentRunId, isQueued, maxConcurrentRuns, queuePosition]
  )
  const composerHeader = useMemo(
    () =>
      queuedPrompts.length > 0 ? (
        <PromptQueuePanel
          items={queuedPrompts}
          paused={queuedPromptsPaused}
          compact={compactComposerControls}
          editDisabled={hasAnyComposerDraft}
          sendNowDisabled={sendQueuedPromptDisabled || contextCompacting || inputDisabled}
          onDraggingChange={onQueueDraggingChange}
          onReorder={onReorderQueuedPrompt}
          onSendNow={onSendQueuedPrompt}
          onEdit={onEditQueuedPrompt ? handleEditQueuedPromptItem : undefined}
          onRemove={onRemoveQueuedPrompt}
          onClear={onClearQueuedPrompts}
        />
      ) : undefined,
    [
      compactComposerControls,
      contextCompacting,
      handleEditQueuedPromptItem,
      hasAnyComposerDraft,
      inputDisabled,
      onClearQueuedPrompts,
      onEditQueuedPrompt,
      onQueueDraggingChange,
      onRemoveQueuedPrompt,
      onReorderQueuedPrompt,
      onSendQueuedPrompt,
      queuedPrompts,
      queuedPromptsPaused,
      sendQueuedPromptDisabled
    ]
  )
  const composerAccessory = useMemo(
    () =>
      contextUsageTarget ? (
        <ContextUsageIndicator
          usage={contextUsage.usage}
          loading={contextUsage.loading}
          compacting={contextCompacting}
          compactDisabled={compactDisabled}
          onCompact={onCompactContext}
        />
      ) : null,
    [
      compactDisabled,
      contextCompacting,
      contextUsage.loading,
      contextUsage.usage,
      contextUsageTarget,
      onCompactContext
    ]
  )
  const hasImages = images.length > 0
  const handleComposerKeyDown = useCallback(
    (
      event: Parameters<NonNullable<React.ComponentProps<typeof ChatComposer>['onKeyDown']>>[0],
      editor: ComposerTextEditorHandle
    ): boolean => {
      const currentInput = latestInputRef.current
      const acceptedSuggestion = suggestedNextActionToAccept(
        {
          key: event.key,
          shiftKey: event.shiftKey,
          altKey: event.altKey,
          metaKey: event.metaKey,
          ctrlKey: event.ctrlKey,
          isComposing: event.isComposing
        },
        currentInput,
        suggestedNextAction
      )
      if (acceptedSuggestion) {
        event.preventDefault()
        onInputChange(acceptedSuggestion)
        scheduleComposerFocus(acceptedSuggestion.length)
        return true
      }

      const historyDirection =
        event.key === 'ArrowUp' ? 'previous' : event.key === 'ArrowDown' ? 'next' : null
      if (
        historyDirection &&
        !event.shiftKey &&
        !event.altKey &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.isComposing
      ) {
        const inputElement = editor
        if (
          inputElement &&
          isTextInputAtHistoryBoundary(inputElement, historyDirection) &&
          navigatePromptHistory(historyDirection)
        ) {
          event.preventDefault()
          return true
        }
      }

      if (
        event.key === 'Enter' &&
        !event.shiftKey &&
        !event.isComposing &&
        (canSend || canQueue) &&
        (currentInput.trim() || hasImages)
      ) {
        event.preventDefault()
        const form = (event.target as HTMLElement).closest('form')
        form?.requestSubmit()
        return true
      }
      return false
    },
    [
      canQueue,
      canSend,
      hasImages,
      navigatePromptHistory,
      onInputChange,
      scheduleComposerFocus,
      suggestedNextAction
    ]
  )

  return (
    <>
      <ChatComposerNotifications
        messages={messages}
        sessionScopeKey={sessionId ?? scrollResetKey ?? ''}
        contextUsage={contextUsage.usage}
        contextCompacting={contextCompacting}
        queuedRun={queuedRunNotice}
        remoteConnection={remoteConnection}
        enabled={showComposerNotifications}
        onPrefillPrompt={prefillComposerPrompt}
        onCompactContext={onCompactContext}
        onOpenSettings={onGoSettings}
      />
      <ChatComposer
        header={composerHeader}
        inputRef={inputRef}
        editorKey={scrollResetKey}
        value={input}
        images={images}
        onImagesAdded={onImagesAdded}
        onRemoveImage={onRemoveImage}
        resources={messageResources}
        placeholder={inputPlaceholder}
        compactPlaceholder={suggestedNextAction ?? chatCopy.message}
        placeholderKind={suggestedNextAction ? 'suggested-next-action' : 'default'}
        ariaLabel={chatCopy.messageInput}
        editorDisabled={inputDisabled}
        compact={compactComposerControls}
        fileDropTarget
        sendDisabled={!canSend || (!hasTrimmedInput && images.length === 0)}
        showStop={showStopControl ?? (isGenerating || contextCompacting)}
        isStopping={isStopping}
        stoppingLabel={chatCopy.stoppingGenerating}
        onStop={onStopGeneration}
        permissionMode={permissionMode}
        onSelectPermissionMode={onSelectPermissionMode}
        disablePermissionModeSelect={disablePermissionModeSelect}
        workMode={workMode}
        onSelectWorkMode={onSelectWorkMode}
        disableWorkModeSelect={disableWorkModeSelect}
        models={models}
        selectedModel={selectedModel}
        onSelectModel={onSelectModel}
        disableModelControls={disableModelControls}
        thinkingLevel={thinkingLevel}
        onSelectThinkingLevel={onSelectThinkingLevel}
        onChange={handleComposerInputChange}
        onKeyDown={handleComposerKeyDown}
        onOpenWebUrl={onOpenWebUrl}
        skills={skills}
        promptAgents={promptAgents}
        cwd={cwd}
        onPickFiles={onPickInputFiles}
        onGetPathForInputFile={onGetPathForInputFile}
        onInputFilesDropped={onInputFilesDropped}
        onListInputDirectory={onListInputDirectory}
        onRefreshPromptAgents={onRefreshPromptAgents}
        onOpenAddMenu={onOpenInputAddMenu}
        accessory={composerAccessory}
        sendLabel={chatCopy.sendMessage}
        stopLabel={chatCopy.stopGenerating}
        stopTitle={chatCopy.runningClickToStopGenerating}
      />
    </>
  )
})

export default memo(ChatView)
