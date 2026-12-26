import { chatCopy } from '../../features/chat/lib/chatCopy'
import { useUiLanguage } from '../../lib/i18n'
import { Box, Collapse, IconButton, Typography } from '@mui/material'
import { memo, useCallback, useMemo, useState, type ReactNode } from 'react'
import AgentExecutionCard from '../AgentExecutionCard'
import { type LocalPathKind } from '../MarkdownContent'
import ToolCallCard, { StatusIndicator } from '../ToolCallCard'
import ToolGroupCard from '../ToolGroupCard'
import { WrapperPlanCard } from '../../features/wrapper/components/WrapperPlanCard'
import { WorkspaceChangesCard } from '../../features/chat/components/WorkspaceChangesCard'
import { MetaBallsLoader } from '../../features/chat/components/MetaBallsLoader'
import { SessionBeaconDot } from '../SessionBeaconDot'
import { PresentedFilesCard } from '../../features/chat/components/PresentedFilesCard'
import { UiBlocksCard } from '../../features/chat/components/UiBlocks/UiBlocksCard'
import type { PlanRunState, PlanRunTimelineStepSnapshot } from '../../../../shared/planRunTypes'
import type { SaveEmpiricalMemoryInput } from '../../../../shared/projectMemoryTypes'
import { PlanReviewCard } from '../../features/plan/components/PlanReviewCard'
import { PlanRunRecord } from '../../features/plan/PlanRunPanel'
import { PhiIcons } from '../../icons'
import { sameReferenceItems } from '../../lib/chatListMemo'
import {
  groupProcessingItems,
  processingGroupStatus,
  processingStatusText,
  type ProcessingItem
} from '../../lib/chatRenderGroups'
import { usePersistedExpanded } from '../../lib/tabViewState'
import { useWallClockNow } from '../../lib/wallClockTicker'
import type { AgentExecutionItem, NotebookCellJumpTarget } from '../../types'
import { ChatBubble } from './ChatBubble'
import { TimelineRail } from './TimelineRail'
import {
  useCollapseResizeNotifier,
  type ChatContentResizeHandler
} from './useCollapseResizeNotifier'

const ChevronRightIcon = PhiIcons.action.back
const ExpandLessIcon = PhiIcons.action.collapse
const WarningIcon = PhiIcons.state.warning

const SUMMARY_TEXT_SX = { flex: '0 1 auto', minWidth: 0 } as const
const GROUP_ROOT_SX = { alignSelf: 'stretch', minWidth: 0 } as const

const HEADER_BASE_SX = {
  display: 'flex',
  alignItems: 'center',
  gap: 0.75,
  minWidth: 0,
  py: 0.5,
  px: 0.5,
  borderRadius: 1,
  color: 'text.secondary',
  transition: 'color 150ms'
} as const

const HEADER_STATIC_SX = {
  ...HEADER_BASE_SX,
  cursor: 'default'
} as const

const HEADER_COLLAPSIBLE_SX = {
  ...HEADER_BASE_SX,
  cursor: 'pointer',
  '&:hover': { color: 'text.primary' },
  '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main' }
} as const

const STATUS_WRAP_SX = { flexShrink: 0, display: 'flex', alignItems: 'center' } as const
const QUEUED_BEACON_WRAP_SX = {
  width: 20,
  height: 20,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center'
} as const
const INTERRUPTED_WRAP_SX = {
  flexShrink: 0,
  display: 'flex',
  alignItems: 'center',
  color: 'warning.main'
} as const
const WARNING_ICON_SX = { fontSize: 16 } as const

const CHEVRON_COLLAPSED_SX = {
  fontSize: 16,
  flexShrink: 0,
  transition: 'transform 150ms',
  transform: 'none'
} as const

const CHEVRON_EXPANDED_SX = {
  fontSize: 16,
  flexShrink: 0,
  transition: 'transform 150ms',
  transform: 'rotate(90deg)'
} as const

const TIMELINE_LIST_SX = { display: 'flex', flexDirection: 'column', gap: 0.5, py: 0.5 } as const
const COLLAPSE_FOOTER_SX = { display: 'flex', justifyContent: 'flex-start', pb: 0.5 } as const
const COLLAPSE_BTN_SX = { width: 28, height: 28, color: 'text.secondary' } as const

