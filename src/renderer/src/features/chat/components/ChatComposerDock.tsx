import { Box, CircularProgress, Typography } from '@mui/material'
import {
  memo,
  useCallback,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode
} from 'react'

import type { PromptImageInput } from '../../../../../shared/promptImageTypes'
import type { SessionPermissionMode, WorkMode } from '../../../../../shared/sessionMode'
import { ChatComposer } from '../../../components/chat/ChatComposer'
import { type ComposerTextEditorHandle } from '../../../components/chat/ComposerTextEditor'
import ToolApprovalDialog from '../../../components/ToolApprovalDialog'
import UserInteractionPanel from '../../../components/UserInteractionPanel'
import { agentEventTranscript } from '../../../lib/agentEventReducer'
import type { ChatResourceMention } from '../../../lib/chatResourceMentions'
import { useUiLanguage } from '../../../lib/i18n'
import { parseInputFileReferences } from '../../../lib/inputReferences'
import {
  canNavigatePromptHistory,
  nextPromptHistoryCursor,
  type PromptHistoryDirection
} from '../../../lib/promptHistory'
import {
  suggestedNextActionPlaceholderFromMessages,
  suggestedNextActionToAccept
} from '../../../lib/suggestedNextAction'
import { useSessionStore } from '../../../stores/sessionStore'
import type {
  AgentUserInteractionRequest,
  AgentUserInteractionResponse,
  DirectoryListing,
  ModelOption,
  PromptAgentSummary,
  SkillSummary,
  ThinkingLevel,
  ToolApprovalRequest,
  ToolApprovalResponseOptions
} from '../../../types'
import { useContextUsage, type ContextUsageTarget } from '../hooks/useContextUsage'
import { chatCopy } from '../lib/chatCopy'
import { chatComposerLayoutSx } from '../lib/chatLayout'
import { memoizedPromptHistory } from '../lib/chatTranscriptProjection'
import type { ChatTranscriptSource } from '../lib/chatTranscriptSource'
import type { ChatHistoryPagingControls } from '../lib/historyPagingUi'
import { isTextInputAtHistoryBoundary } from '../lib/promptHistoryBoundary'
import {
  ChatComposerNotifications,
  type RemoteConnectionBannerProps
} from './ChatComposerNotifications'
import { ContextUsageIndicator } from './ContextUsageIndicator'
import { LegacyRemoteSessionNotice } from './LegacyRemoteSessionNotice'
import { PromptQueuePanel, type PromptQueueItem } from './PromptQueuePanel'

const EMPTY_COMPOSER_MESSAGES: ChatTranscriptSource = []

export interface ChatComposerDockProps {
  sessionId?: string
  /** Optional explicit transcript for standalone tests or child-run views. */
  providedMessages?: ChatTranscriptSource
  remoteConnection?: RemoteConnectionBannerProps | null
  legacyRemoteSession?: boolean
  onCreateSessionInProject?: () => void
  providedInput?: string
  draftKey?: string
  images?: PromptImageInput[]
  onImagesAdded?: (images: PromptImageInput[]) => void
  onRemoveImage?: (index: number) => void
  scrollResetKey?: string
  historyPaging?: ChatHistoryPagingControls
  canSend: boolean
  inputDisabled?: boolean
  showStopControl?: boolean
  canQueue?: boolean
  isGenerating: boolean
  isQueued?: boolean
  queuePosition?: number
  currentRunId?: string
  maxConcurrentRuns?: number
  models: ModelOption[]
  selectedModel: ModelOption | null
  contextUsageTarget?: ContextUsageTarget
  contextUsageRefreshKey?: number
  contextCompacting?: boolean
  compactDisabled?: boolean
  onCompactContext?: () => void
  skills?: SkillSummary[]
  messageResources: readonly ChatResourceMention[]
  promptAgents?: PromptAgentSummary[]
  onSelectModel: (model: ModelOption | null) => void
  thinkingLevel: ThinkingLevel
  onSelectThinkingLevel: (level: ThinkingLevel) => void | Promise<void>
  onInputChange: (value: string) => void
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
  onGoSettings: () => void
  permissionMode: SessionPermissionMode
  onSelectPermissionMode: (mode: SessionPermissionMode) => void
  disablePermissionModeSelect?: boolean
  workMode: WorkMode
  onSelectWorkMode: (mode: WorkMode) => void
  disableWorkModeSelect?: boolean
  disableModelControls?: boolean
  compactComposerControls?: boolean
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
  onEditQueuedPrompt?: (id: string) => string | undefined
  onRemoveQueuedPrompt?: (id: string) => void
  onClearQueuedPrompts?: () => void
  onOpenWebUrl?: (url: string) => void
  cwd?: string
}

