import { useUiLanguage } from '../../lib/i18n'
import { Box, Divider, IconButton, Paper } from '@mui/material'
import type { SxProps, Theme } from '@mui/material/styles'
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject
} from 'react'
import { GoPaperAirplane } from 'react-icons/go'
import type { PromptImageInput } from '../../../../shared/promptImageTypes'
import type { SessionPermissionMode, WorkMode } from '../../../../shared/sessionMode'
import { PastedImagePreview } from '../../features/chat/components/PastedImagePreview'
import { usePastedImages } from '../../features/chat/hooks/usePastedImages'
import {
  PermissionModeSelector,
  WorkModeSelector
} from '../../features/plan/components/SessionModeSelector'
import type { ChatResourceMention } from '../../lib/chatResourceMentions'
import type {
  DirectoryListing,
  FileTreeEntry,
  ModelOption,
  PromptAgentSummary,
  SkillSummary,
  ThinkingLevel
} from '../../types'
import { pickDefaultModelOption } from '../../useModelSelection'
import { ComposerTextEditor, type ComposerTextEditorHandle } from './ComposerTextEditor'
import { PromptBarSparkles } from './PromptBarSparkles'
import { ModelSelectorControl } from './ChatComposerControls'
import { resolveThinkingSelection } from './composerThinkingLevel'
import { FileReferenceCards } from './FileReferenceCards'
import { SCROLL_UNROLL_TIMEOUT, ScrollUnrollUpTransition } from '../ScrollUnrollTransition'
import { InputAddControl, InputAddPanel } from './InputAddMenu'
import { InputFileReferenceMenu, type InputFileReferenceMenuState } from './InputFileReferenceMenu'
import {
  InputInvocationReferenceMenu,
  type InputInvocationReferenceCandidate,
  type InputInvocationReferenceMenuState
} from './InputInvocationReferenceMenu'
import { useComposerInteractions, type ComposerFileDropCallback } from './useComposerInteractions'
import {
  COMPOSER_ICON_SIZE,
  COMPOSER_STOP_MARK_SIZE,
  COMPACT_COMPOSER_CONTROL_SIZE,
  REGULAR_COMPOSER_ACTION_SIZE,
  composerSurfaceSx,
  resolveAutoCompactComposerWidth
} from './composerControlStyles'

const COMPOSER_ROOT_SX = { position: 'relative', width: '100%' } as const
const COMPOSER_OVERLAY_SX: SxProps<Theme> = {
  position: 'absolute',
  left: 0,
  right: 0,
  bottom: '100%',
  zIndex: (theme) => theme.zIndex.modal - 1,
  pointerEvents: 'none',
  '& > *': { pointerEvents: 'auto' }
}
const COMPOSER_STOP_MARK_SX = {
  width: COMPOSER_STOP_MARK_SIZE,
  height: COMPOSER_STOP_MARK_SIZE,
  borderRadius: '3px',
  bgcolor: 'currentColor',
  flexShrink: 0
} as const
const COMPOSER_STOP_MARK_STOPPING_SX = {
  ...COMPOSER_STOP_MARK_SX,
  '@keyframes phiComposerStoppingPulse': {
    '0%, 100%': { opacity: 1 },
    '50%': { opacity: 0.35 }
  },
  animation: 'phiComposerStoppingPulse 900ms ease-in-out infinite',
  '@media (prefers-reduced-motion: reduce)': { animation: 'none' }
} as const
const COMPOSER_HEADER_COMPACT_SX = { mx: -1.25, mt: -1.5, mb: 1.25 } as const
const COMPOSER_HEADER_REGULAR_SX = { mx: -2, mt: -1.5, mb: 1.25 } as const
const COMPOSER_TOOLBAR_BASE_SX = {
  display: 'flex',
  flexWrap: 'nowrap',
  alignItems: 'center',
  justifyContent: 'space-between',
  minWidth: 0,
  mt: 1
} as const
const COMPOSER_TOOLBAR_COMPACT_SX = { ...COMPOSER_TOOLBAR_BASE_SX, columnGap: 0.5 } as const
const COMPOSER_TOOLBAR_REGULAR_SX = { ...COMPOSER_TOOLBAR_BASE_SX, columnGap: 1 } as const
const COMPOSER_LEFT_GROUP_SX = {
  display: 'flex',
  alignItems: 'center',
  gap: 0.25,
  flexShrink: 0
} as const
const COMPOSER_DIVIDER_COMPACT_SX = { my: 0.75, mx: 0.125, borderColor: 'divider' } as const
const COMPOSER_DIVIDER_REGULAR_SX = { my: 0.75, mx: 0.25, borderColor: 'divider' } as const
const COMPOSER_RIGHT_GROUP_BASE_SX = {
  display: 'flex',
  alignItems: 'center',
  minWidth: 0,
  flexShrink: 1,
  overflow: 'hidden',
  ml: 'auto'
} as const
const COMPOSER_RIGHT_GROUP_COMPACT_SX = { ...COMPOSER_RIGHT_GROUP_BASE_SX, gap: 0.25 } as const
const COMPOSER_RIGHT_GROUP_REGULAR_SX = { ...COMPOSER_RIGHT_GROUP_BASE_SX, gap: 1 } as const

