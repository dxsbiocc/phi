import { Box, Button, ButtonBase, IconButton, Typography } from '@mui/material'
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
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

function JsonKeyLabel({ label, isIndex }: { label: string; isIndex: boolean }): ReactNode {
  return (
    <Box
      component="span"
      sx={{
        color: isIndex ? 'text.disabled' : 'primary.main',
        fontWeight: isIndex ? 500 : 600,
        flexShrink: 0,
        userSelect: 'text'
      }}
    >
      {isIndex ? `[${label}]` : label}
      <Box component="span" sx={{ color: 'text.disabled', fontWeight: 400 }}>
        :
      </Box>
    </Box>
  )
}

function PrimitiveValue({ value }: { value: JsonPrimitive }): ReactNode {
  if (value === null) {
    return (
      <Box component="span" sx={{ color: 'text.disabled', fontStyle: 'italic' }}>
        null
      </Box>
    )
  }
  if (typeof value === 'boolean') {
    return (
      <Box component="span" sx={{ color: 'warning.main', fontWeight: 600 }}>
        {String(value)}
      </Box>
    )
  }
  if (typeof value === 'number') {
    return (
      <Box component="span" sx={{ color: 'info.main', fontWeight: 500 }}>
        {String(value)}
      </Box>
    )
  }
  if (value === '') {
    return (
      <Box component="span" sx={{ color: 'text.disabled' }}>
        &quot;&quot;
      </Box>
    )
  }
  return (
    <Box
      component="span"
      sx={{
        color: 'text.primary',
        whiteSpace: 'pre-wrap',
        overflowWrap: 'anywhere',
        wordBreak: 'break-word'
      }}
    >
      {value}
    </Box>
  )
}

