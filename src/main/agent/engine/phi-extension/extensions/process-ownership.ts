import type { ExtensionFactory } from '@oh-my-pi/pi-coding-agent'

import type { PhiExtensionHost } from '../host'
import { ensureContainerOwnershipShimDir } from '../lib/container-ownership-shims'
import { isRecord } from '../lib/common'
import { rewriteBoundBashInput, type EnvironmentBinding } from '../lib/environment'
import {
  acquireEvalEnvGuard,
  type AcquiredEvalEnvGuard,
  type EvalEnvGuardOptions
} from '../lib/eval-env-guard'
import type { OsSandboxRuntime, OsSandboxWrapOptions } from '../lib/os-sandbox'
import {
  applyOsSandboxToShellExecution,
  attachSandboxDenialDiagnostics,
  installOsSandboxToolWrapper,
  resolveExecutionTarget,
  type OsSandboxToolWrapperOptions,
  type OwnershipToolName,
  type ProcessOwnershipToolSession
} from '../lib/os-sandbox-tool-wrapper'
import {
  buildJsOwnershipHeader,
  buildPythonOwnershipHeader,
  findJsHeaderInsertionOffset,
  findPythonHeaderInsertionOffset,
  insertEvalHeaderAt,
  resolveEvalLanguageGroup,
  STANDALONE_EVAL_MAGIC,
  stripEvalHeadersStatelessly,
  type EvalLanguageGroup
} from '../lib/process-ownership-eval'
import {
  PHI_OWNER_AGENT_RUN_ENV,
  PHI_OWNER_SESSION_ENV,
  PHI_OWNER_TOOL_CALL_ENV,
  posixShellQuote,
  powershellQuote,
  stripLeadingBashOwnershipHeaders,
  stripLeadingPowershellOwnershipHeaders,
  unwrapBoundBashCommand
} from '../lib/process-ownership-headers'

export {
  PHI_OWNER_AGENT_RUN_ENV,
  PHI_OWNER_SESSION_ENV,
  PHI_OWNER_TOOL_CALL_ENV,
  installOsSandboxToolWrapper,
  type OsSandboxToolWrapperOptions,
  type ProcessOwnershipToolSession
}

export interface ProcessOwnershipOwner {
  sessionId: string
  agentRunId?: string
  toolCallId?: string
}

export interface ProcessOwnershipExtensionOptions extends EvalEnvGuardOptions {
  /**
   * Optional live or static environment binding. Composing an active binding
   * here guarantees bash calls keep both environment isolation and process
   * ownership tags without clobbering each other.
   */
  environmentBinding?: PhiExtensionHost | EnvironmentBinding
  /**
   * Optional extra environment variables (for example ScientificAudit's isolated
   * scratch directory env when no managed environment binding is active) composed
   * alongside process ownership tags.
   */
  extraEnv?: Readonly<Record<string, string>>
  /**
   * Optional live resolver returning the session's managed-first shim directory
   * for bash/powershell routing. When `environmentBinding` is also active, the
   * binding's ecosystem takes precedence and `managedShimDir` remains on `PATH`
   * for the non-bound ecosystem so Python expansion never drops R (and vice versa).
   */
  managedShimDir?: () => string | undefined
  /** Optional container ownership shim dir (`docker`/`podman`); auto-enabled on POSIX tool wrapper. */
  containerShimDir?: string | (() => string | undefined)
  /** When false, `PHI_BYPASS_MANAGED_SHIMS=1` does not disable managed shim PATH injection (§2.2). */
  allowHostBypass?: boolean
  /**
   * Optional pre-compiled OS-level sandbox runtime applied only at execution time
   * (never mutating tool arguments seen by history, approvals, or logs).
   */
  osSandbox?: OsSandboxRuntime
  /**
   * Optional live gate (for example disabling OS sandbox wrapping in `full` permission mode).
   */
  isOsSandboxEnabled?: () => boolean
  /**
   * Optional one-shot per-call override (for example user-approved write to a
   * specific external path or single-call bypass), consumed once per `toolCallId`.
   */
  consumeSandboxOverride?: (toolCallId: string) => OsSandboxWrapOptions | undefined
}

type ShellRewriteKind = 'bash' | 'powershell'

const OWNERSHIP_TOOL_NAMES: readonly OwnershipToolName[] = ['bash', 'powershell', 'eval']

interface NormalizedOwner {
  sessionId: string
  agentRunId?: string
  toolCallId?: string
}

function normalizeToolCallToken(toolCallId: string | undefined): string | undefined {
  if (typeof toolCallId !== 'string') return undefined
  const trimmed = toolCallId.trim()
  if (!trimmed) return undefined
  const safe = trimmed.replace(/[^A-Za-z0-9._:-]/g, '_').slice(0, 128)
  return safe.length > 0 ? safe : undefined
}

interface InstalledToolOwnershipState {
  owner: NormalizedOwner
  options: ProcessOwnershipExtensionOptions | undefined
}

