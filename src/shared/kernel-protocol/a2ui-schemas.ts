import { z } from 'zod'
import {
  A2UI_MAX_DEPTH,
  A2UI_MAX_FALLBACK_TEXT_LENGTH,
  A2UI_MAX_NODES,
  A2UI_MAX_OPTIONS,
  A2UI_MAX_TABLE_COLUMNS,
  A2UI_MAX_TABLE_ROWS,
  A2UI_MAX_TABS,
  A2UI_MAX_USER_INPUT_LENGTH,
  a2uiPathSchema,
  a2uiSelectOptionSchema,
  a2uiTableColumnSchema,
  a2uiVisibleWhenSchema,
  finiteNumberSchema,
  isSafeA2UIUserText,
  positiveFiniteNumberSchema,
  rawTableRowSchema,
  requiredSafeTextSchema,
  safeIdentifierSchema,
  safeTextSchema,
  type A2UIDataModel,
  type A2UIInteractionResult,
  type A2UINode,
  type A2UIReceiptDetails,
  type A2UIReceiptEntry,
  type A2UISelectableTableNode,
  type A2UISelectOption,
  type A2UISurfacePayload
} from './a2ui-node-types'
import {
  hasA2UIBindPathConflict,
  parseA2UIReceiptDetailsStrict,
  parseA2UISurfacePayload,
  validateA2UIDataModelRecord,
  validateA2UIUserDataModelRecord,
  withinA2UITreePrecheckBounds
} from './a2ui-runtime-validation'
import {
  deleteA2UIValueAtPath,
  evaluateA2UIVisibleWhenRule,
  findA2UIVisibleWhenCycle,
  getA2UIValueAtPath,
  hasA2UIPathDefined,
  isA2UIPathResolvableInSurface,
  isSelfReferentialVisibleWhen,
  resolveVisibleA2UIDataModel,
  setA2UIValueAtPath
} from './a2ui-visibility'

export * from './a2ui-node-types'
export * from './a2ui-submission'
export {
  deleteA2UIValueAtPath,
  evaluateA2UIVisibleWhenRule,
  findA2UIVisibleWhenCycle,
  getA2UIValueAtPath,
  hasA2UIBindPathConflict,
  hasA2UIPathDefined,
  isA2UIPathResolvableInSurface,
  isSelfReferentialVisibleWhen,
  parseA2UIReceiptDetailsStrict,
  parseA2UISurfacePayload,
  resolveVisibleA2UIDataModel,
  setA2UIValueAtPath,
  validateA2UIDataModelRecord,
  validateA2UIUserDataModelRecord,
  withinA2UITreePrecheckBounds
}

const userTextValueSchema = z
  .string()
  .max(A2UI_MAX_USER_INPUT_LENGTH)
  .refine((val) => isSafeA2UIUserText(val, A2UI_MAX_USER_INPUT_LENGTH), {
    message: 'User input text must not contain null bytes or exceed max length'
  })

const fallbackTextValueSchema = z
  .string()
  .max(A2UI_MAX_FALLBACK_TEXT_LENGTH)
  .refine((val) => isSafeA2UIUserText(val, A2UI_MAX_FALLBACK_TEXT_LENGTH), {
    message: 'Fallback text must not contain null bytes or exceed max length'
  })

const textNodeObjectSchema = z
  .object({
    type: z.literal('Text'),
    text: requiredSafeTextSchema,
    variant: z.enum(['title', 'body', 'caption']).optional(),
    tone: z.enum(['default', 'secondary', 'warn', 'error']).optional(),
    visibleWhen: a2uiVisibleWhenSchema.optional()
  })
  .strict()

const badgeNodeObjectSchema = z
  .object({
    type: z.literal('Badge'),
    label: requiredSafeTextSchema,
    status: z.enum(['ok', 'warn', 'error', 'neutral']).optional(),
    visibleWhen: a2uiVisibleWhenSchema.optional()
  })
  .strict()