/** Asks the conversation to show one item: the fold holding it opens, the list scrolls to it. */
export type ChatFocusRequest = { itemId: string; nonce: number }

export type ChatProcessingGroupProps = {
  items: ProcessingItem[]
  /** Opens this fold when the item being located is inside it. */
  focusRequest?: ChatFocusRequest | null
  onGoSettings: () => void
  onOpenBackgroundJobs: () => void
  onOpenAgentSession?: (item: AgentExecutionItem, options?: { title?: string }) => void
  onOpenLocalPath?: (path: string, pathKind: LocalPathKind) => void
  onOpenWebUrl?: (url: string) => void
  onJumpToNotebookCell?: (target: NotebookCellJumpTarget) => void
  onContentResize?: ChatContentResizeHandler
  cwd?: string
  isActive?: boolean
  /** The active run is waiting in the concurrency queue instead of executing yet. */
  queued?: boolean
  queuePosition?: number
  /** Distinguishes a nested processing fold from its enclosing turn fold for persisted state. */
  nested?: boolean
  /** The turn this fold summarizes ended with a run failure instead of a result. */
  failed?: boolean
  /** The turn's run lifecycle reached a terminal event. */
  settled?: boolean
  startedAtMs?: number
  completedAtMs?: number
  durationMs?: number
  loadPlanRun?: (runId: string) => Promise<PlanRunState | null>
  onAuditPlanRun?: (prompt: string) => void
  auditPlanRunDisabled?: boolean
  onSteerNextRound?: (prompt: string) => void
  steerDisabled?: boolean
  onArchiveFindings?: (entries: readonly SaveEmpiricalMemoryInput[]) => Promise<number>
  onOpenPlanStepSession?: (step: PlanRunTimelineStepSnapshot, details: PlanRunState | null) => void
}

function samePlanRunCallbacks(
  prev: ChatProcessingGroupProps,
  next: ChatProcessingGroupProps
): boolean {
  return (
    prev.loadPlanRun === next.loadPlanRun &&
    prev.onAuditPlanRun === next.onAuditPlanRun &&
    prev.auditPlanRunDisabled === next.auditPlanRunDisabled &&
    prev.onSteerNextRound === next.onSteerNextRound &&
    prev.steerDisabled === next.steerDisabled &&
    prev.onArchiveFindings === next.onArchiveFindings &&
    prev.onOpenPlanStepSession === next.onOpenPlanStepSession
  )
}

function processingGroupPropsEqual(
  prev: ChatProcessingGroupProps,
  next: ChatProcessingGroupProps
): boolean {
  return (
    sameReferenceItems(prev.items, next.items) &&
    prev.focusRequest === next.focusRequest &&
    prev.onGoSettings === next.onGoSettings &&
    prev.onOpenBackgroundJobs === next.onOpenBackgroundJobs &&
    prev.onOpenAgentSession === next.onOpenAgentSession &&
    prev.onOpenLocalPath === next.onOpenLocalPath &&
    prev.onOpenWebUrl === next.onOpenWebUrl &&
    prev.onJumpToNotebookCell === next.onJumpToNotebookCell &&
    prev.onContentResize === next.onContentResize &&
    prev.cwd === next.cwd &&
    prev.isActive === next.isActive &&
    prev.queued === next.queued &&
    prev.queuePosition === next.queuePosition &&
    prev.nested === next.nested &&
    prev.failed === next.failed &&
    prev.settled === next.settled &&
    prev.startedAtMs === next.startedAtMs &&
    prev.completedAtMs === next.completedAtMs &&
    prev.durationMs === next.durationMs &&
    samePlanRunCallbacks(prev, next)
  )
}

type ProcessingGroupSummaryTextProps = {
  items: ProcessingItem[]
  isProcessingActive: boolean
  isQueuedActive: boolean
  queuePosition?: number
  failed: boolean
  fallbackStartedAtMs: number
  startedAtMs?: number
  completedAtMs?: number
  durationMs?: number
}

