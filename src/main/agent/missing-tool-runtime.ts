import { join } from 'node:path'

import type { MissingToolPrompt, MissingToolRejectReason } from '../../shared/agentInteractionTypes'
import { isBatchController, type RemoteContainerRuntime } from '../../shared/wrapperRemoteTypes'
import type { ConfirmBuildRequest } from './content/environment-gate'
import { formatDownloadBytes } from './content/environment-build-prompt'
import { getRuntimeRoot } from './envs/runtime'
import { getActiveToolPath, getCustomToolPath, setEnvironmentToolPath } from './environment'
import { raceWithAbort, type ResolvedMissingToolChoice } from './host-requests/missing-tool-prompt'
import type { ResolveMissingRemoteJupyter } from './notebook/remote-kernelspec-adapter'
import type { Project } from './projects'
import { remoteDoctor } from './remote-doctor'
import { readHostRemoteEnvironmentPaths } from './remote-environment-store'
import { installRemoteMicromambaForHost } from './remote-micromamba-settings'
import { installRemoteNextflow } from './remote-nextflow-install'
import { resolveRemoteRuntimeRoot } from './remote-runtime-root'
import { saveRemoteEnvironmentSetting } from './remote-runtime-root-settings'
import { readHostRuntimeRoot } from './remote-runtime-root-store'
import type { RemoteSshSession } from './wrappers/remote-ssh-session'
import { connectRemoteSshSession } from './wrappers/remote-ssh-session'
import type { WrapperExecutionProfile } from './wrappers/composition/executor'
import { hostNextflowRejection } from './wrappers/composition/nextflow-launch'
import {
  MIN_NEXTFLOW_VERSION,
  isNextflowVersionSupported,
  parseNextflowVersion
} from './wrappers/composition/nextflow-version'
import type { WrapperTargetDoctorSnapshot } from './wrappers/target-policy'
import type { ResolvedRemoteTarget } from './wrappers/remote-connection-resolver'
import {
  formatRuntimeSelectionGuidance,
  selectPreferredRemoteRuntime
} from './wrappers/remote-runtime-guidance'
import {
  recoverRemoteWrapperTools,
  type MissingToolCandidate as WrapperMissingToolCandidate
} from './wrappers/missing-tool-recovery'
import {
  discoverMissingToolCandidates,
  resolveMissingToolPath,
  type MissingToolCandidate as HostMissingToolCandidate,
  type MissingToolHostExecution
} from './workspace-host/missing-tool-discovery'
import { LocalHost } from './workspace-host/local-host'
import { invalidateCapabilityProfilesForHost } from './workspace-host/capability-profile-store'
import { remoteSessionMissingToolExecution } from './workspace-host/remote-session-execution'

type PromptRun = {
  phiSessionId: string
  cwd: string
  projectId?: string
}

type RuntimeRootResolution = { configured: string }

export interface MissingToolRuntimeDependencies {
  agentDir: string
  installRemoteMicromamba?: typeof installRemoteMicromambaForHost
  prompt(
    input: MissingToolPrompt,
    options?: { signal?: AbortSignal }
  ): Promise<ResolvedMissingToolChoice>
  confirmEnvironmentBuild(request: ConfirmBuildRequest): Promise<boolean>
  findActivePromptRun(runtimeSessionId: string): PromptRun | null
  getProject(projectId: string): Project | undefined
  projectRemoteRuntimeRoot(project: Project): RuntimeRootResolution
  connectRemoteWorkspaceHost(request: {
    sessionId: string
    projectId: string
    execTimeoutMs: number
  }): Promise<RemoteSshSession>
}

export interface MissingToolRuntime {
  confirmManagedToolBuild(request: ConfirmBuildRequest): Promise<boolean>
  containerRuntimePath(profile: string | undefined): string | undefined
  checkLocalWrapperEnvironment(input: {
    profile: WrapperExecutionProfile
    runtimeSessionId?: string
    signal?: AbortSignal
  }): Promise<void | { blocked: string }>
  checkRemoteWrapperEnvironment(input: {
    project: Project
    resolved: ResolvedRemoteTarget
    profile: WrapperExecutionProfile
    profileExplicit?: boolean
    requiresContainer?: boolean
    runtimeSessionId?: string
    signal?: AbortSignal
  }): Promise<WrapperTargetDoctorSnapshot | { blocked: string }>
  resolveMissingJupyter: ResolveMissingRemoteJupyter
}

function candidateSource(
  source: HostMissingToolCandidate['source']
): WrapperMissingToolCandidate['source'] {
  if (source === 'saved') return 'saved'
  if (source === 'login-path') return 'path'
  if (source === 'conda-env') return 'conda'
  if (source === 'micromamba-env') return 'micromamba'
  if (source === 'phi-micromamba-env') return 'phi'
  return 'common'
}

