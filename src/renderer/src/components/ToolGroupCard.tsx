import { chatCopy } from '../features/chat/lib/chatCopy'
import { nestedFoldChevronRevealSx } from '../features/chat/lib/nestedFoldChevronStyles'
import { useUiLanguage } from '../lib/i18n'
import { Box, Collapse, Typography } from '@mui/material'
import { memo, useMemo, type ReactNode } from 'react'
import { usePersistedExpanded } from '../lib/tabViewState'
import { PhiIcons } from '../icons'
import { ToolActionIcon } from './ToolActionIcon'
import ToolCallCard, { StatusIndicator, ToolCallDetail } from './ToolCallCard'
import { ScrollableToolDetail } from './tool-call/ScrollableToolDetail'
import { diffStat } from '../lib/toolOutput'
import { sameReferenceItems } from '../lib/chatListMemo'
import { toolActionKind } from '../lib/toolActions'
import type { NotebookCellJumpTarget, ToolCallItem } from '../types'
import {
  useCollapseResizeNotifier,
  type ChatContentResizeHandler
} from './chat/useCollapseResizeNotifier'
import { TimelineRail } from './chat/TimelineRail'

const ChevronRightIcon = PhiIcons.action.back

const FILE_TOOLS = new Set(['edit', 'write'])
const MAX_FILES_SHOWN = 2

function basename(path: string): string {
  const trimmed = path.trim()
  const segments = trimmed.split('/')
  return segments[segments.length - 1] || trimmed
}

function joinFiles(files: string[]): string {
  if (files.length <= MAX_FILES_SHOWN) return files.join(', ')
  const shown = files.slice(0, MAX_FILES_SHOWN).join(', ')
  return chatCopy.moreFiles(shown, files.length - MAX_FILES_SHOWN)
}

function uniqueInOrder(values: string[]): string[] {
  return [...new Set(values)]
}

function capitalize(text: string): string {
  return text.length > 0 ? text[0].toUpperCase() + text.slice(1) : text
}

type AggregateToolStatus = 'running' | 'done'

function commandPhrase(count: number, status: AggregateToolStatus): string {
  if (status === 'running')
    return count === 1 ? chatCopy.executeCommand : chatCopy.executeValueCommands(count)
  return count === 1 ? chatCopy.commandExecuted : chatCopy.valueCommandsExecuted(count)
}

function pythonPhrase(count: number, status: AggregateToolStatus): string {
  if (status === 'running')
    return count === 1 ? chatCopy.executePythonCode : chatCopy.executeValuePythonSnippets(count)
  return count === 1 ? chatCopy.pythonCodeExecuted : chatCopy.valuePythonSnippetsExecuted(count)
}

function notebookPhrase(count: number, status: AggregateToolStatus): string {
  if (status === 'running')
    return count === 1 ? chatCopy.notebookOperation : chatCopy.performValueNotebookOperations(count)
  return count === 1
    ? chatCopy.notebookOperationCompleted
    : chatCopy.valueNotebookOperationsCompleted(count)
}

function fileToolPhrase(
  action: 'read' | 'edit' | 'read-edit',
  files: string,
  status: AggregateToolStatus
): string {
  const phrases = {
    read: {
      running: chatCopy.readValue(files),
      done: chatCopy.readValue2(files)
    },
    edit: {
      running: chatCopy.editValue(files),
      done: chatCopy.editedValue(files)
    },
    'read-edit': {
      running: chatCopy.readAndEditValue(files),
      done: chatCopy.readAndEditedValue(files)
    }
  } satisfies Record<typeof action, Record<AggregateToolStatus, string>>

  return phrases[action][status]
}

const diffStatByToolItem = new WeakMap<
  ToolCallItem,
  { output: string; stat: { added: number; removed: number } | null }
>()

