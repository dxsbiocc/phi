import type { RemoteDoctorReport } from '../../shared/remoteDoctorTypes'
import type { RemoteProjectCreateInput } from '../../shared/projectLocation'
import { readAppUiLanguage } from './app-settings'
import { createRemoteProject, type Project } from './projects'
import { remoteDoctor } from './remote-doctor'
import { saveSshHostAvailability } from './ssh-host-availability'

const REQUIRED_CHECKS = ['ssh', 'sftp', 'path', 'path_read', 'path_write', 'shell'] as const

function formatCheckFailureMessage(
  message: string,
  suggestion: string | undefined,
  isZh: boolean
): string {
  const detail =
    suggestion ?? (isZh ? '请检查服务器设置后重试。' : 'Check server settings and try again.')
  if (/[.!?。！？]$/.test(message)) {
    return /[.!?]$/.test(message) ? `${message} ${detail}` : `${message}${detail}`
  }
  return /[\u4e00-\u9fa5]/.test(message) ? `${message}。${detail}` : `${message}. ${detail}`
}

function recordVerifiedAvailability(
  hostId: string,
  checkedAt: string,
  saveAvailability: typeof saveSshHostAvailability
): void {
  try {
    saveAvailability({ hostId, status: 'available', checkedAt })
  } catch {
    // Availability caching is best-effort and must not block project creation.
  }
}

/** Validate the candidate workspace before the registry can gain a remote project. */
export async function createCheckedRemoteProject(
  input: RemoteProjectCreateInput,
  dependencies: {
    doctorImpl?: typeof remoteDoctor
    createImpl?: typeof createRemoteProject
    saveAvailabilityImpl?: typeof saveSshHostAvailability
  } = {}
): Promise<Project> {
  const isZh = readAppUiLanguage() === 'zh-CN'
  if (
    !input ||
    typeof input.name !== 'string' ||
    typeof input.hostProfileId !== 'string' ||
    !input.hostProfileId.trim() ||
    typeof input.remoteRoot !== 'string' ||
    !['ask', 'auto', 'full'].includes(input.permissionMode)
  ) {
    throw new Error('远程项目设置无效')
  }
  const report: RemoteDoctorReport = await (dependencies.doctorImpl ?? remoteDoctor)(
    input.hostProfileId,
    input.remoteRoot,
    { scope: 'workspace' },
    { userInitiated: true }
  )
  for (const id of REQUIRED_CHECKS) {
    const check = report.checks.find((item) => item.id === id)
    if (!check || check.status !== 'ok') {
      throw new Error(
        check
          ? formatCheckFailureMessage(check.message, check.suggestion, isZh)
          : '远程目录检查未完成，请重试。'
      )
    }
  }
  recordVerifiedAvailability(
    input.hostProfileId,
    report.checkedAt,
    dependencies.saveAvailabilityImpl ?? saveSshHostAvailability
  )
  return (dependencies.createImpl ?? createRemoteProject)(input)
}
