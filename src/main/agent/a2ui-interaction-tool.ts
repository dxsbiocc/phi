import type { PhiTool } from './engine/types'
import {
  A2UI_COMPONENT_TYPES,
  MAX_DEPTH,
  MAX_NODES,
  MAX_OPTIONS,
  MAX_TABLE_COLUMNS,
  MAX_TABLE_ROWS,
  MAX_TEXT_LENGTH,
  MAX_USER_INPUT_LENGTH,
  a2uiInteractionResultSchema,
  a2uiReceiptDetailsSchema,
  a2uiSurfacePayloadSchema,
  evaluateA2UIVisibleWhenRule,
  getA2UIValueAtPath,
  isForbiddenA2UIKey,
  resolveVisibleA2UIDataModel,
  type A2UIDataModel,
  type A2UIInteractionResult,
  type A2UINode,
  type A2UIReceiptDetails,
  type A2UIReceiptEntry,
  type A2UISelectOption,
  type A2UISurfacePayload
} from '../../shared/a2uiTypes'
import { errorMessage } from '../../shared/errorCodes'
import { isRecord } from '../../shared/guards'

export const ASK_USER_FORM_TOOL_NAME = 'ask_user_form'

const FORM_DECLINE_MESSAGE = 'User declined to submit the interactive form.'
const FORM_ENVELOPE_PREFIX = 'User submitted the interactive form:'
const FORM_FALLBACK_PREFIX =
  'User replied via text fallback (interactive form UI was unavailable, so unmentioned form defaults were NOT confirmed):'
const FORM_ENVELOPE_SUFFIX = "You can now continue with the user's confirmed configuration in mind."

const VISIBLE_WHEN_OPERATORS = ['equals', 'in', 'truthy'] as const
const VISIBLE_WHEN_OPERATOR_SET = new Set<string>(VISIBLE_WHEN_OPERATORS)

const OPTIONAL_NODE_CHROME_KEYS = new Set([
  'description',
  'collapsible',
  'defaultExpanded',
  'direction',
  'gap',
  'variant',
  'tone',
  'status',
  'title',
  'maxSelect',
  'required',
  'helperText',
  'inputType',
  'placeholder',
  'min',
  'max',
  'unit',
  'presentation',
  'requiresValid',
  'visibleWhen'
])

export type A2UIInteractionHostRequest = {
  runtimeSessionId: string
  a2ui: A2UISurfacePayload
}

export type A2UIInteractionToolHostExecutor = (
  request: A2UIInteractionHostRequest
) => Promise<unknown>

type A2UIToolOutcomeDetails =
  | A2UIReceiptDetails
  | {
      cancelled: true
      error: string
    }

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function stripNullOptionalKeys(
  rec: Record<string, unknown>,
  optionalKeys: ReadonlySet<string>
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of Reflect.ownKeys(rec)) {
    if (typeof key !== 'string' || isForbiddenA2UIKey(key)) {
      if (typeof key === 'string') out[key] = rec[key]
      continue
    }
    const val = rec[key]
    if (val === null && optionalKeys.has(key)) continue
    out[key] = val
  }
  return out
}

function normalizeChromeSubItems(items: unknown, optionalKeys: ReadonlySet<string>): unknown {
  if (!Array.isArray(items)) return items
  return items.map((item) =>
    isPlainObject(item) ? stripNullOptionalKeys(item, optionalKeys) : item
  )
}

function normalizeVisibleWhenInput(rawVis: unknown): unknown {
  if (!isPlainObject(rawVis)) return rawVis
  const hasActiveOperator = VISIBLE_WHEN_OPERATORS.some(
    (op) => Object.hasOwn(rawVis, op) && rawVis[op] !== null && rawVis[op] !== undefined
  )
  return hasActiveOperator ? stripNullOptionalKeys(rawVis, VISIBLE_WHEN_OPERATOR_SET) : rawVis
}

