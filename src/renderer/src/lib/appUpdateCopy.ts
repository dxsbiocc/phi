import { defineCopy } from './i18n'

const english = {
  applicationUpdate: 'Application update',
  close: 'Close',
  whatsNew: "What's new",
  viewOnGitHub: 'View on GitHub',
  openReleasesPage: 'Open Releases page',
  downloadInBrowser: 'Download in browser',
  dataPreservedNotice:
    'Your conversations, projects, environments, and settings in ~/.phi will be preserved.',
  noReleaseNotes: 'Release notes are not available for this version.',
  downloadUpdate: 'Download update',
  downloadUpdateWithSize: (sizeText: string) => `Download update (${sizeText})`,
  continueDownload: 'Continue download',
  retryDownload: 'Retry download',
  cancelDownload: 'Cancel',
  downloadingAsset: (name: string) => `Downloading ${name}…`,
  retryingProgress: (attempt: number, maxRetries: number) =>
    `Connection interrupted, resuming (${attempt}/${maxRetries})…`,
  updateSourceLabel: 'Download source',
  updateSourceAuto: 'Auto (Recommended)',
  updateSourceOfficialMirror: 'Official mirror (dl.omicsagent.cn)',
  updateSourceGithub: 'GitHub direct',
  updateSourceCustom: 'Custom mirror',
  customMirrorUrlLabel: 'Custom mirror base URL',
  customMirrorUrlPlaceholder: 'https://dl.omicsagent.cn/phi/releases',
  customMirrorUrlHint:
    'Must be an https:// URL without credentials or query parameters. Checksums are still verified against official sources.',
  customMirrorUrlInvalid:
    'Enter a valid https:// URL without credentials, query parameters, or fragments.',
  saveMirror: 'Save',
  sourceTagOfficialMirror: 'Official mirror',
  sourceTagGithub: 'GitHub',
  sourceTagCustom: 'Custom mirror',
  downloadingGeneric: 'Downloading update…',
  verifyingChecksum: 'Verifying installer integrity (SHA-256)…',
  checksumVerified: 'SHA-256 verified',
  readyAutoReplaceHint:
    'Phi will close active local runs, replace the current installation, and relaunch automatically (remote runs continue).',
  readyOpenInstallerHint:
    'Phi will open the verified installer and close this older version so you can finish replacing the app (remote runs continue).',
  restartAndInstall: 'Restart to update',
  openInstallerAndQuit: 'Open installer',
  launchingInstaller: 'Launching installer…',
  updateFailed: 'Update failed',
  phiUpdateTitle: 'Phi update',
  viewDetails: 'Details',
  viewProgress: 'View progress',
  retry: 'Retry',
  downloadingProgress: (percent: number | null) =>
    percent !== null ? `Downloading ${percent}%` : 'Downloading…',
  verifyingStatus: 'Verifying checksum…',
  verifyingSha256: 'Verifying SHA-256…',
  verifyingShort: 'Verifying…',
  installingShort: 'Installing…',
  readyToInstall: 'Ready to install',
  readyToInstallVersion: (version?: string) =>
    version
      ? `Version ${version} is downloaded and verified. Ready to install.`
      : 'Update downloaded and verified. Ready to install.',
  topbarDownloading: (percent: number | null) =>
    percent !== null ? `Downloading ${percent}%` : 'Downloading…',
  topbarInstall: (version?: string) => (version ? `Install v${version}` : 'Install update'),
  topbarTooltip: 'View application update progress and install options',
  updateProgressAria: 'Application update download progress',
  errorInvalidReleaseVersion: 'Latest release version is invalid',
  errorHttpStatus: (status: number) => `Update service returned HTTP ${status}`,
  errorCheckTimedOut: 'Update check timed out',
  errorMissingChecksumFile:
    'Missing official SHA256SUMS.txt checksum file; unverified installer rejected',
  errorFetchChecksumFailed: (status: number) => `Failed to fetch checksum file (HTTP ${status})`,
  errorChecksumEntryMissing: (assetName: string) =>
    `Checksum for ${assetName} not found in SHA256SUMS.txt`,
  errorDownloadStreamUnavailable: 'Download stream is unavailable',
  errorMissingAppImagePath: 'Running AppImage path was not detected',
  errorMacAppNotWritable: 'Current Phi.app location is not writable for automatic replacement',
  errorMacBundleInvalid: 'Downloaded macOS update archive does not contain a valid Phi.app bundle',
  errorUntrustedDownloadUrl: 'Update package download URL is untrusted',
  errorDownloadInstallerFailed: (status: number) => `Failed to download installer (HTTP ${status})`,
  errorSha256Mismatch: 'Installer SHA-256 verification failed; corrupted file discarded',
  errorInstallerNotReady: 'Update installer is not ready yet',
  errorPreInstallVerifyFailed: 'Pre-install verification failed; please download the update again',
  errorNoPlatformInstaller:
    'No direct installer is available for this platform; please download manually from the releases page'
} as const

