import {
  adaptPackagesForWindowsNative,
  cloneCondaDependency,
  isSolverUnsatisfiableError,
  normalizeCondaMatchSpec,
  parseEnvironmentRef,
  probeWsl,
  resolveEnvRequestChannels,
  type EnvironmentSpec,
  type HostRequirement,
  type PhiPlatform,
  type SourcePackage,
  type WindowsPackageAdaptation,
  type WslProbe
} from '../envs'
import {
  buildWindowsBiocondaGuidance,
  formatEnvironmentGuidanceText,
  type EnvironmentIssueGuidance
} from '../environment/diagnose'
import { getRuntimeRoot } from '../envs/runtime'
import { isPureRPackageBatch } from '../envs/spec-satisfaction'
import { localCranFallbackTransport } from '../envs/cran-local-transport'
import {
  buildWithCranFallback,
  cranExtraSourceQuestion,
  formatCranFallbackNotice
} from '../envs/cran-source-fallback'
import { missingCondaSpecsOf } from '../remote-runtime/cran-fallback'
import { solveExplicitLock, type SolveExplicitLockInput } from '../envs/solve'
import {
  applyOverrides,
  nextProjectEnvironmentName,
  writeProjectEnvironment
} from '../envs/project-environments'
import { listAvailableRemoteHostProfiles, type RemoteHostProfile } from '../remote-hosts'
import { getPhiAgentDir } from '../runtime-paths'
import { normalizePluginFieldParams } from './env-build-tool'
import { baseNameOf, retargetOverrides, reuseCompatibleEnvironment } from './env-request-reuse'
import type { EnvironmentBuilds } from './environment-builds'
import { wslShellBindingError } from './environment-gate'
import {
  describeEnvironment,
  WINDOWS_WSL_PYTHON_REF,
  WINDOWS_WSL_R_REF,
  type EnvironmentDescriptor
} from './environment-refs'

import { isRecord } from '../../../shared/guards'
import { errorMessage } from '../../../shared/errorCodes'

export const ADD_PACKAGES = '添加'

export interface EnvironmentRequestConfirm {
  runtimeSessionId: string
  packages: readonly string[]
  reason: string
  environment: string
  question: string
}

export interface EnvRequestSourcePackageSummary {
  name: string
  source: string
  ref: string
  sha256?: string
}

export type EnvRequestResult =
  | {
      ref: string
      envId: string
      name: string
      added: string[]
      notice?: string
      sourcePackages?: EnvRequestSourcePackageSummary[]
    }
  | { declined: true }
  | { error: string; guidance?: EnvironmentIssueGuidance }

export interface RequestProjectEnvironmentDeps {
  root?: string
  builds?: EnvironmentBuilds
  confirm?: (request: EnvironmentRequestConfirm) => Promise<boolean>
  solve?: (input: SolveExplicitLockInput) => Promise<string>
  platform?: PhiPlatform
  environmentsDir?: string
  agentDir?: string
  signal?: AbortSignal
  probeWsl?: () => WslProbe
  listRemoteHosts?: () => RemoteHostProfile[]
}

export function environmentRequestQuestion(input: {
  packages: readonly string[]
  reason: string
  environment: string
  runtime?: 'wsl2'
  note?: string
}): string {
  const target = input.runtime === 'wsl2' ? `${input.environment}（WSL2）` : input.environment
  const base = `基于 ${target} 创建隔离扩展环境（不修改基础环境），并安装 ${input.packages.join('、')}。原因：${input.reason}`
  return input.note ? `${base}（${input.note}）` : base
}

export function confirmedEnvironmentRequest(response: unknown): boolean {
  if (!isRecord(response) || response.cancelled === true || typeof response.error === 'string') {
    return false
  }
  if (!Array.isArray(response.answers)) return false
  return response.answers.some((answer) => isRecord(answer) && answer.answer === ADD_PACKAGES)
}

function wslEquivalentRefFor(ref: string): string | undefined {
  if (ref === 'phi:python@1') return WINDOWS_WSL_PYTHON_REF
  if (ref === 'phi:r@1') return WINDOWS_WSL_R_REF
  return undefined
}

