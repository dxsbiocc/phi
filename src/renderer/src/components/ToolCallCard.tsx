import { formatA2UIReceiptStatusLabel } from '../features/chat/lib/a2uiModel'
import { chatCopy } from '../features/chat/lib/chatCopy'
import { nestedFoldChevronRevealSx } from '../features/chat/lib/nestedFoldChevronStyles'
import { useUiLanguage } from '../lib/i18n'
import { Box, Collapse, IconButton, Tooltip, Typography } from '@mui/material'
import { memo, useCallback, useMemo, type KeyboardEvent, type MouseEvent } from 'react'
import { usePersistedExpanded } from '../lib/tabViewState'
import { PhiIcons } from '../icons'
import type { NotebookCellJumpTarget, ToolCallItem } from '../types'
import { toolActionKind } from '../lib/toolActions'
import { webToolSummary } from '../features/chat/lib/webToolSummary'
import { todoPillLabel, todoProgress } from '../lib/todoPanel'
import { diffStat } from '../lib/toolOutput'
import { ToolActionIcon } from './ToolActionIcon'
import { notebookHeadline, notebookJumpTarget } from './tool-call/notebookToolSummaryModel'
import { StatusIndicator } from './tool-call/StatusIndicator'
import { ScrollableToolDetail } from './tool-call/ScrollableToolDetail'
import { ToolCallDetail } from './tool-call/ToolCallDetail'
import {
  useCollapseResizeNotifier,
  type ChatContentResizeHandler
} from './chat/useCollapseResizeNotifier'

export { StatusIndicator } from './tool-call/StatusIndicator'
export { ToolCallDetail } from './tool-call/ToolCallDetail'

const ChevronRightIcon = PhiIcons.action.back

const TOOL_CARD_ROOT_SX = { alignSelf: 'stretch', minWidth: 0 } as const
const TOOL_CARD_HEADER_SX = {
  display: 'flex',
  alignItems: 'center',
  gap: 0.75,
  minWidth: 0,
  py: 0.5,
  px: 0.5,
  borderRadius: 1,
  cursor: 'pointer',
  color: 'text.secondary',
  transition: 'color 150ms',
  ...nestedFoldChevronRevealSx,
  '&:hover': { color: 'text.primary' },
  '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main' }
} as const
const TOOL_STATUS_BOX_SX = {
  width: 18,
  height: 18,
  flexShrink: 0,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center'
} as const
const TOOL_NAME_SX = {
  fontFamily: 'var(--font-mono)',
  color: 'text.primary',
  flexShrink: 0
} as const
const TOOL_HEADLINE_ROW_SX = {
  display: 'flex',
  alignItems: 'center',
  gap: 0.75,
  flex: 1,
  minWidth: 0
} as const
const TOOL_HEADLINE_MONO_SX = {
  fontFamily: 'var(--font-mono)',
  flex: '0 1 auto',
  minWidth: 0
} as const
const TOOL_HEADLINE_TEXT_SX = {
  fontFamily: 'inherit',
  flex: '0 1 auto',
  minWidth: 0
} as const
const TOOL_CHEVRON_COLLAPSED_SX = {
  fontSize: 16,
  flexShrink: 0,
  transform: 'none'
} as const
const TOOL_CHEVRON_EXPANDED_SX = {
  fontSize: 16,
  flexShrink: 0,
  transform: 'rotate(90deg)'
} as const
const TOOL_STAT_SX = { flexShrink: 0, fontFamily: 'var(--font-mono)' } as const
const TOOL_STAT_ADDED_SX = { color: 'success.main' } as const
const TOOL_STAT_REMOVED_SX = { color: 'error.main' } as const
const TOOL_JUMP_BTN_SX = {
  width: 26,
  height: 26,
  flexShrink: 0,
  color: 'primary.main',
  bgcolor: 'background.paper',
  '&:hover': { bgcolor: 'action.hover' }
} as const
const TOOL_JUMP_ICON_SX = { fontSize: 16 } as const