function JsonEntries({
  container,
  depth,
  expandControl
}: {
  container: JsonContainer
  depth: number
  expandControl: ExpandControl
}): ReactNode {
  const isArray = Array.isArray(container)
  const entries: Array<[string, JsonValue]> = isArray
    ? container.map((item, index) => [String(index), item])
    : Object.entries(container)

  return (
    <Box
      sx={{
        display: 'flex',
        flexDirection: 'column',
        gap: 0.5,
        ...(depth > 0
          ? { ml: 1.25, pl: 1.5, mt: 0.5, borderLeft: 1, borderColor: 'divider' }
          : null)
      }}
    >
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
}

function JsonContainerNode({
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

  const countText = containerCountLabel(container)
  const collapsedPreview = Array.isArray(container) ? `[ ${countText} ]` : `{ ${countText} }`

  return (
    <Box sx={{ minWidth: 0 }}>
      <ButtonBase
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        aria-expanded={expanded}
        sx={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 0.5,
          py: 0.125,
          px: 0.5,
          ml: -0.5,
          borderRadius: 1,
          textAlign: 'left',
          '&:hover': { bgcolor: 'action.hover' }
        }}
      >
        <ChevronIcon
          sx={{
            fontSize: 13,
            color: 'text.secondary',
            flexShrink: 0,
            transform: expanded ? 'rotate(0deg)' : 'rotate(-90deg)',
            transition: 'transform 120ms ease'
          }}
        />
        <JsonKeyLabel label={label} isIndex={isIndex} />
        <Typography
          component="span"
          variant="caption"
          sx={{ fontFamily: 'var(--font-mono)', color: 'text.secondary', ml: 0.25 }}
        >
          {expanded ? countText : collapsedPreview}
        </Typography>
      </ButtonBase>
      {expanded ? (
        <JsonEntries container={container} depth={depth + 1} expandControl={expandControl} />
      ) : null}
    </Box>
  )
}

function JsonNode({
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
      <Box sx={{ display: 'flex', alignItems: 'baseline', gap: 0.75, minWidth: 0 }}>
        <JsonKeyLabel label={label} isIndex={isIndex} />
        <Box sx={{ minWidth: 0, flex: 1 }}>
          <PrimitiveValue value={value} />
        </Box>
      </Box>
    )
  }

  if (jsonContainerSummary(value).count === 0) {
    return (
      <Box sx={{ display: 'flex', alignItems: 'baseline', gap: 0.75, minWidth: 0 }}>
        <JsonKeyLabel label={label} isIndex={isIndex} />
        <Box component="span" sx={{ color: 'text.disabled' }}>
          {Array.isArray(value) ? '[]' : '{}'}
        </Box>
      </Box>
    )
  }

  if (depth >= MAX_RENDER_DEPTH) {
    return (
      <Box sx={{ display: 'flex', alignItems: 'baseline', gap: 0.75, minWidth: 0 }}>
        <JsonKeyLabel label={label} isIndex={isIndex} />
        <Box component="span" sx={{ color: 'text.secondary', overflowWrap: 'anywhere' }}>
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
}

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
  return (
    <ButtonBase
      type="button"
      onClick={onClick}
      aria-pressed={active}
      sx={{
        px: 1,
        py: 0.25,
        fontSize: '0.75rem',
        fontWeight: active ? 600 : 400,
        ...(bordered ? { borderLeft: 1, borderColor: 'divider' } : null),
        bgcolor: active ? 'background.paper' : 'transparent',
        color: active ? 'text.primary' : 'text.secondary'
      }}
    >
      {children}
    </ButtonBase>
  )
}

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

type StructuredJsonHeaderProps = {
  label?: string
  rootSummary: string
  mode: 'tree' | 'raw'
  hasNested: boolean
  expandedAll: boolean
  copied: boolean
  onModeChange: (next: 'tree' | 'raw') => void
  onToggleExpandAll: () => void
  onCopy: () => void
}

function StructuredJsonHeader({
  label = 'JSON',
  rootSummary,
  mode,
  hasNested,
  expandedAll,
  copied,
  onModeChange,
  onToggleExpandAll,
  onCopy
}: StructuredJsonHeaderProps): ReactNode {
  const copyLabel = copied ? chatCopy.messageCopied : chatCopy.copy
  return (
    <Box sx={HEADER_SX}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <Typography
          variant="caption"
          sx={{ fontFamily: 'var(--font-mono)', fontWeight: 700, color: 'text.primary' }}
        >
          {label}
        </Typography>
        <Typography variant="caption" color="text.secondary">
          {rootSummary}
        </Typography>
      </Box>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
        {mode === 'tree' && hasNested ? (
          <Button
            type="button"
            size="small"
            onClick={onToggleExpandAll}
            sx={{
              minWidth: 0,
              px: 1,
              py: 0.25,
              fontSize: '0.75rem',
              color: 'text.secondary',
              textTransform: 'none'
            }}
          >
            {expandedAll ? chatCopy.collapseAll : chatCopy.expandAll}
          </Button>
        ) : null}
        <Box
          sx={{
            display: 'inline-flex',
            border: 1,
            borderColor: 'divider',
            borderRadius: 1,
            overflow: 'hidden'
          }}
        >
          <ModeToggleButton active={mode === 'tree'} onClick={() => onModeChange('tree')}>
            {chatCopy.jsonTreeView}
          </ModeToggleButton>
          <ModeToggleButton active={mode === 'raw'} bordered onClick={() => onModeChange('raw')}>
            {chatCopy.jsonRawView}
          </ModeToggleButton>
        </Box>
        <IconButton
          type="button"
          size="small"
          aria-label={copyLabel}
          title={copyLabel}
          onClick={onCopy}
          sx={{ width: 26, height: 26, color: 'text.secondary' }}
        >
          {copied ? <CopiedIcon size={13} /> : <CopyIcon size={13} />}
        </IconButton>
      </Box>
    </Box>
  )
}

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
  const [copied, setCopied] = useState(false)
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(
    () => () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current)
    },
    []
  )

  const formattedJson = useMemo(() => JSON.stringify(value, null, 2), [value])
  const hasNested = useMemo(() => hasNestedContainers(value), [value])
  const rootSummary = containerCountLabel(value)
  const isRootEmpty = jsonContainerSummary(value).count === 0

  const handleCopy = (): void => {
    if (typeof navigator === 'undefined' || !navigator.clipboard) return
    void navigator.clipboard
      .writeText(formattedJson)
      .then(() => {
        setCopied(true)
        if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current)
        copiedTimerRef.current = setTimeout(() => setCopied(false), 1200)
      })
      .catch(() => setCopied(false))
  }

  const toggleExpandAll = (): void => {
    setExpandControl((prev) => ({
      mode: prev.mode === 'all' ? 'none' : 'all',
      revision: prev.revision + 1
    }))
  }

  return (
    <Box data-phi-structured-json="true" sx={CARD_SX}>
      <StructuredJsonHeader
        label={label}
        rootSummary={rootSummary}
        mode={mode}
        hasNested={hasNested}
        expandedAll={expandControl.mode === 'all'}
        copied={copied}
        onModeChange={setMode}
        onToggleExpandAll={toggleExpandAll}
        onCopy={handleCopy}
      />
      <Box sx={BODY_SX}>
        {mode === 'raw' ? (
          <Box component="pre" sx={RAW_PRE_SX}>
            {formattedJson}
          </Box>
        ) : isRootEmpty ? (
          <Box component="span" sx={{ color: 'text.disabled' }}>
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