function safeRemoteHosts(deps: RequestProjectEnvironmentDeps): RemoteHostProfile[] {
  try {
    return deps.listRemoteHosts
      ? deps.listRemoteHosts()
      : listAvailableRemoteHostProfiles(deps.agentDir)
  } catch {
    return []
  }
}

function safeWslProbe(deps: RequestProjectEnvironmentDeps): WslProbe {
  return deps.probeWsl ? deps.probeWsl() : probeWsl({ platform: 'win32' })
}

function describeTargetEnvironment(
  ref: string,
  projectDir: string,
  pluginId: string | undefined,
  deps: RequestProjectEnvironmentDeps
): EnvironmentDescriptor {
  return describeEnvironment(ref, {
    projectDir,
    ...(pluginId ? { pluginId } : {}),
    ...(deps.agentDir ? { agentDir: deps.agentDir } : {}),
    ...(deps.environmentsDir ? { environmentsDir: deps.environmentsDir } : {}),
    ...(deps.platform ? { platform: deps.platform } : {})
  })
}

function formatWindowsAdaptationNote(adaptation: WindowsPackageAdaptation): string | undefined {
  const parts: string[] = []
  if (adaptation.rewrites.length > 0) {
    parts.push(
      `已自动适配 Windows 写法：${adaptation.rewrites.map((r) => `${r.from} → ${r.to}`).join('，')}`
    )
  }
  if (adaptation.droppedShims.length > 0) {
    parts.push(`已省略仅限 Linux 的基础包：${adaptation.droppedShims.join('、')}`)
  }
  return parts.length > 0 ? parts.join('；') : undefined
}

function applyRewritesOnly(
  packages: readonly string[],
  rewrites: readonly { from: string; to: string }[]
): string[] {
  if (rewrites.length === 0) return [...packages]
  const map = new Map(rewrites.map((item) => [item.from, item.to]))
  return packages.map((pkg) => map.get(pkg) ?? pkg)
}

type WindowsPlanOutcome =
  | {
      kind: 'proceed'
      requestedRef: string
      baseRef: string
      base: EnvironmentDescriptor
      packages: string[]
      note?: string
      notice?: string
    }
  | { kind: 'blocked'; result: EnvRequestResult }

function resolveWindowsExecutionPlan(
  request: ValidRequest,
  appliedRef: string,
  base: EnvironmentDescriptor,
  deps: RequestProjectEnvironmentDeps
): WindowsPlanOutcome {
  if (base.platform !== 'win32-x64' || base.runtime === 'wsl2') {
    return {
      kind: 'proceed',
      requestedRef: request.environment,
      baseRef: appliedRef,
      base,
      packages: [...request.packages]
    }
  }

  const adaptation = adaptPackagesForWindowsNative(request.packages)
  const wslFallbackRef = wslEquivalentRefFor(request.environment) ?? wslEquivalentRefFor(appliedRef)

  if (adaptation.linuxOnly.length > 0) {
    const wslProbe = safeWslProbe(deps)
    const remoteHosts = safeRemoteHosts(deps)
    if (wslProbe.status === 'ready' && !request.boundSession && wslFallbackRef) {
      const wslApplied = applyOverrides(wslFallbackRef, request.cwd)
      try {
        const wslBase = describeTargetEnvironment(
          wslApplied.ref,
          request.cwd,
          request.pluginId,
          deps
        )
        const pkgs = applyRewritesOnly(request.packages, adaptation.rewrites)
        const linuxLabel = adaptation.linuxOnly.join('、')
        return {
          kind: 'proceed',
          requestedRef: wslFallbackRef,
          baseRef: wslApplied.ref,
          base: wslBase,
          packages: pkgs,
          note: `${linuxLabel} 仅支持 Linux/bioconda，已自动切换至本机 WSL2 环境`,
          notice: `${linuxLabel} 仅支持 Linux/bioconda，已自动为您在 WSL2 环境（${wslFallbackRef}）中完成配置`
        }
      } catch {
        // Fall through to structured guidance if the WSL2 base lock/descriptor is unavailable.
      }
    }

    const guidance = buildWindowsBiocondaGuidance({
      packages: adaptation.linuxOnly,
      targetRef: appliedRef,
      ...(wslFallbackRef ? { wslFallbackRef } : {}),
      boundSession: request.boundSession,
      wslProbe,
      remoteHosts
    })
    return {
      kind: 'blocked',
      result: { error: formatEnvironmentGuidanceText(guidance), guidance }
    }
  }

  if (adaptation.specs.length === 0) {
    const guidance = buildWindowsBiocondaGuidance({
      packages: request.packages,
      targetRef: appliedRef,
      ...(wslFallbackRef ? { wslFallbackRef } : {}),
      boundSession: request.boundSession,
      wslProbe: safeWslProbe(deps),
      remoteHosts: safeRemoteHosts(deps)
    })
    return {
      kind: 'blocked',
      result: { error: formatEnvironmentGuidanceText(guidance), guidance }
    }
  }

  const note = formatWindowsAdaptationNote(adaptation)
  return {
    kind: 'proceed',
    requestedRef: request.environment,
    baseRef: appliedRef,
    base,
    packages: adaptation.specs,
    ...(note ? { note, notice: note } : {})
  }
}

