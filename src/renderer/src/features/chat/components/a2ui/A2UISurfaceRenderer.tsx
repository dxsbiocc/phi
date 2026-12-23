import {
  Accordion,
  AccordionDetails,
  AccordionSummary,
  Box,
  Button as MuiButton,
  Chip,
  Paper,
  Stack as MuiStack,
  Tab,
  Tabs as MuiTabs,
  Typography,
  type TabsActions
} from '@mui/material'
import type React from 'react'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  A2UIBadgeNode,
  A2UIButtonNode,
  A2UIDataModel,
  A2UIDataValue,
  A2UINode,
  A2UISectionNode,
  A2UIStackNode,
  A2UITabItem,
  A2UITabsNode,
  A2UITextNode
} from '../../../../../../shared/a2uiTypes'
import { PhiIcons } from '../../../../icons'
import { useUiLanguage } from '../../../../lib/i18n'
import {
  EMPTY_A2UI_ERRORS,
  evaluateA2UIVisibleWhen,
  getA2UIDataValue,
  getCompiledA2UIRootPlan,
  isA2UINodeRenderable,
  readCompiledControlValue,
  resolveVisibleA2UIDataModel,
  type A2UIFieldError,
  type A2UITableSortState,
  type CompiledA2UIRootPlan
} from '../../lib/a2uiModel'
import {
  A2UICheckboxGroupControl,
  A2UISelectControl,
  A2UISliderControl,
  A2UISwitchControl,
  A2UITextFieldControl,
  type A2UIRenderMode
} from './A2UIInputControls'
import { A2UISelectableTable } from './A2UISelectableTable'

const ExpandMoreIcon = PhiIcons.action.expand

const ROW_BOUND_CHILD_SX = { flex: '1 1 220px', minWidth: 0 } as const
const ACCORDION_SX = {
  border: '1px solid',
  borderColor: 'divider',
  borderRadius: '12px !important',
  bgcolor: 'background.paper',
  '&::before': { display: 'none' },
  '& .MuiAccordionSummary-root': { minHeight: 48, px: 2, py: 0.5 },
  '& .MuiAccordionSummary-content': { my: 1 }
} as const
const SECTION_PAPER_SX = {
  p: 2,
  borderRadius: 1.5,
  borderColor: 'divider',
  bgcolor: 'background.paper',
  boxShadow: 'none'
} as const
const TABS_PAPER_SX = {
  borderRadius: 1.5,
  borderColor: 'divider',
  bgcolor: 'background.paper',
  overflow: 'hidden'
} as const
const TABS_HEADER_SX = {
  minHeight: 42,
  borderBottom: '1px solid',
  borderColor: 'divider',
  px: 1.5,
  '& .MuiTab-root': { minHeight: 42, py: 0.75, px: 1.5, textTransform: 'none', fontWeight: 600 }
} as const
const ACTION_BUTTON_SX = {
  minHeight: 36,
  px: 2,
  borderRadius: 1.25,
  textTransform: 'none',
  fontWeight: 600
} as const
const COL_ACTION_BUTTON_SX = { ...ACTION_BUTTON_SX, alignSelf: 'flex-start' } as const

export type A2UISurfaceRendererProps = {
  root: A2UINode
  dataModel: A2UIDataModel
  effectiveDataModel?: A2UIDataModel
  mode?: A2UIRenderMode
  submitting?: boolean
  errorsByPath?: Record<string, A2UIFieldError>
  activeTabsByKey?: Record<string, string>
  expandedSectionsByKey?: Record<string, boolean>
  tableSortByKey?: Record<string, A2UITableSortState>
  onTabChange?: (tabsPathKey: string, tabId: string) => void
  onSectionToggle?: (sectionKey: string, expanded: boolean) => void
  onTableSortChange?: (tableKey: string, columnKey: string) => void
  onDataChange?: (bindPath: string, value: A2UIDataValue) => void
  onAction?: (button: A2UIButtonNode) => void
}

type BoundA2UINode = Extract<A2UINode, { bindPath: string }>

