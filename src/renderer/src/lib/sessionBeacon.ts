export const SESSION_ROW_GUTTER_PX = 16
export const INDENTED_SESSION_ROW_GUTTER_PX = 32
export const RUNNING_BEACON_SIZE_PX = 8
export const TAB_BEACON_SIZE_PX = 7

export type SessionBeaconKind =
  'queued' | 'running' | 'background' | 'approval' | 'input' | 'failed' | 'completed'

export function sessionBeaconKind(session: {
  status: string
  unreadKind?: string | null
  backgroundRunning?: boolean
}): SessionBeaconKind | null {
  if (session.status === 'queued') return 'queued'
  if (session.status === 'running') return 'running'
  if (session.status === 'needs_approval' || session.unreadKind === 'approval') return 'approval'
  if (session.status === 'needs_input' || session.unreadKind === 'input') return 'input'
  if (session.backgroundRunning) return 'background'
  if (session.status === 'failed' || session.unreadKind === 'failed') return 'failed'
  if (session.status === 'completed_unread' || session.unreadKind === 'completed')
    return 'completed'
  return null
}

export function sessionBeaconIsAnimated(kind: SessionBeaconKind): boolean {
  return kind === 'queued' || kind === 'running' || kind === 'background'
}

export function sessionRunningBeaconSlotWidth(indent?: boolean): number {
  return indent ? INDENTED_SESSION_ROW_GUTTER_PX : SESSION_ROW_GUTTER_PX
}