function normalizeA2UINodeInput(rawNode: unknown, depth: number, seen: Set<object>): unknown {
  if (!isPlainObject(rawNode) || depth > MAX_DEPTH + 3 || seen.has(rawNode)) return rawNode
  seen.add(rawNode)
  try {
    const optionalKeys =
      rawNode.type === 'Section'
        ? new Set([...OPTIONAL_NODE_CHROME_KEYS].filter((k) => k !== 'title'))
        : OPTIONAL_NODE_CHROME_KEYS
    const base = stripNullOptionalKeys(rawNode, optionalKeys)
    if (base.visibleWhen !== undefined) {
      base.visibleWhen = normalizeVisibleWhenInput(base.visibleWhen)
    }
    if (Array.isArray(base.children)) {
      base.children = base.children.map((child) => normalizeA2UINodeInput(child, depth + 1, seen))
    }
    if (Array.isArray(base.items)) {
      base.items = base.items.map((tab) => {
        if (!isPlainObject(tab) || !Array.isArray(tab.children)) return tab
        return {
          ...tab,
          children: tab.children.map((child) => normalizeA2UINodeInput(child, depth + 1, seen))
        }
      })
    }
    if (Array.isArray(base.options)) {
      base.options = normalizeChromeSubItems(base.options, new Set(['description']))
    }
    if (Array.isArray(base.columns)) {
      base.columns = normalizeChromeSubItems(base.columns, new Set(['align']))
    }
    return base
  } finally {
    seen.delete(rawNode)
  }
}

/**
 * Strips LLM-emitted `null` placeholders on optional schema chrome attributes
 * while preserving `null` values inside `dataModel` and `SelectableTable.rows` cells.
 */
export function normalizeA2UIToolInput(raw: unknown): unknown {
  if (!isPlainObject(raw)) return raw
  const out = stripNullOptionalKeys(raw, new Set(['description', 'dataModel']))
  if (out.root !== undefined) {
    out.root = normalizeA2UINodeInput(out.root, 1, new Set())
  }
  return out
}

function formatOptionLabels(
  options: readonly A2UISelectOption[],
  values: readonly unknown[]
): string {
  const byValue = new Map(options.map((opt) => [opt.value, opt.label]))
  const labels = values.map((val) => byValue.get(String(val)) ?? String(val))
  return labels.length > 0 ? labels.join(', ').slice(0, MAX_USER_INPUT_LENGTH) : '—'
}

function formatArrayFallbackSummary(items: readonly unknown[]): string {
  if (items.length === 0) return '—'
  return items
    .map((item) => String(item).replace(/\0/gu, ''))
    .join(', ')
    .slice(0, MAX_USER_INPUT_LENGTH)
}

function formatScalarFallbackSummary(value: unknown): string {
  if (value === undefined || value === null || value === '') return '—'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') return String(Object.is(value, -0) ? 0 : value)
  if (typeof value === 'string') return value.replace(/\0/gu, '').slice(0, MAX_USER_INPUT_LENGTH)
  if (Array.isArray(value)) return formatArrayFallbackSummary(value)
  return JSON.stringify(value).replace(/\0/gu, '').slice(0, MAX_USER_INPUT_LENGTH)
}

function formatNodeFallbackSummary(node: A2UINode, value: unknown): string {
  if (node.type === 'Switch') return value ? 'true' : 'false'
  if (node.type === 'CheckboxGroup') {
    return Array.isArray(value) && value.length > 0 ? formatOptionLabels(node.options, value) : '—'
  }
  if (node.type === 'SelectableTable') {
    return Array.isArray(value) ? formatArrayFallbackSummary(value) : '—'
  }
  if (value === undefined || value === null || value === '') return '—'
  if (node.type === 'Select') return formatOptionLabels(node.options, [value])
  if (node.type === 'Slider') return node.unit ? `${String(value)} ${node.unit}` : String(value)
  return formatScalarFallbackSummary(value)
}

