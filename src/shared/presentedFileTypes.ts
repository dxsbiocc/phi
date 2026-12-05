export const MAX_PRESENTED_FILES = 4
export {
  MAX_DELIVERABLE_CANDIDATES,
  MAX_DELIVERABLE_PATH_BYTES
} from './kernel-protocol/deliverable-limits'

export interface PresentedFile {
  path: string
  displayPath: string
  bytes: number
  description?: string
  artifact?: {
    kind: string
    title: string
    envId?: string
  }
}

export interface PresentedFileRejection {
  path: string
  reason: string
}

export interface PresentedFilesBatchResult {
  files: PresentedFile[]
  rejected: PresentedFileRejection[]
}
