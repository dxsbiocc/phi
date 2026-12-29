import type { CapabilityDiagnosticsCollector } from '../engine/phi-extension/lib/capability-diagnostics'
import type { PhiHostRequestContext } from '../engine/types'
import type {
  InstalledPackage,
  InstallerOptions,
  LocalRegistry,
  PackageRequest,
  RegistryPackageEntry,
  RegistryTrustTier
} from './installer-types'
import type { installPackages } from './lifecycle'
import type { PluginInstallJobs } from '../plugins/plugin-install-jobs'
import type { PackageType } from './manifest'
import type { LoadedKnownRegistries } from './registries'

export type CapabilityAuthKind = 'oauth' | 'api-key'

export interface CapabilityAuthReceipt {
  id: string
  kind: CapabilityAuthKind
  status: 'authenticated' | 'cancelled' | 'unsupported'
  homepageUrl?: string
}

export type CapabilityNextAction = 'ready' | 'install' | 'enable' | 'authenticate'

export type CapabilityWrapperKind = 'module' | 'subworkflow' | 'workflow'

export interface CapabilityCandidate {
  candidateId: string
  type: PackageType
  id: string
  version: string
  title: string
  summary: string
  source: string
  trust: RegistryTrustTier
  installed: boolean
  enabled: boolean
  size: number
  tools?: readonly string[]
  wrapperKind?: CapabilityWrapperKind
  familyId?: string
  stage?: string
  useWhen?: readonly string[]
  avoidWhen?: readonly string[]
  inputs?: readonly string[]
  outputs?: readonly string[]
  requiredSteps?: readonly string[]
  optionalSteps?: readonly string[]
  platforms?: readonly string[]
  executionLocality?: string
  diff?: string
  detailRef?: string
  authRequired?: CapabilityAuthKind
  authenticated?: boolean
  nextAction?: CapabilityNextAction
}

export interface CapabilityFamilyOverview {
  familyId: string
  totalVisible: number
  operations: string[]
}

export interface CapabilityDetailSummary {
  detailRef: string
  candidateId?: string
  type: PackageType
  id: string
  shortName?: string
  title: string
  summary: string
  version: string
  source: string
  installed: boolean
  enabled: boolean
  wrapperKind?: CapabilityWrapperKind
  familyId?: string
  stage?: string
  canonicalWrapperId?: string
  useWhen?: readonly string[]
  avoidWhen?: readonly string[]
  inputs?: readonly string[]
  outputs?: readonly string[]
  requiredSteps?: readonly string[]
  optionalSteps?: readonly string[]
  platforms?: readonly string[]
  executionLocality?: string
  invoke?: string
  tools?: readonly string[]
  nextAction?: CapabilityNextAction
}

export interface CapabilitySearchResult {
  candidates: CapabilityCandidate[]
  errors: string[]
  officialAvailable: boolean
  canFindExternal: boolean
  notice?: string
  familyOverview?: CapabilityFamilyOverview
  didYouMeanFamily?: string
  nextCursor?: string
  detail?: CapabilityDetailSummary
}

export interface CapabilityApprovalPackage {
  type: PackageType
  id: string
  version: string
  title: string
  source: string
  trust: RegistryTrustTier
  size: number
  alreadyInstalled: boolean
}

export interface CapabilityApprovalRequest {
  runtimeSessionId: string
  candidateId: string
  root: Required<PackageRequest>
  action: 'install' | 'enable'
  reason: string
  source: string
  trust: RegistryTrustTier
  packages: CapabilityApprovalPackage[]
  totalSize: number
  environments: string[]
}

export type CapabilityInstallResult =
  | {
      ok: true
      installed: true
      root: Required<PackageRequest>
      packages: InstalledPackage[]
      usage: Array<{ type: PackageType; id: string; path: string }>
      authentication?: CapabilityAuthReceipt[]
    }
  | {
      ok: true
      installed: false
      status: 'already_ready'
      message: string
      root?: { type: PackageType; id: string; version?: string }
    }
  | {
      ok: false
      installed: false
      status: 'denied' | 'cancelled' | 'manual_enable_required'
      message: string
    }

export type CapabilityPrepare = (
  registry: LocalRegistry,
  request: PackageRequest,
  options: InstallerOptions,
  signal?: AbortSignal
) => Promise<LocalRegistry>

export interface RememberExternalCapabilitiesParams {
  runtimeSessionId: string
  query: string
  registries: LocalRegistry[]
  prepare?: CapabilityPrepare
}

export interface CapabilityService {
  search(params: unknown, context: PhiHostRequestContext): Promise<CapabilitySearchResult>
  install(params: unknown, context: PhiHostRequestContext): Promise<CapabilityInstallResult>
  rememberExternalCandidates(
    params: RememberExternalCapabilitiesParams,
    context: PhiHostRequestContext
  ): CapabilitySearchResult
}

