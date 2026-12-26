import type { AppUpdateCheck, AppUpdateDownloadState } from '../../../../../shared/appUpdateTypes'
import type {
  PackageManagerType,
  PackageUpdateView
} from '../../../../../shared/packageManagerTypes'
import { phiPluginDisplayTitle } from '../../phi-plugin/lib/phiPlugins'
import { getUiLocale } from '../../../lib/i18n'
import { messagesCopy } from './messagesCopy'

export type MessageKind = 'package-update' | 'app-update' | 'system-notice'
export type SystemNoticeSeverity = 'error' | 'warning' | 'info' | 'success'
export type MessageTab = 'all' | 'unread' | 'read'

export interface SystemNoticeItem {
  id: string
  severity: SystemNoticeSeverity
  message: string
  createdAt: string
}

export interface Message {
  /** Stable while the message content is unchanged. */
  id: string
  kind: MessageKind
  title: string
  /** Optional secondary body lines (e.g. extra lines of a system notice). */
  description?: string
  subtitle: string
  status: string
  /** ISO timestamp when available, used for relative time and day grouping. */
  createdAt?: string
  /** Set on content package messages; each one opens its own update dialog. */
  packageType?: PackageManagerType
  packageUpdate?: PackageUpdateView
  /** Set on aggregated wrapper update notifications; clicking opens the Wrappers panel. */
  packageUpdates?: readonly PackageUpdateView[]
  /** Set on app update messages so clicking opens the in-app update dialog. */
  appUpdate?: AppUpdateCheck
  releasesUrl?: string
  /** Set on archived toast / system notifications so clicking opens full details. */
  systemNotice?: SystemNoticeItem
}

export interface MessageDayGroup {
  key: string
  label: string
  items: Message[]
}

function splitSemverParts(version: string): [string, string] {
  const withoutBuild = version.split('+', 1)[0] ?? version
  const dash = withoutBuild.indexOf('-')
  return dash === -1
    ? [withoutBuild, '']
    : [withoutBuild.slice(0, dash), withoutBuild.slice(dash + 1)]
}

function comparePrerelease(left: string, right: string): number {
  const leftParts = left.split('.')
  const rightParts = right.split('.')
  const len = Math.max(leftParts.length, rightParts.length)
  for (let i = 0; i < len; i++) {
    const a = leftParts[i]
    const b = rightParts[i]
    if (a === undefined) return -1
    if (b === undefined) return 1
    if (a === b) continue
    const aNum = /^\d+$/.test(a)
    const bNum = /^\d+$/.test(b)
    if (aNum && bNum) return Number(a) - Number(b)
    if (aNum) return -1
    if (bNum) return 1
    return a < b ? -1 : 1
  }
  return 0
}

function compareDotVersion(left: string, right: string): number {
  const [leftCore, leftPre] = splitSemverParts(left)
  const [rightCore, rightPre] = splitSemverParts(right)
  const a = leftCore.split('.').map((part) => Number.parseInt(part, 10))
  const b = rightCore.split('.').map((part) => Number.parseInt(part, 10))
  const len = Math.max(a.length, b.length)
  for (let i = 0; i < len; i++) {
    const da = Number.isFinite(a[i]) ? a[i] : 0
    const db = Number.isFinite(b[i]) ? b[i] : 0
    if (da !== db) return da - db
  }
  // SemVer: a release version has higher precedence than a pre-release of the same core version.
  if (!leftPre && rightPre) return 1
  if (leftPre && !rightPre) return -1
  if (leftPre && rightPre) return comparePrerelease(leftPre, rightPre)
  return 0
}

function latestWrapperUpdateVersion(updates: readonly PackageUpdateView[]): string {
  let best = ''
  for (const item of updates) {
    if (!item.newVersion) continue
    if (!best || compareDotVersion(item.newVersion, best) > 0) {
      best = item.newVersion
    }
  }
  return best
}

/** A newer package version produces a new id, so the message returns as unread. */
export function packageUpdateMessageId(update: PackageUpdateView): string {
  return `package:${update.type}:${update.id}@${update.newVersion}`
}

/** Aggregates all pending Wrapper updates into one release-level notification id. */
export function wrapperUpdatesGroupMessageId(updates: readonly PackageUpdateView[]): string {
  return `package-group:wrapper@${latestWrapperUpdateVersion(updates)}`
}

export function appUpdateMessageId(version: string): string {
  return `app@${version}`
}

/** Message identities only; resolved sources contribute no id. */
export function messageIdsForContent(
  updates: readonly PackageUpdateView[],
  appUpdate: AppUpdateCheck | null,
  systemNotices: readonly SystemNoticeItem[] = []
): string[] {
  const wrapperUpdates: PackageUpdateView[] = []
  const ids: string[] = []
  for (const update of updates) {
    if (update.type === 'wrapper') {
      wrapperUpdates.push(update)
    } else {
      ids.push(packageUpdateMessageId(update))
    }
  }
  if (wrapperUpdates.length > 0) {
    ids.push(wrapperUpdatesGroupMessageId(wrapperUpdates))
  }
  if (appUpdate?.status === 'available' && appUpdate.latestVersion) {
    ids.push(appUpdateMessageId(appUpdate.latestVersion))
  }
  for (const notice of systemNotices) {
    ids.push(notice.id)
  }
  return ids
}