function formatRequestExecutionError(
  error: unknown,
  context: {
    request: ValidRequest
    appliedRef: string
    plan: Extract<WindowsPlanOutcome, { kind: 'proceed' }>
    deps: RequestProjectEnvironmentDeps
  }
): EnvRequestResult {
  const message = errorMessage(error)
  const { request, appliedRef, plan, deps } = context
  if (
    plan.base.platform === 'win32-x64' &&
    plan.base.runtime !== 'wsl2' &&
    isSolverUnsatisfiableError(message)
  ) {
    const wslFallbackRef =
      wslEquivalentRefFor(request.environment) ?? wslEquivalentRefFor(appliedRef)
    const guidance = buildWindowsBiocondaGuidance({
      packages: plan.packages,
      targetRef: plan.baseRef,
      ...(wslFallbackRef ? { wslFallbackRef } : {}),
      boundSession: request.boundSession,
      wslProbe: safeWslProbe(deps),
      remoteHosts: safeRemoteHosts(deps),
      rawError: shortError(error)
    })
    return { error: formatEnvironmentGuidanceText(guidance), guidance }
  }
  return { error: shortError(error) }
}

/**
 * Host handler for `environments.request`. The user confirms in the conversation before
 * anything is installed; an installed environment that already provides the packages is
 * bound without asking. A solver failure writes nothing. The build does not ask again.
 */
