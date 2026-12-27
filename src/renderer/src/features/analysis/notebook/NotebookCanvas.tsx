import { analysisCopy } from '../lib/analysisUiCopy'
import { useUiLanguage } from '../../../lib/i18n'
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type DragEvent,
  type ReactNode
} from 'react'
import { Box, Button, Typography } from '@mui/material'

import type { SyntaxLanguage } from '../../../lib/syntaxHighlight'
import { PhiIcons, fileIconForPath } from '../../../icons'
import { hasLiveNotebookSession, isNotebookSessionRunnable } from '../lib/notebookSession'
import {
  acceptStagedNotebookCell,
  contextReferenceForSelectedCell,
  isNotebookAiPreviewCell,
  notebookCellsWithAiPreview,
  rejectStagedNotebookCell,
  shouldIgnoreNotebookAiRefactorShortcut,
  stageGeneratedNotebookCells,
  type NotebookAiPromptDraft
} from '../lib/notebookAiPromptDraft'
import type { NotebookCanvasProps, PendingKernelSwitch } from '../lib/notebookCanvasTypes'
import { notebookAiEmptyGenerationMessage, notebookAiPromptError } from '../lib/notebookAiErrors'
import {
  isNotebookCodeEditorShortcutTarget,
  isNotebookPromptShortcutTarget,
  isNotebookTextEntryShortcutTarget
} from '../lib/notebookShortcuts'
import { notebookAiGeneratedCellsFromResult } from '../lib/notebookAiGenerationResult'
import { notebookPromptContextReferences } from '../lib/notebookPromptReferences'
import { useNotebookAutoConnect } from '../lib/useNotebookAutoConnect'
import {
  clearNotebookCellOutput,
  deleteNotebookCell,
  insertNotebookCell,
  moveNotebookCell,
  updateNotebookCell,
  type NotebookCellType,
  type NotebookDocument
} from '../../../../../shared/notebookDocument'
import {
  buildNotebookAiContextOptions,
  documentCells,
  contextReferenceForFilePath,
  kernelAvailabilityColor,
  kernelAvailabilityLabel,
  localizedKernelDisplayName,
  kernelOptionLabel,
  compactPath,
  notebookKernelName,
  notebookLanguage,
  notebookOutline,
  resolveNotebookKernel,
  notebookSessionStateColor,
  notebookSessionStateLabel,
  notebookSyntaxLanguage,
  withNotebookKernel,
  type NotebookListEntry,
  type NotebookOutlineItem
} from '../lib/notebookViewModel'
import { normalizedNotebookVirtualRowHeight } from '../lib/notebookVirtualization'
import { queryVirtualWindowGeometry, virtualListScrollTop } from '../../../lib/virtualWindow'
import { notebookActiveVirtualOutlineId } from '../lib/notebookViewState'
import type { AnalysisNotebookContextReference, ModelOption } from '../../../types'
import { NotebookHeader } from '../components/NotebookHeader'
import { useNotebookSourceServices } from '../hooks/useNotebookSourceServices'
import { useNotebookAutosave } from '../hooks/useNotebookAutosave'
import { useNotebookViewState } from '../hooks/useNotebookViewState'
import { shouldPreserveNotebookDraftOnSave } from '../lib/notebookAutosave'
import NotebookAiPromptCell, {
  type NotebookAiPromptReferenceAddOptions
} from './NotebookAiPromptCell'
import NotebookAiPreviewActions from './NotebookAiPreviewActions'
import NotebookCell, { type CellPlacement } from './NotebookCell'
import NotebookFloatingActions, {
  notebookFloatingActionInset,
  type NotebookFloatingActionAnchor
} from './NotebookFloatingActions'
import NotebookInsertDock from './NotebookInsertDock'
import NotebookKernelSwitchDialog from './NotebookKernelSwitchDialog'
import NotebookScrollProgressRail from './NotebookScrollProgressRail'

const notebookSiblingSpacingSelector =
  '& > [data-phi-notebook-cell] + [data-phi-notebook-cell], & > [data-phi-notebook-cell] + [data-phi-notebook-ai-prompt-cell], & > [data-phi-notebook-ai-prompt-cell] + [data-phi-notebook-cell], & > [data-phi-notebook-cell] + [data-phi-notebook-ai-preview-actions], & > [data-phi-notebook-ai-preview-actions] + [data-phi-notebook-cell], & > [data-phi-notebook-ai-preview-actions] + [data-phi-notebook-ai-prompt-cell]'

const AddIcon = PhiIcons.action.add
const EMPTY_AI_CONTEXT_OPTIONS: AnalysisNotebookContextReference[] = []
function NotebookVirtualRowShell({
  cellId,
  index,
  onMeasure,
  children
}: {
  cellId: string
  index: number
  onMeasure: (cellId: string, element: HTMLDivElement | null) => void
  children: ReactNode
}): React.JSX.Element {
  const onRowRef = useCallback(
    (element: HTMLDivElement | null) => onMeasure(cellId, element),
    [cellId, onMeasure]
  )

  return (
    <Box
      ref={onRowRef}
      data-phi-notebook-virtual-row="true"
      data-phi-notebook-virtual-row-index={index}
      sx={{ pt: index === 0 ? 0 : 1.35 }}
    >
      {children}
    </Box>
  )
}

function EmptyNotebookState({
  notebooks,
  projectCwd,
  onSelectNotebook,
  onCreateNotebook
}: {
  notebooks: NotebookListEntry[]
  projectCwd?: string | null
  onSelectNotebook?: (notebook: NotebookListEntry) => void
  onCreateNotebook?: (cwd: string) => void
}): React.JSX.Element {
  useUiLanguage()
  const visibleNotebooks = notebooks.slice(0, 5)
  const canCreateNotebook = Boolean(projectCwd && onCreateNotebook)

  return (
    <Box
      data-phi-notebook-empty-state="true"
      sx={{
        border: 1,
        borderColor: 'divider',
        borderRadius: 2,
        px: 2,
        py: 3,
        color: 'text.secondary'
      }}
    >
      <Typography variant="body2">{analysisCopy.chooseNotebook}</Typography>
      {visibleNotebooks.length > 0 ? (
        <Box
          data-phi-notebook-empty-options="true"
          sx={{
            display: 'flex',
            flexDirection: 'column',
            gap: 0.75,
            mt: 2
          }}
        >
          {visibleNotebooks.map((notebook) => {
            const notebookIcon = fileIconForPath(notebook.path)
            const NotebookFileIcon = notebookIcon.Icon
            return (
              <Button
                key={notebook.id}
                data-phi-notebook-empty-select={notebook.path}
                variant="outlined"
                startIcon={
                  <NotebookFileIcon
                    data-phi-notebook-empty-select-icon={notebookIcon.materialIconName}
                    fontSize="small"
                    sx={{ color: notebookIcon.color }}
                  />
                }
                onClick={() => onSelectNotebook?.(notebook)}
                sx={{
                  justifyContent: 'flex-start',
                  minHeight: 36,
                  minWidth: 0,
                  textTransform: 'none',
                  color: 'text.primary'
                }}
              >
                <Box component="span" sx={{ minWidth: 0, textAlign: 'left' }}>
                  <Typography component="span" noWrap sx={{ display: 'block', fontWeight: 700 }}>
                    {compactPath(notebook.path)}
                  </Typography>
                  <Typography
                    component="span"
                    noWrap
                    sx={{ display: 'block', color: 'text.secondary', fontSize: '0.75rem' }}
                  >
                    {notebook.status}
                  </Typography>
                </Box>
              </Button>
            )
          })}
        </Box>
      ) : null}
      {canCreateNotebook ? (
        <Button
          data-phi-notebook-empty-create="true"
          variant={visibleNotebooks.length > 0 ? 'text' : 'outlined'}
          startIcon={<AddIcon fontSize="small" />}
          onClick={() => {
            if (projectCwd) onCreateNotebook?.(projectCwd)
          }}
          sx={{ mt: visibleNotebooks.length > 0 ? 1.25 : 2, textTransform: 'none' }}
        >
          {analysisCopy.newNotebook}
        </Button>
      ) : null}
    </Box>
  )
}