export interface LocalInstalledCapability {
  type: PackageType
  id: string
  title: string
  summary: string
  enabled: boolean
  source?: string
  /** Registry package ID when this local entry corresponds to an installed catalog package (e.g. wrapper `module-nf-core-fastqc`). */
  packageId?: string
  /** True when `summary` was synthesized (e.g. from MCP URL/command) rather than author-provided; avoids overwriting richer catalog metadata. */
  fallbackSummary?: boolean
  category?: string
  domain?: string
  tags?: readonly string[]
  keywords?: readonly string[]
  aliases?: readonly string[]
  tools?: readonly string[]
  /** Higher precedence wins when multiple local scopes define the same (type, id) (e.g. project > user). */
  precedence?: number
}

export interface CapabilityServiceDependencies {
  agentDir: string
  appVersion: string
  loadRegistries: (type?: PackageType) => Promise<LoadedKnownRegistries>
  listLocalInstalledCapabilities?: (
    params: { type?: PackageType; runtimeSessionId: string },
    context: PhiHostRequestContext
  ) => readonly LocalInstalledCapability[] | Promise<readonly LocalInstalledCapability[]>
  /** Timeout budget for official catalog API queries before degrading to local + cached catalogs (default 2000ms). */
  officialSearchTimeoutMs?: number
  /** Optional non-blocking diagnostics collector for capability search telemetry. */
  diagnostics?: CapabilityDiagnosticsCollector
  /** Optional execution profile for platform/host compatibility filtering (e.g. native Windows). */
  executionProfile?: {
    readonly platform: string
    readonly hostKind: string
    readonly wrapperSupported: boolean
    readonly activeTools?: ReadonlySet<string>
  }
  /** Per-request execution profile resolver so local Windows/WSL2 and SSH sessions share one service accurately. */
  resolveExecutionProfile?: (
    runtimeSessionId: string,
    context: PhiHostRequestContext
  ) =>
    | {
        readonly platform: string
        readonly hostKind: string
        readonly wrapperSupported: boolean
        readonly activeTools?: ReadonlySet<string>
      }
    | undefined
  assertCurrent?: (context: PhiHostRequestContext) => void
  searchOfficial?: (
    query: string,
    type?: PackageType,
    signal?: AbortSignal
  ) => Promise<{
    matches: readonly { type: PackageType; id: string; suite?: string }[]
    available: boolean
    notice?: string
  }>
  /** Optional authoritative tool-suite lookup so installing a wrapper subcommand installs the whole tool. */
  resolveWrapperSuite?: (
    params: {
      registry: LocalRegistry
      entry: RegistryPackageEntry
      suite?: string
    },
    signal?: AbortSignal
  ) => Promise<readonly string[] | undefined>
  /** Optional session cwd resolver for project-scoped CapabilityIndexStore projection. */
  resolveCwd?: (runtimeSessionId: string, context: PhiHostRequestContext) => string | undefined
  /** Fast in-memory MCP auth checker for CapabilityIndexStore candidates (avoids disk manifest reads on search). */
  checkIndexMcpAuth?: (
    params: { id: string; authKind: CapabilityAuthKind; authUrl?: string; installed: boolean },
    signal?: AbortSignal
  ) => Promise<{ authRequired?: CapabilityAuthKind; authenticated?: boolean } | undefined>
  /** Cache local capability enumeration by `CapabilityIndexStore` generation when using default disk scanner. */
  cacheLocalByGeneration?: boolean
  /**
   * Extra cache key for local capabilities that change without a new index generation
   * (remote project skill trust lives outside the scanned folders).
   */
  localCapabilitiesRevision?: (cwd: string | undefined) => string
  /** Set false to bypass unified on-disk CapabilityIndexStore in isolated synthetic tests. */
  useUnifiedIndex?: boolean
  inspectMcpAuth?: (
    params: {
      registry: LocalRegistry
      entry: RegistryPackageEntry
      installed?: InstalledPackage
    },
    signal?: AbortSignal
  ) => Promise<{ authRequired?: CapabilityAuthKind; authenticated?: boolean } | undefined>
  confirm: (request: CapabilityApprovalRequest, context: PhiHostRequestContext) => Promise<boolean>
  installerOptions?: (context: PhiHostRequestContext) => Promise<InstallerOptions>
  installJobs?: Pick<PluginInstallJobs, 'begin'>
  afterInstall?: (
    result: Extract<CapabilityInstallResult, { ok: true; installed: true }>,
    context: PhiHostRequestContext
  ) => Promise<void>
  /** Test seams also keep discovery separate from network materialization. */
  prepare?: CapabilityPrepare
  installPackages?: typeof installPackages
  listInstalled?: () => InstalledPackage[]
}