function buildComposerSubmitButtonSx(size: number, stopping = false): SxProps<Theme> {
  return {
    boxSizing: 'border-box',
    width: size,
    height: size,
    minWidth: size,
    minHeight: size,
    p: 0,
    flexShrink: 0,
    bgcolor: 'transparent',
    color: 'primary.main',
    transition: 'background-color 200ms',
    '&:hover': { bgcolor: 'action.hover' },
    '&.Mui-disabled': {
      bgcolor: 'transparent',
      color: stopping ? 'primary.main' : 'action.disabled',
      opacity: stopping ? 0.55 : 1
    }
  }
}

const COMPOSER_SUBMIT_COMPACT_SX = buildComposerSubmitButtonSx(COMPACT_COMPOSER_CONTROL_SIZE)
const COMPOSER_SUBMIT_REGULAR_SX = buildComposerSubmitButtonSx(REGULAR_COMPOSER_ACTION_SIZE)
const COMPOSER_SUBMIT_COMPACT_STOPPING_SX = buildComposerSubmitButtonSx(
  COMPACT_COMPOSER_CONTROL_SIZE,
  true
)
const COMPOSER_SUBMIT_REGULAR_STOPPING_SX = buildComposerSubmitButtonSx(
  REGULAR_COMPOSER_ACTION_SIZE,
  true
)

function useAutoCompactComposer(
  paperRef: RefObject<HTMLDivElement | null>,
  compact: boolean,
  hasAccessory: boolean
): boolean {
  const [autoCompact, setAutoCompact] = useState(false)
  useLayoutEffect(() => {
    if (compact) return undefined
    const paper = paperRef.current
    if (!paper) return undefined
    const syncWidth = (width: number): void => {
      if (width > 0) {
        setAutoCompact((prev) => resolveAutoCompactComposerWidth(width, prev, hasAccessory))
      }
    }
    syncWidth(paper.offsetWidth)
    if (typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0]
      if (!entry) return
      const borderWidth = entry.borderBoxSize?.[0]?.inlineSize
      const measuredWidth =
        typeof borderWidth === 'number' && borderWidth > 0
          ? borderWidth
          : paper.offsetWidth || entry.contentRect.width
      syncWidth(measuredWidth)
    })
    observer.observe(paper)
    return () => observer.disconnect()
  }, [compact, hasAccessory, paperRef])
  return compact || autoCompact
}