type ExternalStateChannel<T> = {
  get: () => T
  set: (next: T | ((current: T) => T)) => void
  subscribe: (listener: () => void) => () => void
}

function createExternalStateChannel<T>(initial: T): ExternalStateChannel<T> {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    get: () => value,
    set: (next) => {
      const resolved = typeof next === 'function' ? (next as (current: T) => T)(value) : next
      if (Object.is(resolved, value)) return
      value = resolved
      for (const listener of listeners) listener()
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
  }
}

const NotebookFloatingActionsHost = memo(function NotebookFloatingActionsHost({
  anchorChannel,
  ...props
}: Omit<ComponentProps<typeof NotebookFloatingActions>, 'anchor'> & {
  anchorChannel: ExternalStateChannel<NotebookFloatingActionAnchor>
}): React.JSX.Element {
  const anchor = useSyncExternalStore(anchorChannel.subscribe, anchorChannel.get, anchorChannel.get)
  return <NotebookFloatingActions {...props} anchor={anchor} />
})

const NotebookScrollProgressRailHost = memo(function NotebookScrollProgressRailHost({
  activeOutlineChannel,
  outline,
  onSelect
}: {
  activeOutlineChannel: ExternalStateChannel<string | null>
  outline: NotebookOutlineItem[]
  onSelect: (item: NotebookOutlineItem) => void
}): React.JSX.Element | null {
  const activeOutlineId = useSyncExternalStore(
    activeOutlineChannel.subscribe,
    activeOutlineChannel.get,
    activeOutlineChannel.get
  )
  return (
    <NotebookScrollProgressRail
      outline={outline}
      activeId={activeOutlineId ?? outline[0]?.id ?? null}
      onSelect={onSelect}
    />
  )
})