export async function requestProjectEnvironment(
  params: unknown,
  deps: RequestProjectEnvironmentDeps = {}
): Promise<EnvRequestResult> {
  const normalizedParams = normalizePluginFieldParams(
    params,
    'environment',
    deps.agentDir ?? getPhiAgentDir()
  )
  let request: ValidRequest
  try {
    request = validateRequest(normalizedParams)
  } catch (error) {
    return { error: shortError(error) }
  }

  const projectDir = request.cwd
  const applied = applyOverrides(request.environment, projectDir)
  let initialBase: EnvironmentDescriptor
  try {
    initialBase = describeTargetEnvironment(applied.ref, projectDir, request.pluginId, deps)
    if (request.boundSession && initialBase.runtime === 'wsl2') {
      throw wslShellBindingError(initialBase.ref)
    }
  } catch (error) {
    return { error: shortError(error) }
  }

  const plan = resolveWindowsExecutionPlan(request, applied.ref, initialBase, deps)
  if (plan.kind === 'blocked') return plan.result

  const builds = deps.builds
  const effectiveRequest: ValidRequest = {
    ...request,
    environment: plan.requestedRef,
    packages: plan.packages
  }
  try {
    const reuse = async (
      readyIn: string | undefined,
      reuseBuilds: EnvironmentBuilds
    ): Promise<EnvRequestResult | undefined> => {
      const reused = await reuseCompatibleEnvironment({
        projectDir: effectiveRequest.cwd,
        requestedRef: effectiveRequest.environment,
        packages: effectiveRequest.packages,
        base: plan.base,
        builds: reuseBuilds,
        ...(readyIn !== undefined ? { readyIn } : {}),
        ...(deps.agentDir ? { agentDir: deps.agentDir } : {}),
        ...(deps.platform ? { platform: deps.platform } : {}),
        ...(deps.signal ? { signal: deps.signal } : {})
      })
      if (!reused) return undefined
      return plan.notice ? { ...reused, notice: `${plan.notice}. ${reused.notice}` } : reused
    }
    // Binding an environment that is already installed installs nothing, so it is not asked.
    const ready = builds ? await reuse(deps.root ?? getRuntimeRoot(), builds) : undefined
    if (ready) return ready

    if (!deps.confirm) return { declined: true }
    const confirm = deps.confirm
    const question = environmentRequestQuestion({
      packages: plan.packages,
      reason: request.reason,
      environment: plan.baseRef,
      runtime: plan.base.runtime,
      ...(plan.note ? { note: plan.note } : {})
    })
    const accepted = await confirm({
      runtimeSessionId: request.runtimeSessionId,
      packages: plan.packages,
      reason: request.reason,
      environment: plan.baseRef,
      question
    })
    if (!accepted) return { declined: true }
    if (!builds) return { error: 'environment builds are unavailable' }

    const reused = await reuse(undefined, builds)
    if (reused) return reused
    const signal = deps.signal ?? new AbortController().signal
    const basePackages = plan.base.spec.dependencies.filter(
      (dep): dep is string => typeof dep === 'string'
    )
    const outcome = await buildWithCranFallback({
      requestedPackages: effectiveRequest.packages,
      basePackages,
      ...(plan.base.spec.sourcePackages
        ? { baseSourcePackages: plan.base.spec.sourcePackages }
        : {}),
      transport: localCranFallbackTransport(deps.root ?? getRuntimeRoot()),
      signal,
      missingSpecsOf: missingCondaSpecsOf,
      build: (attempt) =>
        extendProjectEnvironment(
          { ...effectiveRequest, packages: attempt.packages },
          { ...plan.base, spec: { ...plan.base.spec, sourcePackages: attempt.sourcePackages } },
          builds,
          deps
        ),
      confirmExtraSource: (extra) =>
        confirm({
          runtimeSessionId: request.runtimeSessionId,
          packages: extra.map((entry) => `${entry.name}=${entry.version}`),
          reason: request.reason,
          environment: plan.baseRef,
          question: cranExtraSourceQuestion(extra)
        })
    })
    if (outcome.kind === 'declined') return { declined: true }
    const { result, fallback } = outcome
    const notices = [plan.notice, fallback ? formatCranFallbackNotice(fallback) : undefined].filter(
      (item): item is string => Boolean(item)
    )
    if (!('ref' in result)) return result
    return {
      ...result,
      ...(fallback ? { added: [...effectiveRequest.packages] } : {}),
      ...(notices.length > 0 ? { notice: notices.join('. ') } : {})
    }
  } catch (error) {
    return formatRequestExecutionError(error, { request, appliedRef: applied.ref, plan, deps })
  }
}

async function extendProjectEnvironment(
  request: ValidRequest,
  base: EnvironmentDescriptor,
  builds: EnvironmentBuilds,
  deps: RequestProjectEnvironmentDeps
): Promise<EnvRequestResult> {
  const projectDir = request.cwd
  const baseName = baseNameOf(base.ref, base.spec.name)
  const name = nextProjectEnvironmentName(projectDir, baseName)
  const platform = base.platform
  const spec = extendSpec(base.spec, name, request.packages, platform)
  const solve = deps.solve ?? solveExplicitLock
  const lockText = await solve({
    root: deps.root ?? getRuntimeRoot(),
    spec,
    platform,
    runtime: base.runtime,
    signal: deps.signal
  })

  if (deps.signal?.aborted) throw new Error('environment request aborted')
  if (nextProjectEnvironmentName(projectDir, baseName) !== name) {
    throw new Error(
      'another request created a project environment while solving; retry this request'
    )
  }
  const newRef = `project:${name}`
  writeProjectEnvironment(projectDir, { name, spec, lockText, platform })
  const descriptor = describeEnvironment(newRef, { projectDir, platform: deps.platform })
  const handle = await builds.start(descriptor, { ref: newRef })
  if (deps.signal?.aborted) throw new Error('environment request aborted')
  if (applyOverrides(request.environment, projectDir).ref !== base.ref) {
    throw new Error(
      'the project environment changed while building; retry to extend the active environment'
    )
  }
  retargetOverrides(projectDir, request.environment, base.ref, newRef)
  const sourcePackages = spec.sourcePackages?.length
    ? spec.sourcePackages.map((pkg) => ({
        name: pkg.name,
        source: pkg.source,
        ref: pkg.ref,
        ...(pkg.sha256 ? { sha256: pkg.sha256 } : {})
      }))
    : undefined
  return {
    ref: newRef,
    envId: handle.envId,
    name,
    added: [...request.packages],
    ...(sourcePackages ? { sourcePackages } : {})
  }
}

