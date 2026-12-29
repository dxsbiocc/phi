/**
 * Per-guard concurrent-flight coordination for persistent `eval` REPL
 * environment checks (§2.2). Extracted from `process-ownership.ts` to keep
 * the extension module concise and share identical concurrency semantics across
 * both `installProcessOwnershipToolWrapper` and `createProcessOwnershipExtension`.
 */

import { statSync } from 'node:fs'
import { join } from 'node:path'
import {
  compareEnvironmentIdentities,
  PersistentProcessEnvGuard,
  type RuntimeEnvironmentIdentity
} from './managed-env-identity'
import type { ManagedEcosystemResolution } from './managed-env-resolution'
import type { ManagedEnvShimController } from './managed-env-shims'
import type { PhiExtensionEnvironmentBinding } from '../host'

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
    { readonly ref?: string; readonly variables: Readonly<Record<string, string>> } | undefined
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

export const R_REF_RE = /(?:^|[:/_-])(?:phi[:-]r|r-env|r-bio|r-base|r)(?:$|[-@:_/])/i

function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function hasPrefixExecutable(prefix: string, candidates: readonly string[]): boolean {
  return candidates.some((rel) => isRegularFile(join(prefix, rel)))
}

/**
 * Classifies a session environment binding into `'python' | 'r'`.
 * Never uses `R_LIBS_USER`, because local managed Python environments also
 * receive an isolated `R_LIBS_USER` via `isolationVariables`.
 */
export function classifyBindingEcosystem(
  ref: string | undefined,
  variables: Readonly<Record<string, string>>
): 'python' | 'r' {
  const explicit = variables.PHI_ENV_RUNTIME?.trim().toLowerCase()
  if (explicit === 'r') return 'r'
  if (explicit === 'python') return 'python'
  if (ref && R_REF_RE.test(ref)) return 'r'
  if (variables.R_HOME) return 'r'
  if (variables.VIRTUAL_ENV) return 'python'
  const prefix = (variables.CONDA_PREFIX ?? variables.PHI_ENV_PREFIX)?.trim()
  if (prefix) {
    const hasR = hasPrefixExecutable(prefix, [
      'bin/Rscript',
      'bin/R',
      'bin/Rscript.exe',
      'bin/x64/Rscript.exe',
      'lib/R/bin/x64/Rscript.exe',
      'lib/R/bin/Rscript.exe'
    ])
    const hasPy = hasPrefixExecutable(prefix, [
      'bin/python3',
      'bin/python',
      'python.exe',
      'Scripts/python.exe'
    ])
    if (hasR && !hasPy) return 'r'
  }
  return 'python'
}

export function resolveBindingPrefix(
  ecosystem: 'python' | 'r',
  variables: Readonly<Record<string, string>>
): string | undefined {
  return ecosystem === 'r'
    ? (variables.R_HOME ?? variables.CONDA_PREFIX ?? variables.PHI_ENV_PREFIX)
    : (variables.VIRTUAL_ENV ?? variables.CONDA_PREFIX ?? variables.PHI_ENV_PREFIX)
}

/**
 * Converts a `ManagedEcosystemResolution` to a valid environment reference
 * accepted by `parseEnvironmentRef` (`phi:*`, `project:*`, `plugin:*`), or
 * `undefined` when an external/host resolution cannot be expressed as a ref.
 */
export function managedResolutionToEnvRef(
  eco: ManagedEcosystemResolution | undefined,
  ecosystem: 'python' | 'r'
): string | undefined {
  if (!eco) return undefined
  if (eco.envName && /^(?:phi:|project:|plugin:)/i.test(eco.envName)) return eco.envName
  if (eco.source === 'project' && eco.envName) return `project:${eco.envName}`
  if (eco.source === 'managed') return ecosystem === 'r' ? 'phi:r@1' : 'phi:python@1'
  return undefined
}

export function deriveManagedEnvExtensionFromBinding(binding: {
  readonly ref?: string
  readonly variables: Readonly<Record<string, string>>
}):
  | {
      readonly ecosystem: 'python' | 'r'
      readonly envName: string
      readonly prefix: string
      readonly source: 'managed'
      readonly rLibs?: string
    }
  | undefined {
  if (!binding.ref) return undefined
  const ecosystem = classifyBindingEcosystem(binding.ref, binding.variables)
  const prefix = resolveBindingPrefix(ecosystem, binding.variables)
  if (!prefix) return undefined
  const rLibs =
    ecosystem === 'r' &&
    typeof binding.variables.R_LIBS === 'string' &&
    binding.variables.R_LIBS.trim()
      ? binding.variables.R_LIBS.trim()
      : undefined
  return { ecosystem, envName: binding.ref, prefix, source: 'managed', ...(rLibs ? { rLibs } : {}) }
}

