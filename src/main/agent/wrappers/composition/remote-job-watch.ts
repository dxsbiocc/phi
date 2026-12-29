import {
  joinRemote,
  LOG_STDERR,
  LOG_STDOUT,
  type ConnectImpl,
  type RemoteJobHandle,
  type RemoteRunStatus
} from '../executor-remote'
import { connectRemoteSshSession, shellQuote, type RemoteSshSession } from '../remote-ssh-session'
import type { WrapperOutputRecord } from '../types'
import { readRemoteLogDelta, type RemoteLogCursor } from '../remote-log'
import { cancelRemoteController, type RemoteCancelResult } from '../remote-cancel'
import { emitRemoteWrapperOutputSidecars } from '../../scientific-context/producer'
import type { WrapperCompositionEntry } from './discovery'
import type { WrapperRunResult } from './executor'
import { controllerForHandle } from './remote-controller'
import type { RemoteRunLayout } from './remote-config'
import { inspectOutputPaths, missingPrimaryOutputs, type PrimaryOutputRecord } from './validate'
import { getPhiAgentDir } from '../../runtime-paths'
import * as sharedAssets from './shared-assets'
import { errorMessage } from '../../../../shared/errorCodes'
import { isClusterSchedulerKind } from '../../../../shared/wrapperRemoteTypes'
import type { CommonRemoteJobOptions, RemoteJobSnapshot, RemoteTarget } from './remote-job'

const DEFAULT_POLL_MS = 5000
const DEFAULT_MAX_POLL_FAILURES = 12
const DEFAULT_KILL_GRACE_MS = 10_000

export interface RemoteWatchControl {
  readonly cancelled: boolean
  readonly detached: boolean
  onCancel: (() => void) | undefined
  pause(ms: number): Promise<void>
}

export interface RemoteWatchContext {
  entry: WrapperCompositionEntry
  target: RemoteTarget
  options: CommonRemoteJobOptions
  control: RemoteWatchControl
  snapshot: RemoteJobSnapshot
  layout: Pick<RemoteRunLayout, 'runDir'>
  remoteSharedAssetPlan?: sharedAssets.SharedAssetPublishPlan
}

const failure = (output: string, extra: Partial<WrapperRunResult> = {}): WrapperRunResult => ({
  success: false,
  exitCode: -1,
  output,
  ...extra
})

const reported = (
  options: CommonRemoteJobOptions,
  output: string,
  extra: Partial<WrapperRunResult> = {}
): WrapperRunResult => (options.onOutput?.(`${output}\n`), failure(output, extra))

async function collectOutputs(
  session: RemoteSshSession,
  entry: WrapperCompositionEntry,
  params: Record<string, unknown>,
  componentDir: string
): Promise<{ outputs: WrapperOutputRecord[]; missingOutputs: string[] }> {
  const outputs: WrapperOutputRecord[] = []
  const verdictRecords: PrimaryOutputRecord[] = []
  for (const output of inspectOutputPaths(entry.manifest, params, componentDir)) {
    if (!output.resolved) {
      if (output.primary) {
        outputs.push({
          id: output.id,
          path: output.path,
          exists: false,
          primary: true,
          location: 'remote'
        })
      }
      verdictRecords.push({
        id: output.id,
        path: output.path,
        primary: output.primary,
        exists: false
      })
      continue
    }
    const exists = await session.exists(output.absolutePath)
    outputs.push({
      id: output.id,
      path: output.absolutePath,
      exists,
      primary: output.primary,
      location: 'remote'
    })
    verdictRecords.push({
      id: output.id,
      path: output.path,
      primary: output.primary,
      exists
    })
  }
  return { outputs, missingOutputs: missingPrimaryOutputs(verdictRecords) }
}

async function readStderrTail(session: RemoteSshSession, runDir: string): Promise<string> {
  const file = joinRemote(runDir, LOG_STDERR)
  const result = await session.exec(`tail -c 4000 ${shellQuote(file)} 2>/dev/null || true`)
  return result.stdout
}

function resolveCancelledWatchResult(
  options: CommonRemoteJobOptions,
  outcome: RemoteCancelResult | undefined,
  status: RemoteRunStatus
): WrapperRunResult | undefined {
  if (outcome?.kind === 'confirmed' && status.outcome !== 'completed') {
    return reported(options, '运行已取消。', {
      cancelled: true,
      exitCode: outcome.status.exitCode ?? -1
    })
  }
  if (outcome?.message) return reported(options, outcome.message, { lost: true })
  return undefined
}