function useComposerAddMenu(
  surfaceRef: RefObject<HTMLDivElement | null>,
  disabled: boolean,
  onOpenAddMenu?: () => void
): {
  open: boolean
  panelId: string
  panelRef: RefObject<HTMLDivElement | null>
  buttonRef: RefObject<HTMLButtonElement | null>
  toggle: () => void
  close: () => void
} {
  const panelId = useId()
  const [open, setOpen] = useState(false)
  const [prevDisabled, setPrevDisabled] = useState(disabled)
  if (disabled !== prevDisabled) {
    setPrevDisabled(disabled)
    if (disabled && open) setOpen(false)
  }
  const panelRef = useRef<HTMLDivElement | null>(null)
  const buttonRef = useRef<HTMLButtonElement | null>(null)
  const close = useCallback(() => setOpen(false), [])
  const toggle = useCallback(() => {
    if (disabled) return
    const next = !open
    setOpen(next)
    if (next) onOpenAddMenu?.()
  }, [disabled, onOpenAddMenu, open])

  useEffect(() => {
    if (!open || disabled) return undefined
    const handleDocumentMouseDown = (event: MouseEvent): void => {
      const target = event.target
      if (!(target instanceof Node)) return
      if (panelRef.current?.contains(target)) return
      if (buttonRef.current?.contains(target)) return
      close()
    }
    document.addEventListener('mousedown', handleDocumentMouseDown, true)
    return () => document.removeEventListener('mousedown', handleDocumentMouseDown, true)
  }, [close, disabled, open])

  useEffect(() => {
    const form = surfaceRef.current?.closest('form')
    if (!form) return undefined
    form.addEventListener('submit', close)
    return () => form.removeEventListener('submit', close)
  }, [close, surfaceRef])

  return { open: open && !disabled, panelId, panelRef, buttonRef, toggle, close }
}

const MemoizedModelSelectorControl = memo(ModelSelectorControl)

const ComposerSubmitButton = memo(function ComposerSubmitButton({
  showStop,
  isStopping = false,
  compact,
  sendDisabled,
  sendLabel,
  stopLabel,
  stopTitle,
  stoppingLabel,
  markHomeSend,
  onStop
}: {
  showStop: boolean
  isStopping?: boolean
  compact: boolean
  sendDisabled: boolean
  sendLabel: string
  stopLabel: string
  stopTitle: string
  stoppingLabel?: string
  markHomeSend: boolean
  onStop?: () => void
}): React.JSX.Element {
  const actionControlSize = compact ? COMPACT_COMPOSER_CONTROL_SIZE : REGULAR_COMPOSER_ACTION_SIZE
  const stopping = showStop && isStopping
  const activeStopLabel = stopping ? stoppingLabel || stopLabel : stopLabel
  const activeStopTitle = stopping ? stoppingLabel || stopTitle : stopTitle
  const buttonSx = stopping
    ? compact
      ? COMPOSER_SUBMIT_COMPACT_STOPPING_SX
      : COMPOSER_SUBMIT_REGULAR_STOPPING_SX
    : compact
      ? COMPOSER_SUBMIT_COMPACT_SX
      : COMPOSER_SUBMIT_REGULAR_SX
  return (
    <IconButton
      type={showStop ? 'button' : 'submit'}
      onClick={showStop && !stopping ? onStop : undefined}
      disabled={stopping || (!showStop && sendDisabled)}
      aria-label={showStop ? activeStopLabel : sendLabel}
      title={showStop ? activeStopTitle : undefined}
      data-phi-composer-action={stopping ? 'stopping' : showStop ? 'stop' : 'send'}
      data-phi-home-send={!showStop && markHomeSend ? 'true' : undefined}
      data-phi-composer-size={actionControlSize}
      sx={buttonSx}
    >
      {showStop ? (
        <Box
          aria-hidden="true"
          data-phi-stop-mark-size={COMPOSER_STOP_MARK_SIZE}
          sx={stopping ? COMPOSER_STOP_MARK_STOPPING_SX : COMPOSER_STOP_MARK_SX}
        />
      ) : (
        <GoPaperAirplane size={COMPOSER_ICON_SIZE} aria-hidden="true" />
      )}
    </IconButton>
  )
})

