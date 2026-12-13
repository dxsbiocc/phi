import { isRecord } from './guards'

export const MAX_REMOTE_SKILL_SYNC_NOTICE_NAMES = 20
export const MAX_REMOTE_SKILL_SYNC_REASON_LENGTH = 160

export interface RemoteSkillSyncFailureDetail {
  readonly name: string
  readonly reason: string
}

export interface RemoteSkillSyncNotice {
  readonly failedSkillNames: readonly string[]
  readonly failureDetails?: readonly RemoteSkillSyncFailureDetail[]
  readonly omittedSkillCount: number
  readonly projectScanFailed: boolean
}

export function isRemoteSkillSyncNoticeName(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(value)
}

export function sanitizeRemoteSkillSyncFailureReason(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const collapsed = raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(
      /(unsafe symlink|unsupported file type|Invalid Skill resource (?:path|content)|Duplicate Skill resource path|Skill resource content hash mismatch)\s*:\s*.+$/i,
      '$1'
    )
    .replace(/\s+at\s+"[^"]*"/g, '')
    .replace(/(?:\/Users\/|\/home\/|\/private\/|[A-Za-z]:\\Users\\)[^\s"'`]+/g, '<path>')
    .replace(/\s{2,}/g, ' ')
    .trim()
  if (!collapsed) return ''
  return collapsed.length > MAX_REMOTE_SKILL_SYNC_REASON_LENGTH
    ? `${collapsed.slice(0, MAX_REMOTE_SKILL_SYNC_REASON_LENGTH - 1)}…`
    : collapsed
}

function readFailureDetails(value: unknown): readonly RemoteSkillSyncFailureDetail[] | undefined {
  if (!Array.isArray(value)) return undefined
  const details: RemoteSkillSyncFailureDetail[] = []
  const seen = new Set<string>()
  for (const item of value.slice(0, MAX_REMOTE_SKILL_SYNC_NOTICE_NAMES)) {
    if (!isRecord(item) || !isRemoteSkillSyncNoticeName(item.name) || seen.has(item.name)) continue
    const reason = sanitizeRemoteSkillSyncFailureReason(item.reason)
    if (!reason) continue
    seen.add(item.name)
    details.push({ name: item.name, reason })
  }
  return details.length > 0 ? details : undefined
}

export function readRemoteSkillSyncNotice(value: unknown): RemoteSkillSyncNotice | undefined {
  if (!isRecord(value) || !Array.isArray(value.failedSkillNames)) return undefined
  const failedSkillNames = value.failedSkillNames
    .slice(0, MAX_REMOTE_SKILL_SYNC_NOTICE_NAMES)
    .filter(isRemoteSkillSyncNoticeName)
  const failureDetails = readFailureDetails(value.failureDetails)
  const omittedSkillCount =
    typeof value.omittedSkillCount === 'number' &&
    Number.isSafeInteger(value.omittedSkillCount) &&
    value.omittedSkillCount > 0
      ? value.omittedSkillCount
      : 0
  const projectScanFailed = value.projectScanFailed === true
  if (!failedSkillNames.length && !omittedSkillCount && !projectScanFailed) return undefined
  return {
    failedSkillNames,
    ...(failureDetails ? { failureDetails } : {}),
    omittedSkillCount,
    projectScanFailed
  }
}