const SYSTEM_POSIX_BINS = new Set(['/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'])

/**
 * Composes disjoint Python (`uv`) and R (`micromamba`) remote SSH bindings so
 * remote `bash` resolves both `python`/`python3` and `R`/`Rscript` simultaneously
 * without clobbering either ecosystem's runtime variables.
 */
export function resolveSubagentEcosystemRef(
  controller: Pick<ManagedEnvShimController, 'getLocalExtensions' | 'sync'> | undefined,
  ecosystem: 'python' | 'r',
  executionHost?: 'local' | 'ssh'
): string | undefined {
  if (executionHost === 'ssh') {
    const extRef = controller?.getLocalExtensions()[ecosystem]?.envName
    if (extRef && /^(?:phi:|project:|plugin:)/i.test(extRef)) return extRef
    return undefined
  }
  const localRef = managedResolutionToEnvRef(
    controller?.sync().resolutions.find((r) => r.ecosystem === ecosystem),
    ecosystem
  )
  return localRef ?? undefined
}

export function computeNextSubagentBinding(input: {
  next: PhiExtensionEnvironmentBinding
  current: PhiExtensionEnvironmentBinding | undefined
  initiallyBound: boolean
  owningPluginId: string | undefined
  executionHost?: 'local' | 'ssh'
  sshBindings: Partial<Record<'python' | 'r', PhiExtensionEnvironmentBinding>>
}): {
  binding: PhiExtensionEnvironmentBinding | undefined
  adoptedPrimary: boolean
  updatedSsh: boolean
} {
  const { next, current, initiallyBound, owningPluginId, executionHost, sshBindings } = input
  const nextEco = classifyBindingEcosystem(next.ref, next.variables)
  const sameAsCurrent =
    !current || classifyBindingEcosystem(current.ref, current.variables) === nextEco
  const canAdopt = (initiallyBound || !owningPluginId) && sameAsCurrent
  if (executionHost === 'ssh' && !owningPluginId) {
    sshBindings[nextEco] = next
    const other = sshBindings[nextEco === 'python' ? 'r' : 'python']
    const primary = other ?? current
    const binding = canAdopt
      ? other
        ? mergeCrossEcosystemSshBinding(next, other)
        : next
      : primary
        ? mergeCrossEcosystemSshBinding(primary, next)
        : next
    return { binding, adoptedPrimary: canAdopt, updatedSsh: true }
  }
  return { binding: canAdopt ? next : current, adoptedPrimary: canAdopt, updatedSsh: false }
}

export function registerBindingOnShimController(
  controller: Pick<ManagedEnvShimController, 'setLocalExtension'> | undefined,
  binding: PhiExtensionEnvironmentBinding | undefined,
  skipIfPresentIn?: Partial<Record<'python' | 'r', unknown>>
): boolean {
  if (!controller || !binding) return false
  const ext = deriveManagedEnvExtensionFromBinding(binding)
  if (!ext || skipIfPresentIn?.[ext.ecosystem]) return false
  controller.setLocalExtension(ext.ecosystem, {
    envName: ext.envName,
    prefix: ext.prefix,
    source: ext.source,
    ...(ext.rLibs ? { rLibs: ext.rLibs } : {})
  })
  return true
}

export function splitCrossEcosystemSshBinding(
  binding: PhiExtensionEnvironmentBinding
): Partial<Record<'python' | 'r', PhiExtensionEnvironmentBinding>> {
  const primaryEco = classifyBindingEcosystem(binding.ref, binding.variables)
  const vars = binding.variables
  const venv = vars.VIRTUAL_ENV
  const condaPrefix = vars.CONDA_PREFIX
  if (!venv || !condaPrefix) {
    return { [primaryEco]: binding }
  }
  const pathEntries = (vars.PATH ?? '').split(':').filter((entry) => entry.length > 0)
  const venvBinPrefix = `${venv}/`
  const condaBinPrefix = `${condaPrefix}/`
  const pyPath = pathEntries.filter((entry) => !entry.startsWith(condaBinPrefix)).join(':')
  const rPath = pathEntries.filter((entry) => !entry.startsWith(venvBinPrefix)).join(':')
  const pyVars: Record<string, string> = { ...vars, PHI_ENV_RUNTIME: 'python', PATH: pyPath }
  delete pyVars.CONDA_PREFIX
  const rVars: Record<string, string> = { ...vars, PHI_ENV_RUNTIME: 'r', PATH: rPath }
  delete rVars.VIRTUAL_ENV
  return {
    python: { ...binding, variables: pyVars },
    r: { ...binding, variables: rVars }
  }
}