interface PreBoundBashSnapshot {
  originalCommand: string
  originalEnv: Record<string, unknown> | undefined
  bindingFingerprint: string
}

interface ShellInjectedOwnershipState {
  kind: ShellRewriteKind
  originalCommand: string
  originalEnv: Record<string, unknown> | undefined
  appliedCommand: string
  appliedEnv: Record<string, unknown> | undefined
  owner: NormalizedOwner
  extraEnv: ReadonlyArray<readonly [string, string]>
  managedShimDir?: string
  containerShimDir?: string
  allowHostBypass: boolean
  preBound?: PreBoundBashSnapshot
}

interface EvalInjectedOwnershipState {
  kind: 'eval'
  language: EvalLanguageGroup
  originalCode: string
  appliedCode: string
  owner: NormalizedOwner
}

type InjectedOwnershipState = ShellInjectedOwnershipState | EvalInjectedOwnershipState

/**
 * Fast-path metadata for objects already rewritten in this process (enabling
 * lossless owner/extraEnv/binding transitions on the same object or after
 * `Object.assign`). When an input is cloned, serialized, or replayed from
 * history (so WeakMap identity does not match), stateless header normalization
 * strips any leading Phi ownership header block so rewrites remain strictly
 * content-idempotent and authoritative.
 */
const directOwnershipState = new WeakMap<object, InjectedOwnershipState>()
const derivedOwnershipState = new WeakMap<object, InjectedOwnershipState>()
const installedToolOwnership = new WeakMap<object, InstalledToolOwnershipState>()

const SAFE_ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/

function isSafeOwnerToken(value: string): boolean {
  if (value.length === 0) return false
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= 0x20 || code === 0x7f) return false
    if (/\s/.test(value[index]!)) return false
  }
  return true
}

function normalizeOwner(owner: ProcessOwnershipOwner): NormalizedOwner {
  if (typeof owner.sessionId !== 'string' || !isSafeOwnerToken(owner.sessionId)) {
    throw new Error(
      'process ownership requires a non-empty single-line sessionId without whitespace'
    )
  }
  const toolCallId = normalizeToolCallToken(owner.toolCallId)
  if (owner.agentRunId !== undefined) {
    if (typeof owner.agentRunId !== 'string' || !isSafeOwnerToken(owner.agentRunId)) {
      throw new Error(
        'process ownership agentRunId must be a non-empty single-line token without whitespace'
      )
    }
    return {
      sessionId: owner.sessionId,
      agentRunId: owner.agentRunId,
      ...(toolCallId ? { toolCallId } : {})
    }
  }
  return { sessionId: owner.sessionId, ...(toolCallId ? { toolCallId } : {}) }
}

function isPhiOwnerEnvKey(key: string): boolean {
  return key.toUpperCase().startsWith('PHI_OWNER_')
}

function validExtraEnvEntries(
  extraEnv?: Readonly<Record<string, string>>
): Array<[string, string]> {
  if (!extraEnv) return []
  return Object.entries(extraEnv).filter(
    ([key, value]) => SAFE_ENV_KEY.test(key) && typeof value === 'string' && !isPhiOwnerEnvKey(key)
  )
}

function snapshotEnvRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? { ...value } : undefined
}

function envMatchesApplied(
  currentEnv: unknown,
  appliedEnv: Record<string, unknown> | undefined
): boolean {
  if (appliedEnv === undefined) return !isRecord(currentEnv)
  if (!isRecord(currentEnv)) return false
  const keys = Object.keys(currentEnv)
  if (keys.length !== Object.keys(appliedEnv).length) return false
  return keys.every(
    (key) => Object.hasOwn(appliedEnv, key) && Object.is(currentEnv[key], appliedEnv[key])
  )
}

function sameOwner(a: NormalizedOwner, b: NormalizedOwner): boolean {
  return (
    a.sessionId === b.sessionId && a.agentRunId === b.agentRunId && a.toolCallId === b.toolCallId
  )
}

function sameKeyValueEntries(
  a: ReadonlyArray<readonly [string, string]>,
  b: ReadonlyArray<readonly [string, string]>
): boolean {
  return a.length === b.length && a.every(([k, v], i) => k === b[i]![0] && v === b[i]![1])
}

function fingerprintBoundBash(
  binding: EnvironmentBinding,
  hostEnvironment?: Readonly<Record<string, string | undefined>>,
  extraEntries: ReadonlyArray<readonly [string, string]> = [],
  managedShimDir?: string,
  containerShimDir?: string
): string {
  const hostEnv = hostEnvironment ?? binding.hostEnv ?? process.env
  const variables = Object.entries(binding.variables).sort(([a], [b]) => a.localeCompare(b))
  const sortedExtra = [...extraEntries].sort(([a], [b]) => a.localeCompare(b))
  const hostEnvKeys = Object.keys(hostEnv)
    .filter((key) => SAFE_ENV_KEY.test(key) && !isPhiOwnerEnvKey(key))
    .sort()
  return JSON.stringify([
    binding.ref,
    variables,
    sortedExtra,
    hostEnvKeys,
    managedShimDir ?? null,
    containerShimDir ?? null
  ])
}

