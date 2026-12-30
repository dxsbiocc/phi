import { useUiLanguage } from '../../../lib/i18n'
import { workspacePanelCardBorderColor } from '../../../lib/workspaceAtmosphere'
import { GLASS_BACKDROP } from '../../../minimalTheme/tokens'
import { wrapperCopy } from '../lib/wrapperCopy'
import {
  Background,
  BackgroundVariant,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Edge,
  type NodeProps
} from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { Box, IconButton, Stack, Tooltip, Typography, useTheme, type Theme } from '@mui/material'
import { alpha } from '@mui/material/styles'
import { createContext, memo, useCallback, useContext, useMemo, useState } from 'react'
import { FiMaximize2, FiZoomIn, FiZoomOut } from 'react-icons/fi'
import type { WrapperFlowGraph, WrapperFlowNode, WrapperFlowNodeData } from '../lib/wrapperFlow'

export type WrapperFlowDiagramMode = 'definition' | 'runtime'

interface DiagramInteractionState {
  mode: WrapperFlowDiagramMode
  hoveredNodeId: string | null
  activeNodeIds: ReadonlySet<string> | null
}

const DiagramInteractionContext = createContext<DiagramInteractionState>({
  mode: 'definition',
  hoveredNodeId: null,
  activeNodeIds: null
})

function stateColor(theme: Theme, data: WrapperFlowNodeData): string {
  if (data.kind === 'io') return theme.palette.text.secondary
  switch (data.state) {
    case 'running':
      return theme.palette.info.main
    case 'completed':
      return theme.palette.success.main
    case 'failed':
      return theme.palette.error.main
    default:
      return theme.palette.text.secondary
  }
}

function runStepStateLabel(state: WrapperFlowNodeData['state']): string {
  switch (state) {
    case 'running':
      return wrapperCopy.stepStates.running
    case 'completed':
      return wrapperCopy.stepStates.completed
    case 'failed':
      return wrapperCopy.stepStates.failed
    default:
      return wrapperCopy.stepStates.pending
  }
}

function renderWrappableLabel(label: string): React.ReactNode {
  if (!label.includes('_') || label.length <= 24) return label
  const parts = label.split('_')
  return parts.map((part, idx) => (
    <span key={idx}>
      {idx > 0 ? '_' : ''}
      {part}
      {idx < parts.length - 1 ? <wbr /> : null}
    </span>
  ))
}

