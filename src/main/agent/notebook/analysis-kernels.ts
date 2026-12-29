import { execFileSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'

import { getRuntimeRoot } from '../envs'
import {
  HOST_KERNEL_LABEL,
  NOT_BUILT_KERNEL_LABEL,
  hostKernelName,
  managedEnvironmentState,
  syncHostKernels,
  syncManagedKernels,
  type ManagedEnvironmentContext,
  type ManagedKernelState
} from './managed-kernels'

import { errorMessage } from '../../../shared/errorCodes'
import type {
  NotebookExecutionHostProvenance,
  NotebookSourcePackageProvenance
} from '../../../shared/notebookDocument'
import type { NotebookExecutionEnvironment } from '../../../shared/notebookExecutionMetadata'
export const JUPYTER_ENVIRONMENT_REF = 'phi:jupyter@1'
export const DEFAULT_KERNEL_NAME = 'phi-python'

export type AnalysisKernelLanguage = 'python' | 'r' | 'other'

export interface AnalysisKernelSummary {
  name: string
  displayName: string
  language: AnalysisKernelLanguage
  rawLanguage: string
  resourceDir?: string
  executable?: string
  /** `managed`: from a Phi environment. `host`: found on the host, used only when picked. */
  source?: 'managed' | 'host'
  /** `host (unmanaged)` or `not built`; shown next to the display name. */
  label?: string
  /** Managed kernels whose environment is not built are listed as `not-built`. */
  status?: 'ready' | 'not-built'
  /** Execution host where the kernel runs (remote kernels tag `kind: 'remote'`). */
  host?: NotebookExecutionHostProvenance
  /** The environment a managed kernel runs in. */
  environment?: {
    ref: string
    envId?: string
    lockSha256?: string
    pluginId?: string
    sourcePackages?: NotebookSourcePackageProvenance[]
  }
  /** The host kernelspec name of a host kernel (its listed name is `host-<name>`). */
  hostName?: string
}

export interface JupyterServerStatus {
  available: boolean
  command: 'jupyter'
  version?: string
  error?: string
  /** True when the server runs from `phi:jupyter@1`. */
  managed?: boolean
  environment?: { ref: string; envId?: string; lockSha256?: string }
}

export interface AnalysisKernelDiagnostics {
  jupyterServer: JupyterServerStatus
  kernels: AnalysisKernelSummary[]
  preferredKernelName?: string
  hasPythonKernel: boolean
  hasRKernel: boolean
  hostKernelLaunchSupported?: false
  messages: string[]
}

type RawKernelspec = {
  resource_dir?: unknown
  spec?: {
    argv?: unknown
    display_name?: unknown
    language?: unknown
  }
}

type CommandRunner = (command: string, args: string[]) => string

function runCommand(command: string, args: string[]): string {
  return execFileSync(command, args, {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 5_000
  })
}

function parseJsonObject(text: string): Record<string, unknown> {
  const parsed = JSON.parse(text)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Jupyter kernelspec output must be a JSON object')
  }
  return parsed as Record<string, unknown>
}

function normalizeLanguage(language: unknown): AnalysisKernelLanguage {
  if (typeof language !== 'string') return 'other'
  const value = language.toLocaleLowerCase()
  if (value === 'python' || value.startsWith('python')) return 'python'
  if (value === 'r' || value === 'ir') return 'r'
  return 'other'
}

function firstString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

function executableFromArgv(argv: unknown): string | undefined {
  return Array.isArray(argv) ? firstString(argv[0]) : undefined
}

function normalizeKernel(name: string, raw: RawKernelspec): AnalysisKernelSummary {
  const spec = raw.spec ?? {}
  const displayName = firstString(spec.display_name) ?? name
  const rawLanguage = firstString(spec.language) ?? 'unknown'
  return {
    name,
    displayName,
    language: normalizeLanguage(rawLanguage),
    rawLanguage,
    resourceDir: firstString(raw.resource_dir),
    executable: executableFromArgv(spec.argv),
    source: 'host',
    label: HOST_KERNEL_LABEL
  }
}

function normalizeKernelspecs(text: string): AnalysisKernelSummary[] {
  const payload = parseJsonObject(text)
  const rawKernelspecs = payload.kernelspecs
  if (!rawKernelspecs || typeof rawKernelspecs !== 'object' || Array.isArray(rawKernelspecs)) {
    throw new Error('Jupyter kernelspec output is missing kernelspecs')
  }

  return Object.entries(rawKernelspecs as Record<string, RawKernelspec>)
    .map(([name, raw]) => normalizeKernel(name, raw))
    .sort((a, b) => {
      if (a.language !== b.language) {
        const priority = { python: 0, r: 1, other: 2 }
        return priority[a.language] - priority[b.language]
      }
      return a.displayName.localeCompare(b.displayName, undefined, { sensitivity: 'base' })
    })
}