function findTrackedState<T extends InjectedOwnershipState>(
  input: Record<string, unknown>,
  matches: (state: InjectedOwnershipState) => state is T
): T | undefined {
  const derived = derivedOwnershipState.get(input)
  if (derived && matches(derived)) return derived
  const direct = directOwnershipState.get(input)
  return direct && matches(direct) ? direct : undefined
}

function findTrustedShellState(
  input: Record<string, unknown>,
  kind: ShellRewriteKind,
  command: string
): ShellInjectedOwnershipState | undefined {
  let commandMatch: ShellInjectedOwnershipState | undefined
  for (const candidate of [derivedOwnershipState.get(input), directOwnershipState.get(input)]) {
    if (!candidate || candidate.kind !== kind || candidate.appliedCommand !== command) continue
    if (envMatchesApplied(input.env, candidate.appliedEnv)) return candidate
    commandMatch ??= candidate
  }
  return commandMatch
}

function recordOwnershipState(
  source: Record<string, unknown>,
  result: Record<string, unknown>,
  state: InjectedOwnershipState
): void {
  directOwnershipState.set(result, state)
  derivedOwnershipState.set(source, state)
}

function withOwnedEnvRecord(
  input: Record<string, unknown>,
  owner: NormalizedOwner,
  extraEntries: ReadonlyArray<readonly [string, string]>
): Record<string, unknown> {
  if (!isRecord(input.env)) return input
  const env: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(input.env)) {
    if (!isPhiOwnerEnvKey(key)) env[key] = value
  }
  for (const [key, value] of extraEntries) env[key] = value
  env[PHI_OWNER_SESSION_ENV] = owner.sessionId
  if (owner.agentRunId !== undefined) env[PHI_OWNER_AGENT_RUN_ENV] = owner.agentRunId
  return { ...input, env }
}

function buildShellHeaderLines(
  kind: ShellRewriteKind,
  normalized: NormalizedOwner,
  extraEntries: ReadonlyArray<readonly [string, string]>,
  managedShimDir?: string,
  allowHostBypass = true,
  containerShimDir?: string
): string[] {
  if (kind === 'bash') {
    const containerLines = containerShimDir
      ? [
          `case ":$PATH:" in *:${posixShellQuote(containerShimDir)}:*) ;; *) export PATH=${posixShellQuote(containerShimDir)}:"$PATH" ;; esac`,
          'if [ -n "${BASH_VERSION:-}" ] && [ -z "${POSIXLY_CORRECT:-}" ]; then for __phi_b in /usr/bin/docker /usr/local/bin/docker /opt/homebrew/bin/docker /usr/bin/podman /usr/local/bin/podman /opt/homebrew/bin/podman /usr/bin/sbatch /usr/local/bin/sbatch /usr/bin/qsub /usr/local/bin/qsub /usr/bin/bsub /usr/local/bin/bsub; do eval "$__phi_b() { ${__phi_b##*/} \\"\\$@\\"; }"; done; unset __phi_b; fi'
        ]
      : []
    const shimLines = managedShimDir
      ? allowHostBypass
        ? [
            `[ "\${PHI_BYPASS_MANAGED_SHIMS:-0}" = "1" ] || case ":$PATH:" in *:${posixShellQuote(managedShimDir)}:*) ;; *) export PATH=${posixShellQuote(managedShimDir)}:"$PATH" ;; esac`
          ]
        : [
            'unset PHI_BYPASS_MANAGED_SHIMS',
            `case ":$PATH:" in *:${posixShellQuote(managedShimDir)}:*) ;; *) export PATH=${posixShellQuote(managedShimDir)}:"$PATH" ;; esac`
          ]
      : []
    return [
      ...containerLines,
      ...shimLines,
      ...extraEntries.map(([key, value]) => `export ${key}=${posixShellQuote(value)}`),
      `export ${PHI_OWNER_SESSION_ENV}=${posixShellQuote(normalized.sessionId)}`,
      normalized.agentRunId !== undefined
        ? `export ${PHI_OWNER_AGENT_RUN_ENV}=${posixShellQuote(normalized.agentRunId)}`
        : `unset ${PHI_OWNER_AGENT_RUN_ENV}`,
      ...(normalized.toolCallId !== undefined
        ? [`export ${PHI_OWNER_TOOL_CALL_ENV}=${posixShellQuote(normalized.toolCallId)}`]
        : [])
    ]
  }
  const psShimLines = managedShimDir
    ? allowHostBypass
      ? [
          `if ($env:PHI_BYPASS_MANAGED_SHIMS -ne '1' -and -not (($env:PATH -split ';') -contains ${powershellQuote(managedShimDir)})) { $env:PATH = ${powershellQuote(`${managedShimDir};`)} + $env:PATH }`
        ]
      : [
          'Remove-Item Env:PHI_BYPASS_MANAGED_SHIMS -ErrorAction SilentlyContinue',
          `if (-not (($env:PATH -split ';') -contains ${powershellQuote(managedShimDir)})) { $env:PATH = ${powershellQuote(`${managedShimDir};`)} + $env:PATH }`
        ]
    : []
  return [
    ...psShimLines,
    ...extraEntries.map(([key, value]) => `$env:${key} = ${powershellQuote(value)}`),
    `$env:${PHI_OWNER_SESSION_ENV} = ${powershellQuote(normalized.sessionId)}`,
    normalized.agentRunId !== undefined
      ? `$env:${PHI_OWNER_AGENT_RUN_ENV} = ${powershellQuote(normalized.agentRunId)}`
      : `Remove-Item Env:${PHI_OWNER_AGENT_RUN_ENV} -ErrorAction SilentlyContinue`
  ]
}