const ComposerOverlayMenus = memo(function ComposerOverlayMenus({
  activeFileMenuState,
  fileHighlightedIndex,
  onFileHighlight,
  onFileSelect,
  activeInvocationMenuState,
  invocationHighlightedIndex,
  onInvocationHighlight,
  onInvocationSelect,
  addMenuOpen,
  addPanelId,
  addPanelRef,
  skills,
  promptAgents,
  resources,
  cwd,
  onPickFiles,
  onTriggerFileMention,
  onInsertReference,
  onTrustChanged,
  onCloseAddMenu
}: {
  activeFileMenuState: InputFileReferenceMenuState | null
  fileHighlightedIndex: number
  onFileHighlight: (index: number) => void
  onFileSelect: (entry: FileTreeEntry) => void
  activeInvocationMenuState: InputInvocationReferenceMenuState | null
  invocationHighlightedIndex: number
  onInvocationHighlight: (index: number) => void
  onInvocationSelect: (candidate: InputInvocationReferenceCandidate) => void
  addMenuOpen: boolean
  addPanelId: string
  addPanelRef: RefObject<HTMLDivElement | null>
  skills: SkillSummary[]
  promptAgents: PromptAgentSummary[]
  resources: readonly ChatResourceMention[]
  cwd: string
  onPickFiles?: () => Promise<string[]>
  onTriggerFileMention?: () => void
  onInsertReference: (reference: string) => void
  onTrustChanged?: () => Promise<void>
  onCloseAddMenu: () => void
}): React.JSX.Element {
  const [retainedFileMenuState, setRetainedFileMenuState] = useState(activeFileMenuState)
  if (activeFileMenuState && activeFileMenuState !== retainedFileMenuState) {
    setRetainedFileMenuState(activeFileMenuState)
  }
  const [retainedInvocationMenuState, setRetainedInvocationMenuState] =
    useState(activeInvocationMenuState)
  if (activeInvocationMenuState && activeInvocationMenuState !== retainedInvocationMenuState) {
    setRetainedInvocationMenuState(activeInvocationMenuState)
  }
  const renderedFileMenuState = activeFileMenuState ?? retainedFileMenuState
  const renderedInvocationMenuState = activeInvocationMenuState ?? retainedInvocationMenuState

  const clearRetainedFileMenu = useCallback((): void => setRetainedFileMenuState(null), [])
  const clearRetainedInvocationMenu = useCallback(
    (): void => setRetainedInvocationMenuState(null),
    []
  )

  const overlayRootRef = useRef<HTMLDivElement | null>(null)
  const [maxHeightPx, setMaxHeightPx] = useState<number | null>(null)
  const anyOverlayOpen =
    Boolean(activeFileMenuState) || Boolean(activeInvocationMenuState) || addMenuOpen

  useLayoutEffect(() => {
    if (!anyOverlayOpen) return undefined
    const measure = (): void => {
      const rect = overlayRootRef.current?.getBoundingClientRect()
      if (!rect || rect.top <= 0) return
      setMaxHeightPx(Math.max(200, Math.floor(rect.top - 52)))
    }
    measure()
    window.addEventListener('resize', measure, { passive: true })
    return () => window.removeEventListener('resize', measure)
  }, [anyOverlayOpen])

  return (
    <Box ref={overlayRootRef} data-phi-composer-overlay="true" sx={COMPOSER_OVERLAY_SX}>
      {renderedFileMenuState ? (
        <ScrollUnrollUpTransition
          in={Boolean(activeFileMenuState)}
          timeout={SCROLL_UNROLL_TIMEOUT}
          appear
          onExited={clearRetainedFileMenu}
        >
          <InputFileReferenceMenu
            state={renderedFileMenuState}
            maxHeightPx={maxHeightPx}
            highlightedIndex={fileHighlightedIndex}
            onHighlight={onFileHighlight}
            onSelect={onFileSelect}
          />
        </ScrollUnrollUpTransition>
      ) : null}
      {renderedInvocationMenuState ? (
        <ScrollUnrollUpTransition
          in={Boolean(activeInvocationMenuState)}
          timeout={SCROLL_UNROLL_TIMEOUT}
          appear
          onExited={clearRetainedInvocationMenu}
        >
          <InputInvocationReferenceMenu
            state={renderedInvocationMenuState}
            cwd={cwd}
            maxHeightPx={maxHeightPx}
            highlightedIndex={invocationHighlightedIndex}
            onHighlight={onInvocationHighlight}
            onSelect={onInvocationSelect}
            onTrustChanged={onTrustChanged}
          />
        </ScrollUnrollUpTransition>
      ) : null}
      <ScrollUnrollUpTransition
        in={addMenuOpen}
        timeout={SCROLL_UNROLL_TIMEOUT}
        mountOnEnter
        unmountOnExit
      >
        <InputAddPanel
          panelId={addPanelId}
          panelRef={addPanelRef}
          maxHeightPx={maxHeightPx}
          skills={skills}
          promptAgents={promptAgents}
          resources={resources}
          cwd={cwd}
          onPickFiles={onPickFiles}
          onTriggerFileMention={onTriggerFileMention}
          onInsertReference={onInsertReference}
          onTrustChanged={onTrustChanged}
          onClose={onCloseAddMenu}
        />
      </ScrollUnrollUpTransition>
    </Box>
  )
})