const WrapperFlowStepNode = memo(function WrapperFlowStepNode({
  id,
  data,
  type
}: NodeProps<WrapperFlowNode>): React.JSX.Element {
  useUiLanguage()
  const theme = useTheme()
  const { mode, hoveredNodeId, activeNodeIds } = useContext(DiagramInteractionContext)
  const isIo = data.kind === 'io'
  const isInput = isIo && type === 'input'
  const isOutput = isIo && type === 'output'
  const isEntryStep = !isIo && mode === 'definition' && data.dagRole === 'entry'
  const isTerminalStep = !isIo && mode === 'definition' && data.dagRole === 'terminal'
  const hasLeftAccent = isInput || isEntryStep
  const hasRightAccent = isOutput || isTerminalStep
  const showTargetHandle = !isIo || isOutput
  const showSourceHandle = !isIo || isInput

  const isHovered = hoveredNodeId === id
  const isHighlighted = activeNodeIds ? activeNodeIds.has(id) : false
  const isDimmed = Boolean(activeNodeIds && !isHighlighted)

  const runtimeColor = stateColor(theme, data)
  const isDark = theme.palette.mode === 'dark'

  const accentColor = hasLeftAccent
    ? theme.palette.primary.main
    : hasRightAccent
      ? theme.palette.info.main
      : mode === 'runtime'
        ? runtimeColor
        : theme.palette.primary.main

  const borderColor = isHovered
    ? accentColor
    : isHighlighted && activeNodeIds
      ? alpha(accentColor, 0.7)
      : isIo
        ? workspacePanelCardBorderColor(theme)
        : mode === 'runtime'
          ? runtimeColor
          : alpha(theme.palette.text.primary, isDark ? 0.2 : 0.14)

  const backgroundColor = isHovered
    ? alpha(accentColor, isDark ? 0.16 : 0.09)
    : hasLeftAccent || hasRightAccent
      ? alpha(accentColor, isDark ? 0.1 : 0.055)
      : isDark
        ? alpha(theme.palette.common.white, 0.055)
        : alpha(theme.palette.common.white, 0.32)

  const handleStyle = {
    width: 6,
    height: 6,
    border: `1.5px solid ${isHovered || isHighlighted ? accentColor : theme.palette.divider}`,
    background: isDark
      ? alpha(theme.palette.common.white, 0.78)
      : alpha(theme.palette.common.white, 0.88),
    opacity: isDimmed ? 0.25 : 0.9
  }

  const shouldWrap = !isIo && mode === 'definition' && data.label.length > 24

  return (
    <Box
      data-phi-flow-node={id}
      sx={{
        position: 'relative',
        px: isIo ? 1.5 : 1.75,
        py: isIo ? 0.85 : mode === 'runtime' ? 0.75 : 1,
        borderRadius: 1.25,
        border: '1px solid',
        borderColor,
        borderLeftWidth: hasLeftAccent ? 3 : 1,
        borderLeftColor: hasLeftAccent ? accentColor : borderColor,
        borderRightWidth: hasRightAccent ? 3 : 1,
        borderRightColor: hasRightAccent ? accentColor : borderColor,
        bgcolor: backgroundColor,
        minWidth: isIo ? 116 : 124,
        maxWidth: shouldWrap ? 228 : undefined,
        textAlign: 'center',
        cursor: 'pointer',
        opacity: isDimmed ? 0.35 : 1,
        boxShadow: isHovered
          ? `0 0 0 3px ${alpha(accentColor, 0.16)}, 0 4px 12px ${alpha(theme.palette.common.black, isDark ? 0.35 : 0.08)}`
          : isIo
            ? 'none'
            : `0 1px 3px ${alpha(theme.palette.common.black, isDark ? 0.28 : 0.05)}`,
        transition:
          'opacity 150ms ease, border-color 150ms ease, background-color 150ms ease, box-shadow 150ms ease'
      }}
    >
      {showTargetHandle && <Handle type="target" position={Position.Left} style={handleStyle} />}

      <Stack
        direction="row"
        spacing={0.625}
        sx={{ alignItems: 'center', justifyContent: 'center' }}
      >
        {isInput && data.required && (
          <Box
            component="span"
            title={wrapperCopy.required}
            sx={{
              width: 6,
              height: 6,
              borderRadius: '50%',
              bgcolor: 'error.main',
              flexShrink: 0
            }}
          />
        )}
        <Typography
          variant="caption"
          sx={{
            fontFamily: isIo || mode === 'definition' ? 'var(--font-mono)' : undefined,
            fontSize: '0.78rem',
            fontWeight: 600,
            display: 'block',
            lineHeight: 1.35,
            color: 'text.primary',
            whiteSpace: shouldWrap ? 'normal' : 'nowrap',
            overflowWrap: shouldWrap ? 'break-word' : undefined
          }}
        >
          {shouldWrap ? renderWrappableLabel(data.label) : data.label}
        </Typography>
        {isIo && data.paramType && (
          <Box
            component="span"
            sx={{
              px: 0.6,
              py: 0.1,
              borderRadius: 0.75,
              fontSize: '0.65rem',
              fontFamily: 'var(--font-mono)',
              lineHeight: 1.25,
              color: 'text.secondary',
              bgcolor: alpha(theme.palette.text.primary, isDark ? 0.12 : 0.06),
              flexShrink: 0
            }}
          >
            {data.paramType}
          </Box>
        )}
      </Stack>

      {!isIo && mode === 'runtime' && (
        <Typography
          variant="caption"
          sx={{
            color: runtimeColor,
            fontSize: '0.7rem',
            display: 'block',
            lineHeight: 1.3,
            mt: 0.25,
            opacity: data.state === 'pending' ? 0.65 : 1
          }}
        >
          {runStepStateLabel(data.state)}
        </Typography>
      )}

      {showSourceHandle && <Handle type="source" position={Position.Right} style={handleStyle} />}
    </Box>
  )
})

const nodeTypes = {
  default: WrapperFlowStepNode,
  input: WrapperFlowStepNode,
  output: WrapperFlowStepNode
}