function isReusableShellState(
  trusted: ShellInjectedOwnershipState | undefined,
  envIntact: boolean,
  normalized: NormalizedOwner,
  extraEntries: ReadonlyArray<readonly [string, string]>,
  preBound?: PreBoundBashSnapshot,
  managedShimDir?: string,
  allowHostBypass = true,
  containerShimDir?: string
): boolean {
  if (!trusted || !envIntact) return false
  if (!sameOwner(trusted.owner, normalized)) return false
  if (!sameKeyValueEntries(trusted.extraEnv, extraEntries)) return false
  if (trusted.managedShimDir !== managedShimDir) return false
  if (trusted.containerShimDir !== containerShimDir) return false
  if (trusted.allowHostBypass !== allowHostBypass) return false
  return (
    preBound === undefined || trusted.preBound?.bindingFingerprint === preBound.bindingFingerprint
  )
}

function stripShellHeadersStatelessly(
  kind: ShellRewriteKind,
  command: string,
  extraEntries: ReadonlyArray<readonly [string, string]>
): string {
  const extraKeys = extraEntries.length > 0 ? new Set(extraEntries.map(([k]) => k)) : undefined
  return kind === 'bash'
    ? stripLeadingBashOwnershipHeaders(command, extraKeys)
    : stripLeadingPowershellOwnershipHeaders(command, extraKeys)
}

function rewriteShellWithOwnership(
  kind: ShellRewriteKind,
  input: unknown,
  owner: ProcessOwnershipOwner,
  extraEnv?: Readonly<Record<string, string>>,
  preBound?: PreBoundBashSnapshot,
  managedShimDir?: string,
  allowHostBypass = true,
  containerShimDir?: string
): Record<string, unknown> | undefined {
  const normalized = normalizeOwner(owner)
  if (!isRecord(input) || typeof input.command !== 'string') return undefined
  const extraEntries = validExtraEnvEntries(extraEnv)
  const trusted = findTrustedShellState(input, kind, input.command)
  const envIntact = Boolean(trusted && envMatchesApplied(input.env, trusted.appliedEnv))
  if (
    isReusableShellState(
      trusted,
      envIntact,
      normalized,
      extraEntries,
      preBound,
      managedShimDir,
      allowHostBypass,
      containerShimDir
    )
  ) {
    return input
  }

  const originalCommand = trusted
    ? trusted.originalCommand
    : stripShellHeadersStatelessly(kind, input.command, extraEntries)
  const originalEnv = envIntact ? trusted!.originalEnv : snapshotEnvRecord(input.env)
  const sourceForEnv =
    envIntact && originalEnv !== undefined ? { ...input, env: originalEnv } : input
  const base = withOwnedEnvRecord(sourceForEnv, normalized, extraEntries)
  const appliedCommand = `${buildShellHeaderLines(kind, normalized, extraEntries, managedShimDir, allowHostBypass, containerShimDir).join('\n')}\n${originalCommand}`
  const result: Record<string, unknown> = { ...base, command: appliedCommand }
  const nextPreBound = preBound ?? trusted?.preBound
  recordOwnershipState(input, result, {
    kind,
    originalCommand,
    originalEnv,
    appliedCommand,
    appliedEnv: snapshotEnvRecord(result.env),
    owner: normalized,
    extraEnv: extraEntries,
    ...(managedShimDir ? { managedShimDir } : {}),
    ...(containerShimDir ? { containerShimDir } : {}),
    allowHostBypass,
    ...(nextPreBound ? { preBound: nextPreBound } : {})
  })
  return result
}

export function rewriteBashWithOwnership(
  input: unknown,
  owner: ProcessOwnershipOwner,
  extraEnv?: Readonly<Record<string, string>>
): Record<string, unknown> | undefined {
  return rewriteShellWithOwnership('bash', input, owner, extraEnv)
}

