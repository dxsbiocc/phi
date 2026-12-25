import { chatCopy } from '../../features/chat/lib/chatCopy'
import { useUiLanguage } from '../../lib/i18n'
import { Box, Button, IconButton, Typography } from '@mui/material'
import {
  historyAnchorScrollTop,
  type ChatHistoryPagingControls
} from '../../features/chat/lib/historyPagingUi'
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react'
import { type LocalPathKind } from '../MarkdownContent'
import AgentExecutionCard from '../AgentExecutionCard'
import ToolCallCard from '../ToolCallCard'
import ToolGroupCard from '../ToolGroupCard'
import { WrapperPlanCard } from '../../features/wrapper/components/WrapperPlanCard'
import { WorkspaceChangesCard } from '../../features/chat/components/WorkspaceChangesCard'
import { PresentedFilesCard } from '../../features/chat/components/PresentedFilesCard'
import { UiBlocksCard } from '../../features/chat/components/UiBlocks/UiBlocksCard'
import type { PlanRunState, PlanRunTimelineStepSnapshot } from '../../../../shared/planRunTypes'
import type { SaveEmpiricalMemoryInput } from '../../../../shared/projectMemoryTypes'
import { PlanTranscriptCard, type PlanTranscriptItem } from './PlanTranscriptCard'
import {
  planStepSessionTitle,
  resolvePlanStepExecutionItem
} from '../../features/workspace/lib/subagentTabs'
import { PhiIcons } from '../../icons'
import { chatContentMaxWidth } from '../../layout'
import { agentExecutionItemById } from '../../lib/agentRunsOverview'
import {
  EMPTY_ROW_HEIGHTS,
  EMPTY_STRING_SET,
  USER_RESIZE_AUTO_SCROLL_SUPPRESSION_MS,
  isNearMessagesBottom,
  mergeVirtualRowHeights,
  messageMarkerFollowInput,
  messagesCanScroll,
  pruneVirtualRowHeights,
  reuseEqualVisibleIdSet,
  scrollMessagesElementToBottom,
  type MessageScrollMarker
} from '../../lib/chatListMemo'
import { virtualListScrollTop } from '../../lib/virtualWindow'
import { timestampMs, type ProcessingItem, type RenderGroup } from '../../lib/chatRenderGroups'
import { shouldCommitChatRowHeight, shouldFollowLatestContent } from '../../lib/chatScrollFollow'
import {
  chatVirtualMinimumRowCount,
  createChatVirtualRowOrder,
  createChatMeasuredVirtualWindowIndex,
  normalizedChatVirtualRowHeight,
  resolveMeasuredChatVirtualWindow,
  type ChatVirtualViewport
} from '../../lib/chatVirtualization'
import { useLostAgentRunsStore } from '../../stores/lostAgentRunsStore'
import { todoProgress } from '../../lib/todoPanel'
import {
  projectChatTranscript,
  projectedRenderGroupAt
} from '../../features/chat/lib/chatTranscriptProjection'
import type { AgentExecutionItem, ChatItem, NotebookCellJumpTarget } from '../../types'
import {
  chatTranscriptItems,
  materializeChatTranscript,
  type ChatTranscriptSource
} from '../../features/chat/lib/chatTranscriptSource'
import { ExpandedStateProvider } from '../../lib/ExpandedStateProvider'
import type { TabViewStateStore } from '../../lib/tabViewState'
import { ChatBubble } from './ChatBubble'
import { ChatProcessingGroup } from './ChatProcessingGroup'
import ChatStatusDock from './ChatStatusDock'
import { ChatVirtualRowShell, type ChatVirtualRowDynamicProps } from './ChatVirtualRowShell'
import { useSearchJumpScroll } from '../../lib/useSearchJumpScroll'
import { type UserMessageRetryTarget } from './ChatUserMessage'
import { type ChatContentResizeOptions } from './useCollapseResizeNotifier'
import { type OlderKernelBusyContext } from '../../features/chat/components/OlderKernelBusyCard'
import { resolveOlderKernelRowMeta } from '../../features/chat/lib/chatTimelineNotices'

const JumpToLatestIcon = PhiIcons.action.expand
const EMPTY_PROCESSING_ITEMS: ProcessingItem[] = []

