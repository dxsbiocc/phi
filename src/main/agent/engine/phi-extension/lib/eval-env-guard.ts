/**
 * Per-guard concurrent-flight coordination for persistent `eval` REPL
 * environment checks (§2.2). Extracted from `process-ownership.ts` to keep
 * the extension module concise and share identical concurrency semantics across
 * both `installProcessOwnershipToolWrapper` and `createProcessOwnershipExtension`.
 */

import {
  compareEnvironmentIdentities,
  type PersistentProcessEnvGuard,
  type RuntimeEnvironmentIdentity
} from './managed-env-identity'

export interface EvalEnvGuardOptions {
  readonly evalEnvGuard?: PersistentProcessEnvGuard
  readonly getEvalEnvGuard?: (ecosystem: string) => PersistentProcessEnvGuard
  readonly resolveEvalEnvIdentity?: (input: unknown) => RuntimeEnvironmentIdentity | undefined
}

interface EvalFlightState {
  pendingIdentity?: RuntimeEnvironmentIdentity
  inFlight: number
}

const evalInFlightState = new WeakMap<PersistentProcessEnvGuard, EvalFlightState>()

function getEvalInFlightState(guard: PersistentProcessEnvGuard): EvalFlightState {
  let state = evalInFlightState.get(guard)
  if (!state) {
    state = { inFlight: 0 }
    evalInFlightState.set(guard, state)
  }
  return state
}

export interface AcquiredEvalEnvGuard {
  readonly guard: PersistentProcessEnvGuard
  readonly identity: RuntimeEnvironmentIdentity
  recordSuccess(toolCallId: string): void
  release(): void
}

export type EvalEnvGuardAcquisition =
  | { readonly kind: 'none' }
  | { readonly kind: 'blocked'; readonly reason: string }
  | { readonly kind: 'acquired'; readonly lease: AcquiredEvalEnvGuard }

export function acquireEvalEnvGuard(
  input: unknown,
  options?: EvalEnvGuardOptions
): EvalEnvGuardAcquisition {
  if (!options?.resolveEvalEnvIdentity || (!options.getEvalEnvGuard && !options.evalEnvGuard)) {
    return { kind: 'none' }
  }
  const identity = options.resolveEvalEnvIdentity(input)
  if (!identity) return { kind: 'none' }
  const guard = options.getEvalEnvGuard?.(identity.ecosystem) ?? options.evalEnvGuard
  if (!guard) return { kind: 'none' }

  const check = guard.checkBeforeExecute(identity)
  if (!check.allowed) {
    return {
      kind: 'blocked',
      reason: `${check.warning} (${check.differences.join('; ')}). Options: ${check.options.join(', ')}`
    }
  }

  const flight = getEvalInFlightState(guard)
  if (!guard.getActiveIdentity() && flight.pendingIdentity) {
    const cmp = compareEnvironmentIdentities(flight.pendingIdentity, identity)
    if (!cmp.equivalent) {
      return {
        kind: 'blocked',
        reason: `Persistent process environment conflict with concurrent eval (${cmp.differences.join('; ')}). Options: restart_with_new_env, create_new_process, keep_current_env`
      }
    }
  }
  if (!guard.getActiveIdentity() && !flight.pendingIdentity) {
    flight.pendingIdentity = identity
  }
  flight.inFlight += 1

  let released = false
  return {
    kind: 'acquired',
    lease: {
      guard,
      identity,
      recordSuccess(toolCallId: string) {
        guard.recordCellExecution(toolCallId || 'eval', identity)
      },
      release() {
        if (released) return
        released = true
        flight.inFlight = Math.max(0, flight.inFlight - 1)
        if (flight.inFlight === 0) {
          flight.pendingIdentity = undefined
        }
      }
    }
  }
}
