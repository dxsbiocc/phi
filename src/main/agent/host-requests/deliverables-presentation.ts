import type { PhiHostRequestContext } from '../engine/types'
import type { PresentArtifactsRequest } from '../content/skill-host'
import {
  MAX_PRESENTED_FILES,
  type PresentedFile,
  type PresentedFilesBatchResult
} from '../../../shared/presentedFileTypes'

export interface DeliverablesPromptRun {
  phiSessionId: string
  runId: string
  cwd: string
  projectId?: string
  cancelled: boolean
  priorPresentedDeliverables?: ReadonlySet<string>
}

interface ProjectLocation {
  kind: string
  hostProfileId?: string
  remoteRoot?: string
  canonicalRoot?: string
  path?: string
  realPath?: string
}

interface DeliverablesSession {
  cwd?: string
  cwdRealPath?: string
  projectId?: string | null
  projectLocation?: ProjectLocation
}

interface DeliverablesProject {
  location: ProjectLocation
}

interface FilesPresentedEvent extends Record<string, unknown> {
  type: 'files_presented'
  runId: string
  toolCallId: string
  files: PresentedFile[]
}

interface RemotePresentationIdentity {
  sessionId: string
  projectId: string
}

export interface DeliverablesPresentationDeps<StoredEvent> {
  agentDir: string
  fields: {
    optionalStringField(record: Record<string, unknown>, key: string): string | undefined
  }
  runs: {
    findByRuntimeSessionId(runtimeSessionId: string): DeliverablesPromptRun | null
  }
  sessions: {
    findById(sessionId: string): DeliverablesSession | undefined | null
  }
  projects: {
    getById(projectId: string): DeliverablesProject | undefined
  }
  remote: {
    isProjectAnchorPath(cwd: string, agentDir: string): boolean
    ownsRuntimeSession(runtimeSessionId: string): boolean
    bindingKey(identity: RemotePresentationIdentity): string
  }
  files: {
    validateLocal(
      cwd: string,
      value: unknown,
      signal?: AbortSignal,
      expectedRoot?: string
    ): Promise<PresentedFilesBatchResult>
    validateRemote(
      identity: RemotePresentationIdentity,
      value: unknown,
      signal?: AbortSignal
    ): Promise<PresentedFilesBatchResult>
    statSize(path: string): number
  }
  timeline: {
    append(sessionId: string, event: FilesPresentedEvent): StoredEvent
    broadcast(sessionId: string, event: StoredEvent): void
  }
}

interface PresentableRun {
  run: DeliverablesPromptRun
  toolCallId: string
  remote?: RemotePresentationIdentity
  workspaceBinding: string
  expectedRoot?: string
}

function validDeliveryIdentity(
  runtimeSessionId: string | undefined,
  toolCallId: string | undefined
): { runtimeSessionId: string; toolCallId: string } {
  if (!runtimeSessionId || !toolCallId || toolCallId.length > 200) {
    throw new Error('Invalid file delivery request')
  }
  return { runtimeSessionId, toolCallId }
}

function isRemoteDelivery(
  run: DeliverablesPromptRun,
  manifest: DeliverablesSession | undefined | null,
  project: DeliverablesProject | undefined,
  deps: DeliverablesPresentationDeps<unknown>
): boolean {
  return (
    deps.remote.isProjectAnchorPath(run.cwd, deps.agentDir) ||
    manifest?.projectLocation?.kind === 'ssh' ||
    project?.location.kind === 'ssh'
  )
}

function hasRemoteProjectIdentity(
  run: DeliverablesPromptRun,
  manifest: DeliverablesSession | undefined | null,
  project: DeliverablesProject | undefined
): run is DeliverablesPromptRun & { projectId: string } {
  return Boolean(
    run.projectId &&
    manifest?.projectId === run.projectId &&
    manifest.projectLocation?.kind === 'ssh' &&
    project?.location.kind === 'ssh' &&
    manifest.projectLocation.hostProfileId === project.location.hostProfileId &&
    manifest.projectLocation.remoteRoot === project.location.remoteRoot &&
    manifest.projectLocation.canonicalRoot === project.location.canonicalRoot
  )
}

function presentableRun<StoredEvent>(
  runtimeSessionId: string | undefined,
  toolCallId: string | undefined,
  deps: DeliverablesPresentationDeps<StoredEvent>
): PresentableRun {
  const identity = validDeliveryIdentity(runtimeSessionId, toolCallId)
  const run = deps.runs.findByRuntimeSessionId(identity.runtimeSessionId)
  if (!run || run.cancelled) throw new Error('No active conversation for file delivery')
  return presentationForRun(run, identity.toolCallId, deps)
}

