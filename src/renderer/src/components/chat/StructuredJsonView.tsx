import { Box, Button, ButtonBase, IconButton, Typography } from '@mui/material'
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { chatCopy } from '../../features/chat/lib/chatCopy'
import { PhiIcons } from '../../icons'
import { useUiLanguage } from '../../lib/i18n'
import {
  hasNestedContainers,
  isJsonContainer,
  jsonContainerSummary,
  type JsonContainer,
  type JsonPrimitive,
  type JsonValue
} from '../../lib/structuredJson'

const ChevronIcon = PhiIcons.action.expand
const CopyIcon = PhiIcons.action.copy
const CopiedIcon = PhiIcons.state.check

const MAX_RENDER_DEPTH = 20

const KEY_LABEL_INDEX_SX = {
  color: 'text.disabled',
  fontWeight: 500,
  flexShrink: 0,
  userSelect: 'text'
} as const
const KEY_LABEL_PROP_SX = {
  color: 'primary.main',
  fontWeight: 600,
  flexShrink: 0,
  userSelect: 'text'
} as const
const KEY_COLON_SX = { color: 'text.disabled', fontWeight: 400 } as const
const PRIMITIVE_NULL_SX = { color: 'text.disabled', fontStyle: 'italic' } as const
const PRIMITIVE_BOOL_SX = { color: 'warning.main', fontWeight: 600 } as const
const PRIMITIVE_NUM_SX = { color: 'info.main', fontWeight: 500 } as const
const PRIMITIVE_EMPTY_SX = { color: 'text.disabled' } as const
const PRIMITIVE_STRING_SX = {
  color: 'text.primary',
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
  wordBreak: 'break-word'
} as const
const ENTRIES_ROOT_SX = { display: 'flex', flexDirection: 'column', gap: 0.5 } as const
const ENTRIES_NESTED_SX = {
  display: 'flex',
  flexDirection: 'column',
  gap: 0.5,
  ml: 1.25,
  pl: 1.5,
  mt: 0.5,
  borderLeft: 1,
  borderColor: 'divider'
} as const
const MIN_WIDTH_ZERO_SX = { minWidth: 0 } as const
const NODE_ROW_SX = { display: 'flex', alignItems: 'baseline', gap: 0.75, minWidth: 0 } as const
const NODE_VALUE_FLEX_SX = { minWidth: 0, flex: 1 } as const
const DEPTH_FALLBACK_SX = { color: 'text.secondary', overflowWrap: 'anywhere' } as const
const CONTAINER_TOGGLE_SX = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 0.5,
  py: 0.125,
  px: 0.5,
  ml: -0.5,
  borderRadius: 1,
  textAlign: 'left',
  '&:hover': { bgcolor: 'action.hover' }
} as const
const CHEVRON_EXPANDED_SX = {
  fontSize: 13,
  color: 'text.secondary',
  flexShrink: 0,
  transform: 'rotate(0deg)',
  transition: 'transform 120ms ease'
} as const
const CHEVRON_COLLAPSED_SX = {
  fontSize: 13,
  color: 'text.secondary',
  flexShrink: 0,
  transform: 'rotate(-90deg)',
  transition: 'transform 120ms ease'
} as const
const COUNT_LABEL_SX = {
  fontFamily: 'var(--font-mono)',
  color: 'text.secondary',
  ml: 0.25
} as const
const MODE_BTN_ACTIVE_SX = {
  px: 1,
  py: 0.25,
  fontSize: '0.75rem',
  fontWeight: 600,
  bgcolor: 'background.paper',
  color: 'text.primary'
} as const
const MODE_BTN_INACTIVE_SX = {
  px: 1,
  py: 0.25,
  fontSize: '0.75rem',
  fontWeight: 400,
  bgcolor: 'transparent',
  color: 'text.secondary'
} as const
const MODE_BTN_ACTIVE_BORDERED_SX = {
  ...MODE_BTN_ACTIVE_SX,
  borderLeft: 1,
  borderColor: 'divider'
} as const
const MODE_BTN_INACTIVE_BORDERED_SX = {
  ...MODE_BTN_INACTIVE_SX,
  borderLeft: 1,
  borderColor: 'divider'
} as const
const HEADER_SX = {
  px: 1.5,
  py: 0.625,
  borderBottom: 1,
  borderColor: 'divider',
  bgcolor: 'action.hover',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'space-between',
  gap: 1,
  flexWrap: 'wrap'
} as const
const HEADER_TITLE_GROUP_SX = { display: 'flex', alignItems: 'center', gap: 1 } as const
const HEADER_LABEL_SX = {
  fontFamily: 'var(--font-mono)',
  fontWeight: 700,
  color: 'text.primary'
} as const
const HEADER_ACTIONS_SX = { display: 'flex', alignItems: 'center', gap: 0.5 } as const
const EXPAND_ALL_BTN_SX = {
  minWidth: 0,
  px: 1,
  py: 0.25,
  fontSize: '0.75rem',
  color: 'text.secondary',
  textTransform: 'none'
} as const
const MODE_GROUP_SX = {
  display: 'inline-flex',
  border: 1,
  borderColor: 'divider',
  borderRadius: 1,
  overflow: 'hidden'
} as const
const COPY_ICON_BTN_SX = { width: 26, height: 26, color: 'text.secondary' } as const
const CARD_SX = {
  border: 1,
  borderColor: 'divider',
  borderRadius: 2,
  bgcolor: 'background.paper',
  overflow: 'hidden',
  minWidth: 0
} as const
const BODY_SX = {
  p: 1.5,
  fontFamily: 'var(--font-mono)',
  fontSize: '0.8125rem',
  lineHeight: 1.6,
  minWidth: 0
} as const
const RAW_PRE_SX = {
  m: 0,
  fontFamily: 'inherit',
  fontSize: 'inherit',
  lineHeight: 'inherit',
  overflowX: 'auto',
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
  color: 'text.primary'
} as const

