import { chatCopy } from './lib/chatCopy'
import { useUiLanguage } from '../../lib/i18n'
import { useSessionStore } from '../../stores/sessionStore'
import { agentEventTranscript } from '../../lib/agentEventReducer'
import type { ChatHistoryPagingControls } from './lib/historyPagingUi'
import { Box, IconButton, Paper, Stack, Typography } from '@mui/material'
import {
  useMemo,
  useCallback,
  useLayoutEffect,
  useRef,
  type FormEvent,
  type MouseEvent,
  type ReactNode
} from 'react'
import type { PromptImageInput } from '../../../../shared/promptImageTypes'
import type { PlanRunState } from '../../../../shared/planRunTypes'
import type { SaveEmpiricalMemoryInput } from '../../../../shared/projectMemoryTypes'
import type { SessionPermissionMode, WorkMode } from '../../../../shared/sessionMode'
import { PastedImagePreview } from './components/PastedImagePreview'
import { LegacyRemoteSessionNotice } from './components/LegacyRemoteSessionNotice'
import { ContextUsageIndicator } from './components/ContextUsageIndicator'
import { ChatCodeActions } from './components/ChatCodeActions'
import { usePastedImages } from './hooks/usePastedImages'
import { useContextUsage, type ContextUsageTarget } from './hooks/useContextUsage'
import { useChatResourceCatalog } from './hooks/useChatResourceCatalog'
import { ChatComposer } from '../../components/chat/ChatComposer'
import { type ComposerTextEditorHandle } from '../../components/chat/ComposerTextEditor'
import { inlineReferenceInsertion } from '../../lib/composerReferences'
import { type LocalPathKind } from '../../components/MarkdownContent'
import ToolApprovalDialog from '../../components/ToolApprovalDialog'
import UserInteractionPanel from '../../components/UserInteractionPanel'
import { FileReferenceCards } from '../../components/chat/FileReferenceCards'
import { InputFileReferenceMenu } from '../../components/chat/InputFileReferenceMenu'
import { InputInvocationReferenceMenu } from '../../components/chat/InputInvocationReferenceMenu'
import ChatMessageList from '../../components/chat/ChatMessageList'
import { ResourceMentionsProvider } from '../../components/ResourceMention'
import type { ChatResourceMention } from '../../lib/chatResourceMentions'
import type { UserMessageRetryTarget } from '../../components/chat/ChatUserMessage'
import { useComposerFileDrop } from '../../components/chat/useComposerFileDrop'
import { useInputFileReferenceMenu } from '../../components/chat/useInputFileReferenceMenu'
import { useInputInvocationReferenceMenu } from '../../components/chat/useInputInvocationReferenceMenu'
import { PhiIcons } from '../../icons'
import { chatComposerLayoutSx, chatLayoutVariables, type ChatPlacement } from './lib/chatLayout'
import {
  canNavigatePromptHistory,
  nextPromptHistoryCursor,
  type PromptHistoryDirection
} from '../../lib/promptHistory'
import { isTextInputAtHistoryBoundary } from './lib/promptHistoryBoundary'
import { memoizedPromptHistory } from './lib/chatTranscriptProjection'
import {
  composeInputWithFileReferences,
  findActiveInputInvocationReference,
  mergeInputFileReferences,
  parseInputFileReferences
} from '../../lib/inputReferences'
import {
  suggestedNextActionPlaceholderFromMessages,
  suggestedNextActionToAccept
} from '../../lib/suggestedNextAction'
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

const CloseIcon = PhiIcons.action.close
const EditIcon = PhiIcons.action.edit
const SendIcon = PhiIcons.action.send