function collectVisibleBoundNodesFromTree(
  node: A2UINode,
  effectiveModel: A2UIDataModel,
  visiblePaths: Set<string>,
  fallbackEntries: A2UIReceiptEntry[]
): void {
  if (!evaluateA2UIVisibleWhenRule(node.visibleWhen, effectiveModel)) return
  if ('bindPath' in node) {
    visiblePaths.add(node.bindPath)
    const val = getA2UIValueAtPath(effectiveModel, node.bindPath)
    if (val !== undefined) {
      const label = 'label' in node ? node.label : (node.title ?? node.bindPath)
      fallbackEntries.push({
        path: node.bindPath,
        label,
        value: formatNodeFallbackSummary(node, val)
      })
    }
  }
  if (node.type === 'Stack' || node.type === 'Section') {
    for (const child of node.children) {
      collectVisibleBoundNodesFromTree(child, effectiveModel, visiblePaths, fallbackEntries)
    }
  } else if (node.type === 'Tabs') {
    for (const tab of node.items) {
      for (const child of tab.children) {
        collectVisibleBoundNodesFromTree(child, effectiveModel, visiblePaths, fallbackEntries)
      }
    }
  }
}

function deriveReceiptEntries(
  surface: A2UISurfacePayload,
  effectiveModel: A2UIDataModel,
  summaryEntries?: readonly A2UIReceiptEntry[]
): A2UIReceiptEntry[] {
  const visiblePaths = new Set<string>()
  const derived: A2UIReceiptEntry[] = []
  collectVisibleBoundNodesFromTree(surface.root, effectiveModel, visiblePaths, derived)
  if (summaryEntries && summaryEntries.length > 0) {
    return summaryEntries.filter((entry) => visiblePaths.has(entry.path))
  }
  return derived
}

function buildReceiptDetails(
  surface: A2UISurfacePayload,
  cancelled: boolean,
  a2uiResult?: A2UIInteractionResult
): A2UIReceiptDetails {
  const entries =
    !cancelled && a2uiResult
      ? deriveReceiptEntries(surface, a2uiResult.dataModel, a2uiResult.summaryEntries)
      : []
  const trimmedFallback = a2uiResult?.fallbackText?.replace(/\0/gu, '').trim()
  const candidate: A2UIReceiptDetails = {
    kind: 'a2ui_receipt',
    title: surface.title,
    cancelled,
    ...(a2uiResult?.actionId ? { actionId: a2uiResult.actionId } : {}),
    ...(a2uiResult?.actionLabel ? { actionLabel: a2uiResult.actionLabel } : {}),
    entries,
    ...(trimmedFallback ? { fallbackText: trimmedFallback } : {})
  }
  const parsed = a2uiReceiptDetailsSchema.safeParse(candidate)
  return parsed.success
    ? parsed.data
    : {
        kind: 'a2ui_receipt',
        title: surface.title,
        cancelled,
        entries: []
      }
}

function extractA2UIResult(raw: unknown): {
  cancelled: boolean
  a2uiResult?: A2UIInteractionResult
  globalNote?: string
} {
  if (!isRecord(raw)) return { cancelled: true }
  const cancelled = raw.cancelled === true
  const parsedResult =
    raw.a2uiResult !== undefined ? a2uiInteractionResultSchema.safeParse(raw.a2uiResult) : undefined
  const globalNote =
    typeof raw.globalNote === 'string' && raw.globalNote.trim().length > 0
      ? raw.globalNote.trim()
      : undefined
  return {
    cancelled,
    ...(parsedResult?.success ? { a2uiResult: parsedResult.data } : {}),
    ...(globalNote ? { globalNote } : {})
  }
}

