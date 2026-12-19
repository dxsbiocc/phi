export type OlderKernelWaitJobState =
  | 'waiting'
  | 'resuming'
  | 'succeeded'
  | 'cancelled'
  | 'failed'

export interface OlderKernelWaitJob {
  id: string
  sessionId: string
  sessionPath: string | null
  sessionTitle: string
  holderPid: number
  holderStartedAt: string
  otherLockedSessions: number
  kernelSessionId?: string
  state: OlderKernelWaitJobState
  startedAt: string
  lastPolledAt?: string
  finishedAt?: string
  pollCount: number
  error?: string
}

export interface OlderKernelTakeoverRequest {
  phiSessionId: string
  expectedPid: number
  expectedStartedAt: string
  kernelSessionId?: string
  force?: boolean
}

export type OlderKernelTakeoverOutcome =
  | 'terminated'
  | 'already_released'
  | 'holder_changed'
  | 'not_older_build'
  | 'still_running'
  | 'permission_denied'

export interface OlderKernelTakeoverResult {
  outcome: OlderKernelTakeoverOutcome
  terminatedPid?: number
}

export interface OlderKernelProbeRequest {
  phiSessionId: string
  expectedPid: number
  expectedStartedAt: string
  kernelSessionId?: string
}

export interface OlderKernelProbeResult {
  status: 'still_busy' | 'released' | 'holder_changed'
  otherLockedSessions?: number
}