function todoToolHeadline(
  toolName: string,
  todo: ToolCallItem['todo'],
  argsJson: string | undefined,
  argsPreview: string | undefined
): string | null {
  if (toolName !== 'todo') return null
  if (todo) {
    const progress = todoProgress(todo)
    if (progress.total > 0) {
      return progress.completed === progress.total
        ? todoPillLabel(progress)
        : `${progress.completed}/${progress.total}`
    }
  }
  if (argsJson) {
    try {
      const parsed = JSON.parse(argsJson) as Record<string, unknown>
      if (typeof parsed.op === 'string' && parsed.op.trim()) return parsed.op.trim()
      if (Array.isArray(parsed.todos)) return `${parsed.todos.length} todos`
    } catch {
      // Ignore malformed JSON preview and fall back below.
    }
  }
  return argsPreview || null
}

function a2uiReceiptHeadline(receipt: ToolCallItem['a2uiReceipt']): string | null {
  if (!receipt) return null
  return `${receipt.title} · ${formatA2UIReceiptStatusLabel(receipt)}`
}

function foldedToolHeadline(
  toolName: string,
  status: ToolCallItem['status'],
  argsPreview: string | undefined,
  argsJson: string | undefined,
  a2uiReceipt: ToolCallItem['a2uiReceipt'],
  notebook: ToolCallItem['notebook'],
  todo: ToolCallItem['todo'],
  action: ReturnType<typeof toolActionKind>
): string {
  const a2ui = a2uiReceiptHeadline(a2uiReceipt)
  if (a2ui) return a2ui
  const notebookLabel = notebookHeadline({ notebook, status })
  if (notebookLabel) return notebookLabel
  if (toolName === 'todo') return todoToolHeadline(toolName, todo, argsJson, argsPreview) ?? ''
  if (action === 'python') return chatCopy.executePythonCode
  if (action === 'command') return chatCopy.executeCommand
  return argsPreview || toolName
}

type ToolCallCardProps = {
  item: ToolCallItem
  /**
   * Controlled expansion, for a card whose owner decides when it is open (a step of a delegated
   * agent opens while it runs). Without it the card keeps its own state, folded to start with.
   */
  expanded?: boolean
  onExpandedChange?: (expanded: boolean) => void
  /**
   * Caps the height of the arguments and output, which then scroll (and follow a running call's
   * output). Without it they take the room they need, as an ordinary tool call in the chat does.
   */
  detailMaxHeight?: number
  cwd?: string
  onJumpToNotebookCell?: (target: NotebookCellJumpTarget) => void
  onContentResize?: ChatContentResizeHandler
}