export function mergeCrossEcosystemSshBinding<
  T extends { ref: string; variables: Record<string, string>; pluginId?: string }
>(
  primary: T,
  secondary: { readonly ref: string; readonly variables: Readonly<Record<string, string>> }
): T {
  const primaryEco = classifyBindingEcosystem(primary.ref, primary.variables)
  const secondaryEco = classifyBindingEcosystem(secondary.ref, secondary.variables)
  if (primaryEco === secondaryEco) return primary
  const pyVars = primaryEco === 'python' ? primary.variables : secondary.variables
  const rVars = primaryEco === 'r' ? primary.variables : secondary.variables
  const staleCondaPrefix =
    pyVars.CONDA_PREFIX && pyVars.CONDA_PREFIX !== rVars.CONDA_PREFIX
      ? `${pyVars.CONDA_PREFIX}/`
      : undefined
  const staleVenvPrefix =
    rVars.VIRTUAL_ENV && rVars.VIRTUAL_ENV !== pyVars.VIRTUAL_ENV
      ? `${rVars.VIRTUAL_ENV}/`
      : undefined
  const collectEnvBins = (pathValue: string | undefined, excludePrefix?: string): string[] =>
    (pathValue ?? '')
      .split(':')
      .filter(
        (entry) =>
          entry.length > 0 &&
          !SYSTEM_POSIX_BINS.has(entry) &&
          (!excludePrefix || !entry.startsWith(excludePrefix))
      )
  const pyBins = collectEnvBins(pyVars.PATH, staleCondaPrefix)
  const rBins = collectEnvBins(rVars.PATH, staleVenvPrefix)
  const orderedBins = pyVars.VIRTUAL_ENV
    ? [...pyBins, ...rBins]
    : primaryEco === 'r'
      ? [...rBins, ...pyBins]
      : [...pyBins, ...rBins]
  const sysBins = (primary.variables.PATH ?? secondary.variables.PATH ?? '/usr/bin:/bin')
    .split(':')
    .filter((entry) => SYSTEM_POSIX_BINS.has(entry))
  const mergedPath = [
    ...new Set([...orderedBins, ...(sysBins.length > 0 ? sysBins : ['/usr/bin', '/bin'])])
  ].join(':')
  return {
    ...primary,
    variables: {
      ...secondary.variables,
      ...primary.variables,
      ...(rVars.CONDA_PREFIX ? { CONDA_PREFIX: rVars.CONDA_PREFIX } : {}),
      ...(pyVars.VIRTUAL_ENV ? { VIRTUAL_ENV: pyVars.VIRTUAL_ENV } : {}),
      PHI_ENV_RUNTIME: primaryEco,
      PATH: mergedPath
    }
  }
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
    const ecosystem = classifyBindingEcosystem(binding.ref, binding.variables)
    // Explicitly R-bound env_request must NOT fall through and clobber Python interpreter.
    if (ecosystem === 'r') return undefined
    const prefix = resolveBindingPrefix('python', binding.variables)
    if (prefix) {
      const candidates =
        process.platform === 'win32'
          ? [
              join(prefix, 'Scripts', 'python.exe'),
              join(prefix, 'python.exe'),
              join(prefix, 'bin', 'python3'),
              join(prefix, 'bin', 'python')
            ]
          : [
              join(prefix, 'bin', 'python3'),
              join(prefix, 'bin', 'python'),
              join(prefix, 'Scripts', 'python.exe'),
              join(prefix, 'python.exe')
            ]
      for (const candidate of candidates) {
        if (isRegularFile(candidate)) return candidate
      }
    }
  }
  const synced = syncManagedShims?.().resolutions.find((item) => item.ecosystem === 'python')
  const candidate = synced?.executables.python3 ?? synced?.executables.python
  return candidate && isRegularFile(candidate) ? candidate : undefined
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
      const boundEco: 'python' | 'r' = classifyBindingEcosystem(bound.ref, bound.variables)
      if (boundEco === targetEco) {
        const envPathVar = resolveBindingPrefix(targetEco, bound.variables)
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
