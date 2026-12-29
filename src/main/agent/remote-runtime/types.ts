import type { SourcePackage } from '../envs'
import type { CommandResult, WorkspaceHost } from '../workspace-host/types'

export interface RemoteRuntimeInputOptions {
  /** Local admission callback, never part of the server script or transport DTO. */
  beforeExec?: () => void
  signal?: AbortSignal
  timeoutMs: number
  maxOutputBytes: number
}

export interface RemoteRuntimeInputExec {
  (script: string, options: RemoteRuntimeInputOptions): Promise<CommandResult>
  close?(): Promise<void>
}

export interface RemoteRuntimeWorkspace {
  projectHost: WorkspaceHost
  runtimeHost: WorkspaceHost
  /** Stable host identifier (profile ID or SSH alias) to scope in-process build locks across hosts. */
  hostId?: string
  /** Saved SSH host profile ID when opened from a remote host profile (used for on-demand tool bootstrap). */
  hostProfileId?: string
  /** Canonical absolute POSIX project directory on the server. */
  projectRoot: string
  /** Canonical absolute POSIX Phi runtime root on the server. */
  runtimeRoot: string
  /** Optional additional read-only shared environment roots configured for this host. */
  sharedEnvRoots?: readonly string[]
  /** Optional server-level micromamba executable override. */
  micromambaPath?: string
  /** Optional server-level uv executable override. */
  uvPath?: string
  /** One direct SSH command whose script body is streamed over stdin. */
  execWithInput: RemoteRuntimeInputExec
  close?(): Promise<void>
}

export type OpenRemoteRuntimeWorkspace = (
  runtimeSessionId: string,
  signal?: AbortSignal
) => Promise<RemoteRuntimeWorkspace>

export interface RemoteEnvironmentHandle {
  backend?: 'conda' | 'uv'
  runtimeKind?: 'python' | 'r'
  ref: string
  envId: string
  name: string
  prefix: string
  packages: string[]
  channels: string[]
  sourcePackages?: SourcePackage[]
}

export interface RemoteSkillBundleFile {
  relativePath: string
  content: Buffer
  contentHash: string
  executable: boolean
}

export interface RemoteSkillPackageLayout {
  readonly skillSubdir: string
  readonly sharedFiles: readonly RemoteSkillBundleFile[]
}

export interface RemoteSkillSource {
  name: string
  filePath: string
  dir: string
  /** Optional package/plugin boundary root within which relative symlinks may be dereferenced. */
  allowedRoot?: string
  insidePlugin: boolean
  pluginId?: string
  toolPrefix?: string
  remoteUnsupportedReason?: string
  files?: readonly RemoteSkillBundleFile[]
  packageLayout?: RemoteSkillPackageLayout
  remoteProject?: boolean
}