function toolNames(tool: 'nextflow' | 'micromamba' | 'docker' | 'singularity'): string[] {
  if (tool === 'singularity') return ['singularity', 'apptainer']
  if (tool === 'micromamba') return ['micromamba', 'mamba', 'conda']
  return [tool]
}

function promptCandidates(
  candidates: readonly HostMissingToolCandidate[]
): WrapperMissingToolCandidate[] {
  const unique = new Map<string, WrapperMissingToolCandidate>()
  for (const candidate of candidates) {
    if (!unique.has(candidate.path)) {
      unique.set(candidate.path, {
        path: candidate.path,
        source: candidateSource(candidate.source)
      })
    }
  }
  return [...unique.values()]
}

function withExecutionSignal(
  execution: MissingToolHostExecution,
  signal: AbortSignal | undefined
): MissingToolHostExecution {
  if (!signal) return execution
  return {
    run: async (command, options) => {
      signal.throwIfAborted()
      const result = await execution.run(command, {
        ...options,
        signal: options.signal ?? signal
      })
      signal.throwIfAborted()
      return result
    }
  }
}

function wrapAbortableSession(
  session: RemoteSshSession,
  signal: AbortSignal,
  closeActive: () => void,
  onClose: () => void
): RemoteSshSession {
  const originalClose = session.close.bind(session)
  return {
    ...session,
    exec: async (command) => {
      signal.throwIfAborted()
      const result = await raceWithAbort(session.exec(command), signal, closeActive)
      signal.throwIfAborted()
      return result
    },
    ...(session.execWithInput
      ? {
          execWithInput: async (command, input, options) => {
            signal.throwIfAborted()
            const result = await raceWithAbort(
              session.execWithInput!(command, input, {
                ...options,
                signal: options?.signal ?? signal
              }),
              signal,
              closeActive
            )
            signal.throwIfAborted()
            return result
          }
        }
      : {}),
    ...(session.execBounded
      ? {
          execBounded: async (command, options) => {
            signal.throwIfAborted()
            const result = await raceWithAbort(
              session.execBounded!(command, {
                ...options,
                signal: options.signal ?? signal
              }),
              signal,
              closeActive
            )
            signal.throwIfAborted()
            return result
          }
        }
      : {}),
    close: async () => {
      onClose()
      await originalClose()
    }
  }
}

async function withAbortableRemoteConnect<T>(
  baseConnect: typeof connectRemoteSshSession,
  signal: AbortSignal | undefined,
  operation: (connectImpl: typeof connectRemoteSshSession) => Promise<T>
): Promise<T> {
  if (!signal) return operation(baseConnect)
  signal.throwIfAborted()
  const activeSessions = new Set<RemoteSshSession>()
  const closeActive = (): void => {
    for (const session of activeSessions) {
      activeSessions.delete(session)
      void session.close().catch(() => undefined)
    }
  }
  const onAbort = (): void => {
    closeActive()
  }
  signal.addEventListener('abort', onAbort, { once: true })
  const connectImpl: typeof connectRemoteSshSession = async (config) => {
    signal.throwIfAborted()
    const pending = baseConnect(config)
    const session = await raceWithAbort(pending, signal, () => {
      void pending.then((late) => late.close().catch(() => undefined)).catch(() => undefined)
    })
    if (signal.aborted) {
      await session.close().catch(() => undefined)
      signal.throwIfAborted()
    }
    activeSessions.add(session)
    return wrapAbortableSession(session, signal, closeActive, () => {
      activeSessions.delete(session)
    })
  }
  try {
    const result = await raceWithAbort(operation(connectImpl), signal, closeActive)
    signal.throwIfAborted()
    return result
  } finally {
    signal.removeEventListener('abort', onAbort)
    if (signal.aborted) closeActive()
  }
}

async function withRemoteExecution<T>(
  resolved: ResolvedRemoteTarget,
  operation: (execution: ReturnType<typeof remoteSessionMissingToolExecution>) => Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  signal?.throwIfAborted()
  const connect = resolved.target.connectImpl ?? connectRemoteSshSession
  let session: RemoteSshSession | undefined
  const connectPromise = connect({ ...resolved.target.connection, execTimeoutMs: 15_000 })
  try {
    session = await raceWithAbort(connectPromise, signal, () => {
      void connectPromise.then((late) => late.close().catch(() => undefined)).catch(() => undefined)
    })
    const execution = withExecutionSignal(remoteSessionMissingToolExecution(session), signal)
    return await raceWithAbort(operation(execution), signal, () => {
      void session?.close().catch(() => undefined)
    })
  } finally {
    await session?.close().catch(() => undefined)
  }
}

