import { realpathSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { messageContentTitleText } from '../../../shared/sessionTitle'
import { getProject } from '../projects'
import { hasRemoteSessionOrigin, isRemoteProjectAnchorPath } from '../remote-project-anchor'
import { resolveRemoteWorkspaceHostBinding } from '../remote-workspace-boundary'
import { findPhiSessionById, type PhiSessionManifest } from '../session/session-store'
import { phiOnlySessionPath } from '../session/sessions'
import { createLocalExecution } from '../workspace-host/local-exec'
import {
  PHI_OWNER_AGENT_RUN_ENV,
  PHI_OWNER_SESSION_ENV,
  ensureContainerOwnershipShimDir
} from '../engine/phi-extension'
import { terminateOwnedBackgroundProcesses } from '../engine/in-process/process-cleanup'
import { CHAT_SHELL_MAX_OUTPUT_BYTES, type ChatShellOrigin } from './chat-shell-jobs'

const BASH = ['/bin/bash', '--noprofile', '--norc', '-c'] as const
const SHELL_ENV_KEYS = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'USER', 'LOGNAME'] as const

function shellEnvironment(sessionId: string, jobId?: string): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = { PATH: '/usr/local/bin:/usr/bin:/bin' }
  for (const key of SHELL_ENV_KEYS) {
    const value = process.env[key]
    if (value !== undefined) environment[key] = value
  }
  const shimDir = ensureContainerOwnershipShimDir()
  if (shimDir) {
    const currentPath = environment.PATH ?? '/usr/local/bin:/usr/bin:/bin'
    if (!currentPath.split(':').includes(shimDir)) {
      environment.PATH = `${shimDir}:${currentPath}`
    }
  }
  environment[PHI_OWNER_SESSION_ENV] = sessionId
  if (jobId) environment[PHI_OWNER_AGENT_RUN_ENV] = jobId
  return environment
}

function shellTarget(session: PhiSessionManifest): Pick<ChatShellOrigin, 'run' | 'cleanup'> {
  const { sessionId } = session
  const project = session.projectId ? getProject(session.projectId) : undefined
  if (hasRemoteSessionOrigin(session) || project?.location.kind === 'ssh') {
    if (!session.projectId) throw new Error('The SSH project is unavailable')
    const identity = { sessionId, projectId: session.projectId }
    const binding = resolveRemoteWorkspaceHostBinding(identity)
    return {
      run: async (command, signal, jobId) => {
        const { remoteWorkspaceHosts } = await import('../workspace-host/remote-registry')
        const prefix = jobId
          ? `export ${PHI_OWNER_SESSION_ENV}='${sessionId.replaceAll("'", "'\\''")}' ${PHI_OWNER_AGENT_RUN_ENV}='${jobId.replaceAll("'", "'\\''")}'; `
          : `export ${PHI_OWNER_SESSION_ENV}='${sessionId.replaceAll("'", "'\\''")}'; `
        return remoteWorkspaceHosts.runSessionCommand(
          identity,
          binding.cacheKey,
          [...BASH, `${prefix}${command}`],
          {
            maxOutputBytes: CHAT_SHELL_MAX_OUTPUT_BYTES,
            // The job's AbortSignal enforces its own deadline across connection and execution.
            timeoutMs: 24 * 60 * 60 * 1000,
            signal
          }
        )
      }
    }
  }

  if (process.platform === 'win32') {
    throw new Error('Background Bash is unavailable in local Windows conversations')
  }
  if (!isAbsolute(session.cwd)) throw new Error('The conversation directory is invalid')
  const cwd = realpathSync(session.cwd)
  const checkLocalOrigin = (): void => {
    const current = findPhiSessionById(sessionId)
    const currentProject = session.projectId ? getProject(session.projectId) : undefined
    if (
      !current ||
      current.cwd !== session.cwd ||
      current.projectId !== session.projectId ||
      hasRemoteSessionOrigin(current) ||
      isRemoteProjectAnchorPath(cwd) ||
      realpathSync(current.cwd) !== cwd
    ) {
      throw new Error('The conversation directory changed')
    }
    if (
      session.projectId &&
      (currentProject?.location.kind !== 'local' ||
        currentProject.location.realPath !== cwd ||
        current.cwdRealPath !== cwd)
    )
      throw new Error('The local project directory changed')
  }
  checkLocalOrigin()
  return {
    run: (command, signal, jobId, onOutput) =>
      createLocalExecution(cwd, shellEnvironment(sessionId, jobId)).run([...BASH, command], {
        cwd,
        beforeExec: checkLocalOrigin,
        ...(onOutput ? { onOutput: (_stream, chunk) => onOutput(chunk) } : {}),
        maxOutputBytes: CHAT_SHELL_MAX_OUTPUT_BYTES,
        signal
      }),
    cleanup: async (jobId) => {
      await terminateOwnedBackgroundProcesses({ sessionId, agentRunId: jobId }).catch(
        () => undefined
      )
    }
  }
}

export function resolveChatShellOrigin(sessionId: string): ChatShellOrigin {
  const session = findPhiSessionById(sessionId)
  if (!session) throw new Error('The conversation is unavailable')
  const target = shellTarget(session)
  return {
    sessionPath: phiOnlySessionPath(sessionId),
    sessionTitle: messageContentTitleText(session.title) || 'Chat',
    run: target.run,
    ...(target.cleanup ? { cleanup: target.cleanup } : {})
  }
}
