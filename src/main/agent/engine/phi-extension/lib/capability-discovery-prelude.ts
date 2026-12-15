import type {
  CanonicalCapabilityRef,
  CapabilityKind,
  CatalogCapabilityEntry,
  PreCallBindingCheckInput,
  PreCallBindingCheckResult,
  TaskCapabilityCandidate
} from './capability-discovery-types'

export const CAPABILITY_PRELUDE_CUSTOM_TYPE = 'phi-capability-prelude'

/**
 * Builds a concise, turn-scoped contextual prelude when dynamic discovery finds
 * official `installable` or `activatable` capabilities whose kind is not already
 * covered by a higher-ranked `callable` candidate in the same delivery.
 *
 * Delivered via `before_agent_start`'s hidden `message` (`display: false`) so it
 * sits adjacent to the user turn instead of being buried in a long system prompt.
 */
export function buildActionableCapabilityPreludeImpl(
  delivered: readonly TaskCapabilityCandidate[],
  catalog: readonly CatalogCapabilityEntry[] | undefined,
  helpers: {
    canonicalKey: (ref: CanonicalCapabilityRef) => string
    sanitizeText: (text: string | undefined) => string | undefined
  }
): string | undefined {
  if (delivered.length === 0) return undefined

  // Track kinds already satisfied by a higher-ranked callable candidate so we never
  // distract the agent into installing a secondary item when a native/installed one wins.
  const coveredCallableKinds = new Set<CapabilityKind>()
  const actionable: TaskCapabilityCandidate[] = []

  for (const item of delivered) {
    if (item.availability === 'callable') {
      coveredCallableKinds.add(item.capability.kind)
      continue
    }
    if (
      (item.availability === 'installable' || item.availability === 'activatable') &&
      !coveredCallableKinds.has(item.capability.kind) &&
      item.nextAction &&
      (item.nextAction.tool === 'capability_install' ||
        item.nextAction.tool === 'capability_activate')
    ) {
      actionable.push(item)
    }
  }

  if (actionable.length === 0) return undefined

  const catalogByKey = new Map<string, CatalogCapabilityEntry>()
  if (catalog) {
    for (const entry of catalog) {
      catalogByKey.set(helpers.canonicalKey(entry.ref), entry)
    }
  }

  const lines = actionable.map((item) => {
    const entry = catalogByKey.get(item.canonicalKey)
    const rawTitle = helpers.sanitizeText(entry?.title)
    const rawSummary = helpers.sanitizeText(entry?.summary)
    const label =
      rawTitle && rawTitle !== item.capability.id
        ? `${rawTitle} (${item.capability.id})`
        : item.capability.id
    const summaryPart = rawSummary ? `: ${rawSummary}` : ''
    const argsJson = item.nextAction?.example ? JSON.stringify(item.nextAction.example) : '{}'
    return `- [${item.capability.kind} / ${item.availability}] ${label}${summaryPart}\n  -> ${item.nextAction!.tool}(${argsJson})`
  })

  return [
    '<phi_capability_prelude>',
    'Official Phi capabilities in the catalog match this request and are not yet active in this session:',
    ...lines,
    '',
    'Action required: When one or more official capabilities above directly fit the user request, invoke the listed `capability_install` or `capability_activate` tool FIRST — before falling back to `bash`/`python` REST scripts, `web_search`, or raw URL `read`.',
    'Note: `capability_install` runs inline and returns in the same turn once the user clicks Approve (lightweight official MCP connectors and skills hot-enable in seconds with structured, schema-validated outputs). Do NOT skip `capability_install` to avoid prompting the user; only fall back to general tools if the user declines or if no listed capability fits the task.',
    '</phi_capability_prelude>'
  ].join('\n')
}

/**
 * Validates execution target identity, data egress, credential scope, and
 * parameter contract before invoking a capability (§2.3 & §4.3).
 */
export function validatePreCallExecutionBinding(
  input: PreCallBindingCheckInput
): PreCallBindingCheckResult {
  const errors: string[] = []
  let requiresReauthorization = false

  if (input.authorizedTargetHostId !== input.actualTargetHostId) {
    requiresReauthorization = true
    errors.push(
      `Target host identity changed (${input.authorizedTargetHostId} -> ${input.actualTargetHostId}); re-authorization required.`
    )
  }

  if (
    input.actualDataFlow === 'unapproved_egress' ||
    (input.authorizedDataFlow === 'local_only' && input.actualDataFlow !== 'local_only')
  ) {
    requiresReauthorization = true
    errors.push(
      `Data flow (${input.actualDataFlow}) exceeds authorized boundary (${input.authorizedDataFlow}); re-authorization required.`
    )
  }

  if (
    (input.authorizedCredentialScope ?? undefined) !== (input.actualCredentialScope ?? undefined)
  ) {
    requiresReauthorization = true
    errors.push(
      `Credential scope changed (${input.authorizedCredentialScope ?? 'none'} -> ${input.actualCredentialScope ?? 'none'}); re-authorization required.`
    )
  }

  for (const param of input.requiredParams ?? []) {
    const val = input.params[param]
    if (val === undefined || val === null || val === '') {
      errors.push(`Missing required parameter "${param}".`)
    }
  }

  for (const group of input.mutuallyExclusiveParamGroups ?? []) {
    const present = group.filter(
      (key) => input.params[key] !== undefined && input.params[key] !== null
    )
    if (present.length > 1) {
      errors.push(`Mutually exclusive parameters specified together: ${present.join(', ')}.`)
    }
  }

  return {
    ok: errors.length === 0,
    requiresReauthorization,
    errors
  }
}