function DiagramControlsToolbar({ padding }: { padding: number }): React.JSX.Element {
  useUiLanguage()
  const theme = useTheme()
  const { zoomIn, zoomOut, fitView } = useReactFlow()
  const isDark = theme.palette.mode === 'dark'

  return (
    <Stack
      direction="row"
      spacing={0.25}
      sx={{
        position: 'absolute',
        top: 10,
        right: 10,
        zIndex: 4,
        p: 0.35,
        borderRadius: 1.25,
        backgroundClip: 'padding-box',
        border: '1px solid',
        borderColor: workspacePanelCardBorderColor(theme),
        bgcolor: isDark
          ? alpha(theme.palette.common.black, 0.3)
          : alpha(theme.palette.common.white, 0.32),
        backdropFilter: GLASS_BACKDROP.subtle,
        boxShadow: `0 1px 4px ${alpha(theme.palette.common.black, isDark ? 0.3 : 0.06)}`
      }}
    >
      <Tooltip title={wrapperCopy.diagramZoomIn}>
        <IconButton
          size="small"
          aria-label={wrapperCopy.diagramZoomIn}
          onClick={() => void zoomIn({ duration: 180 })}
          sx={{ p: 0.5, borderRadius: 0.75 }}
        >
          <FiZoomIn size={14} />
        </IconButton>
      </Tooltip>
      <Tooltip title={wrapperCopy.diagramZoomOut}>
        <IconButton
          size="small"
          aria-label={wrapperCopy.diagramZoomOut}
          onClick={() => void zoomOut({ duration: 180 })}
          sx={{ p: 0.5, borderRadius: 0.75 }}
        >
          <FiZoomOut size={14} />
        </IconButton>
      </Tooltip>
      <Tooltip title={wrapperCopy.diagramFitView}>
        <IconButton
          size="small"
          aria-label={wrapperCopy.diagramFitView}
          onClick={() => void fitView({ padding, maxZoom: 1.15, duration: 220 })}
          sx={{ p: 0.5, borderRadius: 0.75 }}
        >
          <FiMaximize2 size={14} />
        </IconButton>
      </Tooltip>
    </Stack>
  )
}

export interface WrapperFlowDiagramProps {
  graph: WrapperFlowGraph
  height?: number
  /** 'definition' hides runtime step states like "Pending" and shows interactive controls; 'runtime' shows live step states. */
  mode?: WrapperFlowDiagramMode
  /** Externally-hovered param key (e.g. from Inputs/Outputs list) to highlight the matching I/O node. */
  highlightedParamKey?: string | null
  /** Called when hovering/leaving an I/O node that maps to a contract parameter/output. */
  onHoverParamKey?: (paramKey: string | null) => void
}

/**
 * Interactive read-only structure / live-state diagram for a wrapper.
 * Supports pan, zoom, fit-to-view, and node/edge hover highlighting while
 * keeping definition views free of runtime state labels.
 */