type RenderContext = {
  plan: CompiledA2UIRootPlan
  rawDataModel: A2UIDataModel
  effectiveDataModel: A2UIDataModel
  mode: A2UIRenderMode
  submitting: boolean
  errorsByPath: Record<string, A2UIFieldError>
  activeTabsByKey?: Record<string, string>
  expandedSectionsByKey?: Record<string, boolean>
  tableSortByKey?: Record<string, A2UITableSortState>
  onTabChange?: (tabsPathKey: string, tabId: string) => void
  onSectionToggle?: (sectionKey: string, expanded: boolean) => void
  onTableSortChange?: (tableKey: string, columnKey: string) => void
  onChange: (bindPath: string, value: A2UIDataValue) => void
  onAction?: (button: A2UIButtonNode) => void
}

const GAP_SPACING: Record<'sm' | 'md' | 'lg', number> = {
  sm: 1.25,
  md: 2,
  lg: 2.5
}

const BADGE_COLOR: Record<
  NonNullable<A2UIBadgeNode['status']>,
  'success' | 'warning' | 'error' | 'default'
> = {
  ok: 'success',
  warn: 'warning',
  error: 'error',
  neutral: 'default'
}

const TEXT_COLOR: Record<NonNullable<A2UITextNode['tone']>, string> = {
  default: 'text.primary',
  secondary: 'text.secondary',
  warn: 'warning.main',
  error: 'error.main'
}

const A2UITextPrimitive = memo(function A2UITextPrimitive({
  node
}: {
  node: A2UITextNode
}): React.JSX.Element {
  const variant =
    node.variant === 'title' ? 'subtitle2' : node.variant === 'caption' ? 'caption' : 'body2'
  return (
    <Typography
      variant={variant}
      sx={{
        fontWeight: node.variant === 'title' ? 700 : 400,
        color: TEXT_COLOR[node.tone ?? 'default'],
        whiteSpace: 'pre-wrap',
        overflowWrap: 'anywhere'
      }}
    >
      {node.text}
    </Typography>
  )
})

const A2UIBadgePrimitive = memo(function A2UIBadgePrimitive({
  node,
  inRow
}: {
  node: A2UIBadgeNode
  inRow: boolean
}): React.JSX.Element {
  const status = node.status ?? 'neutral'
  return (
    <Box sx={{ display: 'inline-flex', alignSelf: inRow ? 'center' : 'flex-start' }}>
      <Chip
        size="small"
        label={node.label}
        color={BADGE_COLOR[status]}
        variant={status === 'neutral' ? 'outlined' : 'filled'}
        sx={{ height: 24, fontWeight: 600 }}
      />
    </Box>
  )
})

const A2UIButtonPrimitive = memo(function A2UIButtonPrimitive({
  node,
  inRow,
  submitting,
  onAction
}: {
  node: A2UIButtonNode
  inRow: boolean
  submitting: boolean
  onAction?: (button: A2UIButtonNode) => void
}): React.JSX.Element {
  return (
    <MuiButton
      size="small"
      disabled={submitting}
      variant={node.variant === 'secondary' ? 'outlined' : 'contained'}
      sx={inRow ? ACTION_BUTTON_SX : COL_ACTION_BUTTON_SX}
      onClick={() => {
        if (!submitting) onAction?.(node)
      }}
    >
      {node.label}
    </MuiButton>
  )
})

