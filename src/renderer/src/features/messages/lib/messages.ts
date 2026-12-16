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
  subtitle: string
  status: string
  /** Set on content package messages; each one opens its own update dialog. */
  packageType?: PackageManagerType
  packageUpdate?: PackageUpdateView
  /** Set on app update messages so clicking opens the in-app update dialog. */
  appUpdate?: AppUpdateCheck
  releasesUrl?: string
  /** Set on archived toast / system notifications so clicking opens full details. */
  systemNotice?: SystemNoticeItem
}

/** A newer package version produces a new id, so the message returns as unread. */
export function packageUpdateMessageId(update: PackageUpdateView): string {
  return `package:${update.type}:${update.id}@${update.newVersion}`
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
  const ids = updates.map(packageUpdateMessageId)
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
  const firstLine = message.split(/\r?\n/, 1)[0]?.trim() ?? message.trim()
  return firstLine.length > 96 ? `${firstLine.slice(0, 95)}…` : firstLine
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
    subtitle: formatNoticeTime(notice.createdAt),
    status: systemNoticeStatusLabel(notice.severity),
    systemNotice: notice
  }))
  for (const update of updates) {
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
  if (appUpdate?.status === 'available' && appUpdate.latestVersion) {
    messages.push({
      id: appUpdateMessageId(appUpdate.latestVersion),
      kind: 'app-update',
      title: messagesCopy.appUpdateAvailable(appUpdate.latestVersion),
      subtitle: messagesCopy.currentVersion(appUpdate.currentVersion),
      status: appUpdateStatusLabel(appUpdate, downloadState),
      appUpdate,
      releasesUrl: appUpdate.releasesUrl
    })
  }
  return messages
}