const selectableTableNodeObjectSchema = z
  .object({
    type: z.literal('SelectableTable'),
    title: safeTextSchema.optional(),
    columns: z.array(a2uiTableColumnSchema).min(1).max(A2UI_MAX_TABLE_COLUMNS),
    rows: z.array(rawTableRowSchema).max(A2UI_MAX_TABLE_ROWS),
    bindPath: a2uiPathSchema,
    maxSelect: z.number().int().min(1).max(A2UI_MAX_TABLE_ROWS).optional(),
    required: z.boolean().optional(),
    helperText: safeTextSchema.optional(),
    visibleWhen: a2uiVisibleWhenSchema.optional()
  })
  .strict()

const textFieldNodeObjectSchema = z
  .object({
    type: z.literal('TextField'),
    bindPath: a2uiPathSchema,
    label: requiredSafeTextSchema,
    inputType: z.enum(['text', 'number']).optional(),
    placeholder: safeTextSchema.optional(),
    helperText: safeTextSchema.optional(),
    required: z.boolean().optional(),
    min: finiteNumberSchema.optional(),
    max: finiteNumberSchema.optional(),
    visibleWhen: a2uiVisibleWhenSchema.optional()
  })
  .strict()

const sliderNodeObjectSchema = z
  .object({
    type: z.literal('Slider'),
    bindPath: a2uiPathSchema,
    label: requiredSafeTextSchema,
    min: finiteNumberSchema,
    max: finiteNumberSchema,
    step: positiveFiniteNumberSchema,
    unit: safeTextSchema.optional(),
    helperText: safeTextSchema.optional(),
    visibleWhen: a2uiVisibleWhenSchema.optional()
  })
  .strict()

const selectNodeObjectSchema = z
  .object({
    type: z.literal('Select'),
    bindPath: a2uiPathSchema,
    label: requiredSafeTextSchema,
    options: z.array(a2uiSelectOptionSchema).min(1).max(A2UI_MAX_OPTIONS),
    presentation: z.enum(['dropdown', 'radio']).optional(),
    required: z.boolean().optional(),
    helperText: safeTextSchema.optional(),
    visibleWhen: a2uiVisibleWhenSchema.optional()
  })
  .strict()

const checkboxGroupNodeObjectSchema = z
  .object({
    type: z.literal('CheckboxGroup'),
    bindPath: a2uiPathSchema,
    label: requiredSafeTextSchema,
    options: z.array(a2uiSelectOptionSchema).min(1).max(A2UI_MAX_OPTIONS),
    required: z.boolean().optional(),
    helperText: safeTextSchema.optional(),
    visibleWhen: a2uiVisibleWhenSchema.optional()
  })
  .strict()

const switchNodeObjectSchema = z
  .object({
    type: z.literal('Switch'),
    bindPath: a2uiPathSchema,
    label: requiredSafeTextSchema,
    helperText: safeTextSchema.optional(),
    visibleWhen: a2uiVisibleWhenSchema.optional()
  })
  .strict()

const buttonNodeObjectSchema = z
  .object({
    type: z.literal('Button'),
    actionId: safeIdentifierSchema,
    label: requiredSafeTextSchema,
    variant: z.enum(['primary', 'secondary']).optional(),
    requiresValid: z.boolean().optional(),
    visibleWhen: a2uiVisibleWhenSchema.optional()
  })
  .strict()

function validateUniqueOptionValues(
  options: readonly A2UISelectOption[],
  pathPrefix: ReadonlyArray<string | number>,
  ctx: z.RefinementCtx
): void {
  const seen = new Set<string>()
  options.forEach((opt, idx) => {
    if (seen.has(opt.value)) {
      ctx.addIssue({
        code: 'custom',
        path: [...pathPrefix, 'options', idx, 'value'],
        message: `Duplicate option value "${opt.value}"`
      })
    }
    seen.add(opt.value)
  })
}