const NotebookCanvas = memo(function NotebookCanvas({
  activeNotebookPath,
  notebooks,
  notebookFile,
  initialDocument,
  isOpening,
  error,
  hideNotebookTabs,
  kernelDiagnostics,
  isLoadingKernels,
  kernelError,
  notebookSessionStatus,
  isStartingNotebookSession,
  notebookSessionError,
  executingCellId,
  cellExecutionError,
  availableNotebooks,
  projectCwd,
  viewStateStore,
  viewStateScope,
  onSaveNotebook,
  onSyncNotebookDraft,
  onNotebookDirtyChange,
  onStartNotebookSession,
  onStopNotebookSession,
  onRunNotebookCell,
  onStopNotebookCell,
  onCompleteNotebookCell,
  onFormatNotebookCell,
  onGenerateNotebookCode,
  onNotebookCodeGenerationProgress,
  aiModelOptions,
  aiDefaultModel,
  onPickContextFiles,
  onSelectNotebook,
  onCreateNotebook,
  onCloseNotebook,
  agentFocus
}: NotebookCanvasProps): React.JSX.Element {
  const uiLanguage = useUiLanguage()
  const [draftDocument, setDraftDocument] = useState<NotebookDocument | null>(initialDocument)
  const [draftNotebookPath, setDraftNotebookPath] = useState<string | null>(
    notebookFile?.path ?? null
  )
  const { autosave, saveState, saveError } = useNotebookAutosave({
    file: notebookFile,
    document: draftDocument,
    onSave: onSaveNotebook,
    enabled: !isOpening && draftNotebookPath === notebookFile?.path
  })
  const [selectedCellId, setSelectedCellId] = useState<string | null>(null)
  const [agentHighlightedCellId, setAgentHighlightedCellId] = useState<string | null>(null)
  const [aiPromptDraft, setAiPromptDraft] = useState<NotebookAiPromptDraft | null>(null)
  const [pendingKernelSwitch, setPendingKernelSwitch] = useState<PendingKernelSwitch | null>(null)
  const notebookCanvasRef = useRef<HTMLDivElement | null>(null)
  const scrollViewportRef = useRef<HTMLDivElement | null>(null)
  const virtualListRef = useRef<HTMLDivElement | null>(null)
  const scrollFrameRef = useRef<number | null>(null)
  const virtualRowElementsRef = useRef<Map<string, HTMLDivElement>>(new Map())
  const sharedRowResizeObserverRef = useRef<ResizeObserver | null>(null)
  const rowElementMetaRef = useRef<
    WeakMap<
      Element,
      { cellId: string; commit: (updates: Readonly<Record<string, number>>) => void }
    >
  >(new WeakMap())
  const pendingFallbackRowsRef = useRef<
    Map<
      string,
      { element: HTMLDivElement; commit: (updates: Readonly<Record<string, number>>) => void }
    >
  >(new Map())
  const fallbackMeasureScheduledRef = useRef(false)
  const notebookDocumentKey = notebookFile?.path ?? activeNotebookPath ?? null
  const previousNotebookDocumentKeyRef = useRef<string | null>(notebookDocumentKey)
  const latestDraftForFlushRef = useRef<{
    file: NonNullable<NotebookCanvasProps['notebookFile']>
    document: NotebookDocument
    sync: NonNullable<NotebookCanvasProps['onSyncNotebookDraft']>
  } | null>(null)
  const lastReportedDirtyRef = useRef<{ path: string; dirty: boolean } | null>(null)
  const [floatingActionAnchorChannel] = useState(() =>
    createExternalStateChannel<NotebookFloatingActionAnchor>({
      right: notebookFloatingActionInset,
      bottom: notebookFloatingActionInset
    })
  )
  const cells = useMemo(
    () => (draftDocument ? documentCells(draftDocument, executingCellId) : []),
    [draftDocument, executingCellId]
  )
  const hasAiPrompt = aiPromptDraft !== null
  // Context previews contain localized labels; update them without replacing notebook state.
  // Skip O(N^2) context extraction across all cell sources/outputs unless the AI prompt cell is open.
  const aiContextOptions = useMemo(() => {
    void uiLanguage
    return hasAiPrompt ? buildNotebookAiContextOptions(cells) : EMPTY_AI_CONTEXT_OPTIONS
  }, [cells, hasAiPrompt, uiLanguage])
  const insertCodeLanguage = draftDocument ? notebookSyntaxLanguage(draftDocument) : 'plain'
  const displayCells = useMemo(
    () => notebookCellsWithAiPreview(cells, aiPromptDraft, insertCodeLanguage),
    [aiPromptDraft, cells, insertCodeLanguage]
  )
  const { virtualViewport, virtualWindowIndex, recordRowHeights, captureViewState } =
    useNotebookViewState({
      store: viewStateStore,
      scope: viewStateScope ?? projectCwd ?? '',
      path: notebookDocumentKey,
      ready: Boolean(!isOpening && draftDocument && draftNotebookPath === notebookFile?.path),
      cells: displayCells,
      scrollViewportRef,
      virtualListRef
    })
  const virtualCells = useMemo(
    () =>
      queryVirtualWindowGeometry(virtualWindowIndex, virtualViewport, virtualWindowIndex.offsetAt),
    [virtualWindowIndex, virtualViewport]
  )
  const cellIndexById = virtualWindowIndex.rowIndexById
  const outline = useMemo(() => notebookOutline(displayCells), [displayCells])
  const virtualOutlineRows = useMemo(
    () =>
      outline.flatMap((item) => {
        const cellIndex = cellIndexById.get(item.cellId)
        return cellIndex === undefined ? [] : [{ id: item.id, cellIndex }]
      }),
    [cellIndexById, outline]
  )
  const [activeOutlineChannel] = useState(() =>
    createExternalStateChannel<string | null>(outline[0]?.id ?? null)
  )

  useEffect(() => {
    const virtualRowElements = virtualRowElementsRef.current
    const pendingFallbackRows = pendingFallbackRowsRef.current
    return () => {
      if (scrollFrameRef.current !== null) {
        window.cancelAnimationFrame(scrollFrameRef.current)
        scrollFrameRef.current = null
      }
      sharedRowResizeObserverRef.current?.disconnect()
      sharedRowResizeObserverRef.current = null
      virtualRowElements.clear()
      pendingFallbackRows.clear()
    }
  }, [])

  const syncVirtualViewport = captureViewState

  const findOutlineCellElement = useCallback((cellId: string): HTMLElement | null => {
    const observedRow = virtualRowElementsRef.current.get(cellId)
    if (observedRow) {
      const direct = observedRow.querySelector<HTMLElement>('[data-phi-notebook-cell-id]')
      if (direct?.dataset.phiNotebookCellId === cellId) return direct
    }
    const scrollViewport = scrollViewportRef.current
    if (!scrollViewport) return null
    const escaped =
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(cellId)
        : cellId.replace(/["\\]/g, '\\$&')
    return scrollViewport.querySelector<HTMLElement>(`[data-phi-notebook-cell-id="${escaped}"]`)
  }, [])

  const updateActiveOutline = useCallback(() => {
    const scrollViewport = scrollViewportRef.current
    if (!scrollViewport || outline.length === 0) {
      activeOutlineChannel.set(null)
      return
    }

    const isAtScrollEnd =
      scrollViewport.scrollTop + scrollViewport.clientHeight >= scrollViewport.scrollHeight - 8
    if (isAtScrollEnd) {
      const activeId = outline.at(-1)?.id ?? null
      activeOutlineChannel.set(activeId)
      return
    }

    if (virtualWindowIndex.enabled) {
      const listTop = virtualListScrollTop(scrollViewport, virtualListRef.current)
      const thresholdTop = Math.max(0, scrollViewport.scrollTop - listTop + 24)
      const activeId = notebookActiveVirtualOutlineId(
        virtualOutlineRows,
        virtualWindowIndex.offsetAt,
        thresholdTop,
        outline[0].id
      )
      activeOutlineChannel.set(activeId)
      return
    }

    const cellElementsById = new Map<string, HTMLElement>()
    for (const element of scrollViewport.querySelectorAll<HTMLElement>(
      '[data-phi-notebook-cell-id]'
    )) {
      const id = element.dataset.phiNotebookCellId
      if (id) cellElementsById.set(id, element)
    }
    let activeId = outline[0].id
    const thresholdTop = scrollViewport.scrollTop + 24
    for (const item of outline) {
      const element = cellElementsById.get(item.cellId)
      if (!element) continue
      if (element.offsetTop <= thresholdTop) {
        activeId = item.id
        continue
      }
      break
    }
    activeOutlineChannel.set(activeId)
  }, [activeOutlineChannel, outline, virtualOutlineRows, virtualWindowIndex])

  const scrollToNotebookCell = useCallback(
    (cellId: string, block: ScrollLogicalPosition): void => {
      const element = findOutlineCellElement(cellId)
      if (element) {
        element.scrollIntoView({ block, behavior: block === 'nearest' ? 'auto' : 'smooth' })
        return
      }
      if (!virtualWindowIndex.enabled) return
      const scrollViewport = scrollViewportRef.current
      const index = cellIndexById.get(cellId)
      if (!scrollViewport || index === undefined) return
      const listTop = virtualListScrollTop(scrollViewport, virtualListRef.current)
      const itemTop = virtualWindowIndex.offsetAt(index)
      const itemHeight = virtualWindowIndex.heightAt(index)
      const cellTop = listTop + itemTop
      const cellBottom = cellTop + itemHeight
      if (block === 'nearest') {
        const viewportTop = scrollViewport.scrollTop
        const viewportBottom = viewportTop + scrollViewport.clientHeight
        if (cellTop >= viewportTop && cellBottom <= viewportBottom) return
        const targetTop =
          cellTop < viewportTop ? cellTop : Math.max(0, cellBottom - scrollViewport.clientHeight)
        scrollViewport.scrollTo({ top: targetTop, behavior: 'auto' })
        return
      }
      const targetTop =
        block === 'center'
          ? cellTop - Math.max(0, (scrollViewport.clientHeight - itemHeight) / 2)
          : cellTop
      scrollViewport.scrollTo({ top: Math.max(0, targetTop), behavior: 'smooth' })
    },
    [cellIndexById, findOutlineCellElement, virtualWindowIndex]
  )

  const ensureSharedRowResizeObserver = useCallback((): ResizeObserver | null => {
    if (typeof ResizeObserver === 'undefined') return null
    if (sharedRowResizeObserverRef.current) return sharedRowResizeObserverRef.current
    sharedRowResizeObserverRef.current = new ResizeObserver((entries) => {
      const batches = new Map<
        (updates: Readonly<Record<string, number>>) => void,
        Record<string, number>
      >()
      for (const entry of entries) {
        const meta = rowElementMetaRef.current.get(entry.target)
        if (!meta) continue
        if (virtualRowElementsRef.current.get(meta.cellId) !== entry.target) continue
        const borderBoxHeight = entry.borderBoxSize?.[0]?.blockSize
        const rawHeight =
          typeof borderBoxHeight === 'number' && borderBoxHeight > 0
            ? borderBoxHeight
            : entry.contentRect.height
        const height = normalizedNotebookVirtualRowHeight(rawHeight)
        let batch = batches.get(meta.commit)
        if (!batch) {
          batch = {}
          batches.set(meta.commit, batch)
        }
        batch[meta.cellId] = height
      }
      for (const [commit, batch] of batches) {
        commit(batch)
      }
    })
    return sharedRowResizeObserverRef.current
  }, [])

  const measureVirtualRow = useCallback(
    (cellId: string, element: HTMLDivElement | null): void => {
      const existing = virtualRowElementsRef.current.get(cellId)
      if (existing === element) {
        if (element) {
          rowElementMetaRef.current.set(element, { cellId, commit: recordRowHeights })
        }
        return
      }
      if (existing) {
        sharedRowResizeObserverRef.current?.unobserve(existing)
        rowElementMetaRef.current.delete(existing)
        virtualRowElementsRef.current.delete(cellId)
        pendingFallbackRowsRef.current.delete(cellId)
      }
      if (!element) return

      virtualRowElementsRef.current.set(cellId, element)
      rowElementMetaRef.current.set(element, { cellId, commit: recordRowHeights })
      const observer = ensureSharedRowResizeObserver()
      if (observer) {
        observer.observe(element)
        return
      }
      // Headless fallback when ResizeObserver is unavailable.
      pendingFallbackRowsRef.current.set(cellId, { element, commit: recordRowHeights })
      if (!fallbackMeasureScheduledRef.current) {
        fallbackMeasureScheduledRef.current = true
        queueMicrotask(() => {
          fallbackMeasureScheduledRef.current = false
          const batches = new Map<
            (updates: Readonly<Record<string, number>>) => void,
            Record<string, number>
          >()
          for (const [id, item] of pendingFallbackRowsRef.current) {
            if (virtualRowElementsRef.current.get(id) !== item.element) continue
            const height = normalizedNotebookVirtualRowHeight(
              item.element.getBoundingClientRect().height
            )
            let batch = batches.get(item.commit)
            if (!batch) {
              batch = {}
              batches.set(item.commit, batch)
            }
            batch[id] = height
          }
          pendingFallbackRowsRef.current.clear()
          for (const [commit, batch] of batches) {
            commit(batch)
          }
        })
      }
    },
    [ensureSharedRowResizeObserver, recordRowHeights]
  )

  const updateNotebookScrollState = useCallback(() => {
    syncVirtualViewport()
    updateActiveOutline()
  }, [syncVirtualViewport, updateActiveOutline])

  // A pending frame may outlive a cell edit or file switch. Always read the
  // latest committed outline/index rather than the geometry that scheduled it.
  const updateNotebookScrollStateRef = useRef(updateNotebookScrollState)
  useLayoutEffect(() => {
    updateNotebookScrollStateRef.current = updateNotebookScrollState
  }, [updateNotebookScrollState])
  const scheduleNotebookScrollState = useCallback(() => {
    if (scrollFrameRef.current !== null) return
    scrollFrameRef.current = window.requestAnimationFrame(() => {
      scrollFrameRef.current = null
      updateNotebookScrollStateRef.current()
    })
  }, [])

  const handleNotebookScroll = useCallback(() => {
    captureViewState()
    scheduleNotebookScrollState()
  }, [captureViewState, scheduleNotebookScrollState])

  useEffect(() => {
    scheduleNotebookScrollState()
  }, [displayCells.length, scheduleNotebookScrollState, updateNotebookScrollState])

  const onSelectOutlineItem = useCallback(
    (item: NotebookOutlineItem): void => {
      scrollToNotebookCell(item.cellId, 'start')
      activeOutlineChannel.set(item.id)
    },
    [activeOutlineChannel, scrollToNotebookCell]
  )

  useEffect(() => {
    if (!agentFocus || !notebookFile) return
    if (
      agentFocus.path !== notebookFile.path &&
      agentFocus.relativePath !== notebookFile.relativePath
    ) {
      return
    }
    if (!cells.some((cell) => cell.id === agentFocus.cellId)) return

    const focusTimer = window.setTimeout(() => {
      setSelectedCellId(agentFocus.cellId)
      setAgentHighlightedCellId(agentFocus.cellId)
      scrollToNotebookCell(agentFocus.cellId, 'center')
    }, 0)
    const clearTimer = window.setTimeout(() => {
      setAgentHighlightedCellId((current) => (current === agentFocus.cellId ? null : current))
    }, 2600)

    return () => {
      window.clearTimeout(focusTimer)
      window.clearTimeout(clearTimer)
    }
  }, [agentFocus, cells, notebookFile, scrollToNotebookCell])

  useEffect(() => {
    const notebookChanged = previousNotebookDocumentKeyRef.current !== notebookDocumentKey
    previousNotebookDocumentKeyRef.current = notebookDocumentKey
    const notebookPath = notebookFile?.path ?? null
    let cancelled = false
    queueMicrotask(() => {
      if (!cancelled) {
        setDraftDocument((current) =>
          !notebookChanged &&
          shouldPreserveNotebookDraftOnSave(
            current,
            initialDocument,
            Boolean(
              notebookPath &&
              initialDocument &&
              autosave.isLocalSaveRevision(
                notebookPath,
                initialDocument.revision,
                notebookFile?.contentHash
              )
            )
          )
            ? current
            : initialDocument
        )
        setDraftNotebookPath(notebookPath)
        if (notebookChanged) {
          setSelectedCellId(null)
          setAiPromptDraft(null)
        }
      }
    })
    return () => {
      cancelled = true
    }
  }, [
    autosave,
    initialDocument,
    notebookDocumentKey,
    notebookFile?.contentHash,
    notebookFile?.path
  ])

  const liveProgressStateRef = useRef({ draftDocument, notebookFile })
  useLayoutEffect(() => {
    liveProgressStateRef.current = { draftDocument, notebookFile }
  })

  useEffect(() => {
    if (!onNotebookCodeGenerationProgress) return undefined
    return onNotebookCodeGenerationProgress((progress) => {
      const { draftDocument: currentDocument, notebookFile: currentFile } =
        liveProgressStateRef.current
      setAiPromptDraft((draft) => {
        if (
          !draft ||
          !currentDocument ||
          !draft.isGenerating ||
          draft.id !== progress.requestId ||
          progress.cells.length === 0
        ) {
          return draft
        }
        if (
          currentFile &&
          (progress.path
            ? progress.path !== currentFile.path
            : progress.relativePath !== currentFile.relativePath)
        ) {
          return draft
        }
        return {
          ...draft,
          stagedCells: stageGeneratedNotebookCells(currentDocument, draft, progress.cells),
          error: null,
          errorDetail: null
        }
      })
    })
  }, [onNotebookCodeGenerationProgress])

  useLayoutEffect(() => {
    if (
      !notebookFile ||
      !draftDocument ||
      !onSyncNotebookDraft ||
      draftNotebookPath !== notebookFile.path
    )
      return
    // Register local edits before a watcher/focus refresh can observe them.
    // The runtime debounces the backend synchronization, not this dirty guard.
    onSyncNotebookDraft(notebookFile, draftDocument)
  }, [draftDocument, draftNotebookPath, notebookFile, onSyncNotebookDraft])

  useEffect(() => {
    scheduleNotebookScrollState()
    const scrollViewport = scrollViewportRef.current
    if (!scrollViewport) return

    const content = scrollViewport.firstElementChild
    const resizeObserver =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(scheduleNotebookScrollState)
    resizeObserver?.observe(scrollViewport)
    if (content) resizeObserver?.observe(content)
    window.addEventListener('resize', scheduleNotebookScrollState)

    return () => {
      resizeObserver?.disconnect()
      window.removeEventListener('resize', scheduleNotebookScrollState)
    }
  }, [displayCells.length, outline.length, scheduleNotebookScrollState])

  useEffect(() => {
    const updateFloatingActionAnchor = (): void => {
      const canvas = notebookCanvasRef.current
      if (!canvas) return

      const rect = canvas.getBoundingClientRect()
      const nextAnchor = {
        right: Math.max(
          notebookFloatingActionInset,
          Math.round(window.innerWidth - rect.right + notebookFloatingActionInset)
        ),
        bottom: Math.max(
          notebookFloatingActionInset,
          Math.round(window.innerHeight - rect.bottom + notebookFloatingActionInset)
        )
      }
      floatingActionAnchorChannel.set((currentAnchor) =>
        currentAnchor.right === nextAnchor.right && currentAnchor.bottom === nextAnchor.bottom
          ? currentAnchor
          : nextAnchor
      )
    }

    let anchorRafId = 0
    const scheduleFloatingActionAnchor = (): void => {
      if (anchorRafId !== 0) return
      anchorRafId = window.requestAnimationFrame(() => {
        anchorRafId = 0
        updateFloatingActionAnchor()
      })
    }

    updateFloatingActionAnchor()
    const canvas = notebookCanvasRef.current
    const resizeObserver =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(scheduleFloatingActionAnchor)
    if (canvas) resizeObserver?.observe(canvas)
    window.addEventListener('resize', scheduleFloatingActionAnchor, { passive: true })

    return () => {
      if (anchorRafId !== 0) window.cancelAnimationFrame(anchorRafId)
      resizeObserver?.disconnect()
      window.removeEventListener('resize', scheduleFloatingActionAnchor)
    }
  }, [])

  const canRunCells = Boolean(
    notebookFile && draftDocument && onRunNotebookCell && !executingCellId
  )
  const {
    canUseCompletionProvider,
    formattingError,
    isFormattingNotebook,
    onCompleteCellSource,
    onFormatCellSource,
    onFormatNotebook
  } = useNotebookSourceServices({
    notebookFile,
    draftDocument,
    setDraftDocument,
    onCompleteNotebookCell,
    onFormatNotebookCell
  })
  const selectedKernel =
    draftDocument && kernelDiagnostics
      ? resolveNotebookKernel(draftDocument, kernelDiagnostics)
      : undefined
  const selectedKernelName =
    selectedKernel?.name ?? (draftDocument ? notebookKernelName(draftDocument) : '')
  const draftMatchesOpenNotebook = Boolean(notebookFile && draftNotebookPath === notebookFile.path)
  const autoConnectKey =
    notebookFile && draftDocument && draftMatchesOpenNotebook
      ? `${notebookFile.path}:${selectedKernelName || notebookLanguage(draftDocument)}`
      : null
  const { autoConnectKeyRef } = useNotebookAutoConnect({
    autoConnectKey,
    notebookFile,
    draftDocument: draftMatchesOpenNotebook ? draftDocument : null,
    onStartNotebookSession,
    requestedKernelName: selectedKernelName || undefined,
    kernelDiagnostics,
    isStartingNotebookSession,
    notebookSessionStatus,
    notebookSessionError
  })
  const sessionKernelDisplayName = localizedKernelDisplayName(
    notebookSessionStatus?.kernelName,
    notebookSessionStatus?.kernelDisplayName
  )
  const kernelLabel = draftDocument
    ? isNotebookSessionRunnable(notebookSessionStatus)
      ? (sessionKernelDisplayName ??
        notebookSessionStatus?.kernelName ??
        notebookLanguage(draftDocument))
      : `${notebookLanguage(draftDocument)} notebook`
    : analysisCopy.noNotebook
  const kernelStatusLabel = notebookSessionStatus
    ? notebookSessionStateLabel(notebookSessionStatus)
    : kernelAvailabilityLabel(
        draftDocument,
        kernelDiagnostics,
        Boolean(isLoadingKernels),
        kernelError
      )
  const kernelStatusColor = notebookSessionStatus
    ? notebookSessionStateColor(notebookSessionStatus)
    : kernelAvailabilityColor(kernelStatusLabel)
  const isDirty = Boolean(
    notebookFile && draftDocument && draftDocument.revision !== notebookFile.savedRevision
  )
  useLayoutEffect(() => {
    const path = notebookFile?.path
    return () => {
      const latest = latestDraftForFlushRef.current
      if (
        latest &&
        latest.file.path === path &&
        latest.document.revision !== latest.file.savedRevision
      ) {
        latest.sync(latest.file, latest.document)
      }
    }
  }, [notebookFile?.path])

  useLayoutEffect(() => {
    if (
      !notebookFile ||
      !draftDocument ||
      previousNotebookDocumentKeyRef.current !== notebookDocumentKey
    ) {
      return
    }
    latestDraftForFlushRef.current = onSyncNotebookDraft
      ? { file: notebookFile, document: draftDocument, sync: onSyncNotebookDraft }
      : null
    if (
      lastReportedDirtyRef.current?.path !== notebookFile.path ||
      lastReportedDirtyRef.current.dirty !== isDirty
    ) {
      lastReportedDirtyRef.current = { path: notebookFile.path, dirty: isDirty }
      onNotebookDirtyChange?.(notebookFile, isDirty)
    }
  }, [
    draftDocument,
    isDirty,
    notebookDocumentKey,
    notebookFile,
    onNotebookDirtyChange,
    onSyncNotebookDraft
  ])

  const saveNotebookDocument = useCallback(
    async (document: NotebookDocument): Promise<boolean> => {
      if (notebookFile && onSaveNotebook) {
        return autosave.saveNow(notebookFile, document)
      }
      return false
    },
    [autosave, notebookFile, onSaveNotebook]
  )
  const liveCellCallbackStateRef = useRef({
    draftDocument,
    cells,
    notebookFile,
    onRunNotebookCell,
    onStopNotebookCell,
    saveNotebookDocument
  })
  useLayoutEffect(() => {
    liveCellCallbackStateRef.current = {
      draftDocument,
      cells,
      notebookFile,
      onRunNotebookCell,
      onStopNotebookCell,
      saveNotebookDocument
    }
  }, [
    cells,
    draftDocument,
    notebookFile,
    onRunNotebookCell,
    onStopNotebookCell,
    saveNotebookDocument
  ])
  const onUpdateCellSource = useCallback((cellId: string, source: string): void => {
    setDraftDocument((document) =>
      document ? updateNotebookCell(document, cellId, { source }) : document
    )
  }, [])
  const onInsertCell = useCallback(
    async (
      cellId: string,
      placement: CellPlacement,
      cellType: Extract<NotebookCellType, 'code' | 'markdown'> = 'code'
    ): Promise<void> => {
      const { draftDocument: currentDocument, saveNotebookDocument: saveCurrent } =
        liveCellCallbackStateRef.current
      if (!currentDocument) return

      const index = currentDocument.cells.findIndex((cell) => cell.id === cellId)
      const nextDocument = insertNotebookCell(
        currentDocument,
        index + (placement === 'after' ? 1 : 0),
        {
          cellType,
          source: ''
        }
      )
      setDraftDocument(nextDocument)
      await saveCurrent(nextDocument)
    },
    []
  )
  const onInsertCellBefore = useCallback(
    (cellId: string, cellType?: Extract<NotebookCellType, 'code' | 'markdown'>) =>
      onInsertCell(cellId, 'before', cellType),
    [onInsertCell]
  )
  const onInsertCellAfter = useCallback(
    (cellId: string, cellType?: Extract<NotebookCellType, 'code' | 'markdown'>) =>
      onInsertCell(cellId, 'after', cellType),
    [onInsertCell]
  )
  const openAiPrompt = useCallback(
    (options: { mode?: 'insert' | 'refactor'; targetCellId?: string | null } = {}): void => {
      const mode = options.mode ?? 'insert'
      const requestedTargetCellId = options.targetCellId ?? null
      const targetIndex = requestedTargetCellId
        ? cells.findIndex((cell) => cell.id === requestedTargetCellId)
        : -1
      const targetCell = targetIndex >= 0 ? cells[targetIndex] : null
      if (mode === 'refactor' && !targetCell) return
      const targetCellId = mode === 'refactor' ? (targetCell?.id ?? null) : null

      const liveSelectedCellId =
        selectedCellId && cells.some((cell) => cell.id === selectedCellId) ? selectedCellId : null
      const afterCellId =
        mode === 'refactor' ? targetCellId : (liveSelectedCellId ?? cells.at(-1)?.id ?? null)
      const targetLanguage =
        mode === 'refactor' && targetCell?.type === 'markdown' ? 'markdown' : insertCodeLanguage
      const references =
        mode === 'refactor' && targetCell
          ? [contextReferenceForSelectedCell(targetCell, targetIndex)]
          : []

      setSelectedCellId(null)
      setAiPromptDraft({
        id: `phi-ai-${Date.now()}`,
        mode,
        afterCellId,
        targetCellId,
        prompt: '',
        language: targetLanguage,
        model: aiDefaultModel ?? null,
        references,
        stagedCells: [],
        isGenerating: false,
        error: null,
        errorDetail: null
      })
    },
    [aiDefaultModel, cells, insertCodeLanguage, selectedCellId]
  )
  const liveRefactorShortcutRef = useRef({
    aiIsGenerating: Boolean(aiPromptDraft?.isGenerating),
    cells,
    draftDocument,
    isOpening,
    notebookFile,
    openAiPrompt,
    selectedCellId
  })
  useLayoutEffect(() => {
    liveRefactorShortcutRef.current = {
      aiIsGenerating: Boolean(aiPromptDraft?.isGenerating),
      cells,
      draftDocument,
      isOpening,
      notebookFile,
      openAiPrompt,
      selectedCellId
    }
  })
  useEffect(() => {
    const handleNotebookAiRefactorShortcut = (event: KeyboardEvent): void => {
      if (!(event.metaKey || event.ctrlKey) || !event.shiftKey || event.key.toLowerCase() !== 'e') {
        return
      }
      const current = liveRefactorShortcutRef.current
      if (
        !current.draftDocument ||
        !current.notebookFile ||
        current.isOpening ||
        current.aiIsGenerating
      ) {
        return
      }
      if (shouldIgnoreNotebookAiRefactorShortcut(event.target)) return
      const liveSelectedCellId =
        current.selectedCellId && current.cells.some((cell) => cell.id === current.selectedCellId)
          ? current.selectedCellId
          : null
      if (!liveSelectedCellId) return

      event.preventDefault()
      event.stopPropagation()
      current.openAiPrompt({ mode: 'refactor', targetCellId: liveSelectedCellId })
    }

    document.addEventListener('keydown', handleNotebookAiRefactorShortcut, true)
    return () => {
      document.removeEventListener('keydown', handleNotebookAiRefactorShortcut, true)
    }
  }, [])
  const updateAiPrompt = (prompt: string): void => {
    setAiPromptDraft((draft) =>
      draft ? { ...draft, prompt, stagedCells: [], error: null, errorDetail: null } : draft
    )
  }
  const updateAiPromptLanguage = (language: SyntaxLanguage): void => {
    setAiPromptDraft((draft) =>
      draft ? { ...draft, language, stagedCells: [], error: null, errorDetail: null } : draft
    )
  }
  const updateAiPromptModel = (model: ModelOption | null): void => {
    setAiPromptDraft((draft) =>
      draft
        ? {
            ...draft,
            model,
            stagedCells: [],
            error: null,
            errorDetail: null
          }
        : draft
    )
  }
  const addAiPromptReference = (
    reference: AnalysisNotebookContextReference,
    options: NotebookAiPromptReferenceAddOptions = {}
  ): void => {
    setAiPromptDraft((draft) => {
      if (!draft) return draft
      const references = draft.references.some((item) => item.id === reference.id)
        ? draft.references
        : [...draft.references, reference]
      const token = `@${reference.name}`
      const prompt =
        options.prompt ??
        (/(?:^|\s)@$/.test(draft.prompt)
          ? draft.prompt.replace(
              /(?:^|\s)@$/,
              (match) => `${match.startsWith(' ') ? ' ' : ''}${token} `
            )
          : `${draft.prompt}${draft.prompt.endsWith(' ') || draft.prompt.length === 0 ? '' : ' '}${token} `)
      return { ...draft, references, prompt, stagedCells: [], error: null, errorDetail: null }
    })
  }
  const pickAiPromptContextFiles = async (): Promise<void> => {
    if (!onPickContextFiles) return
    const paths = await onPickContextFiles()
    for (const path of paths) {
      addAiPromptReference(contextReferenceForFilePath(path))
    }
  }
  const closeAiPrompt = (): void => {
    setAiPromptDraft(null)
  }
  const submitAiPrompt = async (): Promise<void> => {
    const draft = aiPromptDraft
    if (!draft || !draft.prompt.trim() || draft.isGenerating) return

    if (!notebookFile || !draftDocument || !onGenerateNotebookCode) {
      setAiPromptDraft((current) =>
        current?.id === draft.id
          ? {
              ...current,
              error: analysisCopy.notebookAiUnavailable,
              errorDetail: analysisCopy.notebookAiUnavailable,
              isGenerating: false
            }
          : current
      )
      return
    }

    setAiPromptDraft((current) =>
      current?.id === draft.id
        ? {
            ...current,
            isGenerating: true,
            stagedCells: [],
            error: null,
            errorDetail: null
          }
        : current
    )

    try {
      const prompt =
        draft.mode === 'refactor'
          ? analysisCopy.refactorRequest(draft.prompt.trim())
          : draft.prompt.trim()
      const result = await onGenerateNotebookCode(notebookFile, draftDocument, {
        prompt,
        language: draft.language,
        requestId: draft.id,
        model: draft.model
          ? { providerId: draft.model.providerId, modelId: draft.model.modelId }
          : undefined,
        afterCellId: draft.afterCellId,
        references: notebookPromptContextReferences(
          draft.prompt,
          [...draft.references, ...aiContextOptions],
          draft.mode === 'refactor' ? draft.targetCellId : undefined
        )
      })
      const generatedCells = notebookAiGeneratedCellsFromResult(result, draft.language)
      if (generatedCells.length === 0) {
        throw new Error(notebookAiEmptyGenerationMessage())
      }

      setAiPromptDraft((current) =>
        current?.id === draft.id
          ? {
              ...current,
              isGenerating: false,
              stagedCells: stageGeneratedNotebookCells(draftDocument, draft, generatedCells),
              error: null,
              errorDetail: null
            }
          : current
      )
    } catch (error) {
      const { message, detail } = notebookAiPromptError(error)
      setAiPromptDraft((current) =>
        current?.id === draft.id
          ? {
              ...current,
              isGenerating: false,
              stagedCells: [],
              error: message,
              errorDetail: detail
            }
          : current
      )
    }
  }
  const acceptAiPreviewCell = useCallback(
    async (previewId: string): Promise<void> => {
      const draft = aiPromptDraft
      if (!draft || draft.isGenerating || !draftDocument || draft.stagedCells.length === 0) return

      const { document: nextDocument, draft: nextDraft } = acceptStagedNotebookCell(
        draftDocument,
        draft,
        previewId
      )
      setDraftDocument(nextDocument)
      setAiPromptDraft((current) => (current?.id === draft.id ? nextDraft : current))
      await saveNotebookDocument(nextDocument)
    },
    [aiPromptDraft, draftDocument, saveNotebookDocument]
  )
  const acceptFirstAiPreviewCell = useCallback(async (): Promise<void> => {
    const previewId = aiPromptDraft?.stagedCells[0]?.previewId
    if (previewId) {
      await acceptAiPreviewCell(previewId)
    }
  }, [acceptAiPreviewCell, aiPromptDraft?.stagedCells])
  const rejectAiPreviewCell = useCallback((previewId: string): void => {
    setAiPromptDraft((current) => {
      if (!current || current.isGenerating) return current
      return rejectStagedNotebookCell(current, previewId)
    })
  }, [])
  const rejectAiPrompt = useCallback((): void => {
    setAiPromptDraft(null)
  }, [])
  const onAppendCell = async (
    cellType: Extract<NotebookCellType, 'code' | 'markdown'>
  ): Promise<void> => {
    if (!draftDocument) return

    const nextDocument = insertNotebookCell(draftDocument, draftDocument.cells.length, {
      cellType,
      source: ''
    })
    setDraftDocument(nextDocument)
    await saveNotebookDocument(nextDocument)
  }
  const onClearCellOutputs = useCallback((cellId: string): void => {
    setDraftDocument((document) =>
      document ? clearNotebookCellOutput(document, cellId) : document
    )
  }, [])
  const onDeleteCell = useCallback((cellId: string): void => {
    setDraftDocument((document) => (document ? deleteNotebookCell(document, cellId) : document))
  }, [])
  const onConvertCell = useCallback(
    (cellId: string, cellType: Extract<NotebookCellType, 'code' | 'markdown'>): void => {
      setDraftDocument((document) =>
        document ? updateNotebookCell(document, cellId, { cellType }) : document
      )
    },
    []
  )
  const onMoveCell = useCallback(
    (sourceCellId: string, targetCellId: string, placement: CellPlacement): void => {
      setDraftDocument((document) => {
        if (!document || sourceCellId === targetCellId) return document
        const sourceIndex = document.cells.findIndex((cell) => cell.id === sourceCellId)
        const targetIndex = document.cells.findIndex((cell) => cell.id === targetCellId)
        if (sourceIndex < 0 || targetIndex < 0) return document
        const targetInsertionIndex = targetIndex + (placement === 'after' ? 1 : 0)
        const adjustedInsertionIndex =
          sourceIndex < targetInsertionIndex ? targetInsertionIndex - 1 : targetInsertionIndex
        if (sourceIndex === adjustedInsertionIndex) return document
        return moveNotebookCell(document, sourceCellId, adjustedInsertionIndex)
      })
    },
    []
  )
  const onMoveAiPrompt = useCallback((targetCellId: string, placement: CellPlacement): void => {
    const currentCells = liveCellCallbackStateRef.current.cells
    const targetIndex = currentCells.findIndex((cell) => cell.id === targetCellId)
    if (targetIndex < 0) return
    const afterCellId =
      placement === 'after'
        ? targetCellId
        : targetIndex > 0
          ? currentCells[targetIndex - 1].id
          : null

    setAiPromptDraft((current) => {
      if (!current) return current
      if (current.mode === 'refactor') return current
      return current.afterCellId === afterCellId ? current : { ...current, afterCellId }
    })
  }, [])
  const onDragAiPrompt = (event: DragEvent<HTMLButtonElement>): void => {
    event.dataTransfer.setData('application/x-phi-notebook-ai-prompt', 'true')
    event.dataTransfer.effectAllowed = 'move'
  }
  const onSave = useCallback((): void => {
    if (notebookFile && draftDocument) {
      void saveNotebookDocument(draftDocument)
    }
  }, [draftDocument, notebookFile, saveNotebookDocument])
  const onAdvanceCell = useCallback((cellId: string): void => {
    const currentCells = liveCellCallbackStateRef.current.cells
    const nextCell = currentCells[currentCells.findIndex((cell) => cell.id === cellId) + 1]
    if (nextCell) setSelectedCellId(nextCell.id)
  }, [])
  const onRunCell = useCallback((cellId: string): void => {
    const {
      notebookFile: currentFile,
      draftDocument: currentDocument,
      onRunNotebookCell: run
    } = liveCellCallbackStateRef.current
    if (currentFile && currentDocument) {
      run?.(currentFile, currentDocument, cellId)
    }
  }, [])
  const liveKeyboardShortcutRef = useRef({
    canRunCells,
    cells,
    draftDocument,
    isDirty,
    isFormattingNotebook,
    isOpening,
    notebookFile,
    onFormatNotebook,
    onRunCell,
    onSave,
    scrollToNotebookCell,
    selectedCellId
  })
  useLayoutEffect(() => {
    liveKeyboardShortcutRef.current = {
      canRunCells,
      cells,
      draftDocument,
      isDirty,
      isFormattingNotebook,
      isOpening,
      notebookFile,
      onFormatNotebook,
      onRunCell,
      onSave,
      scrollToNotebookCell,
      selectedCellId
    }
  })
  useEffect(() => {
    const handleNotebookShortcut = (event: KeyboardEvent): void => {
      const current = liveKeyboardShortcutRef.current
      const canvas = notebookCanvasRef.current
      const target = event.target instanceof HTMLElement ? event.target : null
      if (
        !canvas ||
        !target ||
        !canvas.contains(target) ||
        !current.draftDocument ||
        !current.notebookFile
      ) {
        return
      }

      const key = event.key.toLowerCase()
      const mod = event.metaKey || event.ctrlKey
      if (mod && !event.shiftKey && !event.altKey && key === 's') {
        event.preventDefault()
        event.stopPropagation()
        if (current.isDirty && !current.isOpening) current.onSave()
        return
      }

      if (mod && event.shiftKey && !event.altKey && key === 'f') {
        if (
          isNotebookCodeEditorShortcutTarget(target) ||
          current.isOpening ||
          current.isFormattingNotebook
        ) {
          return
        }
        event.preventDefault()
        event.stopPropagation()
        void current.onFormatNotebook()
        return
      }

      if (
        (event.key === 'ArrowUp' || event.key === 'ArrowDown') &&
        !mod &&
        !event.altKey &&
        !event.shiftKey &&
        !event.isComposing &&
        !isNotebookTextEntryShortcutTarget(target)
      ) {
        const liveSelectedCellId =
          current.selectedCellId && current.cells.some((cell) => cell.id === current.selectedCellId)
            ? current.selectedCellId
            : null
        if (!liveSelectedCellId) return
        const selectedIndex = current.cells.findIndex((cell) => cell.id === liveSelectedCellId)
        const adjacentCell =
          current.cells[selectedIndex + (event.key === 'ArrowDown' ? 1 : -1)] ?? null
        event.preventDefault()
        event.stopPropagation()
        if (!adjacentCell) return
        setSelectedCellId(adjacentCell.id)
        current.scrollToNotebookCell(adjacentCell.id, 'nearest')
        return
      }

      if (key !== 'enter' || event.altKey || isNotebookPromptShortcutTarget(target)) return
      const runInPlace = mod && !event.shiftKey
      const runAndAdvance = event.shiftKey && !mod
      if (!runInPlace && !runAndAdvance) return

      const liveSelectedCellId =
        current.selectedCellId && current.cells.some((cell) => cell.id === current.selectedCellId)
          ? current.selectedCellId
          : null
      const selectedCell = current.cells.find((cell) => cell.id === liveSelectedCellId)
      if (!liveSelectedCellId || selectedCell?.type !== 'code' || !current.canRunCells) return

      event.preventDefault()
      event.stopPropagation()
      current.onRunCell(liveSelectedCellId)
      if (!runAndAdvance) return
      const nextCell =
        current.cells[current.cells.findIndex((cell) => cell.id === liveSelectedCellId) + 1]
      if (nextCell) setSelectedCellId(nextCell.id)
    }

    document.addEventListener('keydown', handleNotebookShortcut, true)
    return () => {
      document.removeEventListener('keydown', handleNotebookShortcut, true)
    }
  }, [])
  const onStopCell = useCallback((cellId: string): void => {
    const { notebookFile: currentFile, onStopNotebookCell: stop } = liveCellCallbackStateRef.current
    if (currentFile) {
      stop?.(currentFile, cellId)
    }
  }, [])
  const onKernelChange = async (kernelName: string): Promise<void> => {
    if (!kernelDiagnostics || !draftDocument || !notebookFile) return
    const kernel = kernelDiagnostics.kernels.find((candidate) => candidate.name === kernelName)
    if (!kernel) return
    const currentKernel = resolveNotebookKernel(draftDocument, kernelDiagnostics)
    const currentKernelName = currentKernel?.name ?? notebookKernelName(draftDocument)
    if (kernel.name === currentKernelName) return

    const hasCurrentLiveSession = hasLiveNotebookSession(notebookSessionStatus)
    const nextDocument = withNotebookKernel(draftDocument, kernel)
    setPendingKernelSwitch({
      file: notebookFile,
      currentKernelLabel: currentKernel ? kernelOptionLabel(currentKernel) : kernelLabel,
      nextKernelLabel: kernelOptionLabel(kernel),
      hasCurrentLiveSession,
      nextDocument,
      nextAutoConnectKey: `${notebookFile.path}:${kernel.name}`
    })
  }

  const confirmKernelSwitch = async (): Promise<void> => {
    const pending = pendingKernelSwitch
    if (!pending) return
    if (notebookFile?.path !== pending.file.path) {
      setPendingKernelSwitch(null)
      return
    }

    const nextKernel = kernelDiagnostics
      ? resolveNotebookKernel(pending.nextDocument, kernelDiagnostics)
      : null
    const nextDocument =
      draftDocument && nextKernel
        ? withNotebookKernel(draftDocument, nextKernel)
        : pending.nextDocument
    setDraftDocument(nextDocument)
    const saved = await autosave.saveNow(pending.file, nextDocument)
    if (saved === false) return

    setPendingKernelSwitch(null)
    autoConnectKeyRef.current = pending.nextAutoConnectKey

    if (pending.hasCurrentLiveSession) {
      if (onStopNotebookSession) {
        await onStopNotebookSession(pending.file)
      }
    }

    if (onStartNotebookSession) {
      await onStartNotebookSession(pending.file, nextDocument)
    }
  }
  const aiPromptCell = aiPromptDraft ? (
    <NotebookAiPromptCell
      mode={aiPromptDraft.mode}
      language={aiPromptDraft.language}
      codeLanguage={insertCodeLanguage}
      prompt={aiPromptDraft.prompt}
      references={aiPromptDraft.references}
      contextOptions={aiContextOptions}
      modelOptions={aiModelOptions ?? []}
      selectedModel={aiPromptDraft.model}
      isGenerating={aiPromptDraft.isGenerating}
      hasStagedCells={aiPromptDraft.stagedCells.length > 0}
      error={aiPromptDraft.error}
      errorDetail={aiPromptDraft.errorDetail}
      canPickContextFiles={Boolean(onPickContextFiles)}
      onSelect={() => setSelectedCellId(null)}
      onPromptChange={updateAiPrompt}
      onLanguageChange={updateAiPromptLanguage}
      onModelChange={updateAiPromptModel}
      onReferenceAdd={addAiPromptReference}
      onPickContextFiles={() => {
        void pickAiPromptContextFiles()
      }}
      onSubmit={submitAiPrompt}
      onAccept={() => {
        void acceptFirstAiPreviewCell()
      }}
      onReject={rejectAiPrompt}
      onCancel={closeAiPrompt}
      onDragStart={onDragAiPrompt}
    />
  ) : null
  const hasAiPreviewCells = Boolean(aiPromptDraft && aiPromptDraft.stagedCells.length > 0)
  const aiPromptSurface = hasAiPreviewCells && !aiPromptDraft?.isGenerating ? null : aiPromptCell

  return (
    <Box
      ref={notebookCanvasRef}
      sx={{
        flex: 1,
        minWidth: 0,
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        position: 'relative'
      }}
    >
      <NotebookHeader
        activeNotebookPath={activeNotebookPath}
        notebooks={notebooks}
        hideNotebookTabs={hideNotebookTabs}
        onSelectNotebook={onSelectNotebook}
        onCloseNotebook={onCloseNotebook}
      />
      <Box
        ref={scrollViewportRef}
        onScroll={handleNotebookScroll}
        sx={{
          flex: 1,
          minHeight: 0,
          overflowY: 'auto',
          px: { xs: 2, md: 4 },
          pt: { xs: 3.5, md: 3.75 },
          pb: 24
        }}
      >
        <Box
          sx={{
            maxWidth: 920,
            mx: 'auto',
            [notebookSiblingSpacingSelector]: {
              mt: 1.35
            }
          }}
        >
          {isOpening ? (
            <Typography data-testid="gui-e2e-notebook-opening" color="text.secondary">
              {analysisCopy.openingNotebook}
            </Typography>
          ) : null}
          {error || saveError ? (
            <Typography color="error.main" sx={{ mb: 2 }}>
              {error || saveError}
            </Typography>
          ) : null}
          {notebookSessionError ? (
            <Typography color="error.main" sx={{ mb: 2 }}>
              {notebookSessionError}
            </Typography>
          ) : null}
          {cellExecutionError ? (
            <Typography color="error.main" sx={{ mb: 2 }}>
              {cellExecutionError}
            </Typography>
          ) : null}
          {formattingError ? (
            <Typography color="warning.main" sx={{ mb: 2 }}>
              {formattingError}
            </Typography>
          ) : null}
          {!isOpening && cells.length > 0 && aiPromptDraft?.afterCellId === null
            ? aiPromptSurface
            : null}
          <Box ref={virtualListRef} data-phi-notebook-virtual-list="true">
            {!isOpening && virtualCells.beforeHeight > 0 ? (
              <Box
                aria-hidden="true"
                data-phi-notebook-virtual-spacer="before"
                sx={{ height: virtualCells.beforeHeight }}
              />
            ) : null}
            {!isOpening &&
              virtualCells.items.map(({ item: cell, index }) => {
                const isAiPreviewCell = isNotebookAiPreviewCell(cell.id, aiPromptDraft)
                return (
                  <NotebookVirtualRowShell
                    key={cell.id}
                    cellId={cell.id}
                    index={index}
                    onMeasure={measureVirtualRow}
                  >
                    {isAiPreviewCell &&
                    aiPromptDraft?.mode === 'refactor' &&
                    aiPromptDraft.isGenerating &&
                    aiPromptDraft.stagedCells[0]?.previewId === cell.id ? (
                      <Box sx={{ mb: 1.35 }}>{aiPromptSurface}</Box>
                    ) : null}
                    <NotebookCell
                      cell={cell}
                      cellNumber={index + 1}
                      editable={Boolean(draftDocument) && !isAiPreviewCell}
                      selected={selectedCellId === cell.id}
                      agentHighlighted={agentHighlightedCellId === cell.id}
                      provisional={isAiPreviewCell}
                      onSourceChange={isAiPreviewCell ? undefined : onUpdateCellSource}
                      onCompleteSource={
                        isAiPreviewCell || !canUseCompletionProvider
                          ? undefined
                          : onCompleteCellSource
                      }
                      onFormatSource={isAiPreviewCell ? undefined : onFormatCellSource}
                      onInsertBefore={isAiPreviewCell ? undefined : onInsertCellBefore}
                      onInsertAfter={isAiPreviewCell ? undefined : onInsertCellAfter}
                      onClearOutputs={isAiPreviewCell ? undefined : onClearCellOutputs}
                      onDeleteCell={isAiPreviewCell ? undefined : onDeleteCell}
                      onConvertCell={isAiPreviewCell ? undefined : onConvertCell}
                      onMoveCell={isAiPreviewCell ? undefined : onMoveCell}
                      onMoveAiPrompt={isAiPreviewCell ? undefined : onMoveAiPrompt}
                      onSelectCell={isAiPreviewCell ? undefined : setSelectedCellId}
                      onRunCell={isAiPreviewCell ? undefined : onRunCell}
                      onAdvanceCell={isAiPreviewCell ? undefined : onAdvanceCell}
                      onStopCell={isAiPreviewCell ? undefined : onStopCell}
                      canRunCells={canRunCells && !isAiPreviewCell}
                      notebookPath={notebookFile?.path}
                    />
                    {isAiPreviewCell ? (
                      <Box sx={{ mt: 1.35 }}>
                        <NotebookAiPreviewActions
                          isGenerating={Boolean(aiPromptDraft?.isGenerating)}
                          onAccept={() => {
                            void acceptAiPreviewCell(cell.id)
                          }}
                          onReject={() => rejectAiPreviewCell(cell.id)}
                        />
                      </Box>
                    ) : null}
                    {!isAiPreviewCell && aiPromptDraft?.afterCellId === cell.id ? (
                      <Box sx={{ mt: 1.35 }}>{aiPromptSurface}</Box>
                    ) : null}
                  </NotebookVirtualRowShell>
                )
              })}
            {!isOpening && virtualCells.afterHeight > 0 ? (
              <Box
                aria-hidden="true"
                data-phi-notebook-virtual-spacer="after"
                sx={{ height: virtualCells.afterHeight }}
              />
            ) : null}
          </Box>
          {!isOpening && cells.length === 0 && aiPromptDraft ? (aiPromptSurface ?? null) : null}
          {!isOpening && cells.length > 0 ? (
            <NotebookInsertDock
              disabled={!draftDocument}
              codeLanguage={insertCodeLanguage}
              onGenerateCode={openAiPrompt}
              onInsert={onAppendCell}
            />
          ) : null}
          {!isOpening && cells.length === 0 ? (
            draftDocument ? (
              <NotebookInsertDock
                codeLanguage={insertCodeLanguage}
                onGenerateCode={openAiPrompt}
                onInsert={onAppendCell}
              />
            ) : (
              <>
                <EmptyNotebookState
                  notebooks={availableNotebooks ?? notebooks}
                  projectCwd={projectCwd}
                  onSelectNotebook={onSelectNotebook}
                  onCreateNotebook={onCreateNotebook}
                />
                <NotebookInsertDock
                  disabled={!draftDocument}
                  codeLanguage={insertCodeLanguage}
                  onGenerateCode={openAiPrompt}
                  onInsert={onAppendCell}
                />
              </>
            )
          ) : null}
        </Box>
      </Box>
      <NotebookFloatingActionsHost
        anchorChannel={floatingActionAnchorChannel}
        hasDocument={Boolean(notebookFile && draftDocument)}
        isDirty={isDirty}
        saveState={saveState}
        isOpening={Boolean(isOpening)}
        isStartingNotebookSession={isStartingNotebookSession}
        notebookFile={notebookFile}
        notebookSessionStatus={notebookSessionStatus}
        kernelLabel={kernelLabel}
        kernelStatusLabel={kernelStatusLabel}
        kernelStatusColor={kernelStatusColor}
        draftDocument={draftDocument}
        kernelDiagnostics={kernelDiagnostics}
        onKernelChange={onKernelChange}
        onSave={onSave}
        onFormat={onFormatNotebook}
        isFormatting={isFormattingNotebook}
        onStopNotebookSession={onStopNotebookSession}
      />
      <NotebookKernelSwitchDialog
        pending={pendingKernelSwitch}
        onCancel={() => setPendingKernelSwitch(null)}
        onConfirm={() => {
          void confirmKernelSwitch()
        }}
      />
      <NotebookScrollProgressRailHost
        activeOutlineChannel={activeOutlineChannel}
        outline={outline}
        onSelect={onSelectOutlineItem}
      />
    </Box>
  )
})

export default NotebookCanvas
