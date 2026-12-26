import type { RemoteProjectConnectionState } from '../../../shared/projectLocation'
import { defineCopy } from './i18n'

type RemoteConnectionPhase = RemoteProjectConnectionState['phase']

export const remoteConnectionCopy = defineCopy(
  {
    connectingToServer: 'Connecting to server',
    downloadingRemoteRuntime: (percent: number, attempt: number) =>
      `Downloading remote runtime ${percent}% · attempt ${attempt}`,
    downloadingRemoteRuntimeWithoutTotal: (attempt: number) =>
      `Downloading remote runtime · attempt ${attempt}`,
    connectionNotChecked: 'Connection not checked',
    reconnect: 'Reconnect',
    settingsRemote: 'Settings → Remote',
    dismissRemoteNotice: 'Dismiss remote connection notice',
    historyAndDraftsRemainAvailableVerifyUncertainFileChangesOr:
      'History and drafts remain available. Verify uncertain file changes or command results on the server first.'
  },
  {
    connectingToServer: '正在连接服务器',
    downloadingRemoteRuntime: (percent: number, attempt: number) =>
      `正在下载远程运行时 ${percent}% · 第 ${attempt} 次尝试`,
    downloadingRemoteRuntimeWithoutTotal: (attempt: number) =>
      `正在下载远程运行时 · 第 ${attempt} 次尝试`,
    connectionNotChecked: '连接尚未检查',
    reconnect: '重连',
    settingsRemote: '设置 → 远程',
    dismissRemoteNotice: '关闭远程连接提示',
    historyAndDraftsRemainAvailableVerifyUncertainFileChangesOr:
      '对话历史和草稿仍可查看；写入或命令结果未知时先在服务器核对。'
  }
)

export function isRemoteConnectionBlocked(phase: RemoteConnectionPhase): boolean {
  return (
    phase === 'identity_failed' ||
    phase === 'authentication_failed' ||
    phase === 'permission_failed' ||
    phase === 'configuration_failed'
  )
}

export function isRemoteSettingsRelevant(phase: RemoteConnectionPhase): boolean {
  return (
    phase === 'identity_failed' ||
    phase === 'authentication_failed' ||
    phase === 'configuration_failed'
  )
}

export function formatRemoteConnectionMessage(
  connection: RemoteProjectConnectionState | undefined,
  connecting: boolean
): string {
  const progress = connection?.startupProgress
  if (!progress) {
    return connecting
      ? remoteConnectionCopy.connectingToServer
      : (connection?.message ?? remoteConnectionCopy.connectionNotChecked)
  }
  if (!progress.totalBytes || progress.totalBytes <= 0) {
    return remoteConnectionCopy.downloadingRemoteRuntimeWithoutTotal(progress.attempt)
  }
  const percent = Math.min(
    100,
    Math.max(0, Math.floor((progress.bytesReceived / progress.totalBytes) * 100))
  )
  return remoteConnectionCopy.downloadingRemoteRuntime(percent, progress.attempt)
}

export function formatRemoteConnectionTitle(
  hostAlias: string | undefined,
  message: string
): string {
  return hostAlias ? `${hostAlias} · ${message}` : message
}

export function formatRemoteConnectionDetail(
  connection: RemoteProjectConnectionState | undefined,
  phase: RemoteConnectionPhase
): string {
  const suggestion = connection?.suggestion?.trim()
  const offlineNote =
    phase === 'offline'
      ? remoteConnectionCopy.historyAndDraftsRemainAvailableVerifyUncertainFileChangesOr
      : ''
  if (suggestion && offlineNote) {
    return /[。！？；]$/.test(suggestion)
      ? `${suggestion}${offlineNote}`
      : `${suggestion} ${offlineNote}`
  }
  return suggestion || offlineNote
}
