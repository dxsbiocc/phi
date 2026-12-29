export type OsSandboxBackendKind = 'seatbelt' | 'bwrap' | 'win-restricted' | 'none'

export interface OsSandboxPolicy {
  readonly cwd: string
  readonly writableRoots: readonly string[]
  readonly deniedReadDirs: readonly string[]
  readonly deniedReadFiles: readonly string[]
  readonly deniedWriteRoots: readonly string[]
  readonly allowNetwork: boolean
}

export interface OsSandboxProbeResult {
  readonly backend: OsSandboxBackendKind
  readonly available: boolean
  readonly reason?: string
}

export interface WrappedSandboxCommand {
  readonly command: string
  readonly backend: OsSandboxBackendKind
  readonly cleanup?: () => void
}

export interface OsSandboxWrapOptions {
  /** Additional canonical paths allowed for write during this single invocation only. */
  readonly extraWritableRoots?: readonly string[]
  /** When true, bypasses OS sandbox wrapping for this single invocation only. */
  readonly bypass?: boolean
  /** Optional explicit working directory for this single invocation (overrides policy.cwd). */
  readonly cwd?: string
}

export interface OsSandboxRuntime {
  readonly backend: OsSandboxBackendKind
  readonly available: boolean
  /**
   * True only when the active OS backend enforces filesystem write/read
   * boundaries in the kernel (e.g. macOS Seatbelt, Linux bwrap). Backends that
   * only provide process-tree isolation (e.g. Windows Job Object Phase 3a) must
   * set this to false so the static risk classifier never relaxes boundary rules.
   */
  readonly enforcesFilesystemBoundary: boolean
  readonly reason?: string
  readonly policy: OsSandboxPolicy
  wrapBashCommand: (
    command: string,
    options?: OsSandboxWrapOptions
  ) => WrappedSandboxCommand | undefined
  wrapPowershellCommand?: (
    command: string,
    options?: OsSandboxWrapOptions
  ) => WrappedSandboxCommand | undefined
}
