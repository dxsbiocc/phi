import { useUiLanguage } from '../../lib/i18n'
import { Box, Divider, IconButton, Paper } from '@mui/material'
import {
  useCallback,
  useEffect,
  useId,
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
import { InputAddControl, InputAddPanel } from './InputAddMenu'
import { InputFileReferenceMenu } from './InputFileReferenceMenu'
import { InputInvocationReferenceMenu } from './InputInvocationReferenceMenu'
import { useComposerInteractions, type ComposerFileDropCallback } from './useComposerInteractions'
import {
  COMPOSER_ICON_SIZE,
  COMPOSER_STOP_MARK_SIZE,
  COMPACT_COMPOSER_CONTROL_SIZE,
  REGULAR_COMPOSER_ACTION_SIZE,
  composerSurfaceSx
} from './composerControlStyles'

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

function ComposerSubmitButton({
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
      sx={{
        boxSizing: 'border-box',
        width: actionControlSize,
        height: actionControlSize,
        minWidth: actionControlSize,
        minHeight: actionControlSize,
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
      }}
    >
      {showStop ? (
        <Box
          aria-hidden="true"
          data-phi-stop-mark-size={COMPOSER_STOP_MARK_SIZE}
          sx={{
            width: COMPOSER_STOP_MARK_SIZE,
            height: COMPOSER_STOP_MARK_SIZE,
            borderRadius: '3px',
            bgcolor: 'currentColor',
            flexShrink: 0,
            ...(stopping
              ? {
                  '@keyframes phiComposerStoppingPulse': {
                    '0%, 100%': { opacity: 1 },
                    '50%': { opacity: 0.35 }
                  },
                  animation: 'phiComposerStoppingPulse 900ms ease-in-out infinite',
                  '@media (prefers-reduced-motion: reduce)': { animation: 'none' }
                }
              : null)
          }}
        />
      ) : (
        <GoPaperAirplane size={COMPOSER_ICON_SIZE} aria-hidden="true" />
      )}
    </IconButton>
  )
}

export type ChatComposerProps = {
  inputRef: RefObject<ComposerTextEditorHandle | null>
  editorKey?: string
  value: string
  images?: PromptImageInput[]
  onImagesAdded?: (images: PromptImageInput[]) => void
  onRemoveImage?: (index: number) => void
  resources?: readonly ChatResourceMention[]
  placeholder: string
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
  const surfaceRef = useRef<HTMLDivElement | null>(null)
  const thinkingCommitRef = useRef(0)
  const [previewThinkingLevel, setPreviewThinkingLevel] = useState<{
    level: ThinkingLevel
    baseLevel: ThinkingLevel
    modelKey: string
  } | null>(null)
  const effectiveModel = selectedModel ?? pickDefaultModelOption(models)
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
  const commitThinkingLevel = async (level: ThinkingLevel): Promise<void> => {
    const request = ++thinkingCommitRef.current
    try {
      await onSelectThinkingLevel(level)
    } finally {
      if (request === thinkingCommitRef.current) setPreviewThinkingLevel(null)
    }
  }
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

  return (
    <Box ref={surfaceRef} sx={{ display: 'contents' }}>
      {!editorDisabled && interactions.fileReferenceMenu.menuState ? (
        <InputFileReferenceMenu
          state={interactions.fileReferenceMenu.menuState}
          highlightedIndex={interactions.fileReferenceMenu.highlightedIndex}
          onHighlight={interactions.fileReferenceMenu.onHighlight}
          onSelect={interactions.fileReferenceMenu.onSelect}
        />
      ) : !editorDisabled && interactions.invocationReferenceMenu.menuState ? (
        <InputInvocationReferenceMenu
          state={interactions.invocationReferenceMenu.menuState}
          cwd={cwd}
          highlightedIndex={interactions.invocationReferenceMenu.highlightedIndex}
          onHighlight={interactions.invocationReferenceMenu.onHighlight}
          onSelect={interactions.invocationReferenceMenu.onSelect}
          onTrustChanged={onRefreshPromptAgents}
        />
      ) : null}
      {addMenu.open && !editorDisabled ? (
        <InputAddPanel
          panelId={addMenu.panelId}
          panelRef={addMenu.panelRef}
          skills={skills}
          promptAgents={promptAgents}
          resources={resources}
          cwd={cwd}
          onPickFiles={onPickFiles}
          onTriggerFileMention={
            !onPickFiles && onListInputDirectory
              ? () => {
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
                }
              : undefined
          }
          onInsertReference={interactions.insertReference}
          onTrustChanged={onRefreshPromptAgents}
          onClose={addMenu.close}
        />
      ) : null}
      <Paper
        variant="outlined"
        onMouseDownCapture={editorDisabled ? undefined : interactions.focusInputFromComposerSurface}
        onDragEnter={allowFileDrop ? interactions.dragHandlers.onDragEnter : undefined}
        onDragOver={allowFileDrop ? interactions.dragHandlers.onDragOver : undefined}
        onDragLeave={allowFileDrop ? interactions.dragHandlers.onDragLeave : undefined}
        onDrop={allowFileDrop ? interactions.dragHandlers.onDrop : undefined}
        onPaste={allowPaste ? onPaste : undefined}
        aria-label={ariaLabel}
        data-phi-highest-effort={highestEffort ? 'true' : undefined}
        data-phi-file-drop-target={allowFileDrop ? 'chat-composer' : undefined}
        sx={composerSurfaceSx({
          compact,
          dragActive: allowFileDrop && interactions.isDragActive,
          highestEffort,
          disabled: editorDisabled
        })}
      >
        <PromptBarSparkles active={highestEffort} />
        {header ? (
          <Box
            data-phi-composer-header="true"
            data-phi-composer-surface-ignore="true"
            sx={{
              mx: compact ? -1.25 : -2,
              mt: -1.5,
              mb: 1.25
            }}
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
        <Box sx={editorMinHeight ? { minHeight: editorMinHeight } : undefined}>
          <ComposerTextEditor
            key={editorKey}
            inputRef={inputRef}
            value={interactions.editorBody}
            resources={resources}
            disabled={editorDisabled}
            ariaLabel={ariaLabel}
            onOpenWebUrl={onOpenWebUrl}
            placeholder={placeholder}
            placeholderKind={placeholderKind}
            onChange={interactions.handleEditorChange}
            onCursorChange={interactions.handleCursorChange}
            onKeyDown={interactions.handleKeyDown}
          />
        </Box>
        <Box
          sx={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 1,
            mt: 1
          }}
        >
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.25, minWidth: 0 }}>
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
              compact={compact}
            />
            <Divider
              orientation="vertical"
              flexItem
              sx={{ my: 0.75, mx: compact ? 0.125 : 0.25, borderColor: 'divider' }}
            />
            <WorkModeSelector
              mode={workMode}
              disabled={disableWorkModeSelect}
              onSelectMode={onSelectWorkMode}
              compact={compact}
            />
          </Box>
          <Box
            sx={{
              display: 'flex',
              alignItems: 'center',
              gap: compact ? 0.25 : 1,
              minWidth: 0
            }}
          >
            <ModelSelectorControl
              models={models}
              selectedModel={effectiveModel}
              onSelectModel={onSelectModel}
              disabled={disableModelControls}
              compact={compact}
              thinkingLevel={thinkingLevel}
              supportedThinkingLevels={effectiveModel?.thinkingLevels ?? null}
              onSelectThinkingLevel={commitThinkingLevel}
              onPreviewThinkingLevel={(level) =>
                setPreviewThinkingLevel({ level, baseLevel: thinkingLevel, modelKey })
              }
            />
            {accessory}
            <ComposerSubmitButton
              showStop={showStop}
              isStopping={isStopping}
              compact={compact}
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