function ToolCallCard({
  item,
  expanded: controlledExpanded,
  onExpandedChange,
  detailMaxHeight,
  cwd,
  onJumpToNotebookCell,
  onContentResize
}: ToolCallCardProps): React.JSX.Element {
  const uiLanguage = useUiLanguage()
  const [ownExpanded, setOwnExpanded] = usePersistedExpanded(`tool:${item.id}`, false)
  const expanded = controlledExpanded ?? ownExpanded
  const stat = useMemo(() => (item.output ? diffStat(item.output) : null), [item.output])
  const notifyContentResize = useCollapseResizeNotifier(onContentResize)

  const toggle = useCallback((): void => {
    if (controlledExpanded === undefined) setOwnExpanded(!expanded)
    onExpandedChange?.(!expanded)
    notifyContentResize()
  }, [controlledExpanded, expanded, notifyContentResize, onExpandedChange, setOwnExpanded])

  const handleHeaderKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>): void => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        toggle()
      }
    },
    [toggle]
  )

  const { toolName, status, argsPreview, argsJson, a2uiReceipt, notebook, todo } = item
  // Depend only on metadata/status fields so streaming `item.output` chunks do not re-run JSON parsing.
  const { action, headline, jumpTarget } = useMemo(() => {
    void uiLanguage
    const resolvedAction = toolActionKind(toolName, argsPreview, argsJson)
    return {
      action: resolvedAction,
      headline:
        webToolSummary(toolName, argsJson)?.headline ??
        foldedToolHeadline(
          toolName,
          status,
          argsPreview,
          argsJson,
          a2uiReceipt,
          notebook,
          todo,
          resolvedAction
        ),
      jumpTarget: notebookJumpTarget(notebook)
    }
  }, [toolName, status, argsPreview, argsJson, a2uiReceipt, notebook, todo, uiLanguage])

  const handleJumpClick = useCallback(
    (event: MouseEvent<HTMLButtonElement>): void => {
      event.stopPropagation()
      if (jumpTarget && onJumpToNotebookCell) {
        onJumpToNotebookCell(jumpTarget)
      }
    },
    [jumpTarget, onJumpToNotebookCell]
  )

  const showToolName = action !== 'command' && action !== 'python' && action !== 'notebook'

  return (
    <Box sx={TOOL_CARD_ROOT_SX}>
      <Box
        data-testid="gui-e2e-tool-call"
        data-phi-tool-call-name={toolName}
        data-phi-tool-call-status={item.status}
        role="button"
        tabIndex={0}
        onClick={toggle}
        onKeyDown={handleHeaderKeyDown}
        aria-expanded={expanded}
        sx={TOOL_CARD_HEADER_SX}
      >
        {item.status === 'done' ? (
          <ToolActionIcon action={action} />
        ) : (
          <Box aria-live={item.status === 'running' ? 'polite' : undefined} sx={TOOL_STATUS_BOX_SX}>
            <StatusIndicator status={item.status} />
          </Box>
        )}
        {showToolName ? (
          <Typography component="span" variant="body2" sx={TOOL_NAME_SX}>
            {toolName}
          </Typography>
        ) : null}
        <Box sx={TOOL_HEADLINE_ROW_SX}>
          {headline ? (
            <Typography
              component="span"
              variant="body2"
              noWrap
              title={headline}
              sx={showToolName ? TOOL_HEADLINE_MONO_SX : TOOL_HEADLINE_TEXT_SX}
            >
              {headline}
            </Typography>
          ) : null}
          <ChevronRightIcon
            className="phi-nested-fold-chevron"
            aria-hidden
            sx={expanded ? TOOL_CHEVRON_EXPANDED_SX : TOOL_CHEVRON_COLLAPSED_SX}
          />
        </Box>
        {stat ? (
          <Typography
            component="span"
            variant="caption"
            title={chatCopy.diffLineCountsValue(stat.added, stat.removed)}
            sx={TOOL_STAT_SX}
          >
            {stat.added ? (
              <Box component="span" sx={TOOL_STAT_ADDED_SX}>
                +{stat.added}{' '}
              </Box>
            ) : null}
            {stat.removed ? (
              <Box component="span" sx={TOOL_STAT_REMOVED_SX}>
                -{stat.removed}
              </Box>
            ) : null}
          </Typography>
        ) : null}
        {jumpTarget && onJumpToNotebookCell ? (
          <Tooltip title={chatCopy.goToCell}>
            <IconButton
              size="small"
              aria-label={chatCopy.goToCell}
              onClick={handleJumpClick}
              sx={TOOL_JUMP_BTN_SX}
            >
              <PhiIcons.nav.analysis sx={TOOL_JUMP_ICON_SX} />
            </IconButton>
          </Tooltip>
        ) : null}
      </Box>
      <Collapse
        in={expanded}
        unmountOnExit
        onEnter={notifyContentResize}
        onEntering={notifyContentResize}
        onEntered={notifyContentResize}
        onExit={notifyContentResize}
        onExiting={notifyContentResize}
        onExited={notifyContentResize}
      >
        <ScrollableToolDetail
          maxHeight={detailMaxHeight ?? 360}
          follow={item.status === 'running'}
          contentKey={item.output}
        >
          <ToolCallDetail item={item} cwd={cwd} />
        </ScrollableToolDetail>
      </Collapse>
    </Box>
  )
}

// `item` keeps a stable object reference across reducer updates for every
// tool call that isn't the one currently being mutated, so comparing by
// reference is enough to skip re-rendering unrelated tool cards while a
// sibling tool call/message is still streaming in.
function toolCallCardPropsEqual(prev: ToolCallCardProps, next: ToolCallCardProps): boolean {
  return (
    prev.item === next.item &&
    prev.cwd === next.cwd &&
    prev.expanded === next.expanded &&
    prev.onExpandedChange === next.onExpandedChange &&
    prev.detailMaxHeight === next.detailMaxHeight &&
    prev.onJumpToNotebookCell === next.onJumpToNotebookCell &&
    prev.onContentResize === next.onContentResize
  )
}

export default memo(ToolCallCard, toolCallCardPropsEqual)
