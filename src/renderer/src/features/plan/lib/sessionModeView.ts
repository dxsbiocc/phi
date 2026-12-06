import type {
  SessionMode,
  SessionPermissionMode,
  WorkMode
} from '../../../../../shared/sessionMode'

const ALL_SESSION_MODES: readonly SessionMode[] = ['auto', 'ask', 'plan', 'plan_execute', 'full']
const ALL_PERMISSION_MODES: readonly SessionPermissionMode[] = ['ask', 'auto', 'full']
const ALL_WORK_MODES: readonly WorkMode[] = ['auto', 'direct', 'plan', 'plan_execute']

/** Local and SSH sessions run on the same kernel, so both offer every mode. */
export function availableSessionModes(): SessionMode[] {
  return [...ALL_SESSION_MODES]
}

export function availablePermissionModes(): SessionPermissionMode[] {
  return [...ALL_PERMISSION_MODES]
}

export function availableWorkModes(): WorkMode[] {
  return [...ALL_WORK_MODES]
}