function summaryNeedsItemsTiming(props: ProcessingGroupSummaryTextProps): boolean {
  if (props.isQueuedActive) return false
  if (
    !props.isProcessingActive &&
    typeof props.durationMs === 'number' &&
    Number.isFinite(props.durationMs)
  ) {
    return false
  }
  if (props.startedAtMs === undefined) return true
  return !props.isProcessingActive && props.completedAtMs === undefined
}

function processingSummaryPropsEqual(
  prev: ProcessingGroupSummaryTextProps,
  next: ProcessingGroupSummaryTextProps
): boolean {
  if (
    prev.isProcessingActive !== next.isProcessingActive ||
    prev.isQueuedActive !== next.isQueuedActive ||
    prev.queuePosition !== next.queuePosition ||
    prev.failed !== next.failed ||
    prev.fallbackStartedAtMs !== next.fallbackStartedAtMs ||
    prev.startedAtMs !== next.startedAtMs ||
    prev.completedAtMs !== next.completedAtMs ||
    prev.durationMs !== next.durationMs
  ) {
    return false
  }
  return !summaryNeedsItemsTiming(next) || sameReferenceItems(prev.items, next.items)
}

// Isolate the 1Hz wall-clock subscription to the summary label so an active
// processing fold and all of its expanded child cards do not re-render every second,
// and skip re-rendering on streaming item mutations when turn-level timing is known.
const ProcessingGroupSummaryText = memo(function ProcessingGroupSummaryText({
  items,
  isProcessingActive,
  isQueuedActive,
  queuePosition,
  failed,
  fallbackStartedAtMs,
  startedAtMs,
  completedAtMs,
  durationMs
}: ProcessingGroupSummaryTextProps): ReactNode {
  useUiLanguage()
  const nowMs = useWallClockNow(isProcessingActive && !isQueuedActive)
  const summary = isQueuedActive
    ? typeof queuePosition === 'number'
      ? chatCopy.queuedWaitingPosition(queuePosition)
      : chatCopy.queuedWaiting
    : processingStatusText({
        items,
        isActive: isProcessingActive,
        failed,
        nowMs,
        fallbackStartedAtMs,
        startedAtMs,
        completedAtMs,
        durationMs
      })
  return (
    <Typography component="span" variant="body2" noWrap sx={SUMMARY_TEXT_SX}>
      {summary}
    </Typography>
  )
}, processingSummaryPropsEqual)