type ExpandControl = {
  mode: 'default' | 'all' | 'none'
  revision: number
}

function defaultNodeExpanded(depth: number, count: number): boolean {
  if (depth <= 1) return count <= 8
  return count <= 4
}

function resolvedExpandedState(control: ExpandControl, initialExpanded: boolean): boolean {
  if (control.mode === 'all') return true
  if (control.mode === 'none') return false
  return initialExpanded
}

function containerCountLabel(value: JsonContainer): string {
  const summary = jsonContainerSummary(value)
  return summary.kind === 'array'
    ? chatCopy.valueItems(summary.count)
    : chatCopy.valueKeys(summary.count)
}

const JsonKeyLabel = memo(function JsonKeyLabel({
  label,
  isIndex
}: {
  label: string
  isIndex: boolean
}): ReactNode {
  return (
    <Box component="span" sx={isIndex ? KEY_LABEL_INDEX_SX : KEY_LABEL_PROP_SX}>
      {isIndex ? `[${label}]` : label}
      <Box component="span" sx={KEY_COLON_SX}>
        :
      </Box>
    </Box>
  )
})

const PrimitiveValue = memo(function PrimitiveValue({
  value
}: {
  value: JsonPrimitive
}): ReactNode {
  if (value === null) {
    return (
      <Box component="span" sx={PRIMITIVE_NULL_SX}>
        null
      </Box>
    )
  }
  if (typeof value === 'boolean') {
    return (
      <Box component="span" sx={PRIMITIVE_BOOL_SX}>
        {String(value)}
      </Box>
    )
  }
  if (typeof value === 'number') {
    return (
      <Box component="span" sx={PRIMITIVE_NUM_SX}>
        {String(value)}
      </Box>
    )
  }
  if (value === '') {
    return (
      <Box component="span" sx={PRIMITIVE_EMPTY_SX}>
        &quot;&quot;
      </Box>
    )
  }
  return (
    <Box component="span" sx={PRIMITIVE_STRING_SX}>
      {value}
    </Box>
  )
})

const JsonEntries = memo(function JsonEntries({
  container,
  depth,
  expandControl
}: {
  container: JsonContainer
  depth: number
  expandControl: ExpandControl
}): ReactNode {
  const isArray = Array.isArray(container)
  const entries = useMemo<Array<[string, JsonValue]>>(
    () =>
      isArray
        ? (container as readonly JsonValue[]).map((item, index) => [String(index), item])
        : Object.entries(container),
    [container, isArray]
  )

  return (
    <Box sx={depth > 0 ? ENTRIES_NESTED_SX : ENTRIES_ROOT_SX}>
      {entries.map(([key, val]) => (
        <JsonNode
          key={key}
          label={key}
          isIndex={isArray}
          value={val}
          depth={depth}
          expandControl={expandControl}
        />
      ))}
    </Box>
  )
})

