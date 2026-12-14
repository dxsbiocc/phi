/**
 * Per-guard concurrent-flight coordination for persistent `eval` REPL
 * environment checks (§2.2). Extracted from `process-ownership.ts` to keep
 * the extension module concise and share identical concurrency semantics across
 * both `installProcessOwnershipToolWrapper` and `createProcessOwnershipExtension`.
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import {
  compareEnvironmentIdentities,
  PersistentProcessEnvGuard,
  type RuntimeEnvironmentIdentity
} from './managed-env-identity'
import type { ManagedEcosystemResolution } from './managed-env-resolution'

export interface EvalEnvGuardOptions {
  readonly evalEnvGuard?: PersistentProcessEnvGuard
  readonly getEvalEnvGuard?: (ecosystem: string) => PersistentProcessEnvGuard
  readonly resolveEvalEnvIdentity?: (input: unknown) => RuntimeEnvironmentIdentity | undefined
}

interface EvalFlightState {
  pendingIdentity?: RuntimeEnvironmentIdentity
  inFlight: number
  restarting: boolean
}

const evalInFlightState = new WeakMap<PersistentProcessEnvGuard, EvalFlightState>()

function getEvalInFlightState(guard: PersistentProcessEnvGuard): EvalFlightState {
  let state = evalInFlightState.get(guard)
  if (!state) {
    state = { inFlight: 0, restarting: false }
    evalInFlightState.set(guard, state)
  }
  return state
}

function normalizeEvalPrefix(value: string): string {
  const trimmed = value.trim()
  const isWinPath = /^[A-Za-z]:[\\/]/u.test(trimmed) || trimmed.includes('\\')
  const normalized = isWinPath
    ? trimmed.replace(/\//gu, '\\').replace(/\\+$/u, '').toLowerCase()
    : trimmed.replace(/\/+$/u, '')
  return normalized.length > 0 ? normalized : trimmed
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

function isExplicitEvalRestart(input: unknown): boolean {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false
  // OMP's `eval` tool schema only honors `reset: true` to restart the persistent kernel.
  return (input as Record<string, unknown>).reset === true
}

export interface EvalEnvIdentityResolverSource {
  readonly hostLabel: 'local' | 'ssh'
  readonly getEnvironmentBinding?: () =>
    | { readonly ref?: string; readonly variables: Readonly<Record<string, string>> }
    | undefined
  readonly syncManagedShims?: () => { readonly resolutions: readonly ManagedEcosystemResolution[] }
}

/**
 * Shared identity resolver for `eval` calls across main sessions and subagents (§2.2).
 * Carries `envId` and `lockSha256` from the synced managed resolution whenever prefixes match
 * so in-place lock rebuilds are detected by `compareEnvironmentIdentities`.
 */
export function createEvalEnvGuardPool(): (ecosystem: string) => PersistentProcessEnvGuard {
  const guards = new Map<string, PersistentProcessEnvGuard>()
  return (ecosystem: string): PersistentProcessEnvGuard => {
    let guard = guards.get(ecosystem)
    if (!guard) {
      guard = new PersistentProcessEnvGuard()
      guards.set(ecosystem, guard)
    }
    return guard
  }
}

export function deriveManagedEnvExtensionFromBinding(binding: {
  readonly ref?: string
  readonly variables: Readonly<Record<string, string>>
}): { readonly ecosystem: 'python' | 'r'; readonly envName: string; readonly prefix: string; readonly source: 'managed' } | undefined {
  if (!binding.ref) return undefined
  const isR =
    binding.ref.toLowerCase().startsWith('phi:r') ||
    Boolean(binding.variables.R_HOME || binding.variables.R_LIBS_USER)
  const prefix = isR
    ? binding.variables.R_HOME
    : (binding.variables.VIRTUAL_ENV ?? binding.variables.CONDA_PREFIX)
  if (!prefix) return undefined
  return { ecosystem: isR ? 'r' : 'python', envName: binding.ref, prefix, source: 'managed' }
}

/**
 * Resolves the concrete Python interpreter executable for OMP's `eval` tool
 * (`python.interpreter`) from the active session environment binding or synced
 * managed shims, ensuring `eval` uses the same isolated Python environment as
 * `bash`, Notebook, and `skill_run` (§2.1 / §2.2).
 */
export function resolveBoundPythonInterpreter(
  binding?: { readonly ref?: string; readonly variables: Readonly<Record<string, string>> },
  syncManagedShims?: () => { readonly resolutions: readonly ManagedEcosystemResolution[] }
): string | undefined {
  if (binding) {
    const isR =
      binding.ref?.toLowerCase().startsWith('phi:r') ||
      Boolean(binding.variables.R_HOME || binding.variables.R_LIBS_USER)
    if (!isR) {
      const prefix = binding.variables.VIRTUAL_ENV ?? binding.variables.CONDA_PREFIX
      if (prefix) {
        const candidates = [
          join(prefix, 'bin', 'python3'),
          join(prefix, 'bin', 'python'),
          join(prefix, 'Scripts', 'python.exe'),
          join(prefix, 'python.exe')
        ]
        for (const candidate of candidates) {
          if (existsSync(candidate)) return candidate
        }
      }
    }
  }
  const synced = syncManagedShims?.().resolutions.find((item) => item.ecosystem === 'python')
  const candidate = synced?.executables.python3 ?? synced?.executables.python
  return candidate && existsSync(candidate) ? candidate : undefined
}

