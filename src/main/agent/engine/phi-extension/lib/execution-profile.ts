/**
 * Pure runtime execution environment profile shared by local Main, SSH RPC Main,
 * and subagent prompt/capability projection.
 *
 * Kept inside `phi-extension/lib` with zero Node/Electron imports.
 */

export type ExecutionPlatform = 'darwin' | 'linux' | 'win32'
export type ExecutionHostKind = 'local' | 'wsl2' | 'ssh'
export type ExecutionRole =
  'main' | 'plan_step' | 'wrapper' | 'plugin_agent' | 'general' | 'plan_inspect'
export type ExecutionWorkMode = 'auto' | 'direct' | 'plan' | 'plan_execute'

export interface ExecutionProfile {
  readonly platform: ExecutionPlatform
  readonly hostKind: ExecutionHostKind
  /** False on native Windows (`win32` + `local`); true on macOS, Linux, WSL2, and SSH. */
  readonly wrapperSupported: boolean
  readonly role: ExecutionRole
  readonly workMode: ExecutionWorkMode
  readonly activeTools?: ReadonlySet<string>
  /** True when the user/session authorized desktop-side remote-safe MCP egress on SSH. */
  readonly egressAuthorized?: boolean
}

export function normalizeExecutionPlatform(raw: string | undefined): ExecutionPlatform {
  if (raw === 'darwin' || raw === 'linux' || raw === 'win32') return raw
  if (raw?.startsWith('win32')) return 'win32'
  if (raw?.startsWith('darwin')) return 'darwin'
  return 'linux'
}

export function resolveExecutionProfile(input: {
  platform?: string
  hostKind?: ExecutionHostKind
  wslEnabled?: boolean
  role?: ExecutionRole
  workMode?: ExecutionWorkMode
  activeTools?: ReadonlySet<string>
  egressAuthorized?: boolean
}): ExecutionProfile {
  const platform = normalizeExecutionPlatform(input.platform)
  const hostKind: ExecutionHostKind =
    input.hostKind ?? (platform === 'win32' && input.wslEnabled ? 'wsl2' : 'local')
  // Native Windows without WSL2 does not support Nextflow-based Wrappers/Workflows.
  const wrapperSupported = !(platform === 'win32' && hostKind === 'local')
  return {
    platform,
    hostKind,
    wrapperSupported,
    role: input.role ?? 'main',
    workMode: input.workMode ?? 'auto',
    ...(input.activeTools ? { activeTools: input.activeTools } : {}),
    ...(input.egressAuthorized !== undefined ? { egressAuthorized: input.egressAuthorized } : {})
  }
}

export function isCapabilityCompatibleWithProfile(
  capability: {
    readonly type?: string
    readonly platforms?: readonly string[]
    readonly executionLocality?: string
  },
  profile: Pick<
    ExecutionProfile,
    'platform' | 'hostKind' | 'wrapperSupported' | 'egressAuthorized'
  >
): boolean {
  if (capability.type === 'wrapper' && !profile.wrapperSupported) {
    return false
  }
  if (profile.hostKind === 'ssh') {
    const rawLocality = capability.executionLocality?.trim().toLowerCase()
    const locality = rawLocality || (capability.type === 'mcp' ? 'desktop_host_bound' : undefined)
    if (locality === 'desktop_host_bound') {
      return false
    }
    if (locality === 'desktop_remote_safe' && profile.egressAuthorized !== true) {
      return false
    }
  }
  if (capability.platforms && capability.platforms.length > 0) {
    const effectivePlatform: ExecutionPlatform =
      profile.hostKind === 'wsl2' || profile.hostKind === 'ssh' ? 'linux' : profile.platform
    const normalized = capability.platforms.map((p) => p.trim().toLowerCase())
    const matches = normalized.some(
      (p) => p === effectivePlatform || p.startsWith(`${effectivePlatform}-`)
    )
    if (!matches) return false
  }
  return true
}

export function selectEnvironmentPromptModuleKey(
  profile: Pick<ExecutionProfile, 'platform' | 'hostKind' | 'wrapperSupported'>
): 'env/local-posix' | 'env/local-win32-native' | 'env/local-wsl2' | 'env/remote-ssh' {
  if (profile.hostKind === 'ssh') return 'env/remote-ssh'
  if (profile.hostKind === 'wsl2') return 'env/local-wsl2'
  if (profile.platform === 'win32' || !profile.wrapperSupported) return 'env/local-win32-native'
  return 'env/local-posix'
}