function presentationForRun<StoredEvent>(
  run: DeliverablesPromptRun,
  toolCallId: string,
  deps: DeliverablesPresentationDeps<StoredEvent>
): PresentableRun {
  const manifest = deps.sessions.findById(run.phiSessionId)
  const project = run.projectId ? deps.projects.getById(run.projectId) : undefined
  const workspaceBinding = JSON.stringify([
    manifest?.cwd,
    manifest?.cwdRealPath,
    manifest?.projectId,
    manifest?.projectLocation,
    project?.location
  ])
  if (!isRemoteDelivery(run, manifest, project, deps)) {
    return { run, toolCallId, workspaceBinding, expectedRoot: manifest?.cwdRealPath }
  }
  if (!hasRemoteProjectIdentity(run, manifest, project)) {
    throw new Error('Remote project identity is unavailable for file delivery')
  }
  return {
    run,
    toolCallId,
    workspaceBinding,
    remote: { sessionId: run.phiSessionId, projectId: run.projectId }
  }
}

function assertRoutedDeliveryBinding(
  routed: boolean,
  runtimeSessionId: string | undefined,
  toolCallId: string,
  context: PhiHostRequestContext | undefined
): void {
  if (
    routed &&
    (context?.originSessionId !== runtimeSessionId ||
      context?.toolCallId !== toolCallId ||
      !context.signal)
  ) {
    throw new Error('RPC deliverable origin/call binding differs')
  }
}

function assertDeliveryStillCurrent<StoredEvent>(
  runtimeSessionId: string | undefined,
  presentation: PresentableRun,
  binding: string | undefined,
  deps: DeliverablesPresentationDeps<StoredEvent>
): void {
  const current = presentableRun(runtimeSessionId, presentation.toolCallId, deps)
  if (
    current.run !== presentation.run ||
    current.workspaceBinding !== presentation.workspaceBinding ||
    Boolean(current.remote) !== Boolean(presentation.remote) ||
    (presentation.remote && deps.remote.bindingKey(presentation.remote) !== binding)
  ) {
    throw new Error('Deliverable run/project binding changed during inspection')
  }
}

/** One host service owns only run-scoped successful delivery receipts. */
class DeliverablesPresentation<StoredEvent> {
  // An active prompt owns its receipts. Weak keys avoid retaining finished runs or scanning history.
  private readonly receipts = new WeakMap<DeliverablesPromptRun, Set<string>>()

  constructor(private readonly deps: DeliverablesPresentationDeps<StoredEvent>) {}

  private recordPresentedFiles(
    run: DeliverablesPromptRun,
    toolCallId: string,
    files: PresentedFile[]
  ): void {
    if (!files.length) return
    let delivered = this.receipts.get(run)
    if (!delivered) {
      delivered = new Set()
      this.receipts.set(run, delivered)
    }
    const seen = new Set<string>()
    const pending = files.filter((file) => {
      if (
        seen.has(file.path) ||
        delivered.has(file.path) ||
        run.priorPresentedDeliverables?.has(file.displayPath)
      )
        return false
      seen.add(file.path)
      return true
    })
    for (let index = 0; index < pending.length; index += MAX_PRESENTED_FILES) {
      const batch = pending.slice(index, index + MAX_PRESENTED_FILES)
      const stored = this.deps.timeline.append(run.phiSessionId, {
        type: 'files_presented',
        runId: run.runId,
        toolCallId,
        files: batch
      })
      for (const file of batch) {
        delivered.add(file.path)
        delivered.add(file.displayPath)
      }
      this.deps.timeline.broadcast(run.phiSessionId, stored)
    }
  }

  private async inspectAndRecord(
    presentation: PresentableRun,
    value: unknown,
    assertCurrent: () => void,
    signal?: AbortSignal,
    alreadyPresented?: ReadonlySet<string>
  ): Promise<PresentedFilesBatchResult> {
    const { run, remote, toolCallId } = presentation
    signal?.throwIfAborted()
    const result = remote
      ? await this.deps.files.validateRemote(remote, value, signal)
      : await this.deps.files.validateLocal(run.cwd, value, signal, presentation.expectedRoot)
    signal?.throwIfAborted()
    assertCurrent()
    this.recordPresentedFiles(
      run,
      toolCallId,
      alreadyPresented
        ? result.files.filter((file) => !alreadyPresented.has(file.displayPath))
        : result.files
    )
    return result
  }

  readonly handlePresentFilesRequest = async (
    params: unknown,
    context?: PhiHostRequestContext
  ): Promise<PresentedFilesBatchResult> => {
    const record = params && typeof params === 'object' && !Array.isArray(params) ? params : {}
    const request = record as Record<string, unknown>
    const runtimeSessionId = this.deps.fields.optionalStringField(request, 'runtimeSessionId')
    const toolCallId = this.deps.fields.optionalStringField(request, 'toolCallId')
    const presentation = presentableRun(runtimeSessionId, toolCallId, this.deps)
    const { toolCallId: callId, remote } = presentation
    const routed = runtimeSessionId && this.deps.remote.ownsRuntimeSession(runtimeSessionId)
    assertRoutedDeliveryBinding(Boolean(routed), runtimeSessionId, callId, context)
    context?.signal?.throwIfAborted()
    const binding = remote ? this.deps.remote.bindingKey(remote) : undefined
    return this.inspectAndRecord(
      presentation,
      request.files,
      () => assertDeliveryStillCurrent(runtimeSessionId, presentation, binding, this.deps),
      context?.signal
    )
  }