function A2UISectionPrimitive({
  node,
  nodeKey,
  ctx
}: {
  node: A2UISectionNode
  nodeKey: string
  ctx: RenderContext
}): React.JSX.Element {
  const defaultExp = node.defaultExpanded ?? true
  const [localExpanded, setLocalExpanded] = useState(defaultExp)
  const isControlled = ctx.expandedSectionsByKey !== undefined && ctx.onSectionToggle !== undefined
  const expanded = isControlled
    ? (ctx.expandedSectionsByKey?.[nodeKey] ?? defaultExp)
    : (ctx.expandedSectionsByKey?.[nodeKey] ?? localExpanded)

  if (node.collapsible) {
    return (
      <Accordion
        disableGutters
        elevation={0}
        expanded={expanded}
        onChange={(_, next) => {
          if (isControlled) ctx.onSectionToggle?.(nodeKey, next)
          else setLocalExpanded(next)
        }}
        sx={ACCORDION_SX}
      >
        <AccordionSummary expandIcon={<ExpandMoreIcon sx={{ fontSize: 18 }} />}>
          <Box sx={{ minWidth: 0 }}>
            <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
              {node.title}
            </Typography>
            {node.description ? (
              <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
                {node.description}
              </Typography>
            ) : null}
          </Box>
        </AccordionSummary>
        {expanded ? (
          <AccordionDetails sx={{ px: 2, pt: 1, pb: 2 }}>
            <MuiStack spacing={1.75}>
              {renderA2UIChildList(node.children, nodeKey, ctx, false)}
            </MuiStack>
          </AccordionDetails>
        ) : null}
      </Accordion>
    )
  }

  return (
    <Paper variant="outlined" sx={SECTION_PAPER_SX}>
      <MuiStack spacing={1.5}>
        <Box>
          <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
            {node.title}
          </Typography>
          {node.description ? (
            <Typography
              variant="caption"
              color="text.secondary"
              sx={{ display: 'block', mt: 0.25 }}
            >
              {node.description}
            </Typography>
          ) : null}
        </Box>
        <MuiStack spacing={1.75}>
          {renderA2UIChildList(node.children, nodeKey, ctx, false)}
        </MuiStack>
      </MuiStack>
    </Paper>
  )
}

function A2UITabsPrimitive({
  nodeKey,
  ctx,
  visibleTabs
}: {
  nodeKey: string
  ctx: RenderContext
  visibleTabs: readonly A2UITabItem[]
}): React.JSX.Element {
  const [localTabId, setLocalTabId] = useState(visibleTabs[0]?.id ?? '')
  const tabsActionsRef = useRef<TabsActions | null>(null)
  const isControlled = ctx.activeTabsByKey !== undefined && ctx.onTabChange !== undefined
  const controlledId = ctx.activeTabsByKey?.[nodeKey]
  const candidateId = isControlled ? controlledId : (controlledId ?? localTabId)
  const activeTab = visibleTabs.find((item) => item.id === candidateId) ?? visibleTabs[0]
  const activeId = activeTab?.id ?? ''

  useEffect(() => {
    if (typeof window === 'undefined') return
    const frameId = window.requestAnimationFrame(() => tabsActionsRef.current?.updateIndicator())
    return () => window.cancelAnimationFrame(frameId)
  }, [activeId])

  return (
    <Paper variant="outlined" sx={TABS_PAPER_SX}>
      <MuiTabs
        action={tabsActionsRef}
        value={activeId}
        variant="scrollable"
        scrollButtons="auto"
        onChange={(_, nextId: string) => {
          if (isControlled) ctx.onTabChange?.(nodeKey, nextId)
          else setLocalTabId(nextId)
        }}
        sx={TABS_HEADER_SX}
      >
        {visibleTabs.map((tab) => (
          <Tab key={tab.id} value={tab.id} label={tab.label} />
        ))}
      </MuiTabs>
      {activeTab ? (
        <Box sx={{ p: 2 }}>
          <MuiStack spacing={2}>
            {renderA2UIChildList(activeTab.children, `${nodeKey}.${activeTab.id}`, ctx, false)}
          </MuiStack>
        </Box>
      ) : null}
    </Paper>
  )
}

