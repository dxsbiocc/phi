import { isRecord } from './guards'

export const MAX_REMOTE_SKILL_SYNC_NOTICE_NAMES = 20

export interface RemoteSkillSyncNotice {
  readonly failedSkillNames: readonly string[]
  readonly omittedSkillCount: number
  readonly projectScanFailed: boolean
}

export function isRemoteSkillSyncNoticeName(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(value)
}

export function readRemoteSkillSyncNotice(value: unknown): RemoteSkillSyncNotice | undefined {
  if (!isRecord(value) || !Array.isArray(value.failedSkillNames)) return undefined
  const failedSkillNames = value.failedSkillNames
    .slice(0, MAX_REMOTE_SKILL_SYNC_NOTICE_NAMES)
    .filter(isRemoteSkillSyncNoticeName)
  const omittedSkillCount =
    typeof value.omittedSkillCount === 'number' &&
    Number.isSafeInteger(value.omittedSkillCount) &&
    value.omittedSkillCount > 0
      ? value.omittedSkillCount
      : 0
  const projectScanFailed = value.projectScanFailed === true
  if (!failedSkillNames.length && !omittedSkillCount && !projectScanFailed) return undefined
  return { failedSkillNames, omittedSkillCount, projectScanFailed }
}
