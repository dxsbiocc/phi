import { defineCopy } from '../../../lib/i18n'

const english = {
  messages: 'Messages',
  unreadMessage: 'Unread',
  loadingMessages: 'Loading messages…',
  noMessages: 'No messages',
  packageUpdateStatus: 'Update available',
  appUpdateStatus: 'Available',
  appUpdateDownloading: (percent: number | null) =>
    percent !== null ? `Downloading ${percent}%` : 'Downloading…',
  appUpdateVerifying: 'Verifying…',
  appUpdateReady: 'Ready to install',
  appUpdateAvailable: (version: string) => `Phi ${version} is available`,
  currentVersion: (version: string) => `Current version ${version}`,
  versionChange: (current: string, next: string) => `${current} → ${next}`,
  openMessage: (title: string) => `Open ${title}`,
  noticeError: 'Error',
  noticeWarning: 'Warning',
  noticeInfo: 'Info',
  noticeSuccess: 'Done',
  noticeDetailTitle: 'Notification details',
  copyMessage: 'Copy',
  copied: 'Copied',
  removeMessage: 'Remove',
  clearAllMessages: 'Clear all messages',
  close: 'Close'
} as const

export const messagesCopy = defineCopy(english, {
  messages: '消息',
  unreadMessage: '未读',
  loadingMessages: '正在读取消息…',
  noMessages: '暂无消息',
  packageUpdateStatus: '可更新',
  appUpdateStatus: '可用',
  appUpdateDownloading: (percent) => (percent !== null ? `下载中 ${percent}%` : '下载中…'),
  appUpdateVerifying: '校验中…',
  appUpdateReady: '可安装',
  appUpdateAvailable: (version) => `Phi ${version} 可用`,
  currentVersion: (version) => `当前版本 ${version}`,
  versionChange: (current, next) => `${current} → ${next}`,
  openMessage: (title) => `打开${title}`,
  noticeError: '错误',
  noticeWarning: '警告',
  noticeInfo: '提示',
  noticeSuccess: '完成',
  noticeDetailTitle: '消息详情',
  copyMessage: '复制',
  copied: '已复制',
  removeMessage: '移除',
  clearAllMessages: '清除所有消息',
  close: '关闭'
})