export function rewritePowershellWithOwnership(
  input: unknown,
  owner: ProcessOwnershipOwner,
  extraEnv?: Readonly<Record<string, string>>
): Record<string, unknown> | undefined {
  return rewriteShellWithOwnership('powershell', input, owner, extraEnv)
}

export function rewriteEvalWithOwnership(
  input: unknown,
  owner: ProcessOwnershipOwner
): Record<string, unknown> | undefined {
  const normalized = normalizeOwner(owner)
  if (!isRecord(input) || typeof input.code !== 'string') return undefined
  const languageGroup = resolveEvalLanguageGroup(input.language)
  if (!languageGroup) return undefined

  const trusted = findTrackedState(
    input,
    (s): s is EvalInjectedOwnershipState =>
      s.kind === 'eval' && s.language === languageGroup && s.appliedCode === input.code
  )
  if (trusted && sameOwner(trusted.owner, normalized)) return input

  const originalCode = trusted
    ? trusted.originalCode
    : stripEvalHeadersStatelessly(input.code, languageGroup)
  const trimmed = originalCode.trim()
  if (STANDALONE_EVAL_MAGIC.test(trimmed)) return undefined
  if (languageGroup === 'python' && trimmed.startsWith('%%')) return undefined

  const offset =
    languageGroup === 'python'
      ? findPythonHeaderInsertionOffset(originalCode)
      : findJsHeaderInsertionOffset(originalCode)
  const header =
    languageGroup === 'python'
      ? buildPythonOwnershipHeader(normalized)
      : buildJsOwnershipHeader(normalized)
  const appliedCode = insertEvalHeaderAt(originalCode, offset, header)
  const result: Record<string, unknown> = { ...input, code: appliedCode }
  recordOwnershipState(input, result, {
    kind: 'eval',
    language: languageGroup,
    originalCode,
    appliedCode,
    owner: normalized
  })
  return result
}

function isExtensionHost(value: PhiExtensionHost | EnvironmentBinding): value is PhiExtensionHost {
  return typeof (value as Partial<PhiExtensionHost>).environmentBinding === 'function'
}

function linkDerivedState(
  source: Record<string, unknown>,
  rewritten: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  const state = rewritten ? directOwnershipState.get(rewritten) : undefined
  if (state) derivedOwnershipState.set(source, state)
  return rewritten
}

function resolveBindingContext(
  options: ProcessOwnershipExtensionOptions | undefined,
  extraEntries: ReadonlyArray<readonly [string, string]>,
  managedShimDir?: string,
  containerShimDir?: string
): {
  binding: EnvironmentBinding | undefined
  hostEnvironment: Readonly<Record<string, string | undefined>> | undefined
  fingerprint: string | undefined
} {
  const source = options?.environmentBinding
  if (!source) {
    return { binding: undefined, hostEnvironment: undefined, fingerprint: undefined }
  }
  const binding = isExtensionHost(source) ? source.environmentBinding() : source
  const hostEnvironment = isExtensionHost(source) ? source.hostEnvironment() : source.hostEnv
  return {
    binding,
    hostEnvironment,
    fingerprint: binding
      ? fingerprintBoundBash(
          binding,
          hostEnvironment,
          extraEntries,
          managedShimDir,
          containerShimDir
        )
      : undefined
  }
}

function resolveBashSource(
  eventInput: Record<string, unknown>,
  command: string,
  trusted: ShellInjectedOwnershipState | undefined,
  envIntact: boolean,
  extraEntries: ReadonlyArray<readonly [string, string]>
): {
  sourceInput: Record<string, unknown>
  originalCommand: string
  originalEnv: Record<string, unknown> | undefined
} {
  if (!trusted) {
    const stripped = stripShellHeadersStatelessly('bash', command, extraEntries)
    const unwrapped = unwrapBoundBashCommand(stripped)
    const originalCommand = unwrapped ?? stripped
    const sourceInput =
      originalCommand === command ? eventInput : { ...eventInput, command: originalCommand }
    return {
      sourceInput,
      originalCommand,
      originalEnv: snapshotEnvRecord(eventInput.env)
    }
  }
  const originalCommand = trusted.preBound?.originalCommand ?? trusted.originalCommand
  const savedEnv = trusted.preBound ? trusted.preBound.originalEnv : trusted.originalEnv
  const originalEnv = envIntact ? savedEnv : snapshotEnvRecord(eventInput.env)
  const sourceInput: Record<string, unknown> = { ...eventInput, command: originalCommand }
  if (originalEnv !== undefined) sourceInput.env = { ...originalEnv }
  else if (Object.hasOwn(eventInput, 'env')) sourceInput.env = undefined
  else delete sourceInput.env
  return { sourceInput, originalCommand, originalEnv }
}