function renderBoundControl(
  node: BoundA2UINode,
  nodeKey: string,
  ctx: RenderContext
): React.JSX.Element {
  const ctrl = ctx.plan.controlLookup[node.bindPath]
  const val = ctrl
    ? readCompiledControlValue(ctrl, ctx.rawDataModel)
    : getA2UIDataValue(ctx.rawDataModel, node.bindPath)
  const err = ctx.errorsByPath[node.bindPath]
  const effectiveMode: A2UIRenderMode = ctx.submitting ? 'readonly' : ctx.mode
  switch (node.type) {
    case 'TextField':
      return (
        <A2UITextFieldControl
          node={node}
          value={val}
          mode={effectiveMode}
          error={err}
          onChange={ctx.onChange}
        />
      )
    case 'Slider':
      return (
        <A2UISliderControl
          node={node}
          value={val}
          mode={effectiveMode}
          error={err}
          onChange={ctx.onChange}
        />
      )
    case 'Select':
      return (
        <A2UISelectControl
          node={node}
          value={val}
          mode={effectiveMode}
          error={err}
          onChange={ctx.onChange}
        />
      )
    case 'CheckboxGroup':
      return (
        <A2UICheckboxGroupControl
          node={node}
          value={val}
          mode={effectiveMode}
          error={err}
          onChange={ctx.onChange}
        />
      )
    case 'Switch':
      return (
        <A2UISwitchControl
          node={node}
          value={val}
          mode={effectiveMode}
          error={err}
          onChange={ctx.onChange}
        />
      )
    case 'SelectableTable':
      return (
        <A2UISelectableTable
          node={node}
          tableKey={nodeKey}
          value={val}
          mode={effectiveMode}
          error={err}
          sortState={ctx.tableSortByKey?.[nodeKey]}
          onSortChange={ctx.onTableSortChange}
          onChange={ctx.onChange}
        />
      )
  }
}

const ROW_STACK_SX_TABLE = [
  { flexWrap: 'wrap', alignItems: 'center', justifyContent: 'flex-start' },
  { flexWrap: 'wrap', alignItems: 'center', justifyContent: 'flex-end' },
  { flexWrap: 'wrap', alignItems: 'flex-start', justifyContent: 'flex-start' },
  { flexWrap: 'wrap', alignItems: 'flex-start', justifyContent: 'flex-end' }
] as const

function rowStackLayoutSx(
  node: A2UIStackNode,
  effectiveDataModel: A2UIDataModel,
  includeButtons: boolean
): Record<string, unknown> | undefined {
  if (node.direction !== 'row') return undefined
  let visibleCount = 0
  let allButtons = true
  let hasInputs = false
  for (let idx = 0; idx < node.children.length; idx += 1) {
    const child = node.children[idx]!
    if (!isA2UINodeRenderable(child, effectiveDataModel, includeButtons)) continue
    visibleCount += 1
    if (child.type !== 'Button') allButtons = false
    if ('bindPath' in child) hasInputs = true
  }
  return ROW_STACK_SX_TABLE[(hasInputs ? 2 : 0) | (visibleCount > 0 && allButtons ? 1 : 0)]
}

function renderA2UIChildList(
  children: readonly A2UINode[],
  keyPrefix: string,
  ctx: RenderContext,
  parentIsRow: boolean
): React.ReactNode[] {
  const out: React.ReactNode[] = []
  for (let idx = 0; idx < children.length; idx += 1) {
    const rendered = renderA2UINode(children[idx]!, `${keyPrefix}.${idx}`, ctx, parentIsRow)
    if (rendered !== null) out.push(rendered)
  }
  return out
}

function renderA2UIStackNode(
  node: A2UIStackNode,
  nodeKey: string,
  ctx: RenderContext
): React.JSX.Element | null {
  const isRow = node.direction === 'row'
  const renderedChildren = renderA2UIChildList(node.children, nodeKey, ctx, isRow)
  if (renderedChildren.length === 0) return null
  return (
    <MuiStack
      key={nodeKey}
      direction={isRow ? 'row' : 'column'}
      spacing={GAP_SPACING[node.gap ?? 'md']}
      useFlexGap
      sx={rowStackLayoutSx(node, ctx.effectiveDataModel, ctx.mode !== 'readonly')}
    >
      {renderedChildren}
    </MuiStack>
  )
}