function formatSubmittedEnvelope(
  surface: A2UISurfacePayload,
  a2uiResult: A2UIInteractionResult,
  entries: readonly A2UIReceiptEntry[],
  globalNote?: string
): string {
  const isDegradedFallback = a2uiResult.actionId === 'fallback_submit'
  const fallbackNote = a2uiResult.fallbackText?.trim() ?? ''
  if (isDegradedFallback) {
    const parts: string[] = [
      FORM_FALLBACK_PREFIX,
      `form="${surface.title}".`,
      `user fallback response: ${JSON.stringify(fallbackNote)}.`
    ]
    if (globalNote) parts.push(`global note: ${globalNote}.`)
    return parts.join(' ')
  }
  const header = `form="${surface.title}" action="${a2uiResult.actionId}"${
    a2uiResult.actionLabel ? ` (${a2uiResult.actionLabel})` : ''
  }`
  const parts: string[] = [FORM_ENVELOPE_PREFIX, `${header}.`]
  if (entries.length > 0) {
    const kv = entries
      .map((entry) => `"${entry.label}" (${entry.path})="${entry.value}"`)
      .join('; ')
    parts.push(`Summary: ${kv}.`)
  }
  if (Object.keys(a2uiResult.dataModel).length > 0) {
    parts.push(`dataModel=${JSON.stringify(a2uiResult.dataModel)}.`)
  }
  if (fallbackNote.length > 0) {
    parts.push(`user fallback note: ${fallbackNote}.`)
  }
  if (globalNote) {
    parts.push(`global note: ${globalNote}.`)
  }
  parts.push(FORM_ENVELOPE_SUFFIX)
  return parts.join(' ')
}

function buildToolResult(
  text: string,
  details: A2UIToolOutcomeDetails,
  isError = false
): {
  content: Array<{ type: 'text'; text: string }>
  details: A2UIToolOutcomeDetails
  isError?: boolean
} {
  return {
    content: [{ type: 'text', text }],
    details,
    ...(isError ? { isError: true } : {})
  }
}

const ASK_USER_FORM_DESCRIPTION = `Present a controlled interactive A2UI form or selectable table when a decision exceeds simple multiple-choice questions.

Routing boundary (strictly enforced):
- Keep using \`ask_user_question\` for 1-4 simple single/multi-choice text questions without numeric inputs, table row selection, or conditional visibility.
- Keep using \`render_blocks\` for purely read-only tables, QC metrics, or step progress.
- Never use \`ask_user_form\` for bash/edit/write permission approvals (handled automatically by the host).
- Call \`ask_user_form\` ONLY when at least one of these holds:
  1. Confirming or tuning >= 3 heterogeneous parameters together (numbers, sliders, dropdowns/radios, checkboxes, switches).
  2. Comparing multi-column data rows while selecting candidates (\`SelectableTable\`, each row requires a unique string \`id\`).
  3. Conditional field visibility (\`visibleWhen\` with \`equals\`, \`in\`, or \`truthy\`).
  4. Enabling/disabling and tweaking a pre-execution checklist in one view.

Strict 12-component schema (no extra keys allowed; optional \`visibleWhen\` on any node: \`{ path, equals }\` | \`{ path, in: [...] }\` | \`{ path, truthy: boolean }\` where \`path\` matches another control's \`bindPath\` or a \`dataModel\` key):
- \`Stack\`: \`{ type: "Stack", direction?: "row"|"column", gap?: "sm"|"md"|"lg", children: [...] }\`
- \`Section\`: \`{ type: "Section", title, description?, collapsible?: boolean, defaultExpanded?: boolean, children: [...] }\`
- \`Tabs\`: \`{ type: "Tabs", items: [{ id, label, children: [...] }] }\`
- \`Text\`: \`{ type: "Text", text, variant?: "title"|"body"|"caption", tone?: "default"|"secondary"|"warn"|"error" }\`
- \`Badge\`: \`{ type: "Badge", label, status?: "ok"|"warn"|"error"|"neutral" }\`
- \`SelectableTable\`: \`{ type: "SelectableTable", bindPath, title?, columns: [{ key, label, align?: "left"|"center"|"right" }], rows: [{ id, ...colValues }], maxSelect?, required?, helperText? }\`
- \`TextField\`: \`{ type: "TextField", bindPath, label, inputType?: "text"|"number", placeholder?, helperText?, required?, min?, max? }\`
- \`Slider\`: \`{ type: "Slider", bindPath, label, min, max, step, unit?, helperText? }\` (\`min < max\`, \`step > 0\`)
- \`Select\`: \`{ type: "Select", bindPath, label, options: [{ value, label, description? }], presentation?: "dropdown"|"radio", required?, helperText? }\`
- \`CheckboxGroup\`: \`{ type: "CheckboxGroup", bindPath, label, options: [{ value, label, description? }], required?, helperText? }\`
- \`Switch\`: \`{ type: "Switch", bindPath, label, helperText? }\`
- \`Button\`: \`{ type: "Button", actionId, label, variant?: "primary"|"secondary", requiresValid?: boolean }\` (\`actionId: "cancel"\` cancels)

Limits: <= ${MAX_NODES} total nodes, <= ${MAX_DEPTH} nesting depth, strings <= ${MAX_TEXT_LENGTH} chars (no raw HTML tags), table <= ${MAX_TABLE_ROWS} rows x ${MAX_TABLE_COLUMNS} columns, options <= ${MAX_OPTIONS}. Pre-fill defaults in \`dataModel\` matching each unique \`bindPath\`, and include at least one primary \`Button\`.`