interface ValidRequest {
  runtimeSessionId: string
  cwd: string
  packages: string[]
  reason: string
  environment: string
  pluginId?: string
  boundSession: boolean
}

function validateRequest(params: unknown): ValidRequest {
  const record = requireRecord(params)
  const runtimeSessionId = requireText(record, 'runtimeSessionId')
  const cwd = requireText(record, 'cwd')
  const packages = validatePackages(record.packages)
  const reason = validateReason(record.reason)
  const rawEnvironment = record.environment
  if (typeof rawEnvironment !== 'string' || rawEnvironment.length === 0) {
    throw new Error('environment is required')
  }
  const environment =
    rawEnvironment === 'phi:base@1' && isPureRPackageBatch(packages) ? 'phi:r@1' : rawEnvironment
  const parsed = parseEnvironmentRef(environment)
  if (parsed.kind === 'path') {
    throw new Error('environment must be phi:<name>@<major>, plugin:<name>, or project:<name>')
  }
  const pluginId =
    typeof record.pluginId === 'string' && record.pluginId ? record.pluginId : undefined
  return {
    runtimeSessionId,
    cwd,
    packages,
    reason,
    boundSession: record.boundSession === true,
    environment,
    ...(pluginId ? { pluginId } : {})
  }
}

function validatePackages(value: unknown): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 20) {
    throw new Error('packages must contain 1 to 20 conda match specs')
  }
  const packages: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') {
      throw new Error('packages must contain 1 to 20 conda match specs')
    }
    packages.push(normalizeCondaMatchSpec(item))
  }
  return packages
}

function validateReason(value: unknown): string {
  if (typeof value !== 'string') throw new Error('reason must be 1 to 500 characters')
  const reason = value.trim()
  if (reason.length < 1 || reason.length > 500) {
    throw new Error('reason must be 1 to 500 characters')
  }
  return reason
}

function extendSpec(
  base: EnvironmentSpec,
  name: string,
  packages: readonly string[],
  platform: PhiPlatform
): EnvironmentSpec {
  const channels = resolveEnvRequestChannels(base.channels, {
    includeBioconda: platform !== 'win32-x64',
    fallbackDefault: ['conda-forge']
  })
  const spec: EnvironmentSpec = {
    name,
    channels,
    dependencies: [...base.dependencies.map(cloneCondaDependency), ...packages]
  }
  if (base.description !== undefined) spec.description = base.description
  if (base.host) spec.host = base.host.map(cloneHost)
  if (base.sourcePackages) spec.sourcePackages = base.sourcePackages.map(cloneSourcePackage)
  return spec
}

function cloneHost(item: HostRequirement): HostRequirement {
  return {
    name: item.name,
    ...(item.description !== undefined ? { description: item.description } : {}),
    ...(item.platforms ? { platforms: [...item.platforms] } : {}),
    ...(item.candidates ? { candidates: [...item.candidates] } : {})
  }
}

function cloneSourcePackage(item: SourcePackage): SourcePackage {
  return {
    language: item.language,
    name: item.name,
    source: item.source,
    ref: item.ref,
    sha256: item.sha256,
    ...(item.repo !== undefined ? { repo: item.repo } : {})
  }
}

function shortError(error: unknown): string {
  const message = errorMessage(error)
  const compact = message.replace(/\s+/g, ' ').trim()
  if (compact.length <= 240) return compact
  return `${compact.slice(0, 239)}…`
}

function requireRecord(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error('expected an object')
  return value
}

function requireText(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${key} is required`)
  return value
}
