import { normalizeUiLanguage, type UiLanguage } from '../shared/uiLanguage'

const english = {
  launchFailed: 'Phi could not start',
  launchRecovery:
    'Close this dialog and reopen Phi. If the problem persists, check the local logs.',
  startupFailed: 'Phi could not finish loading the interface',
  startupRecovery: 'Reload the window, or close it and start Phi again.',
  reload: 'Reload',
  close: 'Close',
  select: 'Select',
  save: 'Save',
  import: 'Import',
  selectInput: 'Select input files or folders',
  selectUpload: 'Select local files or folders to upload',
  saveResult: 'Save remote result',
  saveRemoteFile: 'Save remote file',
  selectExecutable: 'Select a tool executable',
  exportChat: 'Select a destination folder for chat export',
  selectProject: 'Select a project folder',
  selectPlugin: 'Select a Phi Plugin directory',
  selectSkill: 'Select a local Skill directory',
  selectTeamSource: 'Select a team package folder',
  exportMemberIdentity: 'Export member identity backup',
  importMemberIdentity: 'Import member identity backup',
  exportTeamSigningKey: 'Export team signing key backup',
  importTeamSigningKey: 'Import team signing key backup',
  selectTeamPublishFolder: 'Select the team publishing folder',
  ageBackupFile: 'age backup',
  exportTeamSubmission: 'Export team submission',
  importTeamSubmission: 'Import team submission',
  teamSubmissionFile: 'Phi submission',
  importPackage: 'Import package',
  packageFilter: 'Phi package',
  exportReproducibility: 'Export Wrapper reproducibility record',
  updateInvalidReleaseVersion: 'Latest release version is invalid',
  updateHttpStatus: (status: number): string => `Update service returned HTTP ${status}`,
  updateCheckTimedOut: 'Update check timed out',
  updateMissingChecksumFile:
    'Missing official SHA256SUMS.txt checksum file; unverified installer rejected',
  updateFetchChecksumFailed: (status: number): string =>
    `Failed to fetch checksum file (HTTP ${status})`,
  updateChecksumEntryMissing: (assetName: string): string =>
    `Checksum for ${assetName} not found in SHA256SUMS.txt`,
  updateDownloadStreamUnavailable: 'Download stream is unavailable',
  updateMissingAppImagePath: 'Running AppImage path was not detected',
  updateMacAppNotWritable: 'Current Phi.app location is not writable for automatic replacement',
  updateMacBundleInvalid: 'Downloaded macOS update archive does not contain a valid Phi.app bundle',
  updateUntrustedDownloadUrl: 'Update package download URL is untrusted',
  updateDownloadInstallerFailed: (status: number): string =>
    `Failed to download installer (HTTP ${status})`,
  updateSha256Mismatch: 'Installer SHA-256 verification failed; corrupted file discarded',
  updateInstallerNotReady: 'Update installer is not ready yet',
  updatePreInstallVerifyFailed: 'Pre-install verification failed; please download the update again',
  updateNoPlatformInstaller:
    'No direct installer is available for this platform; please download manually from the releases page'
} as const

type NativeUiEntry<Value> = Value extends (...args: infer Args) => string
  ? (...args: Args) => string
  : string

export type NativeUiCopy = {
  readonly [Key in keyof typeof english]: NativeUiEntry<(typeof english)[Key]>
}

const chinese: NativeUiCopy = {
  launchFailed: 'Phi 启动失败',
  launchRecovery: '关闭此窗口后重新打开 Phi。如果问题持续，请查看本地日志。',
  startupFailed: 'Phi 界面未能完成加载',
  startupRecovery: '可以重新加载窗口，或关闭后再次启动。',
  reload: '重新加载',
  close: '关闭',
  select: '选择',
  save: '保存',
  import: '导入',
  selectInput: '选择输入文件或文件夹',
  selectUpload: '选择要上传的本地文件或文件夹',
  saveResult: '保存远程结果',
  saveRemoteFile: '保存远程文件',
  selectExecutable: '选择工具可执行文件',
  exportChat: '选择会话导出的目标文件夹',
  selectProject: '选择项目文件夹',
  selectPlugin: '选择 Phi 插件目录',
  selectSkill: '选择本地技能目录',
  selectTeamSource: '选择团队包文件夹',
  exportMemberIdentity: '导出成员身份备份',
  importMemberIdentity: '导入成员身份备份',
  exportTeamSigningKey: '导出团队签名密钥备份',
  importTeamSigningKey: '导入团队签名密钥备份',
  selectTeamPublishFolder: '选择团队发布文件夹',
  ageBackupFile: 'age 备份',
  exportTeamSubmission: '导出团队投稿',
  importTeamSubmission: '导入团队投稿',
  teamSubmissionFile: 'Phi 投稿',
  importPackage: '导入软件包',
  packageFilter: 'Phi 软件包',
  exportReproducibility: '导出 Wrapper 复现记录',
  updateInvalidReleaseVersion: '最新发布的版本号无效',
  updateHttpStatus: (status: number): string => `更新服务返回 HTTP ${status}`,
  updateCheckTimedOut: '检查更新超时',
  updateMissingChecksumFile: '缺少官方 SHA256SUMS.txt 校验文件，已拒绝未校验安装包',
  updateFetchChecksumFailed: (status: number): string => `获取校验文件失败（HTTP ${status}）`,
  updateChecksumEntryMissing: (assetName: string): string =>
    `SHA256SUMS.txt 中未找到 ${assetName} 的校验值`,
  updateDownloadStreamUnavailable: '下载流不可用',
  updateMissingAppImagePath: '未检测到运行中的 AppImage 路径',
  updateMacAppNotWritable: '当前 Phi.app 所在目录不可写，无法自动替换安装',
  updateMacBundleInvalid: '下载的 macOS 更新压缩包中未包含有效的 Phi.app 应用包',
  updateUntrustedDownloadUrl: '更新包下载地址不受信任',
  updateDownloadInstallerFailed: (status: number): string => `下载安装包失败（HTTP ${status}）`,
  updateSha256Mismatch: '安装包 SHA-256 校验失败，已丢弃损坏文件',
  updateInstallerNotReady: '更新安装包尚未准备就绪',
  updatePreInstallVerifyFailed: '安装前校验未通过，请重新下载更新包',
  updateNoPlatformInstaller: '当前平台暂无可直接下载的安装包，请前往发布页手动下载'
}

/** Native dialogs resolve language when opened, independently of the renderer lifetime. */
export function nativeUiCopy(language: UiLanguage): NativeUiCopy {
  return normalizeUiLanguage(language) === 'zh-CN' ? chinese : english
}