export function WrapperFlowDiagram({
  graph,
  height = 240,
  mode = 'definition',
  highlightedParamKey = null,
  onHoverParamKey
}: WrapperFlowDiagramProps): React.JSX.Element {
  useUiLanguage()
  const theme = useTheme()
  const [localHoveredNodeId, setLocalHoveredNodeId] = useState<string | null>(null)

  const isMultiStepDag = useMemo(
    () => graph.nodes.filter((node) => node.data.kind === 'step').length > 1,
    [graph.nodes]
  )
  const stepCount = useMemo(
    () => graph.nodes.filter((node) => node.data.kind === 'step').length,
    [graph.nodes]
  )
  const showChrome = mode === 'definition' && height >= 180
  const fitPadding = isMultiStepDag ? 0.16 : 0.22

  // Resolve the active hovered node from either direct canvas hover or external param-row hover,
  // verifying it exists in the current graph so stale IDs never dim the entire diagram.
  const effectiveHoveredNodeId = useMemo(() => {
    if (localHoveredNodeId && graph.nodes.some((node) => node.id === localHoveredNodeId)) {
      return localHoveredNodeId
    }
    if (!highlightedParamKey) return null
    return graph.nodes.find((node) => node.data.paramKey === highlightedParamKey)?.id ?? null
  }, [localHoveredNodeId, highlightedParamKey, graph.nodes])

  const { activeNodeIds, activeEdgeIds } = useMemo(() => {
    if (!effectiveHoveredNodeId) {
      return { activeNodeIds: null, activeEdgeIds: null }
    }
    const nodes = new Set<string>([effectiveHoveredNodeId])
    const edges = new Set<string>()
    for (const edge of graph.edges) {
      if (edge.source === effectiveHoveredNodeId || edge.target === effectiveHoveredNodeId) {
        edges.add(edge.id)
        nodes.add(edge.source)
        nodes.add(edge.target)
      }
    }
    return { activeNodeIds: nodes, activeEdgeIds: edges }
  }, [effectiveHoveredNodeId, graph.edges])

  const interactionValue = useMemo<DiagramInteractionState>(
    () => ({ mode, hoveredNodeId: effectiveHoveredNodeId, activeNodeIds }),
    [mode, effectiveHoveredNodeId, activeNodeIds]
  )

  const styledEdges = useMemo<Edge[]>(() => {
    const baseStroke = alpha(
      theme.palette.text.secondary,
      theme.palette.mode === 'dark' ? 0.55 : 0.45
    )
    const activeStroke = theme.palette.primary.main
    return graph.edges.map((edge) => {
      const isHighlighted = activeEdgeIds ? activeEdgeIds.has(edge.id) : false
      const isDimmed = Boolean(activeEdgeIds && !isHighlighted)
      const stroke = isHighlighted ? activeStroke : baseStroke
      return {
        ...edge,
        animated: isHighlighted,
        zIndex: isHighlighted ? 2 : 0,
        style: {
          strokeWidth: isHighlighted ? 2 : 1.25,
          stroke,
          opacity: isDimmed ? 0.22 : 1,
          transition: 'opacity 150ms ease, stroke 150ms ease, stroke-width 150ms ease'
        },
        markerEnd: {
          type: MarkerType.ArrowClosed,
          color: stroke,
          width: 14,
          height: 14
        }
      }
    })
  }, [
    graph.edges,
    activeEdgeIds,
    theme.palette.mode,
    theme.palette.primary.main,
    theme.palette.text.secondary
  ])

  const handleNodeMouseEnter = useCallback(
    (_event: React.MouseEvent, node: WrapperFlowNode) => {
      setLocalHoveredNodeId(node.id)
      onHoverParamKey?.(node.data.paramKey ?? null)
    },
    [onHoverParamKey]
  )

  const handleNodeMouseLeave = useCallback(() => {
    setLocalHoveredNodeId(null)
    onHoverParamKey?.(null)
  }, [onHoverParamKey])

  const isDark = theme.palette.mode === 'dark'

  const isInteractiveCanvas = mode === 'definition'
  const allowRuntimePan = graph.nodes.length > 8

  return (
    <Box
      data-phi-wrapper-flow-diagram={mode}
      onMouseLeave={handleNodeMouseLeave}
      sx={{
        position: 'relative',
        height,
        borderRadius: 1.5,
        overflow: 'hidden',
        border: '1px solid',
        borderColor: workspacePanelCardBorderColor(theme),
        bgcolor: isDark
          ? alpha(theme.palette.common.white, 0.024)
          : alpha(theme.palette.text.primary, 0.018),
        '& .react-flow__node-default, & .react-flow__node-input, & .react-flow__node-output': {
          padding: 0,
          border: 'none',
          borderRadius: 0,
          background: 'transparent',
          width: 'auto',
          boxShadow: 'none'
        },
        ...(isInteractiveCanvas || allowRuntimePan
          ? {
              '& .react-flow__pane': {
                cursor: 'grab'
              },
              '& .react-flow__pane.dragging': {
                cursor: 'grabbing'
              }
            }
          : {})
      }}
    >
      <DiagramInteractionContext.Provider value={interactionValue}>
        <ReactFlowProvider>
          <ReactFlow
            nodes={graph.nodes}
            edges={styledEdges}
            nodeTypes={nodeTypes}
            fitView
            fitViewOptions={{ padding: fitPadding, maxZoom: 1.15 }}
            minZoom={0.2}
            maxZoom={2.2}
            nodesDraggable={false}
            nodesConnectable={false}
            elementsSelectable={false}
            panOnDrag={isInteractiveCanvas || allowRuntimePan}
            zoomOnScroll={isInteractiveCanvas}
            zoomOnPinch={isInteractiveCanvas || allowRuntimePan}
            zoomOnDoubleClick={isInteractiveCanvas}
            onNodeMouseEnter={handleNodeMouseEnter}
            onNodeMouseLeave={handleNodeMouseLeave}
            proOptions={{ hideAttribution: true }}
          >
            <Background
              variant={BackgroundVariant.Dots}
              gap={18}
              size={1}
              color={alpha(theme.palette.text.primary, isDark ? 0.14 : 0.1)}
            />
          </ReactFlow>

          {showChrome && (
            <>
              <Box
                sx={{
                  position: 'absolute',
                  top: 10,
                  left: 10,
                  zIndex: 4,
                  px: 1,
                  py: 0.35,
                  borderRadius: 1,
                  backgroundClip: 'padding-box',
                  border: '1px solid',
                  borderColor: workspacePanelCardBorderColor(theme),
                  bgcolor: isDark
                    ? alpha(theme.palette.common.black, 0.3)
                    : alpha(theme.palette.common.white, 0.32),
                  backdropFilter: GLASS_BACKDROP.subtle,
                  pointerEvents: 'none'
                }}
              >
                <Typography variant="caption" color="text.secondary" sx={{ fontSize: '0.72rem' }}>
                  {isMultiStepDag
                    ? wrapperCopy.diagramStats(stepCount, graph.edges.length)
                    : wrapperCopy.diagramIoLabel}
                </Typography>
              </Box>

              <DiagramControlsToolbar padding={fitPadding} />
            </>
          )}
        </ReactFlowProvider>
      </DiagramInteractionContext.Provider>
    </Box>
  )
}
