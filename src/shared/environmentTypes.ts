/**
 * Phi workstation toolchain environment — detection snapshot and user overrides.
 * Persisted under ~/.phi/environment.json (see main/agent/environment/store.ts).
 */

import type { EnvironmentBuildEstimate } from './environmentBuildTypes'

export const ENVIRONMENT_TOOL_IDS = [
  'micromamba',
  'nextflow',
  'docker',
  'singularity',
  'jupyter',
  'rscript'
] as const

export type EnvironmentToolId = (typeof ENVIRONMENT_TOOL_IDS)[number]

/** ready = usable active path; missing = none; invalid = custom path failed probe */
export type EnvironmentToolStatus = 'ready' | 'missing' | 'invalid'

export type EnvironmentPathSource = 'detected' | 'custom' | 'none'

export interface EnvironmentToolState {
  id: EnvironmentToolId
  label: string
  status: EnvironmentToolStatus
  /** Last successful auto-detection path (may differ from activePath if custom). */
  detectedPath?: string
  detectedVersion?: string
  /** Path Phi will use at runtime (custom wins when set and valid). */
  activePath?: string
  source: EnvironmentPathSource
  /** Short human detail (e.g. kernel counts). */
  detail?: string
  messages?: string[]
  /** Set when the active path is a host tool the user chose explicitly instead of a managed one. */
  management?: 'host-unmanaged'
}

export interface HostDiskSpace {
  path: string
  freeBytes: number
  totalBytes: number
}

export interface HostHardwareResources {
  cpuCount: number
  totalMemoryBytes: number
  freeMemoryBytes: number
  runtimeDisk?: HostDiskSpace
  workspaceDisk?: HostDiskSpace
  wslMemoryLimitBytes?: number
  wslMemoryLimitSource?: 'wslconfig' | 'default-half-ram'
}

export type HostHealthIssueCode =
  | 'windows_non_ascii_runtime_path'
  | 'windows_space_in_runtime_path'
  | 'windows_long_paths_disabled'
  | 'low_runtime_disk_space'
  | 'low_workspace_disk_space'

export interface HostHealthIssue {
  code: HostHealthIssueCode
  severity: 'warning' | 'blocking'
  title: string
  summary: string
  detail: string
  suggestedPath?: string
  steps: string[]
}

export interface EnvironmentSnapshot {
  scannedAt: string
  /** True after the first successful scan has been written. */
  firstScanCompleted: boolean
  /** User dismissed the post-scan summary dialog. */
  summaryDismissed: boolean
  /** Legacy detection cache. New UI requirements use the explicit sections below. */
  tools: EnvironmentToolState[]
  hostDependencies: EnvironmentHostDependency[]
  hostTools: EnvironmentHostTool[]
  hostResources?: HostHardwareResources
  healthIssues?: HostHealthIssue[]
}

export interface EnvironmentGetResult {
  snapshot: EnvironmentSnapshot
  /** Renderer should show the first-launch / post-scan summary. */
  showSummary: boolean
}

export const ENVIRONMENT_TOOL_LABELS: Record<EnvironmentToolId, string> = {
  micromamba: 'Micromamba / Mamba / Conda',
  nextflow: 'Nextflow',
  docker: 'Docker',
  singularity: 'Singularity / Apptainer',
  jupyter: 'Jupyter',
  rscript: 'Rscript'
}

export type EnvironmentHostDependencyId = 'docker' | 'singularity' | 'wsl'
export type EnvironmentHostDependencyStatus = 'ready' | 'missing' | 'unavailable'

export interface EnvironmentHostDependency {
  id: EnvironmentHostDependencyId
  label: string
  status: EnvironmentHostDependencyStatus
  path?: string
  version?: string
  detail?: string
  messages?: string[]
}

export interface EnvironmentHostKernel {
  id: string
  displayName: string
  language: string
  path?: string
}

export interface EnvironmentHostTool {
  id: 'nextflow' | 'jupyter'
  label: string
  status: EnvironmentToolStatus | 'not-configured'
  management: 'host-unmanaged'
  /** Host Nextflow is active only after an explicit custom-path choice. */
  selected: boolean
  path?: string
  detectedPath?: string
  version?: string
  detail?: string
  messages?: string[]
  kernels?: EnvironmentHostKernel[]
}

export interface ManagedEnvironmentRemoveOptions {
  /** Remove the built prefix & index entry even when packages or skills still declare referrers. */
  force?: boolean
}

export interface ManagedEnvironmentCheckResult {
  envId: string
  ok: boolean
  problems: string[]
}

export interface ManagedEnvironmentTrimCacheResult {
  bytesFreed: number
}

export type ManagedEnvironmentState =
  'absent' | 'building' | 'ready' | 'failed' | 'drifted' | 'unavailable'