function cachedItemDiffStat(item: ToolCallItem): { added: number; removed: number } | null {
  if (!item.output) return null
  const cached = diffStatByToolItem.get(item)
  if (cached && cached.output === item.output) return cached.stat
  const stat = diffStat(item.output)
  diffStatByToolItem.set(item, { output: item.output, stat })
  return stat
}

function aggregateStat(items: ToolCallItem[]): { added: number; removed: number } | null {
  return items.reduce<{ added: number; removed: number } | null>((acc, item) => {
    const itemStat = cachedItemDiffStat(item)
    if (!itemStat) return acc
    return {
      added: (acc?.added ?? 0) + itemStat.added,
      removed: (acc?.removed ?? 0) + itemStat.removed
    }
  }, null)
}

function summarize(items: ToolCallItem[]): string {
  const status = summarizeStatus(items)
  let pythonCount = 0
  let notebookCount = 0
  let commandCount = 0
  const editedFileSet = new Set<string>()
  const readFileSet = new Set<string>()

  // Single pass over items: classify each non-file item with toolActionKind at most once.
  for (const item of items) {
    if (FILE_TOOLS.has(item.toolName)) {
      editedFileSet.add(basename(item.argsPreview))
      continue
    }
    if (item.toolName === 'read') {
      // Not deduped against editedFileSet here: a file that was both read and edited
      // should still trigger the "read and edited" verb clause below, matching it
      // once in the joined file list rather than silently losing the "read" verb.
      readFileSet.add(basename(item.argsPreview))
      continue
    }
    const action = toolActionKind(item.toolName, item.argsPreview, item.argsJson)
    if (action === 'python') pythonCount += 1
    else if (action === 'notebook') notebookCount += 1
    else commandCount += 1
  }

  const clauses: string[] = []
  if (pythonCount > 0) {
    clauses.push(pythonPhrase(pythonCount, status))
  }
  if (notebookCount > 0) {
    clauses.push(notebookPhrase(notebookCount, status))
  }
  if (commandCount > 0) {
    clauses.push(commandPhrase(commandCount, status))
  }
  if (readFileSet.size > 0 && editedFileSet.size > 0) {
    clauses.push(
      fileToolPhrase(
        'read-edit',
        joinFiles(uniqueInOrder([...readFileSet, ...editedFileSet])),
        status
      )
    )
  } else if (editedFileSet.size > 0) {
    clauses.push(fileToolPhrase('edit', joinFiles([...editedFileSet]), status))
  } else if (readFileSet.size > 0) {
    clauses.push(fileToolPhrase('read', joinFiles([...readFileSet]), status))
  }

  const headline =
    clauses.length > 0
      ? capitalize(clauses.join(', '))
      : status === 'running'
        ? chatCopy.valueToolCalls(items.length)
        : chatCopy.valueToolCallsCompleted(items.length)

  return headline
}

function summarizeStatus(items: ToolCallItem[]): AggregateToolStatus {
  if (items.some((item) => item.status === 'running')) return 'running'
  return 'done'
}

function groupIndicatorStatus(items: ToolCallItem[]): ToolCallItem['status'] | null {
  if (items.some((item) => item.status === 'running')) return 'running'
  if (items.every((item) => item.status === 'error')) return 'error'
  if (items.every((item) => item.status === 'done')) return 'done'
  return null
}

type ToolGroupCardProps = {
  items: ToolCallItem[]
  cwd?: string
  onJumpToNotebookCell?: (target: NotebookCellJumpTarget) => void
  onContentResize?: ChatContentResizeHandler
}