export function createEvalEnvIdentityResolver(
  source: EvalEnvIdentityResolverSource
): (input: unknown) => RuntimeEnvironmentIdentity | undefined {
  return (input: unknown): RuntimeEnvironmentIdentity | undefined => {
    const inputRec =
      input && typeof input === 'object' && !Array.isArray(input)
        ? (input as Record<string, unknown>)
        : undefined
    const rawLang =
      typeof inputRec?.language === 'string' ? inputRec.language.trim().toLowerCase() : ''
    if (
      rawLang === 'js' ||
      rawLang === 'javascript' ||
      rawLang === 'ts' ||
      rawLang === 'typescript' ||
      rawLang === 'node'
    ) {
      return undefined
    }
    const targetEco: 'python' | 'r' = rawLang === 'r' || rawLang === 'rscript' ? 'r' : 'python'
    const synced = source.syncManagedShims?.()
    const syncedEco = synced?.resolutions.find((item) => item.ecosystem === targetEco)
    const bound = source.getEnvironmentBinding?.()
    if (bound?.ref) {
      const boundIsR =
        bound.ref.toLowerCase().startsWith('phi:r') ||
        Boolean(bound.variables.R_HOME) ||
        Boolean(bound.variables.R_LIBS_USER)
      const boundEco: 'python' | 'r' = boundIsR ? 'r' : 'python'
      if (boundEco === targetEco) {
        const envPathVar =
          targetEco === 'r'
            ? bound.variables.R_HOME
            : (bound.variables.VIRTUAL_ENV ?? bound.variables.CONDA_PREFIX)
        const prefix = envPathVar ?? bound.ref
        const prefixMatchesSynced = Boolean(
          syncedEco?.prefix && normalizeEvalPrefix(syncedEco.prefix) === normalizeEvalPrefix(prefix)
        )
        const matchedSyncedEntry = prefixMatchesSynced
          ? targetEco === 'r'
            ? (syncedEco!.executables.Rscript ?? syncedEco!.executables.R)
            : (syncedEco!.executables.python3 ?? syncedEco!.executables.python)
          : undefined
        const fallbackEntry = envPathVar
          ? targetEco === 'r'
            ? join(envPathVar, 'bin', process.platform === 'win32' ? 'Rscript.exe' : 'Rscript')
            : process.platform === 'win32'
              ? join(envPathVar, 'Scripts', 'python.exe')
              : join(envPathVar, 'bin', 'python3')
          : bound.ref
        return {
          ecosystem: targetEco,
          host: source.hostLabel,
          source: prefixMatchesSynced ? syncedEco!.source : 'managed',
          entryPath: matchedSyncedEntry ?? fallbackEntry,
          prefix,
          envName: bound.ref,
          ...(prefixMatchesSynced && syncedEco?.envId ? { envId: syncedEco.envId } : {}),
          ...(prefixMatchesSynced && syncedEco?.lockSha256
            ? { lockSha256: syncedEco.lockSha256 }
            : {})
        }
      }
    }
    if (
      syncedEco &&
      (syncedEco.envName ||
        syncedEco.prefix ||
        syncedEco.executables.python3 ||
        syncedEco.executables.python ||
        syncedEco.executables.Rscript ||
        syncedEco.executables.R)
    ) {
      const entryPath =
        targetEco === 'r'
          ? (syncedEco.executables.Rscript ??
            syncedEco.executables.R ??
            syncedEco.prefix ??
            syncedEco.envName ??
            'Rscript')
          : (syncedEco.executables.python3 ??
            syncedEco.executables.python ??
            syncedEco.prefix ??
            syncedEco.envName ??
            'python')
      const prefix = syncedEco.prefix ?? entryPath
      return {
        ecosystem: targetEco,
        host: source.hostLabel,
        source: syncedEco.source,
        entryPath,
        prefix,
        ...(syncedEco.envId ? { envId: syncedEco.envId } : {}),
        ...(syncedEco.envName ? { envName: syncedEco.envName } : {}),
        ...(syncedEco.lockSha256 ? { lockSha256: syncedEco.lockSha256 } : {})
      }
    }
    return undefined
  }
}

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

  const explicitRestart = isExplicitEvalRestart(input)
  const flight = getEvalInFlightState(guard)
  if (flight.restarting) {
    return {
      kind: 'blocked',
      reason:
        'Persistent process is currently restarting/switching environments. Wait for the restart to settle before executing.'
    }
  }
  if (explicitRestart && flight.inFlight > 0) {
    return {
      kind: 'blocked',
      reason:
        'Cannot restart/switch persistent process environment while another eval call is in flight.'
    }
  }
  if (!explicitRestart) {
    const check = guard.checkBeforeExecute(identity)
    if (!check.allowed) {
      return {
        kind: 'blocked',
        reason: `${check.warning} (${check.differences.join('; ')}). Options: ${check.options.join(', ')}`
      }
    }
  }

  if (!explicitRestart && !guard.getActiveIdentity() && flight.pendingIdentity) {
    const cmp = compareEnvironmentIdentities(flight.pendingIdentity, identity)
    if (!cmp.equivalent) {
      return {
        kind: 'blocked',
        reason: `Persistent process environment conflict with concurrent eval (${cmp.differences.join('; ')}). Options: restart_with_new_env, create_new_process, keep_current_env`
      }
    }
  }
  if (explicitRestart) {
    flight.restarting = true
  } else if (!guard.getActiveIdentity() && !flight.pendingIdentity) {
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
        if (explicitRestart) {
          guard.commitExplicitSwitch(identity)
        }
        guard.recordCellExecution(toolCallId || 'eval', identity)
      },
      release() {
        if (released) return
        released = true
        if (explicitRestart) {
          flight.restarting = false
        }
        flight.inFlight = Math.max(0, flight.inFlight - 1)
        if (flight.inFlight === 0) {
          flight.pendingIdentity = undefined
        }
      }
    }
  }
}