/** Unread messages first, then read ones; each group keeps the build order. */
export function orderMessagesByReadState(
  messages: readonly Message[],
  readIds: ReadonlySet<string>
): Message[] {
  const unread: Message[] = []
  const read: Message[] = []
  for (const message of messages) {
    const group = readIds.has(message.id) ? read : unread
    group.push(message)
  }
  return [...unread, ...read]
}

export function filterMessagesByTab(
  messages: readonly Message[],
  readIds: ReadonlySet<string>,
  tab: MessageTab
): Message[] {
  if (tab === 'unread') {
    return messages.filter((message) => !readIds.has(message.id))
  }
  if (tab === 'read') {
    return messages.filter((message) => readIds.has(message.id))
  }
  return [...messages]
}

const PACKAGE_ICON_COLORS: Record<PackageManagerType, string> = {
  plugin: '#3B8A56',
  skill: '#3B7BB8',
  wrapper: '#009B7D',
  mcp: '#3574B0'
}

const NOTICE_ICON_COLORS: Record<SystemNoticeSeverity, string> = {
  error: '#D12929',
  warning: '#C27400',
  info: '#2563EB',
  success: '#16834A'
}

const APP_UPDATE_COLOR = '#7353CC'

export function messageAccentColor(
  kind: MessageKind,
  packageType?: PackageManagerType,
  noticeSeverity?: SystemNoticeSeverity
): string {
  if (kind === 'system-notice') {
    return NOTICE_ICON_COLORS[noticeSeverity ?? 'info']
  }
  if (kind === 'package-update') {
    return PACKAGE_ICON_COLORS[packageType ?? 'skill']
  }
  return APP_UPDATE_COLOR
}

function appUpdateStatusLabel(
  appUpdate: AppUpdateCheck,
  downloadState?: AppUpdateDownloadState | null
): string {
  if (
    !downloadState ||
    !appUpdate.latestVersion ||
    downloadState.version !== appUpdate.latestVersion
  ) {
    return messagesCopy.appUpdateStatus
  }
  if (downloadState.stage === 'downloading') {
    return messagesCopy.appUpdateDownloading(downloadState.percent)
  }
  if (downloadState.stage === 'verifying') return messagesCopy.appUpdateVerifying
  if (downloadState.stage === 'downloaded' || downloadState.stage === 'installing') {
    return messagesCopy.appUpdateReady
  }
  return messagesCopy.appUpdateStatus
}

function systemNoticeStatusLabel(severity: SystemNoticeSeverity): string {
  switch (severity) {
    case 'error':
      return messagesCopy.noticeError
    case 'warning':
      return messagesCopy.noticeWarning
    case 'success':
      return messagesCopy.noticeSuccess
    default:
      return messagesCopy.noticeInfo
  }
}

function summarizeNoticeTitle(message: string): string {
  const trimmed = message.trim()
  const firstLine = trimmed.split(/\r?\n/, 1)[0]?.trim() ?? trimmed
  return firstLine.length > 96 ? `${firstLine.slice(0, 95)}…` : firstLine
}

function summarizeNoticeDescription(message: string): string | undefined {
  const lines = message
    .trim()
    .split(/\r?\n/)
    .slice(1)
    .map((line) => line.trim())
    .filter(Boolean)
  if (lines.length === 0) return undefined
  return lines.join(' ')
}

function formatNoticeTime(createdAt: string): string {
  const date = new Date(createdAt)
  if (Number.isNaN(date.getTime())) return createdAt
  return date.toLocaleTimeString(getUiLocale(), {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  })
}

function localCalendarDayNumber(ms: number): number {
  const date = new Date(ms)
  return Math.floor(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / ONE_DAY_MS)
}

const ONE_DAY_MS = 24 * 60 * 60 * 1000

export function formatMessageRelativeTime(
  createdAt: string | undefined,
  nowMs: number = Date.now()
): string {
  if (!createdAt) return ''
  const parsed = Date.parse(createdAt)
  if (!Number.isFinite(parsed)) return ''

  const diffMs = Math.max(0, nowMs - parsed)
  const dayDiff = localCalendarDayNumber(nowMs) - localCalendarDayNumber(parsed)

  if (dayDiff <= 0) {
    const minutes = Math.floor(diffMs / 60_000)
    if (minutes < 1) return messagesCopy.justNow
    if (minutes < 60) return messagesCopy.minutesAgo(minutes)
    const hours = Math.floor(minutes / 60)
    return messagesCopy.hoursAgo(hours)
  }
  if (dayDiff === 1) return messagesCopy.yesterdayTime

  const parsedDate = new Date(parsed)
  const sameYear = parsedDate.getFullYear() === new Date(nowMs).getFullYear()
  return parsedDate.toLocaleDateString(
    getUiLocale(),
    sameYear
      ? { month: 'short', day: 'numeric' }
      : { year: 'numeric', month: 'short', day: 'numeric' }
  )
}