  readonly finalizePromptDeliverables = async (
    run: DeliverablesPromptRun,
    runtimeSessionId: string,
    candidates: readonly (string | { readonly path: string; readonly description?: string })[],
    signal: AbortSignal
  ): Promise<PresentedFilesBatchResult | undefined> => {
    if (!candidates.length || signal.aborted || run.cancelled) return
    const delivered = this.receipts.get(run)
    const normalizedEntries = candidates.map((entry) =>
      typeof entry === 'string' ? { path: entry } : entry
    )
    const pending = normalizedEntries.filter(({ path }) => {
      const normalized = path.replace(/^\.\//, '')
      return (
        !delivered?.has(path) &&
        !delivered?.has(normalized) &&
        !run.priorPresentedDeliverables?.has(normalized)
      )
    })
    if (!pending.length) return
    const presentation = presentableRun(runtimeSessionId, 'auto-deliverables', this.deps)
    if (presentation.run !== run) throw new Error('Deliverable run changed before inspection')
    const binding = presentation.remote
      ? this.deps.remote.bindingKey(presentation.remote)
      : undefined
    return this.inspectAndRecord(
      presentation,
      pending.map(({ path, description }) => ({
        path,
        ...(description ? { description } : {})
      })),
      () => assertDeliveryStillCurrent(runtimeSessionId, presentation, binding, this.deps),
      signal
    )
  }

  readonly presentCompletedPlan = async (
    sessionId: string,
    planRunId: string,
    paths: readonly string[],
    alreadyPresented: readonly string[] = []
  ): Promise<PresentedFilesBatchResult> => {
    const prior = new Set(alreadyPresented)
    const pending = paths.filter((path) => !prior.has(path))
    if (!pending.length) return { files: [], rejected: [] }
    // A completed plan can outlive every prompt. Its session manifest, not an arbitrary
    // active prompt or renderer-selected workspace, is the authority for file resolution.
    const manifest = this.deps.sessions.findById(sessionId)
    if (!manifest?.cwd) throw new Error('Plan conversation is unavailable for file delivery')
    const run: DeliverablesPromptRun = {
      phiSessionId: sessionId,
      runId: planRunId,
      cwd: manifest.cwd,
      ...(manifest.projectId ? { projectId: manifest.projectId } : {}),
      cancelled: false
    }
    if (run.projectId) {
      const project = this.deps.projects.getById(run.projectId)
      if (
        !project ||
        (project.location.kind === 'local' &&
          project.location.realPath !== undefined &&
          project.location.realPath !== manifest.cwdRealPath)
      )
        throw new Error('Plan project binding is unavailable for file delivery')
    }
    const presentation = presentationForRun(run, 'plan-deliverables', this.deps)
    const binding = presentation.remote
      ? this.deps.remote.bindingKey(presentation.remote)
      : undefined
    return this.inspectAndRecord(
      presentation,
      pending.map((path) => ({ path })),
      () => {
        const current = presentationForRun(run, 'plan-deliverables', this.deps)
        if (
          current.workspaceBinding !== presentation.workspaceBinding ||
          Boolean(current.remote) !== Boolean(presentation.remote) ||
          (presentation.remote && this.deps.remote.bindingKey(presentation.remote) !== binding)
        ) {
          throw new Error('Deliverable plan/project binding changed during inspection')
        }
      },
      undefined,
      prior
    )
  }

  readonly presentScriptArtifacts = (request: PresentArtifactsRequest): void => {
    const { run, toolCallId } = presentableRun(
      request.runtimeSessionId,
      request.toolCallId,
      this.deps
    )
    const files: PresentedFile[] = request.artifacts.map((artifact) => ({
      path: artifact.path,
      displayPath: artifact.relativePath,
      bytes: this.deps.files.statSize(artifact.path),
      description: artifact.descriptor.title,
      artifact: {
        kind: artifact.descriptor.kind,
        title: artifact.descriptor.title,
        envId: request.envId
      }
    }))
    this.recordPresentedFiles(run, toolCallId, files)
  }
}

export function createDeliverablesPresentation<StoredEvent>(
  deps: DeliverablesPresentationDeps<StoredEvent>
): DeliverablesPresentation<StoredEvent> {
  return new DeliverablesPresentation(deps)
}