export const appUpdateCopy = defineCopy(english, {
  applicationUpdate: '应用版本更新',
  close: '关闭',
  whatsNew: '更新内容',
  viewOnGitHub: '在 GitHub 查看',
  openReleasesPage: '前往发布页',
  downloadInBrowser: '在浏览器下载',
  dataPreservedNotice: '升级过程会完整保留 ~/.phi 中的会话、项目、受管环境与配置数据。',
  noReleaseNotes: '当前版本暂无更新说明。',
  downloadUpdate: '下载更新',
  downloadUpdateWithSize: (sizeText) => `下载更新 (${sizeText})`,
  continueDownload: '继续下载',
  retryDownload: '重试下载',
  cancelDownload: '取消',
  downloadingAsset: (name) => `正在下载 ${name}…`,
  retryingProgress: (attempt, maxRetries) => `连接波动，正在续传重试 (${attempt}/${maxRetries})…`,
  updateSourceLabel: '更新下载源',
  updateSourceAuto: '自动（推荐）',
  updateSourceOfficialMirror: '官方加速镜像 (dl.omicsagent.cn)',
  updateSourceGithub: 'GitHub 直连',
  updateSourceCustom: '自定义镜像',
  customMirrorUrlLabel: '自定义镜像前缀地址',
  customMirrorUrlPlaceholder: 'https://dl.omicsagent.cn/phi/releases',
  customMirrorUrlHint: '须为不含凭据与查询参数的 https:// 地址；安装包校验和仍仅从官方受控源获取。',
  customMirrorUrlInvalid: '请输入有效的 https:// 地址，且不能包含凭据、查询参数或锚点。',
  saveMirror: '保存',
  sourceTagOfficialMirror: '官方镜像',
  sourceTagGithub: 'GitHub',
  sourceTagCustom: '自定义镜像',
  downloadingGeneric: '正在下载更新包…',
  verifyingChecksum: '正在校验安装包完整性 (SHA-256)…',
  checksumVerified: 'SHA-256 校验通过',
  readyAutoReplaceHint:
    '安装时将关闭当前应用（停止本地运行中任务，远程任务不受影响），自动覆盖旧版本并重新启动。',
  readyOpenInstallerHint:
    '将直接打开已通过校验的本地安装包并退出当前旧版本，完成拖入或确认即可替换旧版（远程任务不受影响）。',
  restartAndInstall: '重启并更新',
  openInstallerAndQuit: '打开安装包',
  launchingInstaller: '正在启动安装程序…',
  updateFailed: '更新失败',
  phiUpdateTitle: 'Phi 更新',
  viewDetails: '查看详情',
  viewProgress: '查看进度',
  retry: '重试',
  downloadingProgress: (percent) => (percent !== null ? `下载中 ${percent}%` : '下载中…'),
  verifyingStatus: '正在校验完整性…',
  verifyingSha256: '正在校验 SHA-256…',
  verifyingShort: '校验中…',
  installingShort: '安装中…',
  readyToInstall: '可安装',
  readyToInstallVersion: (version) =>
    version
      ? `版本 ${version} 已下载并校验通过，可直接安装。`
      : '更新包已下载并校验通过，可直接安装。',
  topbarDownloading: (percent) => (percent !== null ? `更新 ${percent}%` : '更新中…'),
  topbarInstall: (version) => (version ? `安装 v${version}` : '安装更新'),
  topbarTooltip: '查看应用更新进度与安装选项',
  updateProgressAria: '应用更新下载进度',
  errorInvalidReleaseVersion: '最新发布的版本号无效',
  errorHttpStatus: (status) => `更新服务返回 HTTP ${status}`,
  errorCheckTimedOut: '检查更新超时',
  errorMissingChecksumFile: '缺少官方 SHA256SUMS.txt 校验文件，已拒绝未校验安装包',
  errorFetchChecksumFailed: (status) => `获取校验文件失败（HTTP ${status}）`,
  errorChecksumEntryMissing: (assetName) => `SHA256SUMS.txt 中未找到 ${assetName} 的校验值`,
  errorDownloadStreamUnavailable: '下载流不可用',
  errorMissingAppImagePath: '未检测到运行中的 AppImage 路径',
  errorMacAppNotWritable: '当前 Phi.app 所在目录不可写，无法自动替换安装',
  errorMacBundleInvalid: '下载的 macOS 更新压缩包中未包含有效的 Phi.app 应用包',
  errorUntrustedDownloadUrl: '更新包下载地址不受信任',
  errorDownloadInstallerFailed: (status) => `下载安装包失败（HTTP ${status}）`,
  errorSha256Mismatch: '安装包 SHA-256 校验失败，已丢弃损坏文件',
  errorInstallerNotReady: '更新安装包尚未准备就绪',
  errorPreInstallVerifyFailed: '安装前校验未通过，请重新下载更新包',
  errorNoPlatformInstaller: '当前平台暂无可直接下载的安装包，请前往发布页手动下载'
})

