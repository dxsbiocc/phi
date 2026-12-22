import { a2uiReceiptDetailsSchema, type A2UIReceiptDetails } from '../../../shared/a2uiTypes'
import { uiBlocksDetailsSchema, type UiBlocksDetails } from '../../../shared/uiBlockTypes'
import { ASK_USER_FORM_TOOL_NAME } from '../a2ui-interaction-tool'

export type SessionPersistedToolDetails = UiBlocksDetails | A2UIReceiptDetails

export function toolResultDetailsForSession(
  toolName: unknown,
  result: unknown
): SessionPersistedToolDetails | undefined {
  if (!result || typeof result !== 'object') return undefined
  const rawDetails = (result as { details?: unknown }).details
  if (toolName === 'render_blocks') {
    const parsed = uiBlocksDetailsSchema.safeParse(rawDetails)
    return parsed.success ? parsed.data : undefined
  }
  if (toolName === ASK_USER_FORM_TOOL_NAME) {
    const parsed = a2uiReceiptDetailsSchema.safeParse(rawDetails)
    return parsed.success ? parsed.data : undefined
  }
  return undefined
}
