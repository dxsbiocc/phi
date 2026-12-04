import type { Project } from '../agent/projects'
import type { PromptTargetInput } from '../agent/session/prompt-target-control'
import type { SessionLifecycle, SessionSnapshot } from '../agent/session/session-lifecycle'
import type { PromptImageInput } from '../../shared/promptImageTypes'
import type { ResearchPauseIdentity } from '../../shared/planRunTypes'
import type { SessionKeyLinking } from './session-key-linking'
import type { SessionResolution } from './session-resolution'
import type { PhiSessionManifest } from '../agent/session/session-store'
import { assertLegacyRemoteSessionCanPrompt } from '../agent/session/legacy-remote-session'
import { fieldsFromMode, modeFromFields, type WorkMode } from '../../shared/sessionMode'

export interface SubmitPromptInput {
  sessionKey: string
  snapshot: SessionSnapshot & { permissionMode: Project['permissionMode'] }
  text: string
  images?: PromptImageInput[]
  promptTarget: PromptTargetInput | null
  /** A prompt Phi sends on its own (e.g. a background run ended), not the user's words. */
  automatic?: boolean
  /** Verified prior receipts from the background work waking this prompt. */
  priorPresentedDeliverables?: readonly string[]
  researchPauses?: readonly ResearchPauseIdentity[]
  onCancelledBeforeStart?: () => void
  planMode?: boolean
  planExecute?: boolean
}

export interface ResolvedPromptRunTarget<TResult> {
  input: SubmitPromptInput
  normalizedText: string
  promptTarget: PromptTargetInput | null
  runSessionKey: string
  runLifecycle: SessionLifecycle<TResult>
  runSessionGeneration: number
  runSnapshot: SessionSnapshot & { permissionMode: Project['permissionMode'] }
  automaticModelSelection: boolean
  project: Project | undefined
}

export interface AdmittedPromptRun<TResult> extends ResolvedPromptRunTarget<TResult> {
  phiSessionId: string
  stableSessionPath: string
  runId: string
  workMode: WorkMode
}

export interface PromptRunAdmissionDeps<TResult> {
  keys: {
    canonicalize(sessionKey: string): string
  }
  lifecycles: {
    forKey(sessionKey: string): SessionLifecycle<TResult>
  }
  resolution: Pick<SessionResolution, 'projectForSession' | 'resolveSessionModelSelection'>
  linking: Pick<SessionKeyLinking, 'ensurePhiSessionId'>
  sessions: {
    findById(phiSessionId: string): PhiSessionManifest | null
  }
  runs: {
    hasActiveRun(sessionKey: string): boolean
    manualCompactionIds: {
      has(phiSessionId: string): boolean
    }
  }
  paths: {
    phiOnlySessionPath(phiSessionId: string): string
    isRemoteAnchorPath(cwd: string): boolean
  }
  createRunId(): string
}

function resolvePromptRunTarget<TResult>(
  deps: PromptRunAdmissionDeps<TResult>,
  input: SubmitPromptInput
): ResolvedPromptRunTarget<TResult> {
  const normalizedText = input.text
  const promptTarget = input.promptTarget
  const runSessionKey = deps.keys.canonicalize(input.sessionKey)
  const runLifecycle = deps.lifecycles.forKey(runSessionKey)
  const runSessionGeneration = runLifecycle.currentGeneration
  const runSnapshot = input.snapshot
  const automaticModelSelection =
    deps.resolution.resolveSessionModelSelection(runSessionKey, runSnapshot) === null
  const project = deps.resolution.projectForSession(runSessionKey, runSnapshot)
  return {
    input,
    normalizedText,
    promptTarget,
    runSessionKey,
    runLifecycle,
    runSessionGeneration,
    runSnapshot,
    automaticModelSelection,
    project
  }
}

function admitPromptRun<TResult>(
  deps: PromptRunAdmissionDeps<TResult>,
  target: ResolvedPromptRunTarget<TResult>,
  existingRunId?: string
): AdmittedPromptRun<TResult> {
  const phiSessionId = deps.linking.ensurePhiSessionId(
    target.runSessionKey,
    target.runSnapshot,
    target.normalizedText || (target.input.images?.length ? '图片' : undefined)
  )
  const manifest = deps.sessions.findById(phiSessionId)
  assertLegacyRemoteSessionCanPrompt(manifest)
  const workMode =
    manifest?.workMode ??
    fieldsFromMode(modeFromFields({ permissionMode: target.runSnapshot.permissionMode })).workMode
  if (deps.runs.manualCompactionIds.has(phiSessionId)) {
    throw new Error('上下文压缩正在进行，请稍后发送消息')
  }
  const stableSessionPath = deps.paths.phiOnlySessionPath(phiSessionId)
  const runId = existingRunId ?? deps.createRunId()
  if (!existingRunId && deps.runs.hasActiveRun(target.runSessionKey)) {
    throw new Error('会话正在运行')
  }
  return { ...target, phiSessionId, stableSessionPath, runId, workMode }
}

export interface PromptRunAdmission<TResult> {
  resolveTarget(input: SubmitPromptInput): ResolvedPromptRunTarget<TResult>
  admit(
    target: ResolvedPromptRunTarget<TResult>,
    existingRunId?: string
  ): AdmittedPromptRun<TResult>
}

export function createPromptRunAdmission<TResult>(
  deps: PromptRunAdmissionDeps<TResult>
): PromptRunAdmission<TResult> {
  return {
    resolveTarget: (input) => resolvePromptRunTarget(deps, input),
    admit: (target, existingRunId) => admitPromptRun(deps, target, existingRunId)
  }
}
