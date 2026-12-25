export type ProjectLocation =
  | { kind: 'local'; path: string; realPath: string }
  | { kind: 'ssh'; hostProfileId: string; remoteRoot: string; canonicalRoot: string }

export type RemoteProjectReachability =
  | 'unchecked'
  | 'connecting'
  | 'reachable'
  | 'offline'
  | 'authentication_failed'
  | 'identity_failed'
  | 'permission_failed'
  | 'configuration_failed'

export function isRemoteConnectionUnavailable(phase?: RemoteProjectReachability): boolean {
  return (
    phase === 'offline' ||
    phase === 'authentication_failed' ||
    phase === 'identity_failed' ||
    phase === 'permission_failed' ||
    phase === 'configuration_failed'
  )
}

export interface RemoteProjectStartupProgress {
  kind: 'remote-omp-download'
  bytesReceived: number
  totalBytes?: number
  attempt: number
}

export interface RemoteProjectConnectionState {
  phase: RemoteProjectReachability
  message?: string
  suggestion?: string
  startupProgress?: RemoteProjectStartupProgress
  checkedAt?: string
}

/** True when two connection states render identically (ignoring `checkedAt` timestamps). */
export function isSameRemoteConnectionPresentation(
  a: RemoteProjectConnectionState | undefined,
  b: RemoteProjectConnectionState | undefined
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  if (a.phase !== b.phase || a.message !== b.message || a.suggestion !== b.suggestion) {
    return false
  }
  const pa = a.startupProgress
  const pb = b.startupProgress
  if (pa === pb) return true
  if (!pa || !pb) return false
  return (
    pa.kind === pb.kind &&
    pa.attempt === pb.attempt &&
    pa.bytesReceived === pb.bytesReceived &&
    pa.totalBytes === pb.totalBytes
  )
}

export interface RemoteProjectConnectionChange {
  projectId: string
  state: RemoteProjectConnectionState
}

export interface RemoteProjectConnectionRetryRequest {
  sessionId: string
  projectId: string
}

export interface RemoteProjectCreateInput {
  name: string
  hostProfileId: string
  remoteRoot: string
  permissionMode: 'ask' | 'auto' | 'full'
  memoryEnabled?: boolean
}
