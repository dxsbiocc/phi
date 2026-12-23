import type { PhiTool } from './engine/types'
import {
  A2UI_COMPONENT_TYPES,
  MAX_DEPTH,
  MAX_FALLBACK_TEXT_LENGTH,
  MAX_NODES,
  MAX_OPTIONS,
  MAX_TABLE_COLUMNS,
  MAX_TABLE_ROWS,
  MAX_TEXT_LENGTH,
  a2uiInteractionResultSchema,
  a2uiReceiptDetailsSchema,
  a2uiSurfacePayloadSchema,
  isForbiddenA2UIKey,
  isPlainA2UIRecord,
  verifyAndCanonicalizeA2UIHostSubmission,
  type A2UIDataModel,
  type A2UIInteractionResult,
  type A2UIReceiptDetails,
  type A2UIReceiptEntry,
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

const OPTIONAL_SECTION_CHROME_KEYS = new Set(
  [...OPTIONAL_NODE_CHROME_KEYS].filter((k) => k !== 'title')
)
const OPTIONAL_SURFACE_KEYS = new Set(['description', 'dataModel'])
const OPTIONAL_OPTION_KEYS = new Set(['description'])
const OPTIONAL_COLUMN_KEYS = new Set(['align'])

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

function hasNullOptionalKey(
  rec: Record<string, unknown>,
  optionalKeys: ReadonlySet<string>
): boolean {
  for (const key in rec) {
    if (Object.hasOwn(rec, key) && rec[key] === null && optionalKeys.has(key)) return true
  }
  return false
}

function stripNullOptionalKeys(
  rec: Record<string, unknown>,
  optionalKeys: ReadonlySet<string>
): Record<string, unknown> {
  if (!hasNullOptionalKey(rec, optionalKeys)) return rec
  const out: Record<string, unknown> = {}
  for (const key of Reflect.ownKeys(rec)) {
    if (typeof key !== 'string') continue
    const val = rec[key]
    if (val === null && optionalKeys.has(key)) continue
    if (isForbiddenA2UIKey(key)) {
      Object.defineProperty(out, key, {
        value: val,
        enumerable: true,
        configurable: true,
        writable: true
      })
    } else {
      out[key] = val
    }
  }
  return out
}

function mapCowSubItems<T>(items: readonly T[], mapper: (item: T) => T): readonly T[] {
  let copy: T[] | null = null
  for (let idx = 0; idx < items.length; idx += 1) {
    const item = items[idx]!
    const next = mapper(item)
    if (next !== item) copy ??= items.slice(0, idx)
    if (copy) copy.push(next)
  }
  return copy ?? items
}

function normalizeChromeSubItems(items: unknown, optionalKeys: ReadonlySet<string>): unknown {
  if (!Array.isArray(items)) return items
  return mapCowSubItems(items, (item) =>
    isPlainA2UIRecord(item) ? stripNullOptionalKeys(item, optionalKeys) : item
  )
}

function normalizeVisibleWhenInput(rawVis: unknown): unknown {
  if (!isPlainA2UIRecord(rawVis)) return rawVis
  const hasActiveOperator = VISIBLE_WHEN_OPERATORS.some(
    (op) => Object.hasOwn(rawVis, op) && rawVis[op] !== null && rawVis[op] !== undefined
  )
  return hasActiveOperator ? stripNullOptionalKeys(rawVis, VISIBLE_WHEN_OPERATOR_SET) : rawVis
}

function normalizeTabItemInput(tab: unknown, depth: number, ancestors: object[]): unknown {
  if (!isPlainA2UIRecord(tab) || !Array.isArray(tab.children)) return tab
  const nextChildren = mapCowSubItems(tab.children, (child) =>
    normalizeA2UINodeInput(child, depth + 1, ancestors)
  )
  return nextChildren === tab.children ? tab : { ...tab, children: nextChildren }
}

function applyNormalizedNodeCollections(
  source: Record<string, unknown>,
  initialOut: Record<string, unknown> | null,
  depth: number,
  ancestors: object[]
): Record<string, unknown> {
  let out = initialOut
  const assignIfChanged = (key: string, nextVal: unknown): void => {
    if (nextVal === source[key]) return
    out ??= { ...source }
    out[key] = nextVal
  }
  if (source.visibleWhen !== undefined) {
    assignIfChanged('visibleWhen', normalizeVisibleWhenInput(source.visibleWhen))
  }
  if (Array.isArray(source.children)) {
    assignIfChanged(
      'children',
      mapCowSubItems(source.children, (child) =>
        normalizeA2UINodeInput(child, depth + 1, ancestors)
      )
    )
  }
  if (Array.isArray(source.items)) {
    assignIfChanged(
      'items',
      mapCowSubItems(source.items, (tab) => normalizeTabItemInput(tab, depth, ancestors))
    )
  }
  if (Array.isArray(source.options)) {
    assignIfChanged('options', normalizeChromeSubItems(source.options, OPTIONAL_OPTION_KEYS))
  }
  if (Array.isArray(source.columns)) {
    assignIfChanged('columns', normalizeChromeSubItems(source.columns, OPTIONAL_COLUMN_KEYS))
  }
  return out ?? source
}

function normalizeA2UINodeInput(rawNode: unknown, depth: number, ancestors: object[]): unknown {
  if (!isPlainA2UIRecord(rawNode) || depth > MAX_DEPTH + 3 || ancestors.includes(rawNode)) {
    return rawNode
  }
  ancestors.push(rawNode)
  try {
    const optionalKeys =
      rawNode.type === 'Section' ? OPTIONAL_SECTION_CHROME_KEYS : OPTIONAL_NODE_CHROME_KEYS
    const stripped = stripNullOptionalKeys(rawNode, optionalKeys)
    return applyNormalizedNodeCollections(
      stripped,
      stripped === rawNode ? null : stripped,
      depth,
      ancestors
    )
  } finally {
    ancestors.pop()
  }
}

/**
 * Strips LLM-emitted `null` placeholders on optional schema chrome attributes
 * while preserving `null` values inside `dataModel` and `SelectableTable.rows` cells.
 */
export function normalizeA2UIToolInput(raw: unknown): unknown {
  if (!isPlainA2UIRecord(raw)) return raw
  const stripped = stripNullOptionalKeys(raw, OPTIONAL_SURFACE_KEYS)
  if (stripped.root === undefined) return stripped
  const nextRoot = normalizeA2UINodeInput(stripped.root, 1, [])
  if (nextRoot === stripped.root) return stripped
  return stripped === raw ? { ...raw, root: nextRoot } : ((stripped.root = nextRoot), stripped)
}

function buildCancelledReceipt(surface: A2UISurfacePayload): A2UIReceiptDetails {
  return {
    kind: 'a2ui_receipt',
    title: surface.title,
    cancelled: true,
    entries: []
  }
}

function buildValidatedReceipt(
  surface: A2UISurfacePayload,
  input: {
    actionId: string
    actionLabel?: string
    entries: A2UIReceiptEntry[]
    fallbackText?: string
  }
): A2UIReceiptDetails {
  const candidate: A2UIReceiptDetails = {
    kind: 'a2ui_receipt',
    title: surface.title,
    cancelled: false,
    actionId: input.actionId,
    ...(input.actionLabel ? { actionLabel: input.actionLabel } : {}),
    entries: input.entries,
    ...(input.fallbackText ? { fallbackText: input.fallbackText } : {})
  }
  const parsed = a2uiReceiptDetailsSchema.safeParse(candidate)
  return parsed.success
    ? parsed.data
    : {
        kind: 'a2ui_receipt',
        title: surface.title,
        cancelled: false,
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
  const cleanedGlobalNote =
    typeof raw.globalNote === 'string'
      ? raw.globalNote.replace(/\0/gu, '').trim().slice(0, MAX_FALLBACK_TEXT_LENGTH)
      : ''
  const globalNote = cleanedGlobalNote.length > 0 ? cleanedGlobalNote : undefined
  return {
    cancelled,
    ...(parsedResult?.success ? { a2uiResult: parsedResult.data } : {}),
    ...(globalNote ? { globalNote } : {})
  }
}

function formatFallbackEnvelope(
  surface: A2UISurfacePayload,
  fallbackText: string,
  globalNote?: string
): string {
  const parts: string[] = [
    FORM_FALLBACK_PREFIX,
    `form=${JSON.stringify(surface.title)}.`,
    `user fallback response: ${JSON.stringify(fallbackText)}.`
  ]
  if (globalNote) parts.push(`global note: ${JSON.stringify(globalNote)}.`)
  return parts.join(' ')
}

function formatSubmittedEnvelope(
  surface: A2UISurfacePayload,
  submission: {
    actionId: string
    actionLabel?: string
    dataModel: A2UIDataModel
    entries: readonly A2UIReceiptEntry[]
    fallbackText?: string
  },
  globalNote?: string
): string {
  const header = `form=${JSON.stringify(surface.title)} action=${JSON.stringify(submission.actionId)}${
    submission.actionLabel ? ` (${JSON.stringify(submission.actionLabel)})` : ''
  }`
  const parts: string[] = [FORM_ENVELOPE_PREFIX, `${header}.`]
  if (submission.entries.length > 0) {
    const kv = submission.entries
      .map(
        (entry) => `${JSON.stringify(entry.label)} (${entry.path})=${JSON.stringify(entry.value)}`
      )
      .join('; ')
    parts.push(`Summary: ${kv}.`)
  }
  if (Object.keys(submission.dataModel).length > 0) {
    parts.push(`dataModel=${JSON.stringify(submission.dataModel)}.`)
  }
  if (submission.fallbackText) {
    parts.push(`user fallback note: ${JSON.stringify(submission.fallbackText)}.`)
  }
  if (globalNote) {
    parts.push(`global note: ${JSON.stringify(globalNote)}.`)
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
- \`Slider\`: \`{ type: "Slider", bindPath, label, min, max, step, unit?, helperText? }\` (\`min < max\`, \`0 < step <= max - min\`)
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
        if (cancelled || !a2uiResult) {
          return buildToolResult(FORM_DECLINE_MESSAGE, buildCancelledReceipt(parsed.data))
        }

        const verified = verifyAndCanonicalizeA2UIHostSubmission(parsed.data, a2uiResult)
        if (verified.status === 'cancelled' || verified.status === 'invalid') {
          return buildToolResult(FORM_DECLINE_MESSAGE, buildCancelledReceipt(parsed.data))
        }
        if (verified.status === 'fallback') {
          const receipt = buildValidatedReceipt(parsed.data, {
            actionId: verified.actionId,
            entries: [],
            fallbackText: verified.fallbackText
          })
          return buildToolResult(
            formatFallbackEnvelope(parsed.data, verified.fallbackText, globalNote),
            receipt
          )
        }

        const receipt = buildValidatedReceipt(parsed.data, {
          actionId: verified.actionId,
          actionLabel: verified.actionLabel,
          entries: verified.entries,
          fallbackText: verified.fallbackText
        })
        return buildToolResult(
          formatSubmittedEnvelope(
            parsed.data,
            {
              actionId: verified.actionId,
              actionLabel: verified.actionLabel,
              dataModel: verified.dataModel,
              entries: receipt.entries,
              fallbackText: verified.fallbackText
            },
            globalNote
          ),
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
