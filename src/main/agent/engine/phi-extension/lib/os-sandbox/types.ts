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

export interface OsSandboxRuntime {
  readonly backend: OsSandboxBackendKind
  readonly available: boolean
  readonly reason?: string
  readonly policy: OsSandboxPolicy
  wrapBashCommand: (command: string) => WrappedSandboxCommand | undefined
  wrapPowershellCommand?: (command: string) => WrappedSandboxCommand | undefined
}