function insertDirAfterBoundPrefix(
  mergedVariables: Record<string, string>,
  hostEnvironment: Readonly<Record<string, string | undefined>> | undefined,
  shimDir: string
): void {
  const existingPath = mergedVariables.PATH
  if (!existingPath) {
    const hostPath = hostEnvironment?.PATH
    mergedVariables.PATH =
      typeof hostPath === 'string' && hostPath.length > 0 ? `${shimDir}:${hostPath}` : shimDir
    return
  }
  const segments = existingPath.split(':').filter((s) => s.length > 0)
  if (segments.includes(shimDir)) return
  const boundPrefixes = [mergedVariables.CONDA_PREFIX, mergedVariables.VIRTUAL_ENV].filter(
    (p): p is string => typeof p === 'string' && p.length > 0
  )
  let insertIdx = 0
  while (
    insertIdx < segments.length &&
    boundPrefixes.some(
      (prefix) => segments[insertIdx] === prefix || segments[insertIdx]!.startsWith(`${prefix}/`)
    )
  ) {
    insertIdx += 1
  }
  // Fallback: if no CONDA_PREFIX/VIRTUAL_ENV matched, keep the first bound bin dir ahead.
  if (insertIdx === 0 && segments.length > 0) insertIdx = 1
  segments.splice(insertIdx, 0, shimDir)
  mergedVariables.PATH = segments.join(':')
}

function rewriteExtensionBashInput(
  eventInput: unknown,
  normalized: NormalizedOwner,
  options?: ProcessOwnershipExtensionOptions
): Record<string, unknown> | undefined {
  if (!isRecord(eventInput) || typeof eventInput.command !== 'string') return undefined
  const extraEntries = validExtraEnvEntries(options?.extraEnv)
  const allowHostBypass = options?.allowHostBypass ?? true
  const activeShimDir = options?.managedShimDir?.()
  const activeContainerShimDir =
    typeof options?.containerShimDir === 'function'
      ? options.containerShimDir()
      : options?.containerShimDir
  const { binding, hostEnvironment, fingerprint } = resolveBindingContext(
    options,
    extraEntries,
    activeShimDir,
    activeContainerShimDir
  )
  const trusted = findTrustedShellState(eventInput, 'bash', eventInput.command)
  const envIntact = Boolean(trusted && envMatchesApplied(eventInput.env, trusted.appliedEnv))
  const effectiveHeaderShimDir = binding ? undefined : activeShimDir
  const effectiveHeaderContainerShimDir = activeContainerShimDir
  if (
    trusted &&
    envIntact &&
    trusted.preBound?.bindingFingerprint === fingerprint &&
    trusted.managedShimDir === effectiveHeaderShimDir &&
    trusted.containerShimDir === effectiveHeaderContainerShimDir &&
    trusted.allowHostBypass === allowHostBypass
  ) {
    return rewriteShellWithOwnership(
      'bash',
      eventInput,
      normalized,
      options?.extraEnv,
      trusted.preBound,
      effectiveHeaderShimDir,
      allowHostBypass,
      effectiveHeaderContainerShimDir
    )
  }

  const { sourceInput, originalCommand, originalEnv } = resolveBashSource(
    eventInput,
    eventInput.command,
    trusted,
    envIntact,
    extraEntries
  )
  if (!binding) {
    return linkDerivedState(
      eventInput,
      rewriteShellWithOwnership(
        'bash',
        sourceInput,
        normalized,
        options?.extraEnv,
        undefined,
        activeShimDir,
        allowHostBypass,
        activeContainerShimDir
      )
    )
  }
  const mergedVariables: Record<string, string> = {
    ...binding.variables,
    ...(extraEntries.length > 0 ? Object.fromEntries(extraEntries) : {})
  }
  // Preserve cross-ecosystem managed shims and container/cluster shims when a binding is active:
  // insert after the bound environment's own prefix PATH entries and BEFORE host/system PATH entries
  // so the bound ecosystem wins while non-bound shims still intercept ahead of /usr/bin.
  if (activeShimDir) insertDirAfterBoundPrefix(mergedVariables, hostEnvironment, activeShimDir)
  if (activeContainerShimDir) {
    insertDirAfterBoundPrefix(mergedVariables, hostEnvironment, activeContainerShimDir)
  }
  const effectiveBinding: EnvironmentBinding = { ...binding, variables: mergedVariables }
  const boundInput =
    rewriteBoundBashInput(sourceInput, effectiveBinding, hostEnvironment) ?? sourceInput
  return linkDerivedState(
    eventInput,
    rewriteShellWithOwnership(
      'bash',
      boundInput,
      normalized,
      options?.extraEnv,
      {
        originalCommand,
        originalEnv,
        bindingFingerprint: fingerprint!
      },
      undefined,
      allowHostBypass,
      activeContainerShimDir
    )
  )
}

