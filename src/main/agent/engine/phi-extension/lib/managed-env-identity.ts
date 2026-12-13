/**
 * Runtime environment identity verification and persistent-process (`eval` /
 * Notebook) environment switch guard (§2.2 & §5.1 of
 * docs/design/capability-routing-and-env-parity.zh-CN.md).
 *
 * Pure TypeScript module inside `phi-extension/lib`: zero Node/Electron/SDK
 * imports so it can be shared across main, worker, and tests.
 */

import type { ManagedEcosystemId, ManagedEcosystemSource } from './managed-env-resolution'

export interface RuntimeEnvironmentIdentity {
  readonly ecosystem: ManagedEcosystemId
  readonly host: string
  readonly source: ManagedEcosystemSource
  /** Invoked interpreter path (e.g. `sys.executable` or `Rscript` entry path, NOT dereferenced realpath). */
  readonly entryPath: string
  /** Environment prefix (e.g. `sys.prefix` or `R.home()`). */
  readonly prefix: string
  /** Optional dereferenced realpath of the binary (shared across venvs; never used alone for identity). */
  readonly realpath?: string
  readonly interpreterVersion?: string
  /** Package search roots (`sys.path` / `.libPaths()`). */
  readonly packagePaths?: readonly string[]
  /** Managed environment ID — MUST remain undefined for external bindings. */
  readonly envId?: string
  readonly envName?: string
  readonly lockSha256?: string
  /** Explicit reasons when any provenance field is unknown (never fabricated). */
  readonly unknownReasons?: readonly string[]
}

export interface IdentityComparisonResult {
  readonly equivalent: boolean
  readonly differences: readonly string[]
}

/**
 * Compares two runtime environment identities (§2.2).
 *
 * Two Python venvs can share the same base interpreter `realpath` while having
 * distinct `entryPath` (`sys.executable`) and `prefix` (`sys.prefix`). Identity
 * therefore checks `ecosystem`, `host`, `prefix`, `entryPath`, and (when both
 * are known) `lockSha256`.
 */