export type ChatMessageListProps = {
  messages: ChatTranscriptSource
  messagesContainerRef?: (node: HTMLDivElement | null) => void
  scrollResetKey?: string
  scrollPositionStore?: Map<string, number>
  tabViewStateStore?: TabViewStateStore
  isGenerating: boolean
  queuedRun?: { position?: number } | null
  awaitingUser?: boolean
  currentRunStartedAt?: string
  historyPaging?: ChatHistoryPagingControls
  historyPrependRevision?: number
  onEditUserMessage?: (message: UserMessageRetryTarget) => Promise<void> | void
  onRetryUserMessage?: (message: UserMessageRetryTarget) => Promise<void> | void
  onForkUserMessage?: (messageId: string) => void
  onGoSettings: () => void
  onOpenBackgroundJobs: () => void
  onOpenAgentSession?: (item: AgentExecutionItem, options?: { title?: string }) => void
  onOpenLocalPath?: (path: string, pathKind: LocalPathKind) => void
  onOpenWebUrl?: (url: string) => void
  onJumpToNotebookCell?: (target: NotebookCellJumpTarget) => void
  cwd?: string
  olderKernelSession?: Omit<OlderKernelBusyContext, 'cwd' | 'retryTarget'>
  /** Review id of the confirmation currently open above the composer. */
  openPlanReviewId?: string | null
  loadPlanRun?: (runId: string) => Promise<PlanRunState | null>
  onAuditPlanRun?: (prompt: string) => void
  auditPlanRunDisabled?: boolean
  onSteerNextRound?: (prompt: string) => void
  steerDisabled?: boolean
  onArchiveFindings?: (entries: readonly SaveEmpiricalMemoryInput[]) => Promise<number>
}

function isPlanTranscriptItem(item: ChatItem): item is PlanTranscriptItem {
  return item.role === 'plan_review' || item.role === 'plan_run'
}