export type ManagedEnvironmentSource =
  'official' | 'plugin' | 'skill' | 'mcp' | 'project' | 'orphaned'
export type ManagedEnvironmentConsumerKind =
  'skill' | 'agent' | 'plugin' | 'mcp' | 'wrapper' | 'notebook' | 'kernel'

export interface ManagedEnvironmentConsumer {
  kind: ManagedEnvironmentConsumerKind
  name: string
  label?: string
}

export interface ManagedEnvironmentPackage {
  name: string
  version?: string
  manager: 'conda' | 'pip' | 'github' | 'cran'
}

export interface ManagedEnvironmentEntry {
  ref: string
  envId: string
  state: ManagedEnvironmentState
  source: ManagedEnvironmentSource
  /** Installed plugin that owns a private `plugin:` environment. */
  pluginId?: string
  /** Owning skill id for a private `skill:` environment. */
  skillId?: string
  /** Owning MCP connector id for a private `mcp:` environment. */
  mcpId?: string
  /** Human-readable owning resource title (plugin, skill, or connector). */
  ownerLabel?: string
  label?: string
  description?: string
  packages?: ManagedEnvironmentPackage[]
  sizeBytes?: number
  estimate?: EnvironmentBuildEstimate
  referrers: string[]
  consumers: ManagedEnvironmentConsumer[]
  /** Base reference replaced by this project environment. */
  overrideFrom?: string[]
  error?: string
  /** Official or plugin environment that has no lock for the current platform. */
  unavailableReason?: 'missing-lock'
  /** Windows hosts build and invoke Linux locks through WSL2. */
  runtime?: 'wsl2'
  /** Set when this environment is reused read-only from a shared environment root. */
  shared?: boolean
  /** Runtime root directory where this environment prefix currently lives. */
  sourceRoot?: string
  createdAt?: string
  updatedAt?: string
}

export interface DetectedExternalEnvironment {
  name: string
  path: string
  kind: 'conda' | 'venv' | 'phi-env'
  envId?: string
  runtimeEngine?: 'conda' | 'uv' | 'phi-r'
  source: string
}

export interface SharedEnvRootSummary {
  path: string
  exists: boolean
  readable: boolean
  phiEnvCount: number
  envIds: string[]
}

export interface EnvironmentStorageConfig {
  /** Active writable runtime root (custom if configured, otherwise default). */
  runtimeRoot: string
  /** Default runtime root when no custom path is configured. */
  defaultRuntimeRoot: string
  /** Explicitly configured custom runtimeRoot, if any. */
  configuredRuntimeRoot?: string
  /** Read-only/shared environment roots searched before building locally. */
  sharedEnvRoots: string[]
  /** Per-root readiness summary for configured sharedEnvRoots. */
  sharedRootSummaries?: SharedEnvRootSummary[]
}

export interface EnvironmentStorageConfigPatch {
  /** Pass null or empty string to reset runtimeRoot back to default; omit to keep unchanged. */
  runtimeRoot?: string | null
  /** Full replacement list of shared read-only environment roots; omit to keep unchanged. */
  sharedEnvRoots?: string[]
}

export interface EnvironmentStorageProbeResult {
  runtimeRoot: string
  defaultRuntimeRoot: string
  sharedEnvRoots: SharedEnvRootSummary[]
  externalEnvironments: DetectedExternalEnvironment[]
}

export interface ManagedEnvironmentRemoveResult {
  removed: boolean
  bytesFreed: number
}

export interface ManagedEnvironmentCleanResult {
  removed: string[]
  orphans: string[]
  skipped: Array<{ envId: string; reason: 'building' | 'locked' | 'in-use' }>
  logsRemoved: number
  bytesFreed: number
}

export type EnvironmentBlockerCode =
  | 'wsl_missing'
  | 'wsl_no_distro'
  | 'wsl_version_1'
  | 'wsl_distro_unavailable'
  | 'nextflow_windows_profile'
  | 'env_not_built'
  | 'env_unavailable'
  | 'host_health_blocker'
  | 'windows_bioconda_unsupported'
  | 'out_of_memory'
  | 'disk_full'
  | 'docker_daemon_unavailable'
  | 'network_or_mirror_failure'
  | 'windows_path_or_permission'
  | 'wsl_runtime_failure'

export interface EnvironmentRemediationOption {
  id: string
  title: string
  recommended?: boolean
  summary: string
  steps: string[]
  commands?: string[]
  settingsTarget?: 'environment' | 'remote-hosts'
}

export interface EnvironmentIssueGuidance {
  code: EnvironmentBlockerCode
  ref?: string
  summary: string
  detail: string
  options: EnvironmentRemediationOption[]
}