function rewriteExtensionPowershellInput(
  eventInput: unknown,
  normalized: NormalizedOwner,
  options?: ProcessOwnershipExtensionOptions
): Record<string, unknown> | undefined {
  if (!isRecord(eventInput) || typeof eventInput.command !== 'string') return undefined
  const extraEntries = validExtraEnvEntries(options?.extraEnv)
  const allowHostBypass = options?.allowHostBypass ?? true
  const activeShimDir = options?.managedShimDir?.()
  const { binding, hostEnvironment } = resolveBindingContext(options, extraEntries, activeShimDir)
  if (!binding) {
    return rewriteShellWithOwnership(
      'powershell',
      eventInput,
      normalized,
      options?.extraEnv,
      undefined,
      activeShimDir,
      allowHostBypass
    )
  }
  const mergedEnv: Record<string, string> = {
    ...binding.variables,
    ...(extraEntries.length > 0 ? Object.fromEntries(extraEntries) : {})
  }
  const sep =
    process.platform === 'win32' || (mergedEnv.PATH ?? mergedEnv.Path ?? '').includes(';')
      ? ';'
      : ':'
  if (activeShimDir) {
    const readEnvPath = (
      env?: Readonly<Record<string, string | undefined>>
    ): string | undefined => {
      if (!env) return undefined
      const key =
        typeof env.PATH === 'string'
          ? 'PATH'
          : Object.keys(env).find((k) => k.toLowerCase() === 'path')
      return key ? env[key] : undefined
    }
    const boundPath = readEnvPath(mergedEnv)
    const hostPath = readEnvPath(hostEnvironment)
    if (boundPath) {
      const segments = boundPath.split(sep).filter((s) => s.length > 0)
      const norm = (v: string): string => (sep === ';' ? v.toLowerCase() : v)
      if (!segments.some((s) => norm(s) === norm(activeShimDir))) {
        const boundPrefixes = [mergedEnv.CONDA_PREFIX, mergedEnv.VIRTUAL_ENV, mergedEnv.R_HOME]
          .filter((p): p is string => typeof p === 'string' && p.length > 0)
          .map(norm)
        let insertIdx = 0
        while (
          boundPrefixes.length > 0 &&
          insertIdx < segments.length &&
          boundPrefixes.some((p) => {
            const s = norm(segments[insertIdx]!)
            return s === p || s.startsWith(`${p}/`) || s.startsWith(`${p}\\`)
          })
        ) {
          insertIdx += 1
        }
        if (insertIdx === 0 && segments.length > 0) insertIdx = 1
        segments.splice(insertIdx, 0, activeShimDir)
        mergedEnv.PATH = segments.join(sep)
      }
    } else {
      mergedEnv.PATH =
        hostPath && hostPath.length > 0 ? `${activeShimDir}${sep}${hostPath}` : activeShimDir
    }
  }
  return rewriteShellWithOwnership(
    'powershell',
    eventInput,
    normalized,
    mergedEnv,
    undefined,
    undefined,
    allowHostBypass
  )
}

const backgroundJobToolCalls = new Map<string, string>()

export function lookupBackgroundJobToolCallId(
  sessionId: string,
  jobId: string
): string | undefined {
  return backgroundJobToolCalls.get(`${sessionId}:${jobId}`)
}

function recordBashBackgroundJobToolCall(
  sessionId: string,
  toolCallId: string | undefined,
  resolved: unknown
): void {
  const safeCallId = normalizeToolCallToken(toolCallId)
  if (!safeCallId || !isRecord(resolved)) return
  const details = resolved.details
  if (!isRecord(details) || !Array.isArray(details.backgroundJobs)) return
  for (const job of details.backgroundJobs) {
    if (!isRecord(job) || typeof job.id !== 'string' || job.id.length === 0) continue
    backgroundJobToolCalls.set(`${sessionId}:${job.id}`, safeCallId)
    if (backgroundJobToolCalls.size <= 2000) continue
    const oldest = backgroundJobToolCalls.keys().next().value
    if (oldest) backgroundJobToolCalls.delete(oldest)
  }
}

function rewriteToolInputForExecution(
  toolName: OwnershipToolName,
  args: unknown,
  owner: NormalizedOwner,
  options?: ProcessOwnershipExtensionOptions,
  toolCallId?: string
): Record<string, unknown> | undefined {
  if (toolName === 'bash') {
    const safeCallId = normalizeToolCallToken(toolCallId)
    const callOwner = safeCallId ? { ...owner, toolCallId: safeCallId } : owner
    return rewriteExtensionBashInput(args, callOwner, options)
  }
  if (toolName === 'powershell') return rewriteExtensionPowershellInput(args, owner, options)
  return rewriteEvalWithOwnership(args, owner)
}

/**
 * Wraps the registered `bash`, `powershell`, and `eval` tools at the execution
 * boundary (unwrapping OMP's `ExtensionToolWrapper` when present) so process
 * ownership tags, `extraEnv`, and active `environmentBinding` are injected only
 * on a fresh execution-time copy of `args`.
 */