const ASK_USER_FORM_PARAMETERS: PhiTool['parameters'] = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'root'],
  properties: {
    title: {
      type: 'string',
      maxLength: MAX_TEXT_LENGTH,
      description: 'Concise form title shown in the interaction card header.'
    },
    description: {
      type: 'string',
      maxLength: MAX_TEXT_LENGTH,
      description: 'Optional short context explaining what these parameters control.'
    },
    dataModel: {
      type: 'object',
      additionalProperties: true,
      description:
        'Initial default values keyed by bindPath (supports nested plain objects matching dot-separated bindPath).'
    },
    root: {
      type: 'object',
      additionalProperties: true,
      description: `Root A2UI component node (typically Stack, Section, or Tabs) with required "type" from: ${A2UI_COMPONENT_TYPES.join(', ')}.`
    }
  }
}

export function buildAskUserFormCustomTool(
  runtimeSessionId: string,
  executeHost: A2UIInteractionToolHostExecutor
): PhiTool {
  return {
    name: ASK_USER_FORM_TOOL_NAME,
    label: 'Ask User Form',
    description: ASK_USER_FORM_DESCRIPTION,
    site: 'host',
    loadMode: 'essential',
    parameters: ASK_USER_FORM_PARAMETERS,
    approval: 'read',
    async execute(_toolCallId, params) {
      try {
        const normalizedParams = normalizeA2UIToolInput(params)
        const parsed = a2uiSurfacePayloadSchema.safeParse(normalizedParams)
        if (!parsed.success) {
          const issue = parsed.error.issues[0]
          const location = issue && issue.path.length > 0 ? issue.path.join('.') : 'root'
          const reason = issue ? issue.message : 'Schema validation failed'
          return buildToolResult(
            `Error: Invalid ask_user_form A2UI payload at "${location}": ${reason}. Fix the payload to match the 12-component A2UI catalog or fall back to ask_user_question.`,
            { cancelled: true, error: 'invalid_a2ui_payload' },
            true
          )
        }

        const rawResponse = await executeHost({
          runtimeSessionId,
          a2ui: parsed.data
        })
        const { cancelled, a2uiResult, globalNote } = extractA2UIResult(rawResponse)
        const emptyFallback =
          a2uiResult?.actionId === 'fallback_submit' &&
          (!a2uiResult.fallbackText || a2uiResult.fallbackText.trim().length === 0)
        if (cancelled || !a2uiResult || emptyFallback) {
          return buildToolResult(FORM_DECLINE_MESSAGE, buildReceiptDetails(parsed.data, true))
        }
        const effectiveDataModel = resolveVisibleA2UIDataModel(
          parsed.data.root,
          a2uiResult.dataModel
        )
        const prunedResult: A2UIInteractionResult = {
          ...a2uiResult,
          dataModel: effectiveDataModel
        }
        const receipt = buildReceiptDetails(parsed.data, false, prunedResult)
        return buildToolResult(
          formatSubmittedEnvelope(parsed.data, prunedResult, receipt.entries, globalNote),
          receipt
        )
      } catch (error) {
        return buildToolResult(
          errorMessage(error),
          { cancelled: true, error: 'no_custom_ui' },
          true
        )
      }
    }
  }
}
