import type {
  AgentUserInteractionResponse,
  MissingToolChoice,
  MissingToolId,
  MissingToolPrompt
} from '../../../../../shared/agentInteractionTypes'

export type {
  MissingToolCandidateSource,
  MissingToolId
} from '../../../../../shared/agentInteractionTypes'

export type MissingToolPromptRequest = MissingToolPrompt & { requestId: string }

export type MissingToolPromptChoice =
  | { kind: 'candidate'; path: string }
  | { kind: 'path'; path: string }
  | { kind: 'install'; location?: string }
  | { kind: 'cancel' }

export type MissingToolPromptDraft = {
  requestId: string
  candidatePath: string | null
  installSelected: boolean
  path: string
  installLocation: string
  reviewingInstall: boolean
}

export type MissingToolPromptDraftAction =
  | { type: 'select-candidate'; path: string }
  | { type: 'select-install' }
  | { type: 'enter-path'; path: string }
  | { type: 'enter-install-location'; location: string }
  | { type: 'review-install' }
  | { type: 'close-install' }

export function createMissingToolPromptDraft(requestId: string): MissingToolPromptDraft {
  return {
    requestId,
    candidatePath: null,
    installSelected: false,
    path: '',
    installLocation: '',
    reviewingInstall: false
  }
}

export function reduceMissingToolPromptDraft(
  draft: MissingToolPromptDraft,
  action: MissingToolPromptDraftAction
): MissingToolPromptDraft {
  switch (action.type) {
    case 'select-candidate':
      return {
        ...draft,
        candidatePath: action.path,
        installSelected: false,
        path: '',
        reviewingInstall: false
      }
    case 'select-install':
      return {
        ...draft,
        candidatePath: null,
        installSelected: true,
        path: '',
        reviewingInstall: false
      }
    case 'enter-path':
      return {
        ...draft,
        candidatePath: null,
        installSelected: false,
        path: action.path,
        reviewingInstall: false
      }
    case 'enter-install-location':
      return { ...draft, installLocation: action.location }
    case 'review-install':
      return {
        ...draft,
        candidatePath: null,
        installSelected: true,
        path: '',
        reviewingInstall: true
      }
    case 'close-install':
      return { ...draft, reviewingInstall: false }
  }
}

export type MissingToolStepSelection =
  { kind: 'candidate'; path: string } | { kind: 'path'; path: string } | { kind: 'install' } | null

export function resolveMissingToolStepSelection(
  draft: MissingToolPromptDraft,
  candidates: readonly { path: string }[],
  canInstall: boolean
): MissingToolStepSelection {
  const entered = draft.path.trim()
  if (entered) return { kind: 'path', path: entered }
  if (
    draft.candidatePath &&
    candidates.some((candidate) => candidate.path === draft.candidatePath)
  ) {
    return { kind: 'candidate', path: draft.candidatePath }
  }
  if (draft.installSelected && canInstall) return { kind: 'install' }
  if (candidates.length > 0) return { kind: 'candidate', path: candidates[0].path }
  if (canInstall) return { kind: 'install' }
  return null
}

export function isValidInstallLocation(value: string): boolean {
  const trimmed = value.trim()
  if (!trimmed) return true
  return (
    trimmed.length <= 4096 &&
    !/[\r\n\0]/.test(trimmed) &&
    (trimmed.startsWith('/') || trimmed.startsWith('~/'))
  )
}

export function missingToolPromptDraftForRequest(
  requestId: string,
  savedDraft: MissingToolPromptDraft | null
): MissingToolPromptDraft {
  return savedDraft?.requestId === requestId ? savedDraft : createMissingToolPromptDraft(requestId)
}

export function missingToolPromptResponse(
  requestId: string,
  toolId: MissingToolId,
  choice: MissingToolPromptChoice
): AgentUserInteractionResponse {
  const missingToolChoice: MissingToolChoice =
    choice.kind === 'candidate'
      ? { action: 'candidate', path: choice.path }
      : choice.kind === 'path'
        ? { action: 'path', path: choice.path }
        : choice.kind === 'install'
          ? {
              action: 'install',
              ...(choice.location?.trim() ? { location: choice.location.trim() } : {})
            }
          : { action: 'cancel' }
  if (choice.kind === 'cancel') {
    return { requestId, answers: [], cancelled: true, missingToolChoice }
  }
  return {
    requestId,
    missingToolChoice,
    answers: [
      {
        questionIndex: 0,
        question: `missing_tool:${toolId}`,
        kind: choice.kind === 'path' ? 'custom' : 'option',
        answer: choice.kind === 'install' ? 'install' : choice.path
      }
    ]
  }
}