export function installProcessOwnershipToolWrapper(
  session: ProcessOwnershipToolSession,
  owner: ProcessOwnershipOwner,
  options?: ProcessOwnershipExtensionOptions
): OwnershipToolName[] {
  const normalized = normalizeOwner(owner)
  const effectiveOptions: ProcessOwnershipExtensionOptions = {
    ...options,
    containerShimDir: options?.containerShimDir ?? (() => ensureContainerOwnershipShimDir())
  }
  const wrappedNames: OwnershipToolName[] = []
  for (const toolName of OWNERSHIP_TOOL_NAMES) {
    const registered = session.getToolByName(toolName)
    const target = resolveExecutionTarget(registered)
    if (!target) continue
    wrappedNames.push(toolName)
    const existing = installedToolOwnership.get(target)
    if (existing) {
      existing.owner = normalized
      existing.options = effectiveOptions
      continue
    }
    const state: InstalledToolOwnershipState = { owner: normalized, options: effectiveOptions }
    const originalExecute = target.execute.bind(target)
    target.execute = (toolCallId, args, signal, onUpdate, context) => {
      const acquired =
        toolName === 'eval' ? acquireEvalEnvGuard(args, state.options) : ({ kind: 'none' } as const)
      if (acquired.kind === 'blocked') {
        throw new Error(acquired.reason)
      }
      const lease = acquired.kind === 'acquired' ? acquired.lease : undefined
      try {
        const rewritten = rewriteToolInputForExecution(
          toolName,
          args,
          state.owner,
          state.options,
          toolCallId
        )
        const sandboxed = applyOsSandboxToShellExecution(
          toolName,
          toolCallId,
          rewritten ?? args,
          state.options
        )
        const result = originalExecute(toolCallId, sandboxed.args, signal, onUpdate, context)
        const recordBgJobs = (resolved: unknown): void => {
          if (toolName === 'bash') {
            recordBashBackgroundJobToolCall(state.owner.sessionId, toolCallId, resolved)
          }
        }
        const settle = (resolved: unknown): unknown => {
          recordBgJobs(resolved)
          try {
            const isErr =
              resolved &&
              typeof resolved === 'object' &&
              (resolved as { isError?: unknown }).isError === true
            if (!isErr) lease?.recordSuccess(toolCallId || 'eval')
          } finally {
            lease?.release()
          }
          return resolved
        }
        const isThenable =
          result !== null &&
          (typeof result === 'object' || typeof result === 'function') &&
          typeof (result as PromiseLike<unknown>).then === 'function'
        const wrapped =
          lease || toolName === 'bash'
            ? isThenable
              ? (result as PromiseLike<unknown>).then(settle, (err) => {
                  lease?.release()
                  throw err
                })
              : settle(result)
            : result
        return sandboxed.sandboxApplied ? attachSandboxDenialDiagnostics(wrapped) : wrapped
      } catch (err) {
        lease?.release()
        throw err
      }
    }
    installedToolOwnership.set(target, state)
  }
  return wrappedNames
}

export function createProcessOwnershipExtension(
  owner: ProcessOwnershipOwner,
  options?: ProcessOwnershipExtensionOptions
): ExtensionFactory {
  const normalized = normalizeOwner(owner)
  const hasEvalGuard = Boolean(options?.getEvalEnvGuard || options?.evalEnvGuard)
  return (pi) => {
    const pendingLeases = new Map<string, AcquiredEvalEnvGuard>()
    const anonymousLeases: AcquiredEvalEnvGuard[] = []
    const clearAllPending = (): void => {
      for (const lease of pendingLeases.values()) lease.release()
      pendingLeases.clear()
      while (anonymousLeases.length > 0) {
        anonymousLeases.pop()?.release()
      }
    }
    pi.on('tool_call', (event) => {
      if (event.toolName === 'bash') {
        const input = rewriteExtensionBashInput(event.input, normalized, options)
        return input ? { input } : undefined
      }
      if (event.toolName === 'powershell') {
        const input = rewriteExtensionPowershellInput(event.input, normalized, options)
        return input ? { input } : undefined
      }
      if (event.toolName === 'eval') {
        if (hasEvalGuard) {
          const acquired = acquireEvalEnvGuard(event.input, options)
          if (acquired.kind === 'blocked') return { block: true, reason: acquired.reason }
          if (acquired.kind === 'acquired') {
            const callId = (event as { toolCallId?: string }).toolCallId
            if (callId && !pendingLeases.has(callId)) pendingLeases.set(callId, acquired.lease)
            else if (!callId) anonymousLeases.push(acquired.lease)
            else acquired.lease.release()
          }
        }
        const input = rewriteEvalWithOwnership(event.input, normalized)
        return input ? { input } : undefined
      }
      return undefined
    })
    if (hasEvalGuard) {
      pi.on('tool_result', (event) => {
        if (event.toolName !== 'eval') return undefined
        const callId = event.toolCallId
        const lease = callId ? pendingLeases.get(callId) : anonymousLeases.shift()
        if (callId) pendingLeases.delete(callId)
        if (lease) {
          if (!event.isError) lease.recordSuccess(callId || 'eval')
          lease.release()
        }
        return undefined
      })
      pi.on('turn_end', () => clearAllPending())
    }
  }
}