const JsonContainerNode = memo(function JsonContainerNode({
  label,
  isIndex,
  container,
  depth,
  expandControl
}: {
  label: string
  isIndex: boolean
  container: JsonContainer
  depth: number
  expandControl: ExpandControl
}): ReactNode {
  const summary = jsonContainerSummary(container)
  const initialExpanded = defaultNodeExpanded(depth + 1, summary.count)
  const [expanded, setExpanded] = useState(() =>
    resolvedExpandedState(expandControl, initialExpanded)
  )
  const [lastRevision, setLastRevision] = useState(expandControl.revision)

  if (lastRevision !== expandControl.revision) {
    setLastRevision(expandControl.revision)
    const nextExpanded = resolvedExpandedState(expandControl, initialExpanded)
    if (expanded !== nextExpanded) setExpanded(nextExpanded)
  }

  const handleToggle = useCallback(() => setExpanded((prev) => !prev), [])
  const countText = containerCountLabel(container)
  const collapsedPreview = Array.isArray(container) ? `[ ${countText} ]` : `{ ${countText} }`

  return (
    <Box sx={MIN_WIDTH_ZERO_SX}>
      <ButtonBase
        type="button"
        onClick={handleToggle}
        aria-expanded={expanded}
        sx={CONTAINER_TOGGLE_SX}
      >
        <ChevronIcon sx={expanded ? CHEVRON_EXPANDED_SX : CHEVRON_COLLAPSED_SX} />
        <JsonKeyLabel label={label} isIndex={isIndex} />
        <Typography component="span" variant="caption" sx={COUNT_LABEL_SX}>
          {expanded ? countText : collapsedPreview}
        </Typography>
      </ButtonBase>
      {expanded ? (
        <JsonEntries container={container} depth={depth + 1} expandControl={expandControl} />
      ) : null}
    </Box>
  )
})

const JsonNode = memo(function JsonNode({
  label,
  isIndex,
  value,
  depth,
  expandControl
}: {
  label: string
  isIndex: boolean
  value: JsonValue
  depth: number
  expandControl: ExpandControl
}): ReactNode {
  if (!isJsonContainer(value)) {
    return (
      <Box sx={NODE_ROW_SX}>
        <JsonKeyLabel label={label} isIndex={isIndex} />
        <Box sx={NODE_VALUE_FLEX_SX}>
          <PrimitiveValue value={value} />
        </Box>
      </Box>
    )
  }

  if (jsonContainerSummary(value).count === 0) {
    return (
      <Box sx={NODE_ROW_SX}>
        <JsonKeyLabel label={label} isIndex={isIndex} />
        <Box component="span" sx={PRIMITIVE_EMPTY_SX}>
          {Array.isArray(value) ? '[]' : '{}'}
        </Box>
      </Box>
    )
  }

  if (depth >= MAX_RENDER_DEPTH) {
    return (
      <Box sx={NODE_ROW_SX}>
        <JsonKeyLabel label={label} isIndex={isIndex} />
        <Box component="span" sx={DEPTH_FALLBACK_SX}>
          {JSON.stringify(value)}
        </Box>
      </Box>
    )
  }

  return (
    <JsonContainerNode
      label={label}
      isIndex={isIndex}
      container={value}
      depth={depth}
      expandControl={expandControl}
    />
  )
})

function ModeToggleButton({
  active,
  bordered,
  onClick,
  children
}: {
  active: boolean
  bordered?: boolean
  onClick: () => void
  children: ReactNode
}): ReactNode {
  const sx = bordered
    ? active
      ? MODE_BTN_ACTIVE_BORDERED_SX
      : MODE_BTN_INACTIVE_BORDERED_SX
    : active
      ? MODE_BTN_ACTIVE_SX
      : MODE_BTN_INACTIVE_SX
  return (
    <ButtonBase type="button" onClick={onClick} aria-pressed={active} sx={sx}>
      {children}
    </ButtonBase>
  )
}

/**
 * Isolates ephemeral copy-confirmation UI state (`copied` + 1.2s timer) so clicking Copy
 * never re-renders the recursive JSON tree below.
 */
const JsonCopyButton = memo(function JsonCopyButton({
  getFormattedJson
}: {
  getFormattedJson: () => string
}): ReactNode {
  useUiLanguage()
  const [copied, setCopied] = useState(false)
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(
    () => () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current)
    },
    []
  )

  const handleCopy = useCallback((): void => {
    if (typeof navigator === 'undefined' || !navigator.clipboard) return
    void navigator.clipboard
      .writeText(getFormattedJson())
      .then(() => {
        setCopied(true)
        if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current)
        copiedTimerRef.current = setTimeout(() => setCopied(false), 1200)
      })
      .catch(() => setCopied(false))
  }, [getFormattedJson])

  const copyLabel = copied ? chatCopy.messageCopied : chatCopy.copy
  return (
    <IconButton
      type="button"
      size="small"
      aria-label={copyLabel}
      title={copyLabel}
      onClick={handleCopy}
      sx={COPY_ICON_BTN_SX}
    >
      {copied ? <CopiedIcon size={13} /> : <CopyIcon size={13} />}
    </IconButton>
  )
})