type ViewProps = {
  sessionId?: string
  /** Omit for the active session; child-run views supply their own timeline. */
  messages?: ChatTranscriptSource
  recoveryNotice?: ReactNode
  legacyRemoteSession?: boolean
  onCreateSessionInProject?: () => void
  input: string
  images?: PromptImageInput[]
  onImagesAdded?: (images: PromptImageInput[]) => void
  onRemoveImage?: (index: number) => void
  messagesContainerRef?: (node: HTMLDivElement | null) => void
  scrollResetKey?: string
  scrollPositionStore?: Map<string, number>
  historyPaging?: ChatHistoryPagingControls
  historyPrependRevision?: number
  canSend: boolean
  inputDisabled?: boolean
  showStopControl?: boolean
  canQueue?: boolean
  isGenerating: boolean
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
  queuedPrompts?: Array<{ id: string; text: string }>
  queuedPromptsPaused?: boolean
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
  onSendQueuedPrompt?: (id: string) => Promise<void> | void
  /** Returns the original text after App removes the prompt and restores its images. */
  onEditQueuedPrompt?: (id: string) => string | undefined
  onRemoveQueuedPrompt?: (id: string) => void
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
  legacyRemoteSession = false,
  onCreateSessionInProject,
  input,
  images = [],
  onImagesAdded,
  onRemoveImage,
  messagesContainerRef,
  scrollResetKey,
  scrollPositionStore,
  historyPaging,
  historyPrependRevision,
  canSend,
  inputDisabled = false,
  showStopControl,
  canQueue = false,
  isGenerating,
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
  onRespondApproval,
  onRespondUserInteraction,
  onSendQueuedPrompt,
  onEditQueuedPrompt,
  onRemoveQueuedPrompt,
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
  const inputRef = useRef<ComposerTextEditorHandle | null>(null)
  const promptHistory = useMemo(() => memoizedPromptHistory(messages), [messages])
  const promptHistoryKey = useMemo(() => promptHistory.join('\u0000'), [promptHistory])
  const promptHistoryCursorRef = useRef<number | null>(null)
  const promptHistoryDraftRef = useRef('')
  const promptHistoryKeyRef = useRef(promptHistoryKey)
  const suggestedNextAction = useMemo(
    () => (!isGenerating ? suggestedNextActionPlaceholderFromMessages(messages) : null),
    [isGenerating, messages]
  )
  const defaultInputPlaceholder = compactComposerControls
    ? chatCopy.message
    : isGenerating && canQueue
      ? chatCopy.messageEnterToQueueShiftEnterForANewLine
      : chatCopy.messageEnterToSendShiftEnterForANewLine
  const inputPlaceholder = suggestedNextAction ?? defaultInputPlaceholder
  const parsedComposerInput = useMemo(() => parseInputFileReferences(input), [input])
  const composerFileReferences = parsedComposerInput.references
  const composerInputText = parsedComposerInput.body
  const editableComposerTextFromInput = useCallback(
    (value: string): string => parseInputFileReferences(value).body,
    []
  )

  const resetPromptHistoryNavigation = useCallback((): void => {
    promptHistoryKeyRef.current = promptHistoryKey
    promptHistoryCursorRef.current = null
    promptHistoryDraftRef.current = ''
  }, [promptHistoryKey])
  const applyFileReferenceInput = useCallback(
    (nextValue: string, cursor: number): void => {
      resetPromptHistoryNavigation()
      const parsedNextValue = parseInputFileReferences(nextValue)
      const nextReferences = mergeInputFileReferences(
        composerFileReferences,
        parsedNextValue.references
      )
      const nextFullValue = composeInputWithFileReferences(nextReferences, parsedNextValue.body)
      promptHistoryDraftRef.current = nextFullValue
      onInputChange(nextFullValue)

      window.requestAnimationFrame(() => {
        const inputElement = inputRef.current
        inputElement?.focus({ preventScroll: true })
        const nextCursor = Math.min(cursor, parsedNextValue.body.length)
        inputElement?.setSelectionRange(nextCursor, nextCursor)
      })
    },
    [composerFileReferences, onInputChange, resetPromptHistoryNavigation]
  )
  const applyInvocationReferenceInput = useCallback(
    (_nextBody: string, referenceText: string): void => {
      const editor = inputRef.current
      if (!editor) return
      resetPromptHistoryNavigation()
      const query = findActiveInputInvocationReference(editor.value, editor.selectionStart)
      const insertion = inlineReferenceInsertion(
        editor.value,
        query?.start ?? editor.selectionStart,
        query?.end ?? editor.selectionEnd,
        referenceText
      )
      editor.replaceRange(insertion.from, insertion.to, insertion.insert)
      editor.setSelectionRange(insertion.cursor, insertion.cursor)
      editor.focus({ preventScroll: true })
    },
    [resetPromptHistoryNavigation]
  )
  const fileReferenceMenu = useInputFileReferenceMenu({
    input: composerInputText,
    cwd,
    onListInputDirectory,
    onInsertReference: applyFileReferenceInput
  })
  const invocationReferenceMenu = useInputInvocationReferenceMenu({
    input: composerInputText,
    skills,
    promptAgents,
    onInsertReference: applyInvocationReferenceInput
  })

  const syncPromptHistoryKey = useCallback((): void => {
    if (promptHistoryKeyRef.current !== promptHistoryKey) {
      resetPromptHistoryNavigation()
    }
  }, [promptHistoryKey, resetPromptHistoryNavigation])

  const focusInputFromComposerSurface = useCallback((event: MouseEvent<HTMLElement>): void => {
    const target = event.target
    if (!(target instanceof HTMLElement)) {
      inputRef.current?.focus({ preventScroll: true })
      return
    }

    if (
      target.closest(
        'button, a, input, textarea, select, [contenteditable="true"], .cm-editor, [role="button"], [role="menuitem"], [aria-haspopup="true"]'
      )
    ) {
      return
    }

    event.preventDefault()
    inputRef.current?.focus({ preventScroll: true })
  }, [])

  const navigatePromptHistory = useCallback(
    (direction: PromptHistoryDirection): boolean => {
      syncPromptHistoryKey()
      const currentCursor = promptHistoryCursorRef.current
      if (!canNavigatePromptHistory(input, currentCursor, direction)) return false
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
        promptHistoryDraftRef.current = input
      }

      promptHistoryCursorRef.current = nextCursor
      const nextValue =
        nextCursor === null ? promptHistoryDraftRef.current : promptHistory[nextCursor]
      onInputChange(nextValue)

      window.requestAnimationFrame(() => {
        const inputElement = inputRef.current
        inputElement?.focus({ preventScroll: true })
        inputElement?.setSelectionRange(nextValue.length, nextValue.length)
      })

      return true
    },
    [historyPaging, input, onInputChange, promptHistory, syncPromptHistoryKey]
  )
  const insertInputReference = useCallback(
    (reference: string): void => {
      resetPromptHistoryNavigation()
      const parsed = parseInputFileReferences(reference)
      if (parsed.references.length && !parsed.body) {
        const next = composeInputWithFileReferences(
          mergeInputFileReferences(composerFileReferences, parsed.references),
          composerInputText
        )
        promptHistoryDraftRef.current = next
        onInputChange(next)
        window.requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }))
        return
      }
      const editor = inputRef.current
      if (!editor) return
      const insertion = inlineReferenceInsertion(
        editor.value,
        editor.selectionStart,
        editor.selectionEnd,
        reference
      )
      editor.replaceRange(insertion.from, insertion.to, insertion.insert)
      editor.setSelectionRange(insertion.cursor, insertion.cursor)
      editor.focus({ preventScroll: true })
    },
    [composerFileReferences, composerInputText, onInputChange, resetPromptHistoryNavigation]
  )
  const editQueuedPrompt = useCallback(
    (content: string): void => {
      resetPromptHistoryNavigation()
      promptHistoryDraftRef.current = content
      onInputChange(content)

      window.requestAnimationFrame(() => {
        const inputElement = inputRef.current
        const nextComposerText = editableComposerTextFromInput(content)
        inputElement?.focus({ preventScroll: true })
        inputElement?.setSelectionRange(nextComposerText.length, nextComposerText.length)
      })
    },
    [editableComposerTextFromInput, onInputChange, resetPromptHistoryNavigation]
  )
  const retryUserMessage = useCallback(
    async (message: UserMessageRetryTarget): Promise<void> => {
      await onRetryUserMessage?.(message)
    },
    [onRetryUserMessage]
  )
  const removeFileReference = useCallback(
    (index: number): void => {
      resetPromptHistoryNavigation()
      const nextReferences = composerFileReferences.filter((_, itemIndex) => itemIndex !== index)
      const nextValue = composeInputWithFileReferences(nextReferences, composerInputText)
      promptHistoryDraftRef.current = nextValue
      onInputChange(nextValue)
      window.requestAnimationFrame(() => {
        inputRef.current?.focus({ preventScroll: true })
      })
    },
    [composerFileReferences, composerInputText, onInputChange, resetPromptHistoryNavigation]
  )
  const { isDragActive: composerDragActive, dragHandlers: composerDragHandlers } =
    useComposerFileDrop({
      cwd,
      onGetPathForFile: onGetPathForInputFile,
      onInputFilesDropped,
      onInsertReference: insertInputReference
    })
  const handleChatSubmit = onChatSubmit

  const {
    pasteError,
    isReading: isReadingPastedImage,
    onPaste
  } = usePastedImages({
    images,
    supportsImages: selectedModel?.supportsImages,
    onImagesAdded
  })

  return (
    <Box
      data-phi-chat-placement={placement}
      data-phi-chat-session-id={sessionId}
      onPointerDownCapture={onAcknowledgeActiveSession}
      onFocusCapture={onAcknowledgeActiveSession}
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
              historyPaging={historyPaging}
              historyPrependRevision={historyPrependRevision}
              isGenerating={isGenerating}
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
            onSubmit={handleChatSubmit}
            sx={{ maxWidth: 'var(--phi-chat-content-max-width)', mx: 'auto' }}
          >
            <ToolApprovalDialog request={pendingApproval} onRespond={onRespondApproval} />
            <UserInteractionPanel
              request={pendingUserInteraction}
              onRespond={onRespondUserInteraction}
            />
            {queuedPrompts.length > 0 && (
              <Paper
                variant="outlined"
                aria-label={chatCopy.messageQueue}
                sx={{ width: '100%', mb: 1, borderRadius: 2, p: 1.25 }}
              >
                <Stack spacing={0.75}>
                  <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 700 }}>
                    {queuedPromptsPaused
                      ? chatCopy.valuePausedResumesAfterANewMessageIsSent(queuedPrompts.length)
                      : chatCopy.valueQueued(queuedPrompts.length)}
                  </Typography>
                  {queuedPrompts.map((item) => (
                    <Box
                      key={item.id}
                      sx={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 1,
                        minWidth: 0,
                        bgcolor: 'action.hover',
                        borderRadius: 1,
                        px: 1,
                        py: 0.75
                      }}
                    >
                      <Typography
                        variant="body2"
                        sx={{
                          flex: 1,
                          minWidth: 0,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap'
                        }}
                        title={item.text}
                      >
                        {item.text}
                      </Typography>
                      {onSendQueuedPrompt && (
                        <IconButton
                          size="small"
                          aria-label={chatCopy.sendQueuedMessageNow}
                          title={chatCopy.sendQueuedMessageNow}
                          onClick={() => {
                            void onSendQueuedPrompt(item.id)
                          }}
                        >
                          <SendIcon fontSize="small" />
                        </IconButton>
                      )}
                      {onEditQueuedPrompt && (
                        <IconButton
                          size="small"
                          aria-label={chatCopy.editQueuedMessage}
                          title={
                            input.length > 0 || images.length > 0
                              ? chatCopy.clearComposerToEditQueuedMessage
                              : chatCopy.editQueuedMessage
                          }
                          disabled={input.length > 0 || images.length > 0}
                          onClick={() => {
                            const content = onEditQueuedPrompt(item.id)
                            if (content !== undefined) editQueuedPrompt(content)
                          }}
                        >
                          <EditIcon fontSize="small" />
                        </IconButton>
                      )}
                      {onRemoveQueuedPrompt && (
                        <IconButton
                          size="small"
                          aria-label={chatCopy.removeQueuedMessage}
                          title={chatCopy.removeQueuedMessage}
                          onClick={() => onRemoveQueuedPrompt(item.id)}
                        >
                          <CloseIcon fontSize="small" />
                        </IconButton>
                      )}
                    </Box>
                  ))}
                </Stack>
              </Paper>
            )}
            {fileReferenceMenu.menuState ? (
              <InputFileReferenceMenu
                state={fileReferenceMenu.menuState}
                highlightedIndex={fileReferenceMenu.highlightedIndex}
                onHighlight={fileReferenceMenu.onHighlight}
                onSelect={fileReferenceMenu.onSelect}
              />
            ) : invocationReferenceMenu.menuState ? (
              <InputInvocationReferenceMenu
                state={invocationReferenceMenu.menuState}
                cwd={cwd}
                highlightedIndex={invocationReferenceMenu.highlightedIndex}
                onHighlight={invocationReferenceMenu.onHighlight}
                onSelect={invocationReferenceMenu.onSelect}
                onTrustChanged={onRefreshPromptAgents}
              />
            ) : null}
            <ChatComposer
              inputRef={inputRef}
              editorKey={scrollResetKey}
              value={composerInputText}
              resources={messageResources}
              placeholder={inputPlaceholder}
              placeholderKind={suggestedNextAction ? 'suggested-next-action' : 'default'}
              ariaLabel={chatCopy.messageInput}
              editorDisabled={inputDisabled}
              compact={compactComposerControls}
              dragActive={composerDragActive}
              fileDropTarget
              sendDisabled={
                !canSend || (!input.trim() && images.length === 0) || isReadingPastedImage
              }
              showStop={showStopControl ?? (isGenerating || contextCompacting)}
              onStop={() => {
                void onStopGeneration()
              }}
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
              onChange={(value, cursor) => {
                resetPromptHistoryNavigation()
                const selection = { selectionStart: cursor }
                fileReferenceMenu.onInputChanged(selection)
                invocationReferenceMenu.onInputChanged(selection)
                const next = composeInputWithFileReferences(composerFileReferences, value)
                promptHistoryDraftRef.current = next
                onInputChange(next)
              }}
              onCursorChange={(cursor) => {
                const selection = { selectionStart: cursor }
                fileReferenceMenu.onInputCursorChanged(selection)
                invocationReferenceMenu.onInputCursorChanged(selection)
              }}
              onKeyDown={(event, editor) => {
                const menuEvent = {
                  key: event.key,
                  nativeEvent: event,
                  preventDefault: () => event.preventDefault()
                }
                if (fileReferenceMenu.onKeyDown(menuEvent)) {
                  return true
                }
                if (invocationReferenceMenu.onKeyDown(menuEvent)) {
                  return true
                }

                const acceptedSuggestion = suggestedNextActionToAccept(
                  {
                    key: event.key,
                    shiftKey: event.shiftKey,
                    altKey: event.altKey,
                    metaKey: event.metaKey,
                    ctrlKey: event.ctrlKey,
                    isComposing: event.isComposing
                  },
                  input,
                  suggestedNextAction
                )
                if (acceptedSuggestion) {
                  event.preventDefault()
                  onInputChange(acceptedSuggestion)
                  window.requestAnimationFrame(() => {
                    const inputElement = inputRef.current
                    inputElement?.focus({ preventScroll: true })
                    inputElement?.setSelectionRange(
                      acceptedSuggestion.length,
                      acceptedSuggestion.length
                    )
                  })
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
                  (input.trim() || images.length > 0) &&
                  !isReadingPastedImage
                ) {
                  event.preventDefault()
                  const form = (event.target as HTMLElement).closest('form')
                  form?.requestSubmit()
                  return true
                }
                return false
              }}
              onPaste={onPaste}
              onMouseDownCapture={focusInputFromComposerSurface}
              onDragEnter={composerDragHandlers.onDragEnter}
              onDragOver={composerDragHandlers.onDragOver}
              onDragLeave={composerDragHandlers.onDragLeave}
              onDrop={composerDragHandlers.onDrop}
              onOpenWebUrl={onOpenWebUrl}
              aboveEditor={
                <>
                  <FileReferenceCards
                    paths={composerFileReferences}
                    variant="composer"
                    onRemove={removeFileReference}
                  />
                  <PastedImagePreview images={images} error={pasteError} onRemove={onRemoveImage} />
                </>
              }
              skills={skills}
              promptAgents={promptAgents}
              cwd={cwd}
              onPickFiles={onPickInputFiles}
              onInsertReference={insertInputReference}
              onRefreshPromptAgents={onRefreshPromptAgents}
              onOpenAddMenu={onOpenInputAddMenu}
              accessory={
                contextUsageTarget ? (
                  <ContextUsageIndicator
                    usage={contextUsage.usage}
                    loading={contextUsage.loading}
                    compacting={contextCompacting}
                    compactDisabled={compactDisabled}
                    onCompact={onCompactContext}
                  />
                ) : null
              }
              sendLabel={chatCopy.sendMessage}
              stopLabel={chatCopy.stopGenerating}
              stopTitle={chatCopy.runningClickToStopGenerating}
            />
          </Box>
        )}
      </Box>
    </Box>
  )
}

export default ChatView