export type ChatComposerProps = {
  inputRef: RefObject<ComposerTextEditorHandle | null>
  editorKey?: string
  value: string
  images?: PromptImageInput[]
  onImagesAdded?: (images: PromptImageInput[]) => void
  onRemoveImage?: (index: number) => void
  resources?: readonly ChatResourceMention[]
  placeholder: string
  compactPlaceholder?: string
  placeholderKind?: string
  ariaLabel: string
  editorDisabled?: boolean
  editorMinHeight?: number
  compact?: boolean
  fileDropTarget?: boolean
  markHomeSend?: boolean
  sendDisabled?: boolean
  showStop?: boolean
  isStopping?: boolean
  onStop?: () => void
  permissionMode: SessionPermissionMode
  onSelectPermissionMode: (mode: SessionPermissionMode) => void
  disablePermissionModeSelect?: boolean
  workMode: WorkMode
  onSelectWorkMode: (mode: WorkMode) => void
  disableWorkModeSelect?: boolean
  models: ModelOption[]
  selectedModel: ModelOption | null
  onSelectModel: (model: ModelOption | null) => void
  disableModelControls?: boolean
  thinkingLevel: ThinkingLevel
  onSelectThinkingLevel: (level: ThinkingLevel) => void | Promise<void>
  onChange: (value: string) => void
  onKeyDown?: (event: KeyboardEvent, editor: ComposerTextEditorHandle) => boolean
  onOpenWebUrl?: (url: string) => void
  header?: ReactNode
  aboveEditor?: ReactNode
  accessory?: ReactNode
  skills?: SkillSummary[]
  promptAgents?: PromptAgentSummary[]
  cwd?: string
  onPickFiles?: () => Promise<string[]>
  onGetPathForInputFile?: (file: File) => string
  onInputFilesDropped?: ComposerFileDropCallback
  onListInputDirectory?: (path: string) => Promise<DirectoryListing>
  onRefreshPromptAgents?: () => Promise<void>
  onOpenAddMenu?: () => void
  sendLabel: string
  stopLabel?: string
  stopTitle?: string
  stoppingLabel?: string
}