type StructuredJsonHeaderProps = {
  label?: string
  rootSummary: string
  mode: 'tree' | 'raw'
  hasNested: boolean
  expandedAll: boolean
  onSelectTree: () => void
  onSelectRaw: () => void
  onToggleExpandAll: () => void
  getFormattedJson: () => string
}

const StructuredJsonHeader = memo(function StructuredJsonHeader({
  label = 'JSON',
  rootSummary,
  mode,
  hasNested,
  expandedAll,
  onSelectTree,
  onSelectRaw,
  onToggleExpandAll,
  getFormattedJson
}: StructuredJsonHeaderProps): ReactNode {
  useUiLanguage()
  return (
    <Box sx={HEADER_SX}>
      <Box sx={HEADER_TITLE_GROUP_SX}>
        <Typography variant="caption" sx={HEADER_LABEL_SX}>
          {label}
        </Typography>
        <Typography variant="caption" color="text.secondary">
          {rootSummary}
        </Typography>
      </Box>
      <Box sx={HEADER_ACTIONS_SX}>
        {mode === 'tree' && hasNested ? (
          <Button type="button" size="small" onClick={onToggleExpandAll} sx={EXPAND_ALL_BTN_SX}>
            {expandedAll ? chatCopy.collapseAll : chatCopy.expandAll}
          </Button>
        ) : null}
        <Box sx={MODE_GROUP_SX}>
          <ModeToggleButton active={mode === 'tree'} onClick={onSelectTree}>
            {chatCopy.jsonTreeView}
          </ModeToggleButton>
          <ModeToggleButton active={mode === 'raw'} bordered onClick={onSelectRaw}>
            {chatCopy.jsonRawView}
          </ModeToggleButton>
        </Box>
        <JsonCopyButton getFormattedJson={getFormattedJson} />
      </Box>
    </Box>
  )
})

export type StructuredJsonViewProps = {
  value: JsonContainer
  label?: string
}

function StructuredJsonView({ value, label }: StructuredJsonViewProps): ReactNode {
  useUiLanguage()
  const [mode, setMode] = useState<'tree' | 'raw'>('tree')
  const [expandControl, setExpandControl] = useState<ExpandControl>({
    mode: 'default',
    revision: 0
  })

  // Lazily serialize pretty JSON only when viewing raw mode or copying.
  const rawJsonText = useMemo(
    () => (mode === 'raw' ? JSON.stringify(value, null, 2) : null),
    [mode, value]
  )
  const getFormattedJson = useCallback(
    (): string => rawJsonText ?? JSON.stringify(value, null, 2),
    [rawJsonText, value]
  )
  const hasNested = useMemo(() => hasNestedContainers(value), [value])
  const rootSummary = containerCountLabel(value)
  const isRootEmpty = jsonContainerSummary(value).count === 0

  const handleSelectTree = useCallback(() => setMode('tree'), [])
  const handleSelectRaw = useCallback(() => setMode('raw'), [])
  const toggleExpandAll = useCallback((): void => {
    setExpandControl((prev) => ({
      mode: prev.mode === 'all' ? 'none' : 'all',
      revision: prev.revision + 1
    }))
  }, [])

  return (
    <Box data-phi-structured-json="true" sx={CARD_SX}>
      <StructuredJsonHeader
        label={label}
        rootSummary={rootSummary}
        mode={mode}
        hasNested={hasNested}
        expandedAll={expandControl.mode === 'all'}
        onSelectTree={handleSelectTree}
        onSelectRaw={handleSelectRaw}
        onToggleExpandAll={toggleExpandAll}
        getFormattedJson={getFormattedJson}
      />
      <Box sx={BODY_SX}>
        {mode === 'raw' ? (
          <Box component="pre" sx={RAW_PRE_SX}>
            {rawJsonText}
          </Box>
        ) : isRootEmpty ? (
          <Box component="span" sx={PRIMITIVE_EMPTY_SX}>
            {Array.isArray(value) ? '[]' : '{}'}
          </Box>
        ) : (
          <JsonEntries container={value} depth={0} expandControl={expandControl} />
        )}
      </Box>
    </Box>
  )
}

export default memo(StructuredJsonView)