function validateSelectableTableCrossFields(
  node: A2UISelectableTableNode,
  pathPrefix: ReadonlyArray<string | number>,
  ctx: z.RefinementCtx
): void {
  if (node.required && node.rows.length === 0) {
    ctx.addIssue({
      code: 'custom',
      path: [...pathPrefix, 'rows'],
      message: 'SelectableTable with required=true must provide at least 1 row'
    })
  }
  const colKeys = new Set<string>()
  node.columns.forEach((col, colIdx) => {
    if (colKeys.has(col.key)) {
      ctx.addIssue({
        code: 'custom',
        path: [...pathPrefix, 'columns', colIdx, 'key'],
        message: `Duplicate column key "${col.key}"`
      })
    }
    colKeys.add(col.key)
  })
  const rowIds = new Set<string>()
  node.rows.forEach((row, rowIdx) => {
    if (rowIds.has(row.id)) {
      ctx.addIssue({
        code: 'custom',
        path: [...pathPrefix, 'rows', rowIdx, 'id'],
        message: `Duplicate row id "${row.id}"`
      })
    }
    rowIds.add(row.id)
    for (const key of Object.keys(row)) {
      if (key !== 'id' && !colKeys.has(key)) {
        ctx.addIssue({
          code: 'custom',
          path: [...pathPrefix, 'rows', rowIdx, key],
          message: `Row property "${key}" is not declared in columns`
        })
      }
    }
  })
}

function validateTextFieldCrossFields(
  node: Extract<A2UINode, { type: 'TextField' }>,
  pathPrefix: ReadonlyArray<string | number>,
  ctx: z.RefinementCtx
): void {
  if ((node.min !== undefined || node.max !== undefined) && node.inputType !== 'number') {
    ctx.addIssue({
      code: 'custom',
      path: [...pathPrefix, node.min !== undefined ? 'min' : 'max'],
      message: 'TextField min and max require inputType="number"'
    })
  } else if (node.min !== undefined && node.max !== undefined && node.min > node.max) {
    ctx.addIssue({
      code: 'custom',
      path: [...pathPrefix, 'min'],
      message: 'TextField min must be less than or equal to max'
    })
  }
}

function validateSliderCrossFields(
  node: Extract<A2UINode, { type: 'Slider' }>,
  pathPrefix: ReadonlyArray<string | number>,
  ctx: z.RefinementCtx
): void {
  if (node.min >= node.max) {
    ctx.addIssue({
      code: 'custom',
      path: [...pathPrefix, 'min'],
      message: 'Slider min must be strictly less than max'
    })
    return
  }
  const span = node.max - node.min
  if (Number.isFinite(span) && node.step > span + 1e-12 * Math.max(1, Math.abs(span))) {
    ctx.addIssue({
      code: 'custom',
      path: [...pathPrefix, 'step'],
      message: 'Slider step must not exceed (max - min)'
    })
  }
}

function validateNodeCrossFields(
  node: A2UINode,
  pathPrefix: ReadonlyArray<string | number>,
  ctx: z.RefinementCtx
): void {
  if (node.type === 'TextField') {
    validateTextFieldCrossFields(node, pathPrefix, ctx)
  } else if (node.type === 'Slider') {
    validateSliderCrossFields(node, pathPrefix, ctx)
  } else if (node.type === 'Select' || node.type === 'CheckboxGroup') {
    validateUniqueOptionValues(node.options, pathPrefix, ctx)
  } else if (node.type === 'SelectableTable') {
    validateSelectableTableCrossFields(node, pathPrefix, ctx)
  } else if (node.type === 'Tabs') {
    const ids = new Set<string>()
    node.items.forEach((item, idx) => {
      if (ids.has(item.id)) {
        ctx.addIssue({
          code: 'custom',
          path: [...pathPrefix, 'items', idx, 'id'],
          message: `Duplicate tab id "${item.id}"`
        })
      }
      ids.add(item.id)
    })
  }
}

const rawA2uiNodeSchema: z.ZodType<A2UINode> = z.lazy(() =>
  z.discriminatedUnion('type', [
    z
      .object({
        type: z.literal('Stack'),
        direction: z.enum(['row', 'column']).optional(),
        gap: z.enum(['sm', 'md', 'lg']).optional(),
        children: z.array(rawA2uiNodeSchema).min(1).max(A2UI_MAX_NODES),
        visibleWhen: a2uiVisibleWhenSchema.optional()
      })
      .strict(),
    z
      .object({
        type: z.literal('Section'),
        title: requiredSafeTextSchema,
        description: safeTextSchema.optional(),
        collapsible: z.boolean().optional(),
        defaultExpanded: z.boolean().optional(),
        children: z.array(rawA2uiNodeSchema).min(1).max(A2UI_MAX_NODES),
        visibleWhen: a2uiVisibleWhenSchema.optional()
      })
      .strict(),
    z
      .object({
        type: z.literal('Tabs'),
        items: z
          .array(
            z
              .object({
                id: safeIdentifierSchema,
                label: requiredSafeTextSchema,
                children: z.array(rawA2uiNodeSchema).min(1).max(A2UI_MAX_NODES)
              })
              .strict()
          )
          .min(1)
          .max(A2UI_MAX_TABS),
        visibleWhen: a2uiVisibleWhenSchema.optional()
      })
      .strict(),
    textNodeObjectSchema,
    badgeNodeObjectSchema,
    selectableTableNodeObjectSchema,
    textFieldNodeObjectSchema,
    sliderNodeObjectSchema,
    selectNodeObjectSchema,
    checkboxGroupNodeObjectSchema,
    switchNodeObjectSchema,
    buttonNodeObjectSchema
  ])
)