async function resolveSelectedLocalToolPath(
  names: readonly string[],
  enteredPath: string,
  cwd: string,
  execution: MissingToolHostExecution,
  signal?: AbortSignal
): Promise<Awaited<ReturnType<typeof resolveMissingToolPath>> | undefined> {
  let selected: Awaited<ReturnType<typeof resolveMissingToolPath>> | undefined
  for (const name of names) {
    signal?.throwIfAborted()
    selected = await raceWithAbort(
      resolveMissingToolPath({ enteredPath, tool: name, cwd, execution, timeoutMs: 10_000 }),
      signal
    )
    if (selected.ok) break
  }
  return selected
}

async function hasSupportedRemoteJava(
  nextflowPath: string,
  cwd: string,
  execution: ReturnType<typeof remoteSessionMissingToolExecution>,
  signal?: AbortSignal
): Promise<boolean> {
  const java = await execution.run(
    [
      'sh',
      '-c',
      'nf_bin=$(command -v -- "$1" 2>/dev/null || printf "%s" "$1"); nf_dir=$(dirname "$nf_bin"); if [ -x "$nf_dir/java" ]; then unset JAVA_HOME; "$nf_dir/java" -version; else java -version; fi',
      'phi-remote-java-version',
      nextflowPath
    ],
    {
      cwd,
      timeoutMs: 10_000,
      maxOutputBytes: 16 * 1024,
      ...(signal ? { signal } : {})
    }
  )
  const output = `${java.stdout}\n${java.stderr}`
  const major = /(?:openjdk|java) version\s+"?(?:1\.)?(\d+)/i.exec(output)?.[1]
  return java.code === 0 && Boolean(major) && Number(major) >= 17
}

async function validateRemoteToolChoice(
  tool: 'nextflow' | 'micromamba' | 'docker' | 'singularity',
  enteredPath: string,
  cwd: string,
  execution: ReturnType<typeof remoteSessionMissingToolExecution>,
  signal?: AbortSignal
): Promise<{ ok: true; path: string } | { ok: false; error: MissingToolRejectReason }> {
  let selected: Awaited<ReturnType<typeof resolveMissingToolPath>> | undefined
  for (const name of toolNames(tool)) {
    signal?.throwIfAborted()
    selected = await resolveMissingToolPath({
      enteredPath,
      tool: name,
      cwd,
      execution,
      timeoutMs: 10_000
    })
    if (selected.ok) break
  }
  if (!selected?.ok) return { ok: false, error: selected?.reason ?? 'host-check-failed' }
  const nextflowVersion = [
    'sh',
    '-c',
    'nf_dir=$(dirname "$1"); if [ -x "$nf_dir/java" ]; then unset JAVA_HOME; fi; PATH="$nf_dir:$PATH" NXF_DISABLE_CHECK_LATEST=true NXF_ANSI_LOG=false "$1" -version',
    'phi-nextflow-version',
    selected.path
  ] as const
  const version = await execution.run(
    tool === 'nextflow' ? nextflowVersion : ([selected.path, '--version'] as const),
    { cwd, timeoutMs: 15_000, maxOutputBytes: 16 * 1024, ...(signal ? { signal } : {}) }
  )
  if (version.code !== 0 || version.terminationReason) return { ok: false, error: 'no-version' }
  if (tool === 'nextflow') {
    const parsedVersion = parseNextflowVersion(`${version.stdout}\n${version.stderr}`)
    if (!parsedVersion || !isNextflowVersionSupported(parsedVersion)) {
      return { ok: false, error: 'no-version' }
    }
    const javaOk = await hasSupportedRemoteJava(selected.path, cwd, execution, signal)
    if (!javaOk) return { ok: false, error: 'java-too-old' }
  }
  return { ok: true, path: selected.path }
}

async function probeRemoteNextflowCompatibility(
  nextflowCommand: string,
  cwd: string,
  execution: ReturnType<typeof remoteSessionMissingToolExecution>,
  signal?: AbortSignal
): Promise<{ checkId: 'nextflow' | 'java'; message: string } | undefined> {
  const version = await execution.run(
    [
      'sh',
      '-c',
      'nf_bin=$(command -v -- "$1" 2>/dev/null || printf "%s" "$1"); nf_dir=$(dirname "$nf_bin"); if [ -x "$nf_dir/java" ]; then unset JAVA_HOME; fi; PATH="$nf_dir:$PATH" NXF_DISABLE_CHECK_LATEST=true NXF_ANSI_LOG=false "$nf_bin" -version',
      'phi-remote-nextflow-compat',
      nextflowCommand
    ],
    { cwd, timeoutMs: 15_000, maxOutputBytes: 16 * 1024, ...(signal ? { signal } : {}) }
  )
  const parsedVersion = parseNextflowVersion(`${version.stdout}\n${version.stderr}`)
  if (version.code === 0 && parsedVersion && !isNextflowVersionSupported(parsedVersion)) {
    return {
      checkId: 'nextflow',
      message: `Nextflow ${parsedVersion} at ${nextflowCommand} is older than required ${MIN_NEXTFLOW_VERSION}`
    }
  }
  if (version.code === 0 && parsedVersion) {
    const javaOk = await hasSupportedRemoteJava(nextflowCommand, cwd, execution, signal)
    if (!javaOk) {
      return {
        checkId: 'java',
        message: `Java for Nextflow (${nextflowCommand}) is missing or older than Java 17`
      }
    }
  }
  return undefined
}