function messageDayGroup(
  message: Message,
  nowMs: number = Date.now()
): { key: string; label: string } {
  if (!message.createdAt) {
    return { key: 'updates', label: messagesCopy.updatesGroup }
  }
  const parsed = Date.parse(message.createdAt)
  if (!Number.isFinite(parsed)) {
    return { key: 'updates', label: messagesCopy.updatesGroup }
  }
  const dayDiff = localCalendarDayNumber(nowMs) - localCalendarDayNumber(parsed)
  if (dayDiff <= 0) return { key: 'today', label: messagesCopy.todayGroup }
  if (dayDiff === 1) return { key: 'yesterday', label: messagesCopy.yesterdayGroup }

  const date = new Date(parsed)
  const sameYear = date.getFullYear() === new Date(nowMs).getFullYear()
  const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(
    date.getDate()
  ).padStart(2, '0')}`
  const label = date.toLocaleDateString(
    getUiLocale(),
    sameYear
      ? { month: 'short', day: 'numeric' }
      : { year: 'numeric', month: 'short', day: 'numeric' }
  )
  return { key, label }
}

function dayGroupSortRank(key: string): number {
  if (key === 'today') return 0
  if (key === 'yesterday') return 1
  if (key === 'updates') return 3
  return 2
}

export function groupMessagesByDay(
  messages: readonly Message[],
  nowMs: number = Date.now()
): MessageDayGroup[] {
  const map = new Map<string, MessageDayGroup>()
  for (const message of messages) {
    const { key, label } = messageDayGroup(message, nowMs)
    let group = map.get(key)
    if (!group) {
      group = { key, label, items: [] }
      map.set(key, group)
    }
    group.items.push(message)
  }
  return [...map.values()].sort((a, b) => {
    const rankDiff = dayGroupSortRank(a.key) - dayGroupSortRank(b.key)
    if (rankDiff !== 0) return rankDiff
    // For YYYY-MM-DD keys, lexicographical descending puts newer dates first.
    return b.key > a.key ? 1 : b.key < a.key ? -1 : 0
  })
}

/**
 * Builds display copy at render time, so a language switch refreshes titles
 * without changing the stable ids or the read state.
 */
export function buildMessages({
  updates,
  appUpdate,
  downloadState,
  systemNotices = []
}: {
  updates: readonly PackageUpdateView[]
  appUpdate: AppUpdateCheck | null
  downloadState?: AppUpdateDownloadState | null
  systemNotices?: readonly SystemNoticeItem[]
}): Message[] {
  const messages: Message[] = systemNotices.map((notice) => ({
    id: notice.id,
    kind: 'system-notice',
    title: summarizeNoticeTitle(notice.message),
    description: summarizeNoticeDescription(notice.message),
    subtitle: formatNoticeTime(notice.createdAt),
    status: systemNoticeStatusLabel(notice.severity),
    createdAt: notice.createdAt,
    systemNotice: notice
  }))
  const wrapperUpdates: PackageUpdateView[] = []
  for (const update of updates) {
    if (update.type === 'wrapper') {
      wrapperUpdates.push(update)
      continue
    }
    messages.push({
      id: packageUpdateMessageId(update),
      kind: 'package-update',
      title:
        update.type === 'plugin'
          ? phiPluginDisplayTitle({ id: update.id, title: update.title })
          : update.title,
      subtitle: messagesCopy.versionChange(update.currentVersion, update.newVersion),
      status: messagesCopy.packageUpdateStatus,
      packageType: update.type,
      packageUpdate: update
    })
  }
  if (wrapperUpdates.length > 0) {
    const latestVersion = latestWrapperUpdateVersion(wrapperUpdates)
    messages.push({
      id: wrapperUpdatesGroupMessageId(wrapperUpdates),
      kind: 'package-update',
      title: messagesCopy.wrapperUpdatesTitle(wrapperUpdates.length),
      subtitle: latestVersion
        ? messagesCopy.wrapperUpdatesSubtitleVersion(latestVersion)
        : messagesCopy.wrapperUpdatesSubtitleManage,
      status: messagesCopy.packageUpdateStatus,
      packageType: 'wrapper',
      packageUpdates: wrapperUpdates
    })
  }
  if (appUpdate?.status === 'available' && appUpdate.latestVersion) {
    messages.push({
      id: appUpdateMessageId(appUpdate.latestVersion),
      kind: 'app-update',
      title: messagesCopy.appUpdateAvailable(appUpdate.latestVersion),
      subtitle: messagesCopy.currentVersion(appUpdate.currentVersion),
      status: appUpdateStatusLabel(appUpdate, downloadState),
      createdAt: appUpdate.checkedAt,
      appUpdate,
      releasesUrl: appUpdate.releasesUrl
    })
  }
  return messages
}
