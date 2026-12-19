import { statSync } from 'node:fs'
import { writeAppLog } from '../app-logger'
import { validatePresentedFiles } from '../deliverables/present-files'
import { validateRemotePresentedFiles } from '../deliverables/remote-present-files'
import { ownsRemoteRuntimeSession } from '../engine/in-process-engine'
import { getProject } from '../projects'
import { isRemoteProjectAnchorPath } from '../remote-project-anchor'
import {
  resolveRemoteWorkspaceHostBinding,
  type RemoteWorkspaceBoundaryDependencies
} from '../remote-workspace-boundary'
import {
  appendSessionEvent,
  findPhiSessionById,
  type StoredSessionEvent
} from '../session/session-store'
import { phiOnlySessionPath } from '../session/sessions'
import type { PlanRunFinishedEvent } from '../../../shared/planRunTypes'
import {
  createDeliverablesPresentation,
  type DeliverablesPresentationDeps,
  type DeliverablesPromptRun
} from './deliverables-presentation'

interface DesktopDeliverablesOptions {
  agentDir: string
  optionalStringField: DeliverablesPresentationDeps<StoredSessionEvent>['fields']['optionalStringField']
  findRun: (runtimeSessionId: string) => DeliverablesPromptRun | null
  connectHost: NonNullable<RemoteWorkspaceBoundaryDependencies['connectHost']>
  broadcast: (sessionId: string, event: StoredSessionEvent) => void
  sendPlanReceipt: (event: Record<string, unknown>) => void
}

type DeliverableCandidateInput =
  | string
  | {
      readonly path: string
      readonly description?: string
      readonly requireModifiedSinceRun?: boolean
    }

type DesktopDeliverables = Pick<
  ReturnType<typeof createDeliverablesPresentation<StoredSessionEvent>>,
  'handlePresentFilesRequest' | 'presentScriptArtifacts'
> & {
  presentPlanDeliverables(
    sessionId: string,
    event: PlanRunFinishedEvent,
    prior: readonly string[]
  ): Promise<string[]>
  finalizeDeliverables(
    context: { promptRun: DeliverablesPromptRun & { session?: { runtimeSessionId: string } } },
    signal: AbortSignal,
    candidates: readonly DeliverableCandidateInput[]
  ): Promise<void>
}

function reportRejections(event: string, sessionId: string, runId: string, count: number): void {
  if (count) writeAppLog({ level: 'warn', event, sessionId, runId, metadata: { count } })
}

function broadcastReceipt(
  options: DesktopDeliverablesOptions,
  sessionId: string,
  event: StoredSessionEvent
): void {
  if (event.toolCallId !== 'plan-deliverables') return options.broadcast(sessionId, event)
  // Plan completion may outlive every prompt; route its durable receipt by stable session ID.
  const manifest = findPhiSessionById(sessionId)
  if (!manifest) return
  options.sendPlanReceipt({
    source: 'phi',
    ...event,
    phiSessionId: sessionId,
    sessionPath: phiOnlySessionPath(sessionId),
    cwd: manifest.cwd
  })
}

export function createDesktopDeliverables(
  options: DesktopDeliverablesOptions
): DesktopDeliverables {
  const presentation = createDeliverablesPresentation({
    agentDir: options.agentDir,
    fields: { optionalStringField: options.optionalStringField },
    runs: { findByRuntimeSessionId: options.findRun },
    sessions: { findById: findPhiSessionById },
    projects: { getById: getProject },
    remote: {
      isProjectAnchorPath: isRemoteProjectAnchorPath,
      ownsRuntimeSession: ownsRemoteRuntimeSession,
      bindingKey: (identity) => resolveRemoteWorkspaceHostBinding(identity).cacheKey
    },
    files: {
      validateLocal: validatePresentedFiles,
      validateRemote: (identity, value, signal, validationOptions) =>
        validateRemotePresentedFiles(identity, value, {
          connectHost: options.connectHost,
          signal,
          ...(validationOptions?.requireModifiedSinceMsByPath
            ? { requireModifiedSinceMsByPath: validationOptions.requireModifiedSinceMsByPath }
            : {})
        }),
      statSize: (path) => statSync(path).size
    },
    timeline: {
      append: appendSessionEvent,
      broadcast: (sessionId, event) => broadcastReceipt(options, sessionId, event)
    }
  })

  return {
    handlePresentFilesRequest: presentation.handlePresentFilesRequest,
    presentScriptArtifacts: presentation.presentScriptArtifacts,
    async presentPlanDeliverables(
      phiSessionId: string,
      event: PlanRunFinishedEvent,
      prior: readonly string[]
    ): Promise<string[]> {
      const result = await presentation.presentCompletedPlan(
        phiSessionId,
        event.runId,
        event.state.spec.deliverables ?? [],
        prior
      )
      reportRejections(
        'plan_deliverables_rejected',
        phiSessionId,
        event.runId,
        result.rejected.length
      )
      return result.files.map((file) => file.displayPath)
    },
    async finalizeDeliverables(
      context: { promptRun: DeliverablesPromptRun & { session?: { runtimeSessionId: string } } },
      signal: AbortSignal,
      candidates: readonly DeliverableCandidateInput[]
    ): Promise<void> {
      const { promptRun } = context
      const runtimeSessionId = promptRun.session?.runtimeSessionId
      if (!runtimeSessionId) return
      const result = await presentation.finalizePromptDeliverables(
        promptRun,
        runtimeSessionId,
        candidates,
        signal
      )
      const unexpectedRejections =
        result?.rejected.filter((item) => item.reason !== 'File was not modified during this run')
          .length ?? 0
      reportRejections(
        'prompt_deliverables_rejected',
        promptRun.phiSessionId,
        promptRun.runId,
        unexpectedRejections
      )
    }
  }
}