const precheckedRootNodeSchema: z.ZodType<A2UINode> = z
  .custom<unknown>(withinA2UITreePrecheckBounds, {
    message: `A2UI surface exceeds maximum nesting depth (${A2UI_MAX_DEPTH}) or maximum node count (${A2UI_MAX_NODES})`
  })
  .pipe(rawA2uiNodeSchema)

type TreeAuditState = {
  nodeCount: number
  maxDepthSeen: number
  interactiveCount: number
  actionIds: Set<string>
  bindPaths: string[]
  visibleWhenRefs: Array<{ path: string; issuePath: ReadonlyArray<string | number> }>
}

function auditChildren(
  children: readonly A2UINode[],
  depth: number,
  pathPrefix: ReadonlyArray<string | number>,
  state: TreeAuditState,
  ctx: z.RefinementCtx
): void {
  children.forEach((child, idx) => {
    auditA2UITree(child, depth, [...pathPrefix, idx], state, ctx)
  })
}

function recordNodeVisibilityAudit(
  node: A2UINode,
  nodePath: ReadonlyArray<string | number>,
  state: TreeAuditState,
  ctx: z.RefinementCtx
): void {
  if (!node.visibleWhen) return
  const issuePath = [...nodePath, 'visibleWhen', 'path']
  if ('bindPath' in node && isSelfReferentialVisibleWhen(node.bindPath, node.visibleWhen)) {
    ctx.addIssue({
      code: 'custom',
      path: issuePath,
      message: `Component cannot depend on its own bindPath "${node.bindPath}"`
    })
  }
  state.visibleWhenRefs.push({ path: node.visibleWhen.path, issuePath })
}

function auditA2UITree(
  node: A2UINode,
  depth: number,
  nodePath: ReadonlyArray<string | number>,
  state: TreeAuditState,
  ctx: z.RefinementCtx
): void {
  state.nodeCount += 1
  if (depth > state.maxDepthSeen) state.maxDepthSeen = depth
  if (state.nodeCount === A2UI_MAX_NODES + 1) {
    ctx.addIssue({
      code: 'custom',
      path: [...nodePath],
      message: `A2UI surface exceeds maximum node count (${A2UI_MAX_NODES})`
    })
  }
  if (depth > A2UI_MAX_DEPTH) {
    ctx.addIssue({
      code: 'custom',
      path: [...nodePath],
      message: `A2UI surface exceeds maximum nesting depth (${A2UI_MAX_DEPTH})`
    })
    return
  }

  validateNodeCrossFields(node, nodePath, ctx)
  recordNodeVisibilityAudit(node, nodePath, state, ctx)

  if ('bindPath' in node) {
    state.interactiveCount += 1
    if (hasA2UIBindPathConflict(state.bindPaths, node.bindPath)) {
      ctx.addIssue({
        code: 'custom',
        path: [...nodePath, 'bindPath'],
        message: `Conflicting nested bindPath "${node.bindPath}"`
      })
    }
    state.bindPaths.push(node.bindPath)
  } else if (node.type === 'Button') {
    if (node.actionId !== 'cancel') state.interactiveCount += 1
    if (state.actionIds.has(node.actionId)) {
      ctx.addIssue({
        code: 'custom',
        path: [...nodePath, 'actionId'],
        message: `Duplicate Button actionId "${node.actionId}"`
      })
    }
    state.actionIds.add(node.actionId)
  }

  if (node.type === 'Stack' || node.type === 'Section') {
    auditChildren(node.children, depth + 1, [...nodePath, 'children'], state, ctx)
  } else if (node.type === 'Tabs') {
    node.items.forEach((tab, tabIdx) => {
      auditChildren(tab.children, depth + 1, [...nodePath, 'items', tabIdx, 'children'], state, ctx)
    })
  }
}