function ToolGroupCard({
  items,
  cwd,
  onJumpToNotebookCell,
  onContentResize
}: ToolGroupCardProps): ReactNode {
  const uiLanguage = useUiLanguage()
  const firstId = items[0]?.id
  const persistKey = firstId ? `tool-group:${firstId}` : undefined
  const [expanded, setExpanded] = usePersistedExpanded(persistKey, false)
  const notifyContentResize = useCollapseResizeNotifier(onContentResize)
  const toggle = (): void => {
    setExpanded((value) => !value)
    notifyContentResize()
  }
  const headline = useMemo(() => {
    void uiLanguage
    return summarize(items)
  }, [items, uiLanguage])
  const toolNamesAttr = useMemo(() => items.map((item) => item.toolName).join(','), [items])
  const stat = useMemo(() => aggregateStat(items), [items])
  const indicatorStatus = useMemo(() => groupIndicatorStatus(items), [items])

  return (
    <Box sx={{ alignSelf: 'stretch', minWidth: 0 }}>
      <Box
        data-testid="gui-e2e-tool-call"
        data-phi-tool-call-name={toolNamesAttr}
        data-phi-tool-call-status={indicatorStatus ?? 'mixed'}
        role="button"
        tabIndex={0}
        onClick={toggle}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            toggle()
          }
        }}
        aria-expanded={expanded}
        sx={{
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
        }}
      >
        {indicatorStatus ? (
          <Box
            sx={{
              width: 18,
              height: 18,
              flexShrink: 0,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center'
            }}
          >
            <StatusIndicator status={indicatorStatus} />
          </Box>
        ) : (
          <ToolActionIcon action="generic" />
        )}
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, flex: 1, minWidth: 0 }}>
          <Typography
            component="span"
            variant="body2"
            noWrap
            sx={{ flex: '0 1 auto', minWidth: 0 }}
          >
            {headline}
          </Typography>
          <ChevronRightIcon
            className="phi-nested-fold-chevron"
            aria-hidden
            sx={{
              fontSize: 16,
              flexShrink: 0,
              transform: expanded ? 'rotate(90deg)' : 'none'
            }}
          />
        </Box>
        {stat ? (
          <Typography
            component="span"
            variant="caption"
            title={chatCopy.diffLineCountsValue(stat.added, stat.removed)}
            sx={{ flexShrink: 0, fontFamily: 'var(--font-mono)' }}
          >
            {stat.added ? (
              <Box component="span" sx={{ color: 'success.main' }}>
                +{stat.added}{' '}
              </Box>
            ) : null}
            {stat.removed ? (
              <Box component="span" sx={{ color: 'error.main' }}>
                -{stat.removed}
              </Box>
            ) : null}
          </Typography>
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
        {items.length === 1 ? (
          // A single call: show its args/output directly under this row instead
          // of nesting another independently-collapsible ToolCallCard inside it
          // (that would need two clicks to reach the same detail).
          <ScrollableToolDetail
            maxHeight={360}
            follow={items[0].status === 'running'}
            contentKey={items[0].output}
          >
            <ToolCallDetail item={items[0]} cwd={cwd} />
          </ScrollableToolDetail>
        ) : (
          <TimelineRail>
            <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5, py: 0.5 }}>
              {items.map((item) => (
                <ToolCallCard
                  key={item.id}
                  item={item}
                  cwd={cwd}
                  onJumpToNotebookCell={onJumpToNotebookCell}
                  onContentResize={onContentResize}
                />
              ))}
            </Box>
          </TimelineRail>
        )}
      </Collapse>
    </Box>
  )
}

// groupMessages rebuilds each group's `items` array on every call even when
// the underlying ToolCallItem objects are unchanged, so compare by element
// reference rather than array identity to avoid re-rendering (and re-running
// diffStat/summarize over) tool groups unrelated to the message currently
// streaming in.
function toolGroupCardPropsEqual(prev: ToolGroupCardProps, next: ToolGroupCardProps): boolean {
  return (
    sameReferenceItems(prev.items, next.items) &&
    prev.cwd === next.cwd &&
    prev.onJumpToNotebookCell === next.onJumpToNotebookCell &&
    prev.onContentResize === next.onContentResize
  )
}

export default memo(ToolGroupCard, toolGroupCardPropsEqual)