const ChatMessageList = memo(function ChatMessageList({
  messages,
  messagesContainerRef,
  scrollResetKey,
  scrollPositionStore,
  tabViewStateStore,
  isGenerating,
  queuedRun = null,
  awaitingUser = false,
  currentRunStartedAt,
  historyPaging,
  historyPrependRevision,
  onEditUserMessage,
  onRetryUserMessage,
  onForkUserMessage,
  onGoSettings,
  onOpenBackgroundJobs,
  onOpenAgentSession,
  onOpenLocalPath,
  onOpenWebUrl,
  onJumpToNotebookCell,
  cwd = '',
  olderKernelSession,
  openPlanReviewId = null,
  loadPlanRun,
  onAuditPlanRun,
  auditPlanRunDisabled = false,
  onSteerNextRound,
  steerDisabled = false,
  onArchiveFindings
}: ChatMessageListProps): React.JSX.Element {
  const uiLanguage = useUiLanguage()
  const [scrollContainer, setScrollContainer] = useState<HTMLDivElement | null>(null)
  const [showJumpToLatest, setShowJumpToLatest] = useState(false)
  // Mirrors stickToBottomRef for the one place (the virtualCells memo below)
  // that needs to react to it during render — refs can't be read there, only
  // in effects/callbacks. The ref stays the source of truth for synchronous
  // reads (e.g. inside onMessagesContentResize) where waiting for a re-render
  // would be too late.
  const hasSavedScrollPosition =
    scrollResetKey !== undefined && scrollPositionStore?.has(scrollResetKey) === true
  const [isStuckToBottom, setIsStuckToBottom] = useState(!hasSavedScrollPosition)
  const stickToBottomRef = useRef(!hasSavedScrollPosition)
  const pendingRestoreTopRef = useRef<number | null>(null)
  const suppressAutoScrollUntilRef = useRef(0)
  const lastMessageMarkerRef = useRef<MessageScrollMarker | null>(null)
  const virtualListRef = useRef<HTMLDivElement | null>(null)
  const messagesRef = useRef(messages)
  const lostAgentRuns = useLostAgentRunsStore((state) => state.lost)
  const projectionOptions = {
    activeRun: isGenerating,
    awaitingUser,
    openPlanReviewId,
    lostAgentRuns
  }
  const [cachedProjection, setCachedProjection] = useState(() =>
    projectChatTranscript(null, messages, projectionOptions)
  )
  // Render-phase state adjustment preserves React's snapshot semantics; older
  // renders never mutate the cached groups or virtual item identity.
  const projection = projectChatTranscript(cachedProjection, messages, projectionOptions)
  if (projection !== cachedProjection) setCachedProjection(projection)
  const projectionRef = useRef(projection)
  projectionRef.current = projection
  const {
    runningAgents,
    todoSnapshot,
    todoRunState,
    virtualItems,
    userMessageStates,
    assistantForkAnchors,
    activeProcessingIndex,
    marker: currentMessageMarker
  } = projection
  const hasVisibleTodo = !!todoSnapshot && todoProgress(todoSnapshot).total > 0
  const hasBottomStatusPill = hasVisibleTodo || runningAgents.length > 0
  const sharedRowObserverRef = useRef<ResizeObserver | null>(null)
  const observedRowElementsRef = useRef<Map<string, HTMLDivElement>>(new Map())
  const historyAnchorRef = useRef<{
    key: string
    offset: number
    revision: number
    resetKey?: string
  } | null>(null)
  const elementToGroupKeyRef = useRef<WeakMap<Element, string>>(new WeakMap())
  const pendingRowHeightsRef = useRef<Record<string, number>>({})
  const rowHeightFrameRef = useRef<number | null>(null)
  const scrollResetKeyRef = useRef(scrollResetKey)
  const seenScrollResetKeyRef = useRef(scrollResetKey)
  const handleDisableStickToBottom = useCallback((): void => {
    stickToBottomRef.current = false
    setIsStuckToBottom(false)
  }, [])
  const highlightedGroupKey = useSearchJumpScroll({
    scrollContainer,
    projection,
    onDisableStickToBottom: handleDisableStickToBottom,
    historyPaging
  })

  useLayoutEffect(() => {
    scrollResetKeyRef.current = scrollResetKey
    if (seenScrollResetKeyRef.current !== scrollResetKey) {
      seenScrollResetKeyRef.current = scrollResetKey
      pendingRowHeightsRef.current = {}
      if (rowHeightFrameRef.current !== null) {
        window.cancelAnimationFrame(rowHeightFrameRef.current)
        rowHeightFrameRef.current = null
      }
    }
  }, [scrollResetKey])
  const virtualizationEnabledRef = useRef(false)
  const visibleRowKeysRef = useRef<ReadonlySet<string>>(EMPTY_STRING_SET)
  const validRowKeysRef = useRef<Pick<ReadonlySet<string>, 'has'>>(EMPTY_STRING_SET)
  const currentMessageMarkerRef = useRef(currentMessageMarker)
  useLayoutEffect(() => {
    messagesRef.current = messages
    currentMessageMarkerRef.current = currentMessageMarker
  }, [currentMessageMarker, messages])
  const virtualRowOrder = useMemo(() => createChatVirtualRowOrder(virtualItems), [virtualItems])
  const validRowKeys = virtualRowOrder.rowIndexById

  const [virtualViewport, setVirtualViewport] = useState<ChatVirtualViewport>({
    scrollTop: scrollResetKey !== undefined ? (scrollPositionStore?.get(scrollResetKey) ?? 0) : 0,
    viewportHeight: 0
  })
  const [virtualRowHeightState, setVirtualRowHeightState] = useState<{
    resetKey: string | undefined
    heights: Record<string, number>
  }>({ resetKey: scrollResetKey, heights: EMPTY_ROW_HEIGHTS })
  const virtualRowHeights = useMemo(
    () =>
      virtualRowHeightState.resetKey === scrollResetKey
        ? pruneVirtualRowHeights(virtualRowHeightState.heights, validRowKeys)
        : EMPTY_ROW_HEIGHTS,
    [scrollResetKey, validRowKeys, virtualRowHeightState]
  )

  const virtualWindowIndex = useMemo(
    () => createChatMeasuredVirtualWindowIndex(virtualRowOrder, virtualRowHeights),
    [virtualRowOrder, virtualRowHeights]
  )
  // While stuck to the bottom, resolveMeasuredChatVirtualWindow forces the window to
  // include the last group before the scroll sync catches up with a new row.
  const virtualCells = useMemo(
    () => resolveMeasuredChatVirtualWindow(virtualWindowIndex, virtualViewport, isStuckToBottom),
    [isStuckToBottom, virtualWindowIndex, virtualViewport]
  )
  useLayoutEffect(() => {
    virtualizationEnabledRef.current = virtualItems.length >= chatVirtualMinimumRowCount
    visibleRowKeysRef.current = reuseEqualVisibleIdSet(
      visibleRowKeysRef.current,
      virtualCells.items
    )
    validRowKeysRef.current = validRowKeys
  }, [validRowKeys, virtualCells.items, virtualItems.length])

  const flushRowHeights = useCallback((): void => {
    rowHeightFrameRef.current = null
    const pending = pendingRowHeightsRef.current
    if (Object.keys(pending).length === 0) return
    pendingRowHeightsRef.current = {}
    const resetKey = scrollResetKeyRef.current
    const currentValidKeys = validRowKeysRef.current
    setVirtualRowHeightState((current) => {
      const base = current.resetKey === resetKey ? current.heights : EMPTY_ROW_HEIGHTS
      const nextHeights = mergeVirtualRowHeights(base, pending, currentValidKeys)
      if (current.resetKey === resetKey && nextHeights === base) return current
      return { resetKey, heights: nextHeights }
    })
  }, [])

  const queueRowHeight = useCallback(
    (groupKey: string, element: Element): void => {
      if (!element.isConnected) return
      if (
        !shouldCommitChatRowHeight({
          virtualizationEnabled: virtualizationEnabledRef.current,
          rowInWindow: visibleRowKeysRef.current.has(groupKey)
        })
      ) {
        return
      }
      const height = normalizedChatVirtualRowHeight(element.getBoundingClientRect().height)
      if (pendingRowHeightsRef.current[groupKey] === height) return
      pendingRowHeightsRef.current[groupKey] = height
      if (rowHeightFrameRef.current !== null) return
      rowHeightFrameRef.current = window.requestAnimationFrame(flushRowHeights)
    },
    [flushRowHeights]
  )

  const measureVirtualRow = useCallback(
    (groupKey: string, element: HTMLDivElement | null): void => {
      const previousElement = observedRowElementsRef.current.get(groupKey)
      if (previousElement === element) return
      if (previousElement) {
        sharedRowObserverRef.current?.unobserve(previousElement)
        elementToGroupKeyRef.current.delete(previousElement)
        observedRowElementsRef.current.delete(groupKey)
      }
      if (!element) {
        delete pendingRowHeightsRef.current[groupKey]
        return
      }

      elementToGroupKeyRef.current.set(element, groupKey)
      observedRowElementsRef.current.set(groupKey, element)
      if (typeof ResizeObserver !== 'undefined') {
        if (!sharedRowObserverRef.current) {
          sharedRowObserverRef.current = new ResizeObserver((entries) => {
            for (const entry of entries) {
              const entryKey = elementToGroupKeyRef.current.get(entry.target)
              if (entryKey !== undefined) queueRowHeight(entryKey, entry.target)
            }
          })
        }
        sharedRowObserverRef.current.observe(element)
      }
      queueRowHeight(groupKey, element)
    },
    [queueRowHeight]
  )

  useEffect(() => {
    const observedElements = observedRowElementsRef.current
    return () => {
      sharedRowObserverRef.current?.disconnect()
      sharedRowObserverRef.current = null
      observedElements.clear()
      elementToGroupKeyRef.current = new WeakMap()
      if (rowHeightFrameRef.current !== null) {
        window.cancelAnimationFrame(rowHeightFrameRef.current)
        rowHeightFrameRef.current = null
      }
    }
  }, [])

  const updateScrollState = useCallback(
    (node = scrollContainer): void => {
      if (!node) return
      const isNearBottom = isNearMessagesBottom(node)
      stickToBottomRef.current = isNearBottom
      setIsStuckToBottom(isNearBottom)
      setShowJumpToLatest(!isNearBottom && messagesCanScroll(node))

      const listTop = virtualListScrollTop(node, virtualListRef.current)
      const nextViewport = {
        scrollTop: Math.max(0, node.scrollTop - listTop),
        viewportHeight: node.clientHeight
      }
      setVirtualViewport((current) =>
        current.scrollTop === nextViewport.scrollTop &&
        current.viewportHeight === nextViewport.viewportHeight
          ? current
          : nextViewport
      )
    },
    [scrollContainer]
  )

  const scrollToLatest = useCallback(
    (behavior: ScrollBehavior = 'auto'): void => {
      if (!scrollContainer) return
      scrollMessagesElementToBottom(scrollContainer, behavior)
      stickToBottomRef.current = true
      setIsStuckToBottom(true)
      setShowJumpToLatest(false)
      if (scrollResetKey) scrollPositionStore?.delete(scrollResetKey)
    },
    [scrollContainer, scrollPositionStore, scrollResetKey]
  )

  const openAgentSession = useCallback(
    (itemId: string): void => {
      const item = agentExecutionItemById(chatTranscriptItems(messagesRef.current), itemId)
      if (item) onOpenAgentSession?.(item)
    },
    [onOpenAgentSession]
  )

  const onMessagesContentResize = useCallback(
    (options?: ChatContentResizeOptions): void => {
      if (!scrollContainer) return

      // Away from the tail, growing output stays below the fold. The one
      // exception is the reader collapsing or expanding something already in
      // view: keep that row from jumping under their cursor.
      if (!stickToBottomRef.current) {
        if (!options?.preserveScrollPosition) return
        suppressAutoScrollUntilRef.current = Date.now() + USER_RESIZE_AUTO_SCROLL_SUPPRESSION_MS
        updateScrollState(scrollContainer)
        return
      }

      if (Date.now() < suppressAutoScrollUntilRef.current) return
      scrollToLatest()
    },
    [scrollContainer, scrollToLatest, updateScrollState]
  )

  const handleMessagesContainerRef = useCallback(
    (node: HTMLDivElement | null): void => {
      setScrollContainer(node)
      messagesContainerRef?.(node)
    },
    [messagesContainerRef]
  )

  const rememberHistoryAnchor = useCallback((): void => {
    if (!scrollContainer || historyPrependRevision === undefined) return
    const boundary = scrollContainer.getBoundingClientRect()
    let nearest: { key: string; offset: number } | null = null
    for (const [key, row] of observedRowElementsRef.current) {
      if (!row.isConnected) continue
      const rect = row.getBoundingClientRect()
      if (rect.bottom <= boundary.top || rect.top >= boundary.bottom) continue
      const offset = rect.top - boundary.top
      if (!nearest || offset < nearest.offset) nearest = { key, offset }
    }
    historyAnchorRef.current = nearest
      ? { ...nearest, revision: historyPrependRevision, resetKey: scrollResetKey }
      : null
  }, [historyPrependRevision, scrollContainer, scrollResetKey])

  const handleMessagesScroll = useCallback((): void => {
    updateScrollState()
    if (historyPaging?.loading && historyAnchorRef.current) rememberHistoryAnchor()
    if (!scrollContainer || !scrollResetKey || !scrollPositionStore) return
    // Do not overwrite a saved scroll position with an intermediate 0 before restoration lands.
    if (pendingRestoreTopRef.current !== null) return
    if (stickToBottomRef.current) scrollPositionStore.delete(scrollResetKey)
    else scrollPositionStore.set(scrollResetKey, scrollContainer.scrollTop)
  }, [
    historyPaging?.loading,
    rememberHistoryAnchor,
    scrollContainer,
    scrollPositionStore,
    scrollResetKey,
    updateScrollState
  ])

  useLayoutEffect(() => {
    const anchor = historyAnchorRef.current
    if (!anchor || !scrollContainer) return
    if (
      anchor.resetKey !== scrollResetKey ||
      (anchor.revision === historyPrependRevision && !historyPaging?.loading)
    ) {
      // A cancelled/failed page or a different selection must not carry a
      // stale scroll anchor into a later unrelated authority restoration.
      historyAnchorRef.current = null
      return
    }
    if (anchor.revision === historyPrependRevision) return
    historyAnchorRef.current = null
    const rowIndex = virtualWindowIndex.rowIndexById.get(anchor.key) ?? -1
    if (rowIndex < 0) return
    const adjust = (): void => {
      const mounted = observedRowElementsRef.current.get(anchor.key)
      const viewportTop = scrollContainer.getBoundingClientRect().top
      const listPadding = virtualListRef.current
        ? Number.parseFloat(window.getComputedStyle(virtualListRef.current).paddingTop) || 0
        : 0
      const top = historyAnchorScrollTop({
        scrollTop: scrollContainer.scrollTop,
        desiredRowOffset: anchor.offset,
        mountedRowOffset: mounted ? mounted.getBoundingClientRect().top - viewportTop : undefined,
        virtualListTop: virtualListScrollTop(scrollContainer, virtualListRef.current) + listPadding,
        virtualRowOffset: virtualWindowIndex.offsetAt(rowIndex)
      })
      scrollContainer.scrollTo({ top, behavior: 'auto' })
      updateScrollState(scrollContainer)
    }
    // A prepended page is not a conversation switch. Keep the visible row,
    // including a measured correction after the virtual window moves to it.
    lastMessageMarkerRef.current = currentMessageMarker
    adjust()
    const expectedScroll = scrollContainer.scrollTop
    const frame = window.requestAnimationFrame(() => {
      // Don't fight a wheel/touch scroll made after the first correction.
      if (Math.abs(scrollContainer.scrollTop - expectedScroll) <= 2) adjust()
    })
    return () => window.cancelAnimationFrame(frame)
  }, [
    currentMessageMarker,
    historyPaging?.loading,
    historyPrependRevision,
    scrollContainer,
    scrollResetKey,
    updateScrollState,
    virtualWindowIndex
  ])

  const handleJumpToLatest = useCallback((): void => {
    scrollToLatest()
  }, [scrollToLatest])

  useLayoutEffect(() => {
    const savedTop = scrollResetKey ? scrollPositionStore?.get(scrollResetKey) : undefined
    const restorePosition = savedTop !== undefined
    lastMessageMarkerRef.current = restorePosition ? currentMessageMarkerRef.current : null
    stickToBottomRef.current = !restorePosition
    pendingRestoreTopRef.current = restorePosition ? savedTop : null
    suppressAutoScrollUntilRef.current = 0
    if (!scrollContainer) return undefined

    let frame2 = 0
    const frame = window.requestAnimationFrame(() => {
      if (restorePosition) {
        scrollContainer.scrollTop = savedTop
        setIsStuckToBottom(false)
        setVirtualViewport({ scrollTop: savedTop, viewportHeight: scrollContainer.clientHeight })
        updateScrollState(scrollContainer)
        // Second-frame alignment after restored expanded rows finish measuring real heights.
        frame2 = window.requestAnimationFrame(() => {
          if (pendingRestoreTopRef.current === savedTop) {
            scrollContainer.scrollTop = savedTop
            pendingRestoreTopRef.current = null
            setVirtualViewport({
              scrollTop: savedTop,
              viewportHeight: scrollContainer.clientHeight
            })
            updateScrollState(scrollContainer)
          }
        })
      } else {
        scrollToLatest()
      }
    })
    return () => {
      window.cancelAnimationFrame(frame)
      if (frame2) window.cancelAnimationFrame(frame2)
      const pendingTop = pendingRestoreTopRef.current
      pendingRestoreTopRef.current = null
      if (!scrollResetKey || !scrollPositionStore) return
      if (pendingTop !== null) {
        // Unmounted or re-triggered before rAF landed; preserve the original saved scrollTop.
        scrollPositionStore.set(scrollResetKey, pendingTop)
        return
      }
      if (stickToBottomRef.current) scrollPositionStore.delete(scrollResetKey)
      else scrollPositionStore.set(scrollResetKey, scrollContainer.scrollTop)
    }
  }, [scrollContainer, scrollPositionStore, scrollResetKey, scrollToLatest, updateScrollState])

  useEffect(() => {
    if (!scrollContainer) {
      lastMessageMarkerRef.current = currentMessageMarker
      return undefined
    }

    const previousMarker = lastMessageMarkerRef.current
    lastMessageMarkerRef.current = currentMessageMarker
    if (
      !shouldFollowLatestContent(
        messageMarkerFollowInput(previousMarker, currentMessageMarker, stickToBottomRef.current)
      )
    ) {
      return undefined
    }

    const frame = window.requestAnimationFrame(() => scrollToLatest())
    return () => window.cancelAnimationFrame(frame)
  }, [currentMessageMarker, scrollContainer, scrollToLatest])

  useEffect(() => {
    if (!scrollContainer || typeof ResizeObserver === 'undefined') {
      return undefined
    }

    const content = scrollContainer.firstElementChild
    if (!content) return undefined

    let frame: number | null = null
    const scheduleResize = (): void => {
      if (!stickToBottomRef.current) return
      if (frame !== null) {
        window.cancelAnimationFrame(frame)
      }
      frame = window.requestAnimationFrame(() => {
        frame = null
        onMessagesContentResize()
      })
    }
    const observer = new ResizeObserver(scheduleResize)
    observer.observe(content)

    return () => {
      if (frame !== null) {
        window.cancelAnimationFrame(frame)
      }
      observer.disconnect()
    }
  }, [onMessagesContentResize, scrollContainer])

  const handleOpenAgentExecution = useCallback(
    (item: AgentExecutionItem): void => {
      onOpenAgentSession?.(item)
    },
    [onOpenAgentSession]
  )
  const handleOpenPlanStepSession = useMemo(
    () =>
      onOpenAgentSession
        ? (step: PlanRunTimelineStepSnapshot, details: PlanRunState | null): void => {
            const item = resolvePlanStepExecutionItem(
              materializeChatTranscript(messagesRef.current),
              step,
              details
            )
            if (item) {
              onOpenAgentSession(item, { title: planStepSessionTitle(step, item.agentName) })
            }
          }
        : undefined,
    [onOpenAgentSession]
  )
  const handleOpenLocalFile = useMemo(
    () => (onOpenLocalPath ? (path: string): void => onOpenLocalPath(path, 'file') : undefined),
    [onOpenLocalPath]
  )

  const renderGroup = useCallback(
    (
      group: RenderGroup,
      absoluteIndex: number,
      rowState: ChatVirtualRowDynamicProps
    ): ReactNode => {
      if (group.kind === 'tool-group') {
        return (
          <ToolGroupCard
            items={group.items}
            cwd={cwd}
            onJumpToNotebookCell={onJumpToNotebookCell}
            onContentResize={onMessagesContentResize}
          />
        )
      }
      if (group.kind === 'processing-group') {
        const isActiveProcessingGroup = rowState.isActiveProcessing === true
        return (
          <ChatProcessingGroup
            items={group.items}
            onGoSettings={onGoSettings}
            onOpenBackgroundJobs={onOpenBackgroundJobs}
            onOpenAgentSession={onOpenAgentSession}
            onOpenLocalPath={onOpenLocalPath}
            onOpenWebUrl={onOpenWebUrl}
            onJumpToNotebookCell={onJumpToNotebookCell}
            onContentResize={onMessagesContentResize}
            cwd={cwd}
            loadPlanRun={loadPlanRun}
            onAuditPlanRun={onAuditPlanRun}
            auditPlanRunDisabled={auditPlanRunDisabled}
            onSteerNextRound={onSteerNextRound}
            steerDisabled={steerDisabled}
            onArchiveFindings={onArchiveFindings}
            onOpenPlanStepSession={handleOpenPlanStepSession}
            isActive={isActiveProcessingGroup}
            queued={rowState.isQueued === true}
            queuePosition={rowState.queuePosition}
            failed={group.failed === true}
            settled={group.settled === true}
            startedAtMs={(() => {
              if (!isActiveProcessingGroup) return group.startedAtMs
              const runStart = timestampMs(rowState.activeRunStartedAt)
              if (group.startedAtMs !== undefined && runStart !== null) {
                return Math.min(group.startedAtMs, runStart)
              }
              return group.startedAtMs ?? runStart ?? undefined
            })()}
            completedAtMs={group.completedAtMs}
            durationMs={group.durationMs}
          />
        )
      }
      if (group.item.role === 'tool') {
        return (
          <ToolCallCard
            item={group.item}
            cwd={cwd}
            onJumpToNotebookCell={onJumpToNotebookCell}
            onContentResize={onMessagesContentResize}
          />
        )
      }
      if (group.item.role === 'agent_execution') {
        return <AgentExecutionCard item={group.item} onOpen={handleOpenAgentExecution} />
      }
      if (group.item.role === 'wrapper_plan') {
        return <WrapperPlanCard item={group.item} />
      }
      if (group.item.role === 'workspace_changes') {
        return <WorkspaceChangesCard item={group.item} onOpenFile={handleOpenLocalFile} />
      }
      if (group.item.role === 'presented_files') {
        return <PresentedFilesCard item={group.item} onOpenFile={handleOpenLocalFile} />
      }
      if (group.item.role === 'ui_blocks') {
        return <UiBlocksCard item={group.item} />
      }
      if (isPlanTranscriptItem(group.item))
        return (
          <PlanTranscriptCard
            item={group.item}
            cwd={cwd}
            loadPlanRun={loadPlanRun}
            onAuditPlanRun={onAuditPlanRun}
            auditPlanRunDisabled={auditPlanRunDisabled}
            onSteerNextRound={onSteerNextRound}
            steerDisabled={steerDisabled}
            onArchiveFindings={onArchiveFindings}
            onOpenStepSession={handleOpenPlanStepSession}
          />
        )
      const olderKernelContext: OlderKernelBusyContext | undefined =
        group.item.role === 'error' && group.item.olderKernelBusy && olderKernelSession
          ? {
              ...olderKernelSession,
              cwd,
              ...resolveOlderKernelRowMeta(
                (i) => {
                  const g = projectedRenderGroupAt(projectionRef.current, i)
                  return g.kind === 'single' ? g.item : undefined
                },
                absoluteIndex,
                rowState.olderKernelRowCount ?? projectionRef.current.virtualItems.length
              )
            }
          : undefined
      return (
        <ChatBubble
          message={group.item}
          userMessageState={rowState.userMessageState}
          forkUserMessageId={rowState.forkUserMessageId}
          isAssistantStreaming={rowState.isAssistantStreaming === true}
          onEditUserMessage={onEditUserMessage}
          onRetryUserMessage={onRetryUserMessage}
          onForkUserMessage={onForkUserMessage}
          onGoSettings={onGoSettings}
          onOpenBackgroundJobs={onOpenBackgroundJobs}
          onOpenLocalPath={onOpenLocalPath}
          onOpenWebUrl={onOpenWebUrl}
          onContentResize={onMessagesContentResize}
          cwd={cwd}
          olderKernelContext={olderKernelContext}
        />
      )
    },
    [
      cwd,
      loadPlanRun,
      onAuditPlanRun,
      auditPlanRunDisabled,
      onSteerNextRound,
      steerDisabled,
      onArchiveFindings,
      onEditUserMessage,
      onGoSettings,
      onOpenBackgroundJobs,
      onOpenAgentSession,
      onJumpToNotebookCell,
      onMessagesContentResize,
      onOpenLocalPath,
      onOpenWebUrl,
      onRetryUserMessage,
      onForkUserMessage,
      handleOpenAgentExecution,
      handleOpenPlanStepSession,
      handleOpenLocalFile,
      olderKernelSession
    ]
  )

  return (
    <Box
      sx={{
        flex: 1,
        minHeight: 0,
        minWidth: 0,
        position: 'relative',
        display: 'flex',
        flexDirection: 'column',
        // Let messages fade through the composer's top gutter instead of stopping above it.
        mb: -1.5,
        '@container phi-chat (max-width: 560px)': { mb: -1 }
      }}
    >
      {historyPaging ? (
        <Box
          sx={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            flexWrap: 'wrap',
            gap: 0.5,
            flexShrink: 0,
            px: 1
          }}
        >
          <Typography variant="caption" color="text.secondary" role="status">
            {historyPaging.loading
              ? chatCopy.loadingEarlierHistory
              : historyPaging.error
                ? historyPaging.invalidated
                  ? chatCopy.historyRestoreFailed
                  : chatCopy.historyPageRetry
                : historyPaging.invalidated
                  ? chatCopy.historyRestorePending
                  : historyPaging.blocked
                    ? chatCopy.historyAvailableDuringWork
                    : chatCopy.olderHistoryAvailable}
          </Typography>
          {!historyPaging.invalidated ? (
            <Button
              size="small"
              disabled={
                historyPaging.loading || (historyPaging.blockedOlder ?? historyPaging.blocked)
              }
              onClick={() => {
                rememberHistoryAnchor()
                historyPaging.onLoadOlder()
              }}
            >
              {chatCopy.loadEarlierHistory}
            </Button>
          ) : null}
          <Button
            size="small"
            disabled={historyPaging.loading || historyPaging.blocked}
            onClick={() => {
              rememberHistoryAnchor()
              historyPaging.onLoadAll()
            }}
          >
            {chatCopy.loadCompleteHistory}
          </Button>
        </Box>
      ) : null}
      <Box
        ref={handleMessagesContainerRef}
        onScroll={handleMessagesScroll}
        sx={{
          flex: 1,
          minHeight: 0,
          minWidth: 0,
          overflowY: 'auto',
          overflowX: 'hidden',
          maskImage: 'linear-gradient(to bottom, #000 calc(100% - 24px), transparent)',
          '@container phi-chat (max-width: 560px)': {
            maskImage: 'linear-gradient(to bottom, #000 calc(100% - 12px), transparent)'
          }
        }}
      >
        <Box
          ref={virtualListRef}
          sx={{
            maxWidth: `var(--phi-chat-content-max-width, ${chatContentMaxWidth}px)`,
            // Use the full chat container, including the scrollbar slot, like the composer.
            width: 'calc(100cqw - 2 * var(--phi-chat-gutter, 16px))',
            ml: `max(var(--phi-chat-gutter, 16px), calc((100cqw - var(--phi-chat-content-max-width, ${chatContentMaxWidth}px)) / 2))`,
            minWidth: 0,
            pt: 3,
            pb: hasBottomStatusPill ? 7.5 : isGenerating ? 6 : 3,
            '@container phi-chat (max-width: 560px)': {
              width: 'calc(100cqw - 2 * var(--phi-chat-compact-gutter, 8px))',
              ml: 'var(--phi-chat-compact-gutter, 8px)',
              pt: 1.5,
              pb: hasBottomStatusPill ? 7 : isGenerating ? 3 : 1.5
            }
          }}
        >
          {virtualCells.beforeHeight > 0 && (
            <Box aria-hidden="true" sx={{ height: virtualCells.beforeHeight }} />
          )}
          <ExpandedStateProvider scopeKey={scrollResetKey} store={tabViewStateStore}>
            {virtualCells.items.map(({ item, index }) => {
              const group = projectedRenderGroupAt(projection, index)
              const isActiveProcessing =
                group.kind === 'processing-group' && index === activeProcessingIndex
              const singleItem = group.kind === 'single' ? group.item : null
              const isOlderKernelRow =
                singleItem !== null &&
                singleItem.role === 'error' &&
                Boolean(singleItem.olderKernelBusy)
              return (
                <ChatVirtualRowShell
                  key={item.id}
                  group={group}
                  index={index}
                  uiLanguage={uiLanguage}
                  highlighted={highlightedGroupKey === group.key}
                  isActiveProcessing={isActiveProcessing}
                  isQueued={isActiveProcessing && Boolean(queuedRun)}
                  queuePosition={isActiveProcessing ? queuedRun?.position : undefined}
                  activeRunStartedAt={isActiveProcessing ? currentRunStartedAt : undefined}
                  isAssistantStreaming={
                    isGenerating &&
                    singleItem?.role === 'assistant' &&
                    index === virtualItems.length - 1
                  }
                  userMessageState={
                    singleItem?.role === 'user' ? userMessageStates.get(singleItem.id) : undefined
                  }
                  forkUserMessageId={
                    singleItem?.role === 'assistant'
                      ? assistantForkAnchors.get(singleItem.id)
                      : undefined
                  }
                  olderKernelRowCount={isOlderKernelRow ? virtualItems.length : undefined}
                  onMeasure={measureVirtualRow}
                  renderGroup={renderGroup}
                />
              )
            })}
          </ExpandedStateProvider>
          {virtualCells.afterHeight > 0 && (
            <Box aria-hidden="true" sx={{ height: virtualCells.afterHeight }} />
          )}
          {queuedRun && activeProcessingIndex < 0 && (
            <ChatProcessingGroup
              items={EMPTY_PROCESSING_ITEMS}
              isActive
              queued
              queuePosition={queuedRun.position}
              cwd={cwd}
              onGoSettings={onGoSettings}
              onOpenBackgroundJobs={onOpenBackgroundJobs}
              onOpenLocalPath={onOpenLocalPath}
              onOpenWebUrl={onOpenWebUrl}
            />
          )}
        </Box>
      </Box>
      {hasBottomStatusPill ? (
        <ChatStatusDock
          runs={runningAgents}
          todoSnapshot={todoSnapshot}
          todoRunState={todoRunState}
          onOpenSession={openAgentSession}
        />
      ) : null}
      {showJumpToLatest ? (
        <IconButton
          aria-label={chatCopy.goToLatestMessage}
          onClick={handleJumpToLatest}
          sx={{
            position: 'absolute',
            left: hasBottomStatusPill ? 'auto' : '50%',
            right: hasBottomStatusPill ? 16 : 'auto',
            bottom: 12,
            transform: hasBottomStatusPill ? 'none' : 'translateX(-50%)',
            width: 36,
            height: 36,
            zIndex: 2,
            color: 'primary.main',
            bgcolor: 'background.paper',
            border: 1,
            borderColor: 'divider',
            boxShadow: 2,
            '&:hover': {
              bgcolor: 'background.paper',
              borderColor: 'primary.main',
              boxShadow: 3
            }
          }}
        >
          <JumpToLatestIcon fontSize="small" />
        </IconButton>
      ) : null}
    </Box>
  )
})

export default ChatMessageList