function preferredKernel(kernels: AnalysisKernelSummary[]): string | undefined {
  return (
    kernels.find((kernel) => kernel.name === 'python3')?.name ??
    kernels.find((kernel) => kernel.language === 'python')?.name ??
    kernels.find((kernel) => kernel.language === 'r')?.name
  )
}

const HOST_KERNEL_CACHE_TTL_MS = 30_000
const hostKernelDetectionCache = new Map<
  string,
  { expiresAt: number; diagnostics: AnalysisKernelDiagnostics }
>()

export function detectAnalysisKernels(
  runner?: CommandRunner,
  jupyterCommand = 'jupyter'
): AnalysisKernelDiagnostics {
  if (!runner) {
    const now = Date.now()
    const cached = hostKernelDetectionCache.get(jupyterCommand)
    if (cached && cached.expiresAt > now) {
      return {
        ...cached.diagnostics,
        kernels: [...cached.diagnostics.kernels],
        messages: [...cached.diagnostics.messages]
      }
    }
    const fresh = detectAnalysisKernelsUncached(runCommand, jupyterCommand)
    hostKernelDetectionCache.set(jupyterCommand, {
      expiresAt: now + HOST_KERNEL_CACHE_TTL_MS,
      diagnostics: fresh
    })
    return {
      ...fresh,
      kernels: [...fresh.kernels],
      messages: [...fresh.messages]
    }
  }
  return detectAnalysisKernelsUncached(runner, jupyterCommand)
}

function detectAnalysisKernelsUncached(
  run: CommandRunner,
  jupyterCommand: string
): AnalysisKernelDiagnostics {
  const messages: string[] = []
  let jupyterServer: JupyterServerStatus

  try {
    const version = run(jupyterCommand, ['server', '--version']).trim()
    jupyterServer = {
      available: true,
      command: 'jupyter',
      version: version || undefined
    }
  } catch (error) {
    jupyterServer = {
      available: false,
      command: 'jupyter',
      error: errorMessage(error)
    }
    messages.push('未检测到可用的 Jupyter Server。')
  }

  let kernels: AnalysisKernelSummary[] = []
  if (jupyterServer.available) {
    try {
      kernels = normalizeKernelspecs(run(jupyterCommand, ['kernelspec', 'list', '--json']))
    } catch (error) {
      messages.push(`无法读取 Jupyter kernelspec: ${errorMessage(error)}`)
    }
  }

  const hasPythonKernel = kernels.some((kernel) => kernel.language === 'python')
  const hasRKernel = kernels.some((kernel) => kernel.language === 'r')
  if (jupyterServer.available && !hasPythonKernel) {
    messages.push('未检测到 Python kernel。')
  }
  if (jupyterServer.available && !hasRKernel) {
    messages.push('未检测到 R kernel。')
  }

  return {
    jupyterServer,
    kernels,
    preferredKernelName: preferredKernel(kernels),
    hasPythonKernel,
    hasRKernel,
    messages
  }
}

export interface ListAnalysisKernelsOptions extends Partial<ManagedEnvironmentContext> {
  /** Host `jupyter` used to find host kernels; `null` skips host kernels. */
  hostJupyterCommand?: string | null
  hostRunner?: CommandRunner
}

function jupyterServerVersion(prefix: string): string | undefined {
  try {
    const record = readdirSync(join(prefix, 'conda-meta')).find((file) =>
      /^jupyter_server-\d[^-]*-.*\.json$/.test(file)
    )
    return record?.split('-')[1]
  } catch {
    return undefined
  }
}

function managedJupyterServerStatus(ctx: ManagedEnvironmentContext): JupyterServerStatus {
  const state = managedEnvironmentState(JUPYTER_ENVIRONMENT_REF, ctx)
  if ('notBuilt' in state) {
    return {
      available: false,
      command: 'jupyter',
      managed: true,
      environment: {
        ref: JUPYTER_ENVIRONMENT_REF,
        ...(state.notBuilt.envId ? { envId: state.notBuilt.envId } : {})
      },
      error: state.notBuilt.message
    }
  }
  const version = jupyterServerVersion(state.handle.prefix)
  return {
    available: true,
    command: 'jupyter',
    managed: true,
    environment: {
      ref: JUPYTER_ENVIRONMENT_REF,
      envId: state.handle.envId,
      lockSha256: state.handle.metadata.lockSha256
    },
    ...(version ? { version } : {})
  }
}