async function drainWatchTail(
  ctx: RemoteWatchContext,
  state: WatchRuntimeState
): Promise<{ detached: boolean }> {
  const { control, options, snapshot } = ctx
  while ((await deliverWatchLogDelta(ctx, state)) > 0) {
    if (control.detached) return { detached: true }
  }
  if (!state.cursor.pendingUtf8) return { detached: false }
  options.onOutput?.(Buffer.from(state.cursor.pendingUtf8, 'base64').toString('utf8'))
  const nextCursor = { ...state.cursor, pendingUtf8: undefined }
  state.cursor = nextCursor
  options.onSnapshot?.({
    ...snapshot,
    logOffset: nextCursor.offset,
    logFileIdentity: nextCursor.identity,
    logPendingUtf8: undefined
  })
  return { detached: false }
}

interface WatchRuntimeState {
  session: RemoteSshSession
  cursor: RemoteLogCursor
  failures: number
  inconclusiveStatuses: number
  lastError: string
  cancellation: Promise<RemoteCancelResult | undefined> | undefined
  readonly handle: RemoteJobHandle
  readonly controller: ReturnType<typeof controllerForHandle>
  readonly pollMs: number
  readonly maxFailures: number
  readonly connect: ConnectImpl
}

type WatchPollStep =
  { kind: 'continue' } | { kind: 'retry_immediately' } | { kind: 'done'; result: WrapperRunResult }

async function deliverWatchLogDelta(
  ctx: RemoteWatchContext,
  state: WatchRuntimeState
): Promise<number> {
  const { options, snapshot } = ctx
  const delta = await readRemoteLogDelta(
    state.session,
    joinRemote(snapshot.remoteRunDir, LOG_STDOUT),
    state.cursor
  )
  for (const diagnostic of delta.diagnostics) options.onOutput?.(`[Phi] ${diagnostic}\n`)
  if (delta.text) options.onOutput?.(delta.text)
  const changed =
    delta.cursor.offset !== state.cursor.offset ||
    delta.cursor.identity !== state.cursor.identity ||
    delta.cursor.pendingUtf8 !== state.cursor.pendingUtf8
  state.cursor = delta.cursor
  if (changed || delta.diagnostics.length > 0) {
    options.onSnapshot?.({
      ...snapshot,
      logOffset: state.cursor.offset,
      logFileIdentity: state.cursor.identity,
      logPendingUtf8: state.cursor.pendingUtf8
    })
  }
  return delta.bytesRead
}

async function stopRemoteControllerForWatch(
  ctx: RemoteWatchContext,
  state: WatchRuntimeState
): Promise<RemoteCancelResult | undefined> {
  try {
    const graceMs = ctx.options.killGraceMs ?? DEFAULT_KILL_GRACE_MS
    const cleanupSlurmJobs = ctx.target.hpc?.scheduler === 'slurm'
    return await cancelRemoteController(state.session, state.handle, graceMs, { cleanupSlurmJobs })
  } catch (error) {
    state.cancellation = undefined
    ctx.options.onOutput?.(`[Phi] 取消信号未能确认送达：${errorMessage(error)}\n`)
  }
  return undefined
}

async function pollWatchOnce(
  ctx: RemoteWatchContext,
  state: WatchRuntimeState
): Promise<WatchPollStep> {
  const { control, options } = ctx
  const status = await state.controller.status(state.session, state.handle)
  options.onStatus?.(status)
  state.failures = 0
  await deliverWatchLogDelta(ctx, state)
  if (status.outcome === 'lost' && state.inconclusiveStatuses < 2) {
    state.inconclusiveStatuses += 1
    await control.pause(150)
    return { kind: 'retry_immediately' }
  }
  if (status.outcome !== 'lost') state.inconclusiveStatuses = 0
  if (control.cancelled && state.cancellation) {
    const outcome = await state.cancellation
    const cancelResult = resolveCancelledWatchResult(options, outcome, status)
    if (cancelResult) return { kind: 'done', result: cancelResult }
  }
  if (status.outcome !== 'running') {
    const drained = await drainWatchTail(ctx, state)
    if (drained.detached) return { kind: 'done', result: failure('', { detached: true }) }
    return { kind: 'done', result: await finish(ctx, state.session, status) }
  }
  return { kind: 'continue' }
}

async function handleWatchPollError(
  ctx: RemoteWatchContext,
  state: WatchRuntimeState,
  error: unknown
): Promise<WrapperRunResult | undefined> {
  state.failures += 1
  state.lastError = errorMessage(error)
  if (state.failures >= state.maxFailures) {
    return reported(
      ctx.options,
      `Lost contact with ${ctx.target.connection.host}: ${state.lastError}. The run may still be going there.`,
      { lost: true }
    )
  }
  if (ctx.control.detached) return failure('', { detached: true })
  try {
    await state.session.close().catch(() => undefined)
    if (ctx.control.detached) return failure('', { detached: true })
    const reconnected = await state.connect(ctx.target.connection)
    if (ctx.control.detached) {
      await reconnected.close().catch(() => undefined)
      return failure('', { detached: true })
    }
    state.session = reconnected
  } catch (reconnectError) {
    state.lastError = errorMessage(reconnectError)
  }
  return undefined
}

