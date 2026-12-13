import type { PhiTool } from '../engine/types'
import type { PresentedFilesBatchResult } from '../../../shared/presentedFileTypes'

import { buildPresentFilesTool, type PresentFilesRequest } from './present-tool'

export const PHI_REMOTE_PRESENT_FILES_DESCRIPTION =
  'Declare only the most important existing final result files requested by the user from the current SSH project (not inputs, logs, or intermediate files). Paths are validated on the server and returned as remote preview links; Phi never resolves them against the local session anchor.'

export function buildRemotePresentFilesTool(
  runtimeSessionId: string,
  deliver: (request: PresentFilesRequest) => Promise<{
    files: PresentedFilesBatchResult['files']
    rejected?: PresentedFilesBatchResult['rejected']
  }>
): PhiTool {
  return {
    ...buildPresentFilesTool(runtimeSessionId, deliver),
    description: PHI_REMOTE_PRESENT_FILES_DESCRIPTION
  }
}

export function buildPresentFilesToolForHost(
  executionHost: 'local' | 'ssh' | undefined,
  runtimeSessionId: string,
  deliver: (request: PresentFilesRequest) => Promise<{
    files: PresentedFilesBatchResult['files']
    rejected?: PresentedFilesBatchResult['rejected']
  }>
): PhiTool {
  return executionHost === 'ssh'
    ? buildRemotePresentFilesTool(runtimeSessionId, deliver)
    : buildPresentFilesTool(runtimeSessionId, deliver)
}