function managedKernelSummary(state: ManagedKernelState): AnalysisKernelSummary {
  const { definition } = state
  const sourcePackages =
    state.status === 'ready' && state.handle.metadata.sourcePackages?.length
      ? state.handle.metadata.sourcePackages.map((pkg) => ({
          name: pkg.name,
          source: pkg.source,
          ref: pkg.ref,
          ...(pkg.sha256 ? { sha256: pkg.sha256 } : {})
        }))
      : undefined
  const summary: AnalysisKernelSummary = {
    name: definition.name,
    displayName: definition.displayName,
    language: normalizeLanguage(definition.language),
    rawLanguage: definition.language,
    source: 'managed',
    status: state.status,
    environment: {
      ref: definition.ref,
      ...(state.envId ? { envId: state.envId } : {}),
      ...(state.status === 'ready' ? { lockSha256: state.handle.metadata.lockSha256 } : {}),
      ...(definition.pluginId ? { pluginId: definition.pluginId } : {}),
      ...(sourcePackages ? { sourcePackages } : {})
    }
  }
  if (state.status === 'ready') {
    summary.resourceDir = state.resourceDir
    summary.executable = state.spec.argv[0]
  } else {
    summary.label = NOT_BUILT_KERNEL_LABEL
  }
  return summary
}

function hostKernelSummaries(
  root: string,
  options: ListAnalysisKernelsOptions
): AnalysisKernelSummary[] {
  if (options.hostJupyterCommand === null) return []
  const host = detectAnalysisKernels(options.hostRunner, options.hostJupyterCommand ?? 'jupyter')
  const candidates = host.kernels.map((kernel) => ({
    ...kernel,
    displayName: `${kernel.displayName} · ${HOST_KERNEL_LABEL}`
  }))
  const written = syncHostKernels(root, candidates, options.baseEnv ?? process.env)
  return candidates.flatMap((kernel) => {
    const name = hostKernelName(kernel.name)
    if (!written.has(name)) return []
    return [
      {
        ...kernel,
        name,
        hostName: kernel.name,
        source: 'host' as const,
        label: HOST_KERNEL_LABEL,
        status: 'ready' as const
      }
    ]
  })
}

/**
 * The notebook kernel list: managed kernels first (`phi-python` is the default, even before it
 * is built), then host kernels as `host-<name>`, labelled `host (unmanaged)` and never
 * preferred. Writes the kernelspecs the managed server reads.
 */
export function listAnalysisKernels(
  options: ListAnalysisKernelsOptions = {}
): AnalysisKernelDiagnostics {
  const ctx: ManagedEnvironmentContext = { ...options, root: options.root ?? getRuntimeRoot() }
  const messages: string[] = []
  const jupyterServer = managedJupyterServerStatus(ctx)
  if (jupyterServer.error) messages.push(jupyterServer.error)

  const managed = syncManagedKernels(ctx).map(managedKernelSummary)
  for (const kernel of managed) {
    if (kernel.status === 'not-built') {
      messages.push(`${kernel.displayName}: ${NOT_BUILT_KERNEL_LABEL}`)
    }
  }
  const windows = (ctx.hostPlatform ?? process.platform) === 'win32'
  let host: AnalysisKernelSummary[] = []
  try {
    if (windows) {
      syncHostKernels(ctx.root, [])
      if (options.hostJupyterCommand !== null) {
        messages.push(
          'Windows supports managed Notebook kernels. Host kernel launch is unavailable.'
        )
      }
    } else {
      host = hostKernelSummaries(ctx.root, options)
    }
  } catch (error) {
    messages.push(`无法读取 host kernel: ${errorMessage(error)}`)
  }
  const kernels = [...managed, ...host]
  return {
    jupyterServer,
    kernels,
    preferredKernelName: DEFAULT_KERNEL_NAME,
    hasPythonKernel: kernels.some((kernel) => kernel.language === 'python'),
    hasRKernel: kernels.some((kernel) => kernel.language === 'r'),
    ...(windows ? { hostKernelLaunchSupported: false as const } : {}),
    messages
  }
}

/**
 * Builds the immutable execution-environment record for a Notebook cell/document
 * from the kernel that actually ran. Host kernels never fabricate `envId` or `lockSha256`.
 */
export function notebookExecutionEnvironmentForKernel(
  kernelName: string | undefined,
  diagnostics: AnalysisKernelDiagnostics
): NotebookExecutionEnvironment | undefined {
  if (!kernelName) return undefined
  const kernel = diagnostics.kernels.find((item) => item.name === kernelName)
  if (!kernel) return { kernelName }
  if (kernel.source === 'managed') {
    return {
      kernelName: kernel.name,
      source: 'managed',
      ...(kernel.environment?.ref ? { ref: kernel.environment.ref } : {}),
      ...(kernel.environment?.envId ? { envId: kernel.environment.envId } : {}),
      ...(kernel.environment?.lockSha256 ? { lockSha256: kernel.environment.lockSha256 } : {}),
      ...(kernel.host ? { host: kernel.host } : {}),
      ...(kernel.environment?.sourcePackages?.length
        ? { sourcePackages: kernel.environment.sourcePackages }
        : {})
    }
  }
  return {
    kernelName: kernel.name,
    ...(kernel.source ? { source: kernel.source } : {}),
    ...(kernel.host ? { host: kernel.host } : {})
  }
}