/** Why Slurm ended the head job, and what to change, for the states that have a usual fix. */
function describeSlurmEnd(state: string): string {
  const hint = state.startsWith('TIMEOUT')
    ? ' It reached its time limit; raise it with e.g. "--time=7-00:00:00" in the connection\'s head-job options.'
    : state.startsWith('OUT_OF_MEMORY')
      ? ' Raise its memory with e.g. "--mem=8G" in the connection\'s head-job options.'
      : ''
  return `Slurm ended the Nextflow head job in state ${state}.${hint}`
}

async function finish(
  ctx: RemoteWatchContext,
  session: RemoteSshSession,
  status: RemoteRunStatus
): Promise<WrapperRunResult> {
  const { entry, snapshot, options } = ctx
  if (status.outcome === 'lost') {
    return reported(
      options,
      'The remote process is gone and left no exit code (the host may have restarted).',
      { lost: true }
    )
  }
  if (status.outcome === 'failed') {
    const stderr = await readStderrTail(session, snapshot.remoteRunDir)
    if (stderr.trim()) options.onOutput?.(stderr)
    const why = status.detail ? describeSlurmEnd(status.detail) : ''
    if (why) options.onOutput?.(`${why}\n`)
    return failure([stderr.trim(), why].filter(Boolean).join('\n'), {
      exitCode: status.exitCode ?? 1
    })
  }
  const remote = await collectOutputs(session, entry, snapshot.params, snapshot.componentDir)
  let published: Awaited<ReturnType<typeof sharedAssets.commitRemoteSharedAssetsAfterRun>> = []
  if (remote.missingOutputs.length === 0) {
    await emitRemoteWrapperOutputSidecars({
      session,
      host: ctx.target.connection.host,
      remoteRootDir: ctx.target.workspaceRoot,
      wrapperId: entry.manifest.id,
      runId: snapshot.runId,
      outputs: remote.outputs,
      declarationsByOutputId: Object.fromEntries(
        Object.entries(entry.manifest.outputs).map(([id, out]) => [id, out.scientificContext])
      ),
      params: snapshot.params
    })
    if (ctx.remoteSharedAssetPlan) {
      published = await sharedAssets.commitRemoteSharedAssetsAfterRun({
        session,
        plan: ctx.remoteSharedAssetPlan,
        remoteParams: snapshot.params,
        hostProfileId: options.hostProfileId,
        agentDir: options.agentDir ?? ctx.target.agentDir ?? getPhiAgentDir(),
        onWarning: (w) => options.onOutput?.(`[Phi] ${w}\n`)
      })
    }
  }
  const summary = published.length > 0 ? { sharedAssets: { published } } : {}
  return { success: true, exitCode: 0, output: '', remote, ...summary }
}

/** Polls the run to the end, riding out connection drops; the shared tail of start and attach. */
export async function watchRemoteJob(
  ctx: RemoteWatchContext,
  initial: RemoteSshSession
): Promise<WrapperRunResult> {
  const { control, snapshot, options, target } = ctx
  const handle: RemoteJobHandle = {
    runId: snapshot.runId,
    remoteRunDir: snapshot.remoteRunDir,
    pid: snapshot.pid,
    ...(snapshot.jobId !== undefined ? { jobId: snapshot.jobId } : {}),
    ...(isClusterSchedulerKind(target.hpc?.scheduler) ? { scheduler: target.hpc.scheduler } : {})
  }
  const state: WatchRuntimeState = {
    session: initial,
    cursor: {
      offset: snapshot.logOffset,
      identity: snapshot.logFileIdentity,
      pendingUtf8: snapshot.logPendingUtf8
    },
    failures: 0,
    inconclusiveStatuses: 0,
    lastError: '',
    cancellation: undefined,
    handle,
    controller: controllerForHandle(handle),
    pollMs: target.pollIntervalMs ?? DEFAULT_POLL_MS,
    maxFailures: options.maxConsecutivePollFailures ?? DEFAULT_MAX_POLL_FAILURES,
    connect: target.connectImpl ?? connectRemoteSshSession
  }
  const requestCancel = (): void => {
    state.cancellation ??= stopRemoteControllerForWatch(ctx, state)
  }
  control.onCancel = requestCancel
  if (control.cancelled) requestCancel()

  try {
    for (;;) {
      if (control.detached) return failure('', { detached: true })
      try {
        if (control.cancelled && !state.cancellation) requestCancel()
        const step = await pollWatchOnce(ctx, state)
        if (step.kind === 'done') return step.result
        if (step.kind === 'retry_immediately') continue
      } catch (error) {
        const terminal = await handleWatchPollError(ctx, state, error)
        if (terminal) return terminal
      }
      await control.pause(state.pollMs)
    }
  } finally {
    if (state.session !== initial) {
      await state.session.close().catch(() => undefined)
    }
  }
}