export function ChatComposer({
  inputRef,
  editorKey,
  value,
  images = [],
  onImagesAdded,
  onRemoveImage,
  resources = [],
  placeholder,
  compactPlaceholder,
  placeholderKind,
  ariaLabel,
  editorDisabled = false,
  editorMinHeight,
  compact = false,
  fileDropTarget = true,
  markHomeSend = false,
  sendDisabled = false,
  showStop = false,
  isStopping = false,
  onStop,
  permissionMode,
  onSelectPermissionMode,
  disablePermissionModeSelect = false,
  workMode,
  onSelectWorkMode,
  disableWorkModeSelect = false,
  models,
  selectedModel,
  onSelectModel,
  disableModelControls = false,
  thinkingLevel,
  onSelectThinkingLevel,
  onChange,
  onKeyDown,
  onOpenWebUrl,
  header,
  aboveEditor,
  accessory,
  skills = [],
  promptAgents = [],
  cwd = '',
  onPickFiles,
  onGetPathForInputFile,
  onInputFilesDropped,
  onListInputDirectory,
  onRefreshPromptAgents,
  onOpenAddMenu,
  sendLabel,
  stopLabel = '',
  stopTitle = '',
  stoppingLabel = ''
}: ChatComposerProps): React.JSX.Element {
  useUiLanguage()
  const hasAccessory = Boolean(accessory)
  const paperRef = useRef<HTMLDivElement | null>(null)
  const effectiveCompact = useAutoCompactComposer(paperRef, compact, hasAccessory)
  const effectivePlaceholder =
    effectiveCompact && compactPlaceholder ? compactPlaceholder : placeholder
  const surfaceRef = useRef<HTMLDivElement | null>(null)
  const thinkingCommitRef = useRef(0)
  const [previewThinkingLevel, setPreviewThinkingLevel] = useState<{
    level: ThinkingLevel
    baseLevel: ThinkingLevel
    modelKey: string
  } | null>(null)
  const effectiveModel = useMemo(
    () => selectedModel ?? pickDefaultModelOption(models),
    [models, selectedModel]
  )
  const modelKey = effectiveModel ? `${effectiveModel.providerId}/${effectiveModel.modelId}` : ''
  const visualThinkingLevel =
    previewThinkingLevel?.baseLevel === thinkingLevel && previewThinkingLevel.modelKey === modelKey
      ? previewThinkingLevel.level
      : thinkingLevel
  const effortSelection = resolveThinkingSelection(
    visualThinkingLevel,
    effectiveModel?.thinkingLevels ?? null
  )
  const noModelsConfigured = !effectiveModel
  const highestEffort =
    !noModelsConfigured &&
    !effortSelection.modelDisabled &&
    effortSelection.currentIndex === effortSelection.maxIndex
  const commitThinkingLevel = useCallback(
    async (level: ThinkingLevel): Promise<void> => {
      const request = ++thinkingCommitRef.current
      try {
        await onSelectThinkingLevel(level)
      } finally {
        if (request === thinkingCommitRef.current) setPreviewThinkingLevel(null)
      }
    },
    [onSelectThinkingLevel]
  )
  const handlePreviewThinkingLevel = useCallback(
    (level: ThinkingLevel): void => {
      setPreviewThinkingLevel((prev) =>
        prev?.level === level && prev.baseLevel === thinkingLevel && prev.modelKey === modelKey
          ? prev
          : { level, baseLevel: thinkingLevel, modelKey }
      )
    },
    [modelKey, thinkingLevel]
  )
  const addMenu = useComposerAddMenu(surfaceRef, editorDisabled, onOpenAddMenu)
  const {
    pasteError,
    isReading: isReadingPastedImage,
    onPaste
  } = usePastedImages({
    images,
    supportsImages: effectiveModel?.supportsImages,
    onImagesAdded
  })
  const handleKeyDownWithImageGuard = useCallback(
    (event: KeyboardEvent, editor: ComposerTextEditorHandle): boolean => {
      if (isReadingPastedImage && event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault()
        return true
      }
      return onKeyDown ? onKeyDown(event, editor) : false
    },
    [isReadingPastedImage, onKeyDown]
  )
  const allowFileDrop = fileDropTarget && !editorDisabled
  const allowPaste = Boolean(onImagesAdded) && !editorDisabled
  const interactions = useComposerInteractions({
    inputRef,
    value,
    cwd,
    skills,
    promptAgents,
    disabled: editorDisabled,
    fileDropEnabled: allowFileDrop,
    onChange,
    onGetPathForInputFile,
    onInputFilesDropped: allowFileDrop ? onInputFilesDropped : undefined,
    onListInputDirectory,
    onKeyDown: handleKeyDownWithImageGuard
  })

  const triggerFileMention = useCallback((): void => {
    const editor = inputRef.current
    if (!editor) return
    const start = editor.selectionStart
    const end = editor.selectionEnd
    const needsSpace = start > 0 && !/\s/.test(editor.value[start - 1] ?? '')
    const insert = needsSpace ? ' @' : '@'
    editor.replaceRange(start, end, insert)
    const cursor = start + insert.length
    editor.setSelectionRange(cursor, cursor)
    editor.focus({ preventScroll: true })
  }, [inputRef])

  const activeFileMenuState = !editorDisabled ? interactions.fileReferenceMenu.menuState : null
  const activeInvocationMenuState =
    !editorDisabled && !activeFileMenuState ? interactions.invocationReferenceMenu.menuState : null
  const dragActive = allowFileDrop && interactions.isDragActive
  const surfaceSx = useMemo(
    () =>
      composerSurfaceSx({
        compact: effectiveCompact,
        dragActive,
        highestEffort,
        disabled: editorDisabled
      }),
    [dragActive, editorDisabled, effectiveCompact, highestEffort]
  )
  const editorWrapperSx = useMemo(
    () => (editorMinHeight ? { minHeight: editorMinHeight } : undefined),
    [editorMinHeight]
  )

  return (
    <Box ref={surfaceRef} sx={COMPOSER_ROOT_SX}>
      <ComposerOverlayMenus
        activeFileMenuState={activeFileMenuState}
        fileHighlightedIndex={interactions.fileReferenceMenu.highlightedIndex}
        onFileHighlight={interactions.fileReferenceMenu.onHighlight}
        onFileSelect={interactions.fileReferenceMenu.onSelect}
        activeInvocationMenuState={activeInvocationMenuState}
        invocationHighlightedIndex={interactions.invocationReferenceMenu.highlightedIndex}
        onInvocationHighlight={interactions.invocationReferenceMenu.onHighlight}
        onInvocationSelect={interactions.invocationReferenceMenu.onSelect}
        addMenuOpen={addMenu.open && !editorDisabled}
        addPanelId={addMenu.panelId}
        addPanelRef={addMenu.panelRef}
        skills={skills}
        promptAgents={promptAgents}
        resources={resources}
        cwd={cwd}
        onPickFiles={onPickFiles}
        onTriggerFileMention={!onPickFiles && onListInputDirectory ? triggerFileMention : undefined}
        onInsertReference={interactions.insertReference}
        onTrustChanged={onRefreshPromptAgents}
        onCloseAddMenu={addMenu.close}
      />
      <Paper
        ref={paperRef}
        variant="outlined"
        onMouseDownCapture={editorDisabled ? undefined : interactions.focusInputFromComposerSurface}
        onDragEnter={allowFileDrop ? interactions.dragHandlers.onDragEnter : undefined}
        onDragOver={allowFileDrop ? interactions.dragHandlers.onDragOver : undefined}
        onDragLeave={allowFileDrop ? interactions.dragHandlers.onDragLeave : undefined}
        onDrop={allowFileDrop ? interactions.dragHandlers.onDrop : undefined}
        onPaste={allowPaste ? onPaste : undefined}
        aria-label={ariaLabel}
        data-phi-highest-effort={highestEffort ? 'true' : undefined}
        data-phi-drag-active={dragActive ? 'true' : undefined}
        data-phi-file-drop-target={allowFileDrop ? 'chat-composer' : undefined}
        sx={surfaceSx}
      >
        <PromptBarSparkles active={highestEffort} />
        {header ? (
          <Box
            data-phi-composer-header="true"
            data-phi-composer-surface-ignore="true"
            sx={effectiveCompact ? COMPOSER_HEADER_COMPACT_SX : COMPOSER_HEADER_REGULAR_SX}
          >
            {header}
          </Box>
        ) : null}
        <FileReferenceCards
          paths={interactions.fileReferences}
          variant="composer"
          onRemove={editorDisabled ? undefined : interactions.removeFileReference}
        />
        {images.length > 0 || pasteError ? (
          <PastedImagePreview
            images={images}
            error={pasteError}
            disabled={editorDisabled}
            onRemove={editorDisabled ? undefined : onRemoveImage}
          />
        ) : null}
        {aboveEditor}
        <Box sx={editorWrapperSx}>
          <ComposerTextEditor
            resetKey={editorKey}
            inputRef={inputRef}
            value={interactions.editorBody}
            resources={resources}
            disabled={editorDisabled}
            ariaLabel={ariaLabel}
            onOpenWebUrl={onOpenWebUrl}
            placeholder={effectivePlaceholder}
            placeholderKind={placeholderKind}
            onChange={interactions.handleEditorChange}
            onCursorChange={interactions.handleCursorChange}
            onKeyDown={interactions.handleKeyDown}
          />
        </Box>
        <Box sx={effectiveCompact ? COMPOSER_TOOLBAR_COMPACT_SX : COMPOSER_TOOLBAR_REGULAR_SX}>
          <Box sx={COMPOSER_LEFT_GROUP_SX}>
            <InputAddControl
              open={addMenu.open && !editorDisabled}
              disabled={editorDisabled}
              controls={addMenu.panelId}
              buttonRef={addMenu.buttonRef}
              onToggle={addMenu.toggle}
            />
            <PermissionModeSelector
              mode={permissionMode}
              disabled={disablePermissionModeSelect}
              onSelectMode={onSelectPermissionMode}
              compact={effectiveCompact}
            />
            <Divider
              orientation="vertical"
              flexItem
              sx={effectiveCompact ? COMPOSER_DIVIDER_COMPACT_SX : COMPOSER_DIVIDER_REGULAR_SX}
            />
            <WorkModeSelector
              mode={workMode}
              disabled={disableWorkModeSelect}
              onSelectMode={onSelectWorkMode}
              compact={effectiveCompact}
            />
          </Box>
          <Box
            sx={
              effectiveCompact ? COMPOSER_RIGHT_GROUP_COMPACT_SX : COMPOSER_RIGHT_GROUP_REGULAR_SX
            }
          >
            <MemoizedModelSelectorControl
              models={models}
              selectedModel={effectiveModel}
              onSelectModel={onSelectModel}
              disabled={disableModelControls}
              compact={effectiveCompact}
              thinkingLevel={thinkingLevel}
              supportedThinkingLevels={effectiveModel?.thinkingLevels ?? null}
              onSelectThinkingLevel={commitThinkingLevel}
              onPreviewThinkingLevel={handlePreviewThinkingLevel}
            />
            {accessory}
            <ComposerSubmitButton
              showStop={showStop}
              isStopping={isStopping}
              compact={effectiveCompact}
              sendDisabled={sendDisabled || isReadingPastedImage}
              sendLabel={sendLabel}
              stopLabel={stopLabel}
              stopTitle={stopTitle}
              stoppingLabel={stoppingLabel}
              markHomeSend={markHomeSend}
              onStop={onStop}
            />
          </Box>
        </Box>
      </Paper>
    </Box>
  )
}
