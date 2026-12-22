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
  isForbiddenA2UIKey,
  isSafeA2UIPath,
  type A2UIDataModel,
  type A2UIInteractionResult,
  type A2UINode,
  type A2UIReceiptDetails,
  type A2UIReceiptEntry,
  type A2UISurfacePayload,
  type A2UIVisibleWhen
} from '../../shared/a2uiTypes'
import { errorMessage } from '../../shared/errorCodes'
import { isRecord } from '../../shared/guards'

export const ASK_USER_FORM_TOOL_NAME = 'ask_user_form'

const FORM_DECLINE_MESSAGE = 'User declined to submit the interactive form.'
const FORM_ENVELOPE_PREFIX = 'User submitted the interactive form:'
const FORM_FALLBACK_PREFIX =
  'User replied via text fallback (interactive form UI was unavailable, so unmentioned form defaults were NOT confirmed):'
const FORM_ENVELOPE_SUFFIX = "You can now continue with the user's confirmed configuration in mind."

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

function getValueAtPath(model: A2UIDataModel, path: string): unknown {
  if (!isSafeA2UIPath(path)) return undefined
  let cursor: unknown = model
  for (const segment of path.split('.')) {
    if (!isRecord(cursor) || isForbiddenA2UIKey(segment) || !Object.hasOwn(cursor, segment)) {
      return undefined
    }
    cursor = cursor[segment]
  }
  return cursor
}

function isNodeVisibleInModel(rule: A2UIVisibleWhen | undefined, model: A2UIDataModel): boolean {
  if (!rule) return true
  const actual = getValueAtPath(model, rule.path)
  if ('equals' in rule) return actual === rule.equals
  if ('in' in rule) return rule.in.some((candidate) => candidate === actual)
  const isTruthy = Array.isArray(actual) ? actual.length > 0 : Boolean(actual)
  return rule.truthy ? isTruthy : !isTruthy
}

function formatLeafSummary(value: unknown): string {
  if (value === undefined || value === null || value === '') return '(empty)'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') return String(value)
  if (typeof value === 'string') return value.replace(/\0/gu, '').slice(0, MAX_USER_INPUT_LENGTH)
  if (Array.isArray(value)) {
    if (value.length === 0) return '(none)'
    return value
      .map((item) => String(item).replace(/\0/gu, ''))
      .join(', ')
      .slice(0, MAX_USER_INPUT_LENGTH)
  }
  return JSON.stringify(value).replace(/\0/gu, '').slice(0, MAX_USER_INPUT_LENGTH)
}

function collectFallbackEntriesFromTree(
  node: A2UINode,
  model: A2UIDataModel,
  entries: A2UIReceiptEntry[]
): void {
  if (!isNodeVisibleInModel(node.visibleWhen, model)) return
  if ('bindPath' in node) {
    const val = getValueAtPath(model, node.bindPath)
    if (val !== undefined) {
      const label = 'label' in node ? node.label : (node.title ?? node.bindPath)
      entries.push({
        path: node.bindPath,
        label,
        value: formatLeafSummary(val)
      })
    }
  }
  if (node.type === 'Stack' || node.type === 'Section') {
    for (const child of node.children) collectFallbackEntriesFromTree(child, model, entries)
  } else if (node.type === 'Tabs') {
    for (const tab of node.items) {
      for (const child of tab.children) collectFallbackEntriesFromTree(child, model, entries)
    }
  }
}

function deriveReceiptEntries(
  surface: A2UISurfacePayload,
  result: A2UIInteractionResult
): A2UIReceiptEntry[] {
  if (result.summaryEntries && result.summaryEntries.length > 0) {
    return result.summaryEntries
  }
  const derived: A2UIReceiptEntry[] = []
  collectFallbackEntriesFromTree(surface.root, result.dataModel, derived)
  return derived
}

function buildReceiptDetails(
  surface: A2UISurfacePayload,
  cancelled: boolean,
  a2uiResult?: A2UIInteractionResult
): A2UIReceiptDetails {
  const entries = !cancelled && a2uiResult ? deriveReceiptEntries(surface, a2uiResult) : []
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

Catalog & safety constraints:
- Allowed \`type\` primitives (12 total): ${A2UI_COMPONENT_TYPES.join(', ')}.
- Limits: <= ${MAX_NODES} total nodes, <= ${MAX_DEPTH} nesting depth, strings <= ${MAX_TEXT_LENGTH} chars, table <= ${MAX_TABLE_ROWS} rows x ${MAX_TABLE_COLUMNS} columns, options <= ${MAX_OPTIONS}.
- Pre-fill sensible defaults in \`dataModel\` matching each input's \`bindPath\` (dot-separated identifiers; no __proto__/constructor/prototype, no raw HTML tags).
- Include at least one primary \`Button\` (e.g. \`{ "type": "Button", "actionId": "confirm", "label": "Confirm", "variant": "primary", "requiresValid": true }\`).`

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
      description:
        'Initial default values keyed by bindPath (supports nested objects matching dot-separated bindPath).'
    },
    root: {
      type: 'object',
      required: ['type'],
      description: `Root A2UI component node (typically Stack, Section, or Tabs). Allowed types: ${A2UI_COMPONENT_TYPES.join(', ')}.`,
      properties: {
        type: {
          type: 'string',
          enum: [...A2UI_COMPONENT_TYPES]
        }
      }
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
        const parsed = a2uiSurfacePayloadSchema.safeParse(params)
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
        const receipt = buildReceiptDetails(parsed.data, false, a2uiResult)
        return buildToolResult(
          formatSubmittedEnvelope(parsed.data, a2uiResult, receipt.entries, globalNote),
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