function normalizeIdentityPath(value: string): string {
  const trimmed = value.trim()
  const isWinPath = /^[A-Za-z]:[\\/]/u.test(trimmed) || trimmed.includes('\\')
  const normalized = isWinPath
    ? trimmed.replace(/\//gu, '\\').replace(/\\+$/u, '').toLowerCase()
    : trimmed.replace(/\/+$/u, '')
  return normalized.length > 0 ? normalized : trimmed
}

export function compareEnvironmentIdentities(
  a: RuntimeEnvironmentIdentity,
  b: RuntimeEnvironmentIdentity
): IdentityComparisonResult {
  const differences: string[] = []
  if (a.ecosystem !== b.ecosystem) differences.push(`ecosystem: ${a.ecosystem} vs ${b.ecosystem}`)
  if (a.host !== b.host) differences.push(`host: ${a.host} vs ${b.host}`)
  if (a.source !== b.source) differences.push(`source: ${a.source} vs ${b.source}`)
  if (normalizeIdentityPath(a.prefix) !== normalizeIdentityPath(b.prefix)) {
    differences.push(`prefix: ${a.prefix} vs ${b.prefix}`)
  }
  if (normalizeIdentityPath(a.entryPath) !== normalizeIdentityPath(b.entryPath)) {
    differences.push(`entryPath: ${a.entryPath} vs ${b.entryPath}`)
  }
  if ((a.lockSha256 || b.lockSha256) && a.lockSha256 !== b.lockSha256) {
    differences.push(
      `lockSha256: ${a.lockSha256 ? a.lockSha256.slice(0, 12) : 'none'} vs ${b.lockSha256 ? b.lockSha256.slice(0, 12) : 'none'}`
    )
  }
  if ((a.envId || b.envId) && a.envId !== b.envId) {
    differences.push(`envId: ${a.envId ?? 'none'} vs ${b.envId ?? 'none'}`)
  }
  return {
    equivalent: differences.length === 0,
    differences
  }
}

export function areEnvironmentIdentitiesEquivalent(
  a: RuntimeEnvironmentIdentity,
  b: RuntimeEnvironmentIdentity
): boolean {
  return compareEnvironmentIdentities(a, b).equivalent
}

export interface PersistentProcessSwitchBlock {
  readonly allowed: false
  readonly reason: 'environment_switch_requires_restart' | 'external_environment_unverified'
  readonly warning: string
  readonly currentIdentity: RuntimeEnvironmentIdentity
  readonly requestedIdentity: RuntimeEnvironmentIdentity
  readonly differences: readonly string[]
  readonly options: readonly ('restart_with_new_env' | 'create_new_process' | 'keep_current_env')[]
}

export type PersistentProcessCheckResult =
  | { readonly allowed: true }
  | PersistentProcessSwitchBlock

export interface CellExecutionEnvironmentRecord {
  readonly cellId: string
  readonly executedAt: string
  readonly identity: RuntimeEnvironmentIdentity
}

/**
 * Tracks the active environment identity of a persistent compute process
 * (`eval` REPL or Notebook kernel) and records per-cell execution identities
 * so mixed-environment documents remain transparent (§2.2 & §5.1).
 */
export class PersistentProcessEnvGuard {
  private activeIdentity?: RuntimeEnvironmentIdentity
  private readonly cellRecords: CellExecutionEnvironmentRecord[] = []

  constructor(initialIdentity?: RuntimeEnvironmentIdentity) {
    this.activeIdentity = initialIdentity
  }

  getActiveIdentity(): RuntimeEnvironmentIdentity | undefined {
    return this.activeIdentity
  }

  /**
   * Checks whether executing with `requestedIdentity` is allowed in the current
   * persistent process. Read-only: does not bind `activeIdentity` until execution
   * actually succeeds (`recordCellExecution` or `commitExplicitSwitch`), so a
   * failed/aborted first call never poisons subsequent attempts.
   */
  checkBeforeExecute(requestedIdentity: RuntimeEnvironmentIdentity): PersistentProcessCheckResult {
    if (!this.activeIdentity) {
      return { allowed: true }
    }
    const comparison = compareEnvironmentIdentities(this.activeIdentity, requestedIdentity)
    if (comparison.equivalent) {
      return { allowed: true }
    }
    return {
      allowed: false,
      reason: 'environment_switch_requires_restart',
      warning:
        'Requested environment differs from the running process. Restarting or switching kernels will lose in-memory variables and state.',
      currentIdentity: this.activeIdentity,
      requestedIdentity,
      differences: comparison.differences,
      options: ['restart_with_new_env', 'create_new_process', 'keep_current_env']
    }
  }

  /**
   * Explicitly switches the persistent process to a new environment after the
   * user/caller chooses to restart or create a new process. Preserves all prior
   * cell execution records so mixed-environment history stays auditable.
   */
  commitExplicitSwitch(nextIdentity: RuntimeEnvironmentIdentity): void {
    this.activeIdentity = nextIdentity
  }

  /** Records the actual environment identity that executed a cell/eval block. */
  recordCellExecution(
    cellId: string,
    actualIdentity: RuntimeEnvironmentIdentity,
    executedAt = new Date().toISOString()
  ): void {
    if (!this.activeIdentity) {
      this.activeIdentity = actualIdentity
    }
    this.cellRecords.push({ cellId, executedAt, identity: actualIdentity })
  }

  getCellRecords(): readonly CellExecutionEnvironmentRecord[] {
    return this.cellRecords
  }

  /** Returns true when recorded cells were executed across more than one distinct environment. */
  hasMixedEnvironments(): boolean {
    if (this.cellRecords.length <= 1) return false
    const first = this.cellRecords[0]!.identity
    return this.cellRecords.some(
      (record) => !areEnvironmentIdentitiesEquivalent(first, record.identity)
    )
  }
}