const STATIC_UPDATE_ERROR_KEYS: Readonly<Record<string, () => string>> = {
  'Latest release version is invalid': () => appUpdateCopy.errorInvalidReleaseVersion,
  最新发布的版本号无效: () => appUpdateCopy.errorInvalidReleaseVersion,
  'Update check timed out': () => appUpdateCopy.errorCheckTimedOut,
  检查更新超时: () => appUpdateCopy.errorCheckTimedOut,
  'Missing official SHA256SUMS.txt checksum file; unverified installer rejected': () =>
    appUpdateCopy.errorMissingChecksumFile,
  '缺少官方 SHA256SUMS.txt 校验文件，已拒绝未校验安装包': () =>
    appUpdateCopy.errorMissingChecksumFile,
  'Download stream is unavailable': () => appUpdateCopy.errorDownloadStreamUnavailable,
  下载流不可用: () => appUpdateCopy.errorDownloadStreamUnavailable,
  'Running AppImage path was not detected': () => appUpdateCopy.errorMissingAppImagePath,
  '未检测到运行中的 AppImage 路径': () => appUpdateCopy.errorMissingAppImagePath,
  'Current Phi.app location is not writable for automatic replacement': () =>
    appUpdateCopy.errorMacAppNotWritable,
  '当前 Phi.app 所在目录不可写，无法自动替换安装': () => appUpdateCopy.errorMacAppNotWritable,
  'Downloaded macOS update archive does not contain a valid Phi.app bundle': () =>
    appUpdateCopy.errorMacBundleInvalid,
  '下载的 macOS 更新压缩包中未包含有效的 Phi.app 应用包': () => appUpdateCopy.errorMacBundleInvalid,
  'Update package download URL is untrusted': () => appUpdateCopy.errorUntrustedDownloadUrl,
  更新包下载地址不受信任: () => appUpdateCopy.errorUntrustedDownloadUrl,
  'Installer SHA-256 verification failed; corrupted file discarded': () =>
    appUpdateCopy.errorSha256Mismatch,
  '安装包 SHA-256 校验失败，已丢弃损坏文件': () => appUpdateCopy.errorSha256Mismatch,
  'Update installer is not ready yet': () => appUpdateCopy.errorInstallerNotReady,
  更新安装包尚未准备就绪: () => appUpdateCopy.errorInstallerNotReady,
  'Pre-install verification failed; please download the update again': () =>
    appUpdateCopy.errorPreInstallVerifyFailed,
  '安装前校验未通过，请重新下载更新包': () => appUpdateCopy.errorPreInstallVerifyFailed,
  'No direct installer is available for this platform; please download manually from the releases page':
    () => appUpdateCopy.errorNoPlatformInstaller,
  '当前平台暂无可直接下载的安装包，请前往发布页手动下载': () =>
    appUpdateCopy.errorNoPlatformInstaller
}

const PATTERN_UPDATE_ERRORS: ReadonlyArray<{
  pattern: RegExp
  format: (value: string) => string
}> = [
  {
    pattern: /^(?:Update service returned HTTP |更新服务返回 HTTP )(\d+)$/,
    format: (value) => appUpdateCopy.errorHttpStatus(Number(value))
  },
  {
    pattern: /^(?:Failed to fetch checksum file \(HTTP (\d+)\)|获取校验文件失败（HTTP (\d+)）)$/,
    format: (value) => appUpdateCopy.errorFetchChecksumFailed(Number(value))
  },
  {
    pattern: /^(?:Failed to download installer \(HTTP (\d+)\)|下载安装包失败（HTTP (\d+)）)$/,
    format: (value) => appUpdateCopy.errorDownloadInstallerFailed(Number(value))
  },
  {
    pattern:
      /^(?:Checksum for (.+) not found in SHA256SUMS\.txt|SHA256SUMS\.txt 中未找到 (.+) 的校验值)$/,
    format: (value) => appUpdateCopy.errorChecksumEntryMissing(value)
  }
]

/** Re-formats known main-process update error strings when the UI language switches live. */
export function localizeAppUpdateError(error: string | undefined): string | undefined {
  if (!error) return undefined
  const direct = STATIC_UPDATE_ERROR_KEYS[error]
  if (direct) return direct()
  for (const entry of PATTERN_UPDATE_ERRORS) {
    const match = entry.pattern.exec(error)
    const captured = match?.[1] ?? match?.[2]
    if (captured) return entry.format(captured)
  }
  return error
}