export const ChatProcessingGroup = memo(function ChatProcessingGroup({
  items,
  focusRequest = null,
  onGoSettings,
  onOpenBackgroundJobs,
  onOpenAgentSession,
  onOpenLocalPath,
  onOpenWebUrl,
  onJumpToNotebookCell,
  onContentResize,
  cwd = '',
  isActive = false,
  queued = false,
  queuePosition,
  nested = false,
  failed: runFailed = false,
  settled = false,
  startedAtMs,
  completedAtMs,
  durationMs,
  loadPlanRun,
  onAuditPlanRun,
  auditPlanRunDisabled = false,
  onSteerNextRound,
  steerDisabled = false,
  onArchiveFindings,
  onOpenPlanStepSession
}: ChatProcessingGroupProps): ReactNode {
  useUiLanguage()
  const firstId = items[0]?.id
  const persistKey = firstId ? `${nested ? 'proc-nested' : 'proc'}:${firstId}` : undefined
  const [expanded, setExpanded] = usePersistedExpanded(persistKey, false)
  const [isExiting, setIsExiting] = useState(false)
  const [handledFocusNonce, setHandledFocusNonce] = useState(0)
  if (
    focusRequest &&
    focusRequest.nonce !== handledFocusNonce &&
    items.some((item) => item.id === focusRequest.itemId)
  ) {
    setHandledFocusNonce(focusRequest.nonce)
    setExpanded(true)
  }
  const [fallbackStartedAtMs] = useState(() => Date.now())
  const notifyContentResize = useCollapseResizeNotifier(onContentResize)
  const toggle = useCallback((): void => {
    setExpanded((value) => {
      if (value) setIsExiting(true)
      return !value
    })
    notifyContentResize()
  }, [notifyContentResize, setExpanded])
  const handleHeaderKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>): void => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        toggle()
      }
    },
    [toggle]
  )
  const handleExited = useCallback((): void => {
    setIsExiting(false)
    notifyContentResize()
  }, [notifyContentResize])
  const handleOpenAgentSession = useCallback(
    (item: AgentExecutionItem): void => {
      onOpenAgentSession?.(item)
    },
    [onOpenAgentSession]
  )
  const handleOpenLocalFile = useMemo(
    () => (onOpenLocalPath ? (path: string): void => onOpenLocalPath(path, 'file') : undefined),
    [onOpenLocalPath]
  )
  const isCollapsible = items.length > 0
  const shouldRenderBody = isCollapsible && (expanded || isExiting)
  const groupedItems = useMemo(
    () => (shouldRenderBody ? groupProcessingItems(items) : []),
    [items, shouldRenderBody]
  )
  const runningThinkingId = isActive && items.at(-1)?.role === 'thinking' ? items.at(-1)?.id : null
  const status = useMemo(
    () => processingGroupStatus(items, isActive, { settled }),
    [items, isActive, settled]
  )
  const isQueuedActive = isActive && queued
  const isProcessingActive = status === 'running'
  const failed = !isProcessingActive && runFailed

  return (
    <Box sx={GROUP_ROOT_SX}>
      <Box
        role={isCollapsible ? 'button' : 'status'}
        tabIndex={isCollapsible ? 0 : undefined}
        onClick={isCollapsible ? toggle : undefined}
        onKeyDown={isCollapsible ? handleHeaderKeyDown : undefined}
        aria-expanded={isCollapsible ? expanded : undefined}
        aria-label={
          isCollapsible
            ? expanded
              ? chatCopy.collapseProcessingDetails
              : chatCopy.expandProcessingDetails
            : undefined
        }
        sx={isCollapsible ? HEADER_COLLAPSIBLE_SX : HEADER_STATIC_SX}
      >
        {status ? (
          <Box sx={STATUS_WRAP_SX}>
            {isQueuedActive ? (
              <Box sx={QUEUED_BEACON_WRAP_SX}>
                <SessionBeaconDot kind="queued" sizePx={9} slot="chat-queued-beacon" />
              </Box>
            ) : isActive && isProcessingActive ? (
              <MetaBallsLoader size={30} />
            ) : (
              <StatusIndicator status={status} />
            )}
          </Box>
        ) : failed ? (
          <Box data-phi-processing-status-icon="interrupted" sx={INTERRUPTED_WRAP_SX}>
            <WarningIcon aria-hidden sx={WARNING_ICON_SX} />
          </Box>
        ) : null}
        <ProcessingGroupSummaryText
          items={items}
          isProcessingActive={isProcessingActive}
          isQueuedActive={isQueuedActive}
          queuePosition={queuePosition}
          failed={failed}
          fallbackStartedAtMs={fallbackStartedAtMs}
          startedAtMs={startedAtMs}
          completedAtMs={completedAtMs}
          durationMs={durationMs}
        />
        {isCollapsible ? (
          <ChevronRightIcon
            data-phi-outer-fold-chevron="true"
            sx={expanded ? CHEVRON_EXPANDED_SX : CHEVRON_COLLAPSED_SX}
          />
        ) : null}
      </Box>
      {shouldRenderBody ? (
        <Collapse
          in={expanded}
          unmountOnExit
          onEnter={notifyContentResize}
          onEntering={notifyContentResize}
          onEntered={notifyContentResize}
          onExit={notifyContentResize}
          onExiting={notifyContentResize}
          onExited={handleExited}
        >
          <TimelineRail active={isProcessingActive}>
            <Box sx={TIMELINE_LIST_SX}>
              {groupedItems.map((group) => {
                if (group.kind === 'tool-group') {
                  return (
                    <ToolGroupCard
                      key={group.key}
                      items={group.items}
                      cwd={cwd}
                      onJumpToNotebookCell={onJumpToNotebookCell}
                      onContentResize={onContentResize}
                    />
                  )
                }
                if (group.kind === 'processing-group') {
                  return (
                    <ChatProcessingGroup
                      key={group.key}
                      items={group.items}
                      onGoSettings={onGoSettings}
                      onOpenBackgroundJobs={onOpenBackgroundJobs}
                      onOpenAgentSession={onOpenAgentSession}
                      onOpenLocalPath={onOpenLocalPath}
                      onOpenWebUrl={onOpenWebUrl}
                      onJumpToNotebookCell={onJumpToNotebookCell}
                      onContentResize={onContentResize}
                      cwd={cwd}
                      loadPlanRun={loadPlanRun}
                      onAuditPlanRun={onAuditPlanRun}
                      auditPlanRunDisabled={auditPlanRunDisabled}
                      onSteerNextRound={onSteerNextRound}
                      steerDisabled={steerDisabled}
                      onArchiveFindings={onArchiveFindings}
                      onOpenPlanStepSession={onOpenPlanStepSession}
                      isActive={false}
                      nested
                      settled={group.settled === true}
                      startedAtMs={group.startedAtMs}
                      completedAtMs={group.completedAtMs}
                      durationMs={group.durationMs}
                    />
                  )
                }
                if (group.item.role === 'tool') {
                  return (
                    <ToolCallCard
                      key={group.key}
                      item={group.item}
                      cwd={cwd}
                      onJumpToNotebookCell={onJumpToNotebookCell}
                      onContentResize={onContentResize}
                    />
                  )
                }
                if (group.item.role === 'agent_execution') {
                  return (
                    <AgentExecutionCard
                      key={group.key}
                      item={group.item}
                      settled={settled}
                      onOpen={handleOpenAgentSession}
                    />
                  )
                }
                if (group.item.role === 'wrapper_plan') {
                  return <WrapperPlanCard key={group.key} item={group.item} />
                }
                if (group.item.role === 'workspace_changes') {
                  return (
                    <WorkspaceChangesCard
                      key={group.key}
                      item={group.item}
                      onOpenFile={handleOpenLocalFile}
                    />
                  )
                }
                if (group.item.role === 'presented_files') {
                  return (
                    <PresentedFilesCard
                      key={group.key}
                      item={group.item}
                      onOpenFile={handleOpenLocalFile}
                    />
                  )
                }
                if (group.item.role === 'ui_blocks') {
                  return <UiBlocksCard key={group.key} item={group.item} />
                }
                if (group.item.role === 'plan_review') {
                  return <PlanReviewCard key={group.key} item={group.item} cwd={cwd} />
                }
                if (group.item.role === 'plan_run') {
                  return (
                    <PlanRunRecord
                      key={group.key}
                      run={group.item.run}
                      cwd={cwd}
                      loadRun={loadPlanRun}
                      onAuditRun={onAuditPlanRun}
                      auditDisabled={auditPlanRunDisabled}
                      onSteerNextRound={onSteerNextRound}
                      steerDisabled={steerDisabled}
                      onArchiveFindings={onArchiveFindings}
                      onOpenStepSession={onOpenPlanStepSession}
                    />
                  )
                }
                return (
                  <ChatBubble
                    key={group.key}
                    message={group.item}
                    isThinkingRunning={group.item.id === runningThinkingId}
                    isAssistantStreaming={
                      isActive &&
                      group.item.role === 'assistant' &&
                      items[items.length - 1]?.id === group.item.id
                    }
                    showAssistantActions={false}
                    onGoSettings={onGoSettings}
                    onOpenBackgroundJobs={onOpenBackgroundJobs}
                    onOpenLocalPath={onOpenLocalPath}
                    onOpenWebUrl={onOpenWebUrl}
                    onContentResize={onContentResize}
                    cwd={cwd}
                  />
                )
              })}
            </Box>
            <Box sx={COLLAPSE_FOOTER_SX}>
              <IconButton
                size="small"
                aria-label={chatCopy.collapseProcessingDetails}
                title={chatCopy.collapseProcessingDetails}
                onClick={toggle}
                sx={COLLAPSE_BTN_SX}
              >
                <ExpandLessIcon fontSize="small" />
              </IconButton>
            </Box>
          </TimelineRail>
        </Collapse>
      ) : null}
    </Box>
  )
}, processingGroupPropsEqual)