// This is a dependency-closing composition module; behavior lives in the tested discovery,
// prompt, environment, and recovery modules it wires together.
// eslint-disable-next-line max-lines-per-function
export function createMissingToolRuntime(deps: MissingToolRuntimeDependencies): MissingToolRuntime {
  async function confirmManagedToolBuild(request: ConfirmBuildRequest): Promise<boolean> {
    const signal = request.signal
    signal?.throwIfAborted()
    const definition =
      request.ref === 'phi:nextflow@1'
        ? {
            id: 'nextflow' as const,
            label: 'Nextflow',
            environment: 'phi-nextflow',
            packages: ['nextflow', 'openjdk>=17'],
            versionArgs: ['-version']
          }
        : request.ref === 'phi:jupyter@1'
          ? {
              id: 'jupyter' as const,
              label: 'Jupyter',
              environment: 'phi-jupyter',
              packages: ['jupyter-server', 'ipykernel'],
              versionArgs: ['server', '--version']
            }
          : undefined
    if (!definition) return deps.confirmEnvironmentBuild(request)
    const run = deps.findActivePromptRun(request.runtimeSessionId)
    if (!run) return false
    const host = new LocalHost(run.cwd)
    const execution = withExecutionSignal(host.exec, signal)
    const discovered = await raceWithAbort(
      discoverMissingToolCandidates({
        tool: definition.id,
        cwd: run.cwd,
        execution,
        savedPath:
          getCustomToolPath(definition.id, deps.agentDir) ??
          getActiveToolPath(definition.id, deps.agentDir),
        phiRuntimeRoots: [getRuntimeRoot()]
      }),
      signal
    )
    const remaining = request.estimate.remainingBytes
    const choice = await raceWithAbort(
      deps.prompt(
        {
          runtimeSessionId: request.runtimeSessionId,
          tool: { id: definition.id, label: definition.label },
          candidates: promptCandidates(discovered),
          install: {
            environment: definition.environment,
            location: join(getRuntimeRoot(), 'envs'),
            packages: definition.packages,
            approximateSize:
              remaining === undefined
                ? 'download size unknown'
                : `about ${formatDownloadBytes(remaining)}`
          }
        },
        signal ? { signal } : undefined
      ),
      signal
    )
    if (choice.action === 'install') return true
    if (choice.action !== 'path') return false
    const selected = await raceWithAbort(
      resolveMissingToolPath({
        enteredPath: choice.path,
        tool: definition.id,
        cwd: run.cwd,
        execution,
        timeoutMs: 10_000
      }),
      signal
    )
    if (!selected.ok) {
      throw new Error(`${definition.label} path is invalid: ${selected.reason}`)
    }
    const version = await raceWithAbort(
      execution.run(
        definition.id === 'nextflow'
          ? [
              'sh',
              '-c',
              'nf_dir=$(dirname "$1"); if [ -x "$nf_dir/java" ]; then unset JAVA_HOME; fi; PATH="$nf_dir:$PATH" NXF_DISABLE_CHECK_LATEST=true NXF_ANSI_LOG=false "$1" -version',
              'phi-local-nextflow-version',
              selected.path
            ]
          : [selected.path, ...definition.versionArgs],
        { cwd: run.cwd, timeoutMs: 15_000, maxOutputBytes: 16 * 1024 }
      ),
      signal
    )
    signal?.throwIfAborted()
    if (version.code !== 0 || version.terminationReason) {
      throw new Error(
        `${definition.label} path is invalid: the executable did not report a version`
      )
    }
    if (definition.id === 'nextflow') {
      const parsedVersion = parseNextflowVersion(`${version.stdout}\n${version.stderr}`)
      if (!parsedVersion || !isNextflowVersionSupported(parsedVersion)) {
        throw new Error(hostNextflowRejection(selected.path, parsedVersion))
      }
    }
    signal?.throwIfAborted()
    setEnvironmentToolPath(definition.id, selected.path, deps.agentDir)
    return false
  }

  // The explicit branches mirror the user-visible path/install/cancel state machine.
  // eslint-disable-next-line complexity
  async function checkLocalWrapperEnvironment(input: {
    profile: WrapperExecutionProfile
    runtimeSessionId?: string
    signal?: AbortSignal
  }): Promise<void | { blocked: string }> {
    const signal = input.signal
    signal?.throwIfAborted()
    if (input.profile === 'conda') return undefined
    const tool = input.profile === 'docker' ? ('docker' as const) : ('singularity' as const)
    const label = tool === 'docker' ? 'Docker' : 'Singularity / Apptainer'
    const run = input.runtimeSessionId
      ? deps.findActivePromptRun(input.runtimeSessionId)
      : undefined
    const cwd = run?.cwd ?? process.cwd()
    const host = new LocalHost(cwd)
    const execution = withExecutionSignal(host.exec, signal)
    const names = toolNames(tool)
    const groups = await raceWithAbort(
      Promise.all(
        names.map((name) =>
          discoverMissingToolCandidates({
            tool: name,
            cwd,
            execution,
            savedPath: getCustomToolPath(tool, deps.agentDir),
            phiRuntimeRoots: [getRuntimeRoot()]
          })
        )
      ),
      signal
    )
    const discovered = groups.flat()
    if (
      discovered.some((candidate) =>
        ['saved', 'login-path', 'user-local-bin', 'common-location'].includes(candidate.source)
      )
    ) {
      return undefined
    }
    if (!input.runtimeSessionId) {
      return { blocked: `${label} is missing and no active chat can request a path.` }
    }
    const choice = await raceWithAbort(
      deps.prompt(
        {
          runtimeSessionId: input.runtimeSessionId,
          tool: { id: tool, label },
          candidates: promptCandidates(discovered)
        },
        signal ? { signal } : undefined
      ),
      signal
    )
    if (choice.action !== 'path') {
      return { blocked: `${label} is missing and the user declined to choose it.` }
    }
    const selected = await resolveSelectedLocalToolPath(names, choice.path, cwd, execution, signal)
    if (!selected?.ok) {
      return {
        blocked: `${label} path is invalid: ${selected?.reason ?? 'path could not be checked'}`
      }
    }
    const version = await host.exec.run([selected.path, '--version'], {
      cwd,
      timeoutMs: 10_000,
      maxOutputBytes: 16 * 1024,
      ...(signal ? { signal } : {})
    })
    signal?.throwIfAborted()
    if (version.code !== 0 || version.terminationReason) {
      return { blocked: `${label} path is invalid: the executable did not report a version.` }
    }
    setEnvironmentToolPath(tool, selected.path, deps.agentDir)
    return undefined
  }

  // Keep the remote session lifetime around discovery, validation, persistence, and cleanup.
  // eslint-disable-next-line max-lines-per-function
  const resolveMissingJupyter: ResolveMissingRemoteJupyter = async ({
    runtimeSessionId,
    signal
  }) => {
    const run = deps.findActivePromptRun(runtimeSessionId)
    const project = run?.projectId ? deps.getProject(run.projectId) : undefined
    if (!run || !project || project.location.kind !== 'ssh') return { choice: 'cancel' }
    signal?.throwIfAborted()
    const connectPromise = deps.connectRemoteWorkspaceHost({
      sessionId: run.phiSessionId,
      projectId: project.id,
      execTimeoutMs: 15_000
    })
    let session: RemoteSshSession | undefined
    try {
      session = await raceWithAbort(connectPromise, signal, () => {
        void connectPromise
          .then((late) => late.close().catch(() => undefined))
          .catch(() => undefined)
      })
      const closeOnAbort = (): void => {
        void session?.close().catch(() => undefined)
      }
      const execution = withExecutionSignal(remoteSessionMissingToolExecution(session), signal)
      const saved = readHostRemoteEnvironmentPaths(
        project.location.hostProfileId,
        deps.agentDir
      ).jupyter
      const root = deps.projectRemoteRuntimeRoot(project).configured
      const candidates = await raceWithAbort(
        discoverMissingToolCandidates({
          tool: 'jupyter',
          cwd: project.location.canonicalRoot,
          execution,
          savedPath: saved,
          ...(root.startsWith('/') ? { phiRuntimeRoots: [root] } : {})
        }),
        signal,
        closeOnAbort
      )
      const choice = await raceWithAbort(
        deps.prompt(
          {
            runtimeSessionId,
            tool: { id: 'jupyter', label: 'Jupyter' },
            candidates: promptCandidates(candidates),
            install: {
              environment: 'phi-jupyter',
              location: `${root}/envs`,
              packages: ['jupyter-server', 'ipykernel'],
              approximateSize: 'about 75 MiB download'
            }
          },
          signal ? { signal } : undefined
        ),
        signal
      )
      if (choice.action === 'cancel') return { choice: 'cancel' }
      if (choice.action === 'install') return { choice: 'install' }
      const selected = await raceWithAbort(
        resolveMissingToolPath({
          enteredPath: choice.path,
          tool: 'jupyter',
          cwd: project.location.canonicalRoot,
          execution,
          timeoutMs: 10_000
        }),
        signal,
        closeOnAbort
      )
      if (!selected.ok) return { choice: 'path', path: choice.path }
      const compatible = await raceWithAbort(
        execution.run(
          [
            'sh',
            '-c',
            [
              'jupyter=$1',
              '"$jupyter" server --version >/dev/null 2>&1 || exit 1',
              'dir=$(dirname "$jupyter")',
              'python="$dir/python"',
              '[ -x "$python" ] || python="$dir/python3"',
              '[ -x "$python" ] || exit 1',
              '"$python" -c "import ipykernel" >/dev/null 2>&1'
            ].join('\n'),
            'phi-jupyter-version',
            selected.path
          ],
          {
            cwd: project.location.canonicalRoot,
            timeoutMs: 15_000,
            maxOutputBytes: 16 * 1024,
            ...(signal ? { signal } : {})
          }
        ),
        signal,
        closeOnAbort
      )
      if (compatible.code !== 0 || compatible.terminationReason) {
        return { choice: 'path', path: selected.path }
      }
      signal?.throwIfAborted()
      const paths = readHostRemoteEnvironmentPaths(project.location.hostProfileId, deps.agentDir)
      const runtimeRootSetting = readHostRuntimeRoot(project.location.hostProfileId, deps.agentDir)
      saveRemoteEnvironmentSetting(
        project.location.hostProfileId,
        {
          ...(runtimeRootSetting ? { runtimeRoot: runtimeRootSetting } : {}),
          toolPaths: { ...paths, jupyter: selected.path }
        },
        deps.agentDir
      )
      return { choice: 'path', path: selected.path }
    } finally {
      await session?.close().catch(() => undefined)
    }
  }

  // The recovery transaction deliberately keeps doctor → prompt → save → doctor in one scope.
  // eslint-disable-next-line max-lines-per-function, complexity
  async function checkRemoteWrapperEnvironment(input: {
    project: Project
    resolved: ResolvedRemoteTarget
    profile: WrapperExecutionProfile
    profileExplicit?: boolean
    requiresContainer?: boolean
    runtimeSessionId?: string
    signal?: AbortSignal
  }): Promise<WrapperTargetDoctorSnapshot | { blocked: string }> {
    const signal = input.signal
    signal?.throwIfAborted()
    const remoteConnection = input.project.remoteConnections?.find(
      (connection) => connection.id === input.resolved.connectionId
    )
    const hostProfileId =
      input.project.location.kind === 'ssh'
        ? input.project.location.hostProfileId
        : remoteConnection?.hostProfileId
    if (!hostProfileId) throw new Error('找不到 Wrapper 运行连接的服务器档案')
    const runtimeRootOverride = remoteConnection?.runtimeRoot
      ? { source: 'project' as const, configured: remoteConnection.runtimeRoot }
      : undefined
    let activeProfile = input.profile as RemoteContainerRuntime
    let clearInitialContainerRuntimeBin = false
    const baseConnect = input.resolved.target.connectImpl ?? connectRemoteSshSession
    const runDoctor = async (
      runtimeProfile: RemoteContainerRuntime = activeProfile
    ): Promise<Awaited<ReturnType<typeof remoteDoctor>>> => {
      signal?.throwIfAborted()
      const hpc = input.resolved.target.hpc ?? { scheduler: 'local' as const }
      return withAbortableRemoteConnect(baseConnect, signal, (connectImpl) =>
        remoteDoctor(
          hostProfileId,
          input.resolved.target.workspaceRoot,
          {
            scope: 'full',
            scheduler: hpc.scheduler,
            controller: hpc.controller ?? 'login',
            runtime: runtimeProfile,
            ...(runtimeRootOverride ? { runtimeRootOverride } : {}),
            ...(hpc.nextflowBin ? { nextflowBin: hpc.nextflowBin } : {}),
            ...(!clearInitialContainerRuntimeBin && hpc.containerRuntimeBin
              ? { containerRuntimeBin: hpc.containerRuntimeBin }
              : {}),
            ...(hpc.micromambaBin ? { micromambaBin: hpc.micromambaBin } : {})
          },
          {
            agentDir: deps.agentDir,
            connectImpl,
            deferToolChecksToLaunch: Boolean(hpc.setupCommands?.length),
            ...(signal ? { skipInFlightDedupe: true } : {})
          }
        )
      )
    }
    const isRuntimeCheckBlocking = (
      currentReport: Awaited<ReturnType<typeof remoteDoctor>>
    ): boolean => {
      const hpc = input.resolved.target.hpc ?? { scheduler: 'local' as const }
      const isDirectHost = hpc.scheduler === 'local'
      const deferTools = Boolean(hpc.setupCommands?.length)
      return currentReport.checks.some(
        (check) =>
          check.id === 'runtime' &&
          (check.status === 'error' || (isDirectHost && !deferTools && check.status !== 'ok'))
      )
    }
    let report = await runDoctor(activeProfile)
    signal?.throwIfAborted()
    const applyNextflowCompatibilityCheck = async (
      currentReport: Awaited<ReturnType<typeof remoteDoctor>>
    ): Promise<Awaited<ReturnType<typeof remoteDoctor>>> => {
      const hpc = input.resolved.target.hpc ?? { scheduler: 'local' as const }
      if (hpc.setupCommands?.length || isBatchController(hpc.controller)) return currentReport
      const nextflowOk = currentReport.checks.some(
        (check) => check.id === 'nextflow' && check.status === 'ok'
      )
      const javaOk = currentReport.checks.some(
        (check) => check.id === 'java' && check.status === 'ok'
      )
      if (!nextflowOk || !javaOk) return currentReport
      const savedNextflow = readHostRemoteEnvironmentPaths(hostProfileId, deps.agentDir).nextflow
      const nextflowCommand = hpc.nextflowBin ?? savedNextflow ?? 'nextflow'
      const incompatibility = await withRemoteExecution(
        input.resolved,
        (execution) =>
          probeRemoteNextflowCompatibility(
            nextflowCommand,
            input.resolved.target.workspaceRoot,
            execution,
            signal
          ),
        signal
      ).catch(() => undefined)
      if (!incompatibility) return currentReport
      const updatedChecks = currentReport.checks.map((check) =>
        check.id === incompatibility.checkId
          ? {
              ...check,
              status: 'error' as const,
              message: incompatibility.message
            }
          : check
      )
      return {
        ...currentReport,
        ok: false,
        checks: updatedChecks
      }
    }
    report = await applyNextflowCompatibilityCheck(report)
    signal?.throwIfAborted()
    let runtimeUnavailable = isRuntimeCheckBlocking(report)
    if (runtimeUnavailable && input.profileExplicit === false) {
      const tried = new Set<RemoteContainerRuntime>([activeProfile])
      const excluded = input.requiresContainer
        ? new Set<RemoteContainerRuntime>(['conda'])
        : undefined
      for (;;) {
        const skip = excluded ? new Set<RemoteContainerRuntime>([...tried, ...excluded]) : tried
        const nextCandidate = selectPreferredRemoteRuntime(report.capabilityProfile, skip)
        if (!nextCandidate) break
        tried.add(nextCandidate)
        activeProfile = nextCandidate
        clearInitialContainerRuntimeBin = true
        report = await runDoctor(activeProfile)
        signal?.throwIfAborted()
        runtimeUnavailable = isRuntimeCheckBlocking(report)
        if (!runtimeUnavailable) break
      }
      if (runtimeUnavailable) {
        if (tried.size > 1) {
          try {
            invalidateCapabilityProfilesForHost(
              input.resolved.target.connection.host,
              deps.agentDir
            )
          } catch {
            // Best-effort cache invalidation when cached-available runtimes failed doctor.
          }
        }
        return {
          blocked: formatRuntimeSelectionGuidance({
            hostAlias: input.resolved.target.connection.host,
            requestedProfile: activeProfile,
            failedRuntimes: tried,
            profileExplicit: false,
            ...(input.requiresContainer ? { requiresContainer: true } : {}),
            capabilityProfile: report.capabilityProfile
          })
        }
      }
    }
    if (input.runtimeSessionId) {
      const recommendedRuntimeRoot =
        report.runtimeRootCheck?.expandedPath ??
        resolveRemoteRuntimeRoot({
          projectOverride: remoteConnection?.runtimeRoot,
          hostOverride: readHostRuntimeRoot(hostProfileId, deps.agentDir)
        }).configured
      const runtimeRoot = report.runtimeRootCheck?.expandedPath
      const recovery = await recoverRemoteWrapperTools(
        {
          runtimeSessionId: input.runtimeSessionId,
          hostProfileId,
          profile: activeProfile,
          report,
          installLocation: `${recommendedRuntimeRoot}/envs`,
          micromambaInstallLocation: recommendedRuntimeRoot
        },
        {
          search: async (tool) => {
            signal?.throwIfAborted()
            const saved = readHostRemoteEnvironmentPaths(hostProfileId, deps.agentDir)
            const failedSavedNextflow =
              tool === 'nextflow' &&
              saved.nextflow &&
              report.checks.some(
                (check) =>
                  (check.id === 'nextflow' || check.id === 'java') &&
                  check.status === 'error' &&
                  check.message?.includes(saved.nextflow!)
              )
                ? saved.nextflow
                : undefined
            const groups = await withRemoteExecution(
              input.resolved,
              (execution) =>
                Promise.all(
                  toolNames(tool).map((name) =>
                    discoverMissingToolCandidates({
                      tool: name,
                      cwd: input.resolved.target.workspaceRoot,
                      execution,
                      savedPath: failedSavedNextflow ? undefined : saved[tool],
                      ...(runtimeRoot ? { phiRuntimeRoots: [runtimeRoot] } : {})
                    })
                  )
                ),
              signal
            )
            const candidates = failedSavedNextflow
              ? groups.flat().filter((candidate) => candidate.path !== failedSavedNextflow)
              : groups.flat()
            return promptCandidates(candidates)
          },
          prompt: (promptInput) =>
            raceWithAbort(deps.prompt(promptInput, signal ? { signal } : undefined), signal),
          validate: async (tool, enteredPath) =>
            withRemoteExecution(
              input.resolved,
              (execution) =>
                validateRemoteToolChoice(
                  tool,
                  enteredPath,
                  input.resolved.target.workspaceRoot,
                  execution,
                  signal
                ),
              signal
            ),
          save: async (tool, path) => {
            signal?.throwIfAborted()
            const shouldPersistToolPath = tool !== 'micromamba' || /(?:^|\/)micromamba$/.test(path)
            if (shouldPersistToolPath) {
              const paths = readHostRemoteEnvironmentPaths(hostProfileId, deps.agentDir)
              const runtimeRootSetting = readHostRuntimeRoot(hostProfileId, deps.agentDir)
              saveRemoteEnvironmentSetting(
                hostProfileId,
                {
                  ...(runtimeRootSetting ? { runtimeRoot: runtimeRootSetting } : {}),
                  toolPaths: { ...paths, [tool]: path }
                },
                deps.agentDir
              )
            }
            const hpc = input.resolved.target.hpc ?? { scheduler: 'local' as const }
            if (tool === 'docker' || tool === 'singularity') {
              clearInitialContainerRuntimeBin = false
            }
            input.resolved.target.hpc = {
              ...hpc,
              ...(tool === 'nextflow'
                ? { nextflowBin: path }
                : tool === 'micromamba'
                  ? { micromambaBin: path }
                  : { containerRuntimeBin: path })
            }
          },
          installNextflow: async (customLocation?: string) => {
            signal?.throwIfAborted()
            const baseRuntimeRoot = runtimeRoot || recommendedRuntimeRoot
            if (!baseRuntimeRoot) {
              throw new Error('The remote Phi runtime root could not be resolved for installation.')
            }
            const envParentDir = customLocation?.trim() || undefined
            const installed = await withAbortableRemoteConnect(baseConnect, signal, (connectImpl) =>
              installRemoteNextflow(hostProfileId, {
                agentDir: deps.agentDir,
                connectImpl,
                resolveRuntimeRoot: async () => baseRuntimeRoot,
                ...(envParentDir ? { envParentDir } : {})
              })
            )
            signal?.throwIfAborted()
            return installed.path
          },
          installMicromamba: async (customLocation?: string) => {
            signal?.throwIfAborted()
            const targetRuntimeRoot = customLocation?.trim() || recommendedRuntimeRoot
            const installMamba = deps.installRemoteMicromamba ?? installRemoteMicromambaForHost
            const installed = await withAbortableRemoteConnect(baseConnect, signal, (connect) =>
              installMamba(
                hostProfileId,
                {
                  runtimeRoot: targetRuntimeRoot,
                  ...(signal ? { signal } : {})
                },
                { agentDir: deps.agentDir, connect }
              )
            )
            signal?.throwIfAborted()
            if (
              (installed.status === 'installed' || installed.status === 'already-installed') &&
              installed.installPath
            ) {
              return installed.installPath
            }
            throw new Error(installed.message || 'Failed to install remote micromamba.')
          },
          onUnavailableRuntime: (tool, currentReport) =>
            formatRuntimeSelectionGuidance({
              hostAlias: input.resolved.target.connection.host,
              requestedProfile: tool,
              profileExplicit: true,
              ...(input.requiresContainer ? { requiresContainer: true } : {}),
              capabilityProfile: currentReport.capabilityProfile
            }),
          rerun: async () => applyNextflowCompatibilityCheck(await runDoctor(activeProfile))
        }
      )
      signal?.throwIfAborted()
      if (recovery.status === 'blocked') return { blocked: recovery.error }
      report = recovery.report
    }
    const hpc = input.resolved.target.hpc ?? { scheduler: 'local' as const }
    return {
      report,
      remotePath: input.resolved.target.workspaceRoot,
      scheduler: hpc.scheduler,
      controller: hpc.controller ?? 'login',
      runtime: activeProfile,
      deferToolChecksToLaunch: Boolean(hpc.setupCommands?.length)
    }
  }

  return {
    confirmManagedToolBuild,
    containerRuntimePath: (profile) =>
      profile === 'docker' || profile === 'singularity'
        ? getCustomToolPath(profile, deps.agentDir)
        : undefined,
    checkLocalWrapperEnvironment,
    checkRemoteWrapperEnvironment,
    resolveMissingJupyter
  }
}