function renderA2UISectionNode(
  node: A2UISectionNode,
  nodeKey: string,
  ctx: RenderContext
): React.JSX.Element | null {
  const includeButtons = ctx.mode !== 'readonly'
  const hasVisibleChild = node.children.some((child) =>
    isA2UINodeRenderable(child, ctx.effectiveDataModel, includeButtons)
  )
  if (!hasVisibleChild) return null
  return <A2UISectionPrimitive key={nodeKey} node={node} nodeKey={nodeKey} ctx={ctx} />
}

function renderA2UITabsNode(
  node: A2UITabsNode,
  nodeKey: string,
  ctx: RenderContext
): React.JSX.Element | null {
  const includeButtons = ctx.mode !== 'readonly'
  const visibleTabs = node.items.filter((tab) =>
    tab.children.some((child) =>
      isA2UINodeRenderable(child, ctx.effectiveDataModel, includeButtons)
    )
  )
  if (visibleTabs.length === 0) return null
  return <A2UITabsPrimitive key={nodeKey} nodeKey={nodeKey} ctx={ctx} visibleTabs={visibleTabs} />
}

function renderA2UINode(
  node: A2UINode,
  nodeKey: string,
  ctx: RenderContext,
  parentIsRow = false
): React.ReactNode {
  if (!evaluateA2UIVisibleWhen(node.visibleWhen, ctx.effectiveDataModel)) return null
  if ('bindPath' in node) {
    return (
      <Box key={nodeKey} sx={parentIsRow ? ROW_BOUND_CHILD_SX : undefined}>
        {renderBoundControl(node, nodeKey, ctx)}
      </Box>
    )
  }

  switch (node.type) {
    case 'Stack':
      return renderA2UIStackNode(node, nodeKey, ctx)
    case 'Section':
      return renderA2UISectionNode(node, nodeKey, ctx)
    case 'Tabs':
      return renderA2UITabsNode(node, nodeKey, ctx)
    case 'Text':
      return <A2UITextPrimitive key={nodeKey} node={node} />
    case 'Badge':
      return <A2UIBadgePrimitive key={nodeKey} node={node} inRow={parentIsRow} />
    case 'Button':
      if (ctx.mode === 'readonly') return null
      return (
        <A2UIButtonPrimitive
          key={nodeKey}
          node={node}
          inRow={parentIsRow}
          submitting={ctx.submitting}
          onAction={ctx.onAction}
        />
      )
  }
}

export const A2UISurfaceRenderer = memo(function A2UISurfaceRenderer({
  root,
  dataModel,
  effectiveDataModel: precomputedEffectiveDataModel,
  mode = 'interactive',
  submitting = false,
  errorsByPath = EMPTY_A2UI_ERRORS,
  activeTabsByKey,
  expandedSectionsByKey,
  tableSortByKey,
  onTabChange,
  onSectionToggle,
  onTableSortChange,
  onDataChange,
  onAction
}: A2UISurfaceRendererProps): React.JSX.Element {
  useUiLanguage()
  const plan = useMemo(() => getCompiledA2UIRootPlan(root), [root])
  const effectiveDataModel = useMemo(
    () => precomputedEffectiveDataModel ?? resolveVisibleA2UIDataModel(root, dataModel),
    [precomputedEffectiveDataModel, root, dataModel]
  )
  const handleControlChange = useCallback(
    (bindPath: string, value: A2UIDataValue) => {
      if (mode !== 'readonly' && !submitting) onDataChange?.(bindPath, value)
    },
    [mode, submitting, onDataChange]
  )
  const ctx: RenderContext = {
    plan,
    rawDataModel: dataModel,
    effectiveDataModel,
    mode,
    submitting,
    errorsByPath,
    activeTabsByKey,
    expandedSectionsByKey,
    tableSortByKey,
    onTabChange,
    onSectionToggle,
    onTableSortChange,
    onChange: handleControlChange,
    onAction
  }

  return <Box data-phi-a2ui-surface={mode}>{renderA2UINode(root, 'root', ctx, false)}</Box>
})
