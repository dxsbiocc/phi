import type {
  PreCallBindingCheckInput,
  PreCallBindingCheckResult
} from './capability-discovery-types'

function collectBindingParamErrors(input: PreCallBindingCheckInput, errors: string[]): void {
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

  collectBindingParamErrors(input, errors)

  return {
    ok: errors.length === 0,
    requiresReauthorization,
    errors
  }
}