/**
 * Isolated composer dock state subtree:
 * - Subscribes to `draftInputs[draftKey]` locally so typing never re-renders `ChatMessageList`.
 * - Unsubscribes from streaming `agentEventTranscript` while `isGenerating === true` so 30-60Hz
 *   LLM token streaming causes zero re-renders of CodeMirror, model selectors, or composer controls.
 */
export const ChatComposerDock = memo(function ChatComposerDock({
  sessionId,
  providedMessages,
  remoteConnection = null,
  legacyRemoteSession = false,
  onCreateSessionInProject,
  providedInput,
  draftKey,
  images = [],
  onImagesAdded,
  onRemoveImage,
  scrollResetKey,
  historyPaging,
  canSend,
  inputDisabled = false,
  showStopControl,
  canQueue = false,
  isGenerating,
  isQueued = false,
  queuePosition,
  currentRunId,
  maxConcurrentRuns,
  models,
  selectedModel,
  contextUsageTarget,
  contextUsageRefreshKey = 0,
  contextCompacting = false,
  compactDisabled = false,
  onCompactContext,
  skills = [],
  messageResources,
  promptAgents = [],
  onSelectModel,
  thinkingLevel,
  onSelectThinkingLevel,
  onInputChange,
  onOpenInputAddMenu,
  onRefreshPromptAgents,
  onPickInputFiles,
  onGetPathForInputFile,
  onInputFilesDropped,
  onListInputDirectory,
  onChatSubmit,
  planRunPanel,
  onStopGeneration,
  onGoSettings,
  permissionMode,
  onSelectPermissionMode,
  disablePermissionModeSelect = false,
  workMode,
  onSelectWorkMode,
  disableWorkModeSelect = false,
  disableModelControls = false,
  compactComposerControls = false,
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
  onOpenWebUrl,
  cwd = ''
}: ChatComposerDockProps): React.JSX.Element {
  useUiLanguage()
  const input = useSessionStore((state) =>
    providedInput !== undefined
      ? providedInput
      : draftKey
        ? (state.draftInputs[draftKey] ?? '')
        : ''
  )
  // During generation, freeze composer message subscription to EMPTY_COMPOSER_MESSAGES
  // so 30-60Hz assistant deltas never trigger composer re-renders.
  const idleMessages = useSessionStore((state) =>
    isGenerating
      ? EMPTY_COMPOSER_MESSAGES
      : (providedMessages ?? agentEventTranscript(state.agentEventState))
  )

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
  const readCurrentPromptHistory = useCallback((): readonly string[] => {
    const currentMessages =
      providedMessages ?? agentEventTranscript(useSessionStore.getState().agentEventState)
    return memoizedPromptHistory(currentMessages)
  }, [providedMessages])

  const promptHistoryCursorRef = useRef<number | null>(null)
  const promptHistoryDraftRef = useRef('')
  const promptHistoryKeyRef = useRef('')

  const suggestedNextAction = useMemo(
    () => (!isGenerating ? suggestedNextActionPlaceholderFromMessages(idleMessages) : null),
    [isGenerating, idleMessages]
  )
  const showComposerNotifications =
    !isGenerating && canSend && !input.trim() && images.length === 0 && !inputDisabled
  const composerQueuedRun = useMemo(
    () => (isQueued ? { runId: currentRunId, position: queuePosition, maxConcurrentRuns } : null),
    [currentRunId, isQueued, maxConcurrentRuns, queuePosition]
  )
  const prefillComposerPrompt = useCallback(
    (prompt: string): void => {
      onInputChange(prompt)
      window.requestAnimationFrame(() => {
        const inputElement = inputRef.current
        inputElement?.focus({ preventScroll: true })
        inputElement?.setSelectionRange(prompt.length, prompt.length)
      })
    },
    [onInputChange]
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

  const resetPromptHistoryNavigation = useCallback((nextKey = ''): void => {
    promptHistoryKeyRef.current = nextKey
    promptHistoryCursorRef.current = null
    promptHistoryDraftRef.current = ''
  }, [])

  const handleComposerInputChange = useCallback(
    (nextValue: string): void => {
      resetPromptHistoryNavigation(promptHistoryKeyRef.current)
      promptHistoryDraftRef.current = nextValue
      onInputChange(nextValue)
    },
    [onInputChange, resetPromptHistoryNavigation]
  )

  const navigatePromptHistory = useCallback(
    (direction: PromptHistoryDirection): boolean => {
      const promptHistory = readCurrentPromptHistory()
      const currentKey = promptHistory.join('\u0000')
      if (promptHistoryKeyRef.current !== currentKey) {
        resetPromptHistoryNavigation(currentKey)
      }
      const currentCursor = promptHistoryCursorRef.current
      if (!canNavigatePromptHistory(input, currentCursor, direction)) return false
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
    [historyPaging, input, onInputChange, readCurrentPromptHistory, resetPromptHistoryNavigation]
  )

  const editQueuedPrompt = useCallback(
    (content: string): void => {
      resetPromptHistoryNavigation(promptHistoryKeyRef.current)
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

  return (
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
          <ChatComposerNotifications
            messages={showComposerNotifications ? idleMessages : EMPTY_COMPOSER_MESSAGES}
            sessionScopeKey={sessionId ?? scrollResetKey ?? ''}
            contextUsage={showComposerNotifications ? contextUsage.usage : null}
            contextCompacting={contextCompacting}
            queuedRun={composerQueuedRun}
            remoteConnection={remoteConnection}
            enabled={showComposerNotifications}
            onPrefillPrompt={prefillComposerPrompt}
            onCompactContext={onCompactContext}
            onOpenSettings={onGoSettings}
          />
          <ChatComposer
            header={
              queuedPrompts.length > 0 ? (
                <PromptQueuePanel
                  items={queuedPrompts}
                  paused={queuedPromptsPaused}
                  compact={compactComposerControls}
                  editDisabled={input.length > 0 || images.length > 0}
                  sendNowDisabled={sendQueuedPromptDisabled || contextCompacting || inputDisabled}
                  onDraggingChange={onQueueDraggingChange}
                  onReorder={onReorderQueuedPrompt}
                  onSendNow={onSendQueuedPrompt}
                  onEdit={
                    onEditQueuedPrompt
                      ? (id) => {
                          const content = onEditQueuedPrompt(id)
                          if (content !== undefined) editQueuedPrompt(content)
                        }
                      : undefined
                  }
                  onRemove={onRemoveQueuedPrompt}
                  onClear={onClearQueuedPrompts}
                />
              ) : undefined
            }
            inputRef={inputRef}
            editorKey={scrollResetKey}
            value={input}
            images={images}
            onImagesAdded={onImagesAdded}
            onRemoveImage={onRemoveImage}
            resources={messageResources}
            placeholder={inputPlaceholder}
            placeholderKind={suggestedNextAction ? 'suggested-next-action' : 'default'}
            ariaLabel={chatCopy.messageInput}
            editorDisabled={inputDisabled}
            compact={compactComposerControls}
            fileDropTarget
            sendDisabled={!canSend || (!input.trim() && images.length > 0)}
            showStop={effectiveShowStop}
            isStopping={isStopping}
            stoppingLabel={chatCopy.stoppingGenerating}
            onStop={handleStopGeneration}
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
            onKeyDown={(event, editor) => {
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
                (input.trim() || images.length > 0)
              ) {
                event.preventDefault()
                const form = (event.target as HTMLElement).closest('form')
                form?.requestSubmit()
                return true
              }
              return false
            }}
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
  )
})
