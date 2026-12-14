import type { PresentedFile } from '../../../../../shared/presentedFileTypes'
import type {
  PlanMethodIntent,
  PlanRunTimelineSnapshot,
  PlanSpec
} from '../../../../../shared/planRunTypes'

export interface PresentedFilesItem {
  id: string
  role: 'presented_files'
  runId?: string
  createdAt?: string
  files: PresentedFile[]
}

export interface PlanReviewItem {
  id: string
  role: 'plan_review'
  reviewId: string
  runId?: string
  createdAt?: string
  title: string
  content: string
  planFilePath: string
  steps?: PlanSpec
  previousMethodIntents?: PlanMethodIntent[]
  status: 'pending' | 'approval_requested' | 'approved' | 'revise' | 'cancelled'
  note?: string
}

/** Frozen execution timeline written into the conversation after a plan run ends. */
export interface PlanRunRecordItem {
  id: string
  role: 'plan_run'
  runId?: string
  createdAt?: string
  run: PlanRunTimelineSnapshot
}