export const a2uiNodeSchema: z.ZodType<A2UINode> = precheckedRootNodeSchema.superRefine(
  (node, ctx) => {
    const state: TreeAuditState = {
      nodeCount: 0,
      maxDepthSeen: 0,
      interactiveCount: 0,
      actionIds: new Set(),
      bindPaths: [],
      visibleWhenRefs: []
    }
    auditA2UITree(node, 1, [], state, ctx)
    const cycleErr = findA2UIVisibleWhenCycle(node)
    if (cycleErr) {
      ctx.addIssue({ code: 'custom', path: [], message: cycleErr })
    }
  }
)

export const a2uiDataModelSchema: z.ZodType<A2UIDataModel> = z.unknown().superRefine((val, ctx) => {
  const err = validateA2UIDataModelRecord(val, 1, { keyCount: 0 })
  if (err) ctx.addIssue({ code: 'custom', message: err })
}) as z.ZodType<A2UIDataModel>

export const a2uiUserDataModelSchema: z.ZodType<A2UIDataModel> = z
  .unknown()
  .superRefine((val, ctx) => {
    const err = validateA2UIUserDataModelRecord(val, 1, { keyCount: 0 })
    if (err) ctx.addIssue({ code: 'custom', message: err })
  }) as z.ZodType<A2UIDataModel>

export const a2uiSurfacePayloadSchema: z.ZodType<A2UISurfacePayload> = z
  .object({
    title: requiredSafeTextSchema,
    description: safeTextSchema.optional(),
    root: precheckedRootNodeSchema,
    dataModel: a2uiDataModelSchema.optional()
  })
  .strict()
  .superRefine((payload, ctx) => {
    const state: TreeAuditState = {
      nodeCount: 0,
      maxDepthSeen: 0,
      interactiveCount: 0,
      actionIds: new Set(),
      bindPaths: [],
      visibleWhenRefs: []
    }
    auditA2UITree(payload.root, 1, ['root'], state, ctx)
    if (state.interactiveCount === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['root'],
        message:
          'Interactive A2UI surface must include at least one input field, SelectableTable, or Button'
      })
    }
    for (const ref of state.visibleWhenRefs) {
      if (!isA2UIPathResolvableInSurface(ref.path, state.bindPaths, payload.dataModel)) {
        ctx.addIssue({
          code: 'custom',
          path: [...ref.issuePath],
          message: `visibleWhen path "${ref.path}" does not match any control bindPath or dataModel key`
        })
      }
    }
    const cycleErr = findA2UIVisibleWhenCycle(payload.root)
    if (cycleErr) {
      ctx.addIssue({ code: 'custom', path: ['root'], message: cycleErr })
    }
  })

export const a2uiReceiptEntrySchema: z.ZodType<A2UIReceiptEntry> = z
  .object({
    path: a2uiPathSchema,
    label: requiredSafeTextSchema,
    value: userTextValueSchema
  })
  .strict()

export const a2uiInteractionResultSchema: z.ZodType<A2UIInteractionResult> = z
  .object({
    actionId: safeIdentifierSchema,
    actionLabel: safeTextSchema.optional(),
    dataModel: a2uiUserDataModelSchema,
    summaryEntries: z.array(a2uiReceiptEntrySchema).max(A2UI_MAX_NODES).optional(),
    fallbackText: fallbackTextValueSchema.optional()
  })
  .strict()

export const a2uiReceiptDetailsSchema: z.ZodType<A2UIReceiptDetails> = z
  .object({
    kind: z.literal('a2ui_receipt'),
    title: requiredSafeTextSchema,
    cancelled: z.boolean(),
    actionId: safeIdentifierSchema.optional(),
    actionLabel: safeTextSchema.optional(),
    entries: z.array(a2uiReceiptEntrySchema).max(A2UI_MAX_NODES),
    fallbackText: fallbackTextValueSchema.optional()
  })
  .strict()
