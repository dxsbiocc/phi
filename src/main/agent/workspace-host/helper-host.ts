import { posix } from 'node:path'

import { isRemotePathInside } from '../remote-path-containment'
import { shellQuote, type RemoteSshSession } from '../wrappers/remote-ssh-session'
import { HelperRpcCancelledError, HelperRpcClient, type HelperRpcClientOptions } from './helper-rpc'
import { WORKSPACE_ATOMIC_WRITE_MAX_BYTES, WorkspaceHostError } from './types'
import type {
  AtomicWriteOptions,
  AtomicWriteResult,
  BackgroundProcessHandle,
  BackgroundProcessState,
  CommandResult,
  GlobOptions,
  HostCapabilityProfile,
  HostCommand,
  ListOptions,
  ListResult,
  ReadRangeOptions,
  ReadRangeResult,
  RemoveOptions,
  RunCommandOptions,
  StatOptions,
  WorkspaceContent,
  WorkspaceHost,
  WorkspaceStat
} from './types'

const DEFAULT_HELPER_RPC_TIMEOUT_MS = 60_000
const HELPER_LARGE_FS_RPC_TIMEOUT_MS = 5 * 60_000

type HelperHostRpcOptions = Pick<
  HelperRpcClientOptions,
  'maxFrameBytes' | 'defaultTimeoutMs' | 'cancelTimeoutMs'
>

type HelperStdioProcess = Awaited<ReturnType<NonNullable<RemoteSshSession['openStdio']>>>

export interface HelperWorkspaceHostInit {
  session: RemoteSshSession
  process: HelperStdioProcess
  profile: HostCapabilityProfile
  glob: WorkspaceHost['fs']['glob']
  onDisconnect?: (error: Error) => void
  roots: { remoteRoot: string; canonicalRoot: string }
  rpcOptions?: HelperHostRpcOptions
}

type HelperWorkspaceHostLegacyArgs = [
  session: RemoteSshSession,
  process: HelperStdioProcess,
  profile: HostCapabilityProfile,
  glob: WorkspaceHost['fs']['glob'],
  onDisconnect: ((error: Error) => void) | undefined,
  roots: { remoteRoot: string; canonicalRoot: string },
  rpcOptions?: HelperHostRpcOptions
]

function normalizeHostInit(
  args: [HelperWorkspaceHostInit] | HelperWorkspaceHostLegacyArgs
): HelperWorkspaceHostInit {
  if (args.length === 1) return args[0]
  const [session, process, profile, glob, onDisconnect, roots, rpcOptions] = args
  return { session, process, profile, glob, onDisconnect, roots, rpcOptions }
}

interface HelperProcessOptions {
  session: RemoteSshSession
  remotePath: string
  remoteRoot: string
  root: string
  profile: HostCapabilityProfile
  glob: WorkspaceHost['fs']['glob']
  onDisconnect?: (error: Error) => void
  rpcOptions?: HelperHostRpcOptions
}

interface EncodedReadRange extends Omit<ReadRangeResult, 'content'> {
  content: string
}

interface SpawnResult {
  handleId: string
  pid: number
}

interface HelperBackgroundState extends BackgroundProcessState {
  pid: number
}

function commandParams(
  command: HostCommand,
  options: RunCommandOptions,
  cwd: string
): Record<string, unknown> {
  return {
    command: [...command],
    cwd,
    ...(options.env ? { env: { ...options.env } } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.maxOutputBytes !== undefined ? { maxOutputBytes: options.maxOutputBytes } : {})
  }
}

export function mapHelperWorkspacePath(
  path: string,
  remoteRoot: string,
  canonicalRoot: string
): string {
  if (
    !path ||
    path.includes('\0') ||
    path.includes('\uFFFD') ||
    /^ssh:\/\//i.test(path) ||
    path.startsWith('~/') ||
    path.split('/').includes('..')
  ) {
    throw new WorkspaceHostError('path is outside the workspace root', 'PATH_OUTSIDE_ROOT')
  }
  if (!posix.isAbsolute(path)) return path
  const normalized = posix.normalize(path)
  if (isRemotePathInside(canonicalRoot, normalized)) return normalized
  if (isRemotePathInside(remoteRoot, normalized)) {
    return posix.join(canonicalRoot, posix.relative(remoteRoot, normalized))
  }
  throw new WorkspaceHostError('path is outside the workspace root', 'PATH_OUTSIDE_ROOT')
}

function encodedContent(content: WorkspaceContent): string {
  const byteLength = typeof content === 'string' ? Buffer.byteLength(content) : content.byteLength
  if (byteLength > WORKSPACE_ATOMIC_WRITE_MAX_BYTES) {
    throw new WorkspaceHostError(
      'workspace atomic writes are limited to 25 MiB',
      'INVALID_ARGUMENT'
    )
  }
  const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content)
  return bytes.toString('base64')
}

function decodeContent(content: string): Buffer {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(content)) {
    throw new Error('remote helper returned invalid base64 content')
  }
  return Buffer.from(content, 'base64')
}

export class HelperWorkspaceHost implements WorkspaceHost {
  readonly fs: WorkspaceHost['fs']
  readonly exec: WorkspaceHost['exec']
  private readonly session: RemoteSshSession
  private readonly profile: HostCapabilityProfile
  private readonly roots: { remoteRoot: string; canonicalRoot: string }
  private readonly client: HelperRpcClient
  private readonly largeFsRpcTimeoutMs?: number

  constructor(init: HelperWorkspaceHostInit)
  constructor(...args: HelperWorkspaceHostLegacyArgs)
  constructor(...args: [HelperWorkspaceHostInit] | HelperWorkspaceHostLegacyArgs) {
    const init = normalizeHostInit(args)
    this.session = init.session
    this.profile = init.profile
    this.roots = init.roots
    this.largeFsRpcTimeoutMs =
      init.rpcOptions?.defaultTimeoutMs === undefined ? HELPER_LARGE_FS_RPC_TIMEOUT_MS : undefined
    this.client = new HelperRpcClient(init.process, {
      ...init.rpcOptions,
      defaultTimeoutMs: init.rpcOptions?.defaultTimeoutMs ?? DEFAULT_HELPER_RPC_TIMEOUT_MS,
      onDisconnect: init.onDisconnect
    })
    this.fs = this.fileSystem(init.glob)
    this.exec = this.execution()
  }

  capabilities(): HostCapabilityProfile {
    return this.profile
  }

  async close(): Promise<void> {
    await this.client.close().catch(() => undefined)
    await this.session.close()
  }

  private fileSystem(glob: WorkspaceHost['fs']['glob']): WorkspaceHost['fs'] {
    const path = (value: string): string =>
      mapHelperWorkspacePath(value, this.roots.remoteRoot, this.roots.canonicalRoot)
    return {
      glob: (pattern: string, options?: GlobOptions) => glob(pattern, options),
      stat: (value: string, options: StatOptions = {}) =>
        this.client.request<WorkspaceStat>('fs.stat', { path: path(value), ...options }),
      list: (value: string, options: ListOptions = {}) =>
        this.client.request<ListResult>('fs.list', { path: path(value), ...options }),
      readRange: async (value: string, options: ReadRangeOptions) => {
        const result = await this.client.request<EncodedReadRange>('fs.readRange', {
          path: path(value),
          ...options
        })
        return { ...result, content: decodeContent(result.content) }
      },
      writeAtomic: (value: string, content: WorkspaceContent, options: AtomicWriteOptions = {}) => {
        if (options.ifAbsent && options.expectedHash !== undefined) {
          throw new WorkspaceHostError(
            'expectedHash and ifAbsent cannot be combined',
            'INVALID_ARGUMENT'
          )
        }
        return this.client
          .request<AtomicWriteResult>(
            'fs.writeAtomic',
            {
              path: path(value),
              content: encodedContent(content),
              ...(options.expectedHash !== undefined ? { expectedHash: options.expectedHash } : {}),
              ...(options.ifAbsent ? { ifAbsent: true } : {})
            },
            this.largeFsRpcTimeoutMs !== undefined
              ? { timeoutMs: this.largeFsRpcTimeoutMs }
              : undefined
          )
          .catch((error: unknown) => {
            if (
              options.ifAbsent &&
              error instanceof WorkspaceHostError &&
              error.code === 'INVALID_ARGUMENT' &&
              /unknown field ["']ifAbsent["']/.test(error.message)
            ) {
              throw new WorkspaceHostError(
                'remote helper does not support create-only atomic writes; update it or use the pure SSH fallback',
                'INVALID_ARGUMENT'
              )
            }
            throw error
          })
      },
      mkdirp: async (value: string) => {
        await this.client.request('fs.mkdirp', { path: path(value) })
      },
      remove: async (value: string, options: RemoveOptions = {}) => {
        await this.client.request(
          'fs.remove',
          { path: path(value), ...options },
          options.recursive === true && this.largeFsRpcTimeoutMs !== undefined
            ? { timeoutMs: this.largeFsRpcTimeoutMs }
            : undefined
        )
      }
    }
  }

  private execution(): WorkspaceHost['exec'] {
    return {
      run: async (command, options) => {
        let submitted = false
        try {
          options.signal?.throwIfAborted()
          options.beforeExec?.()
          options.signal?.throwIfAborted()
          const params = commandParams(command, options, this.path(options.cwd))
          submitted = true
          return await this.client.request<CommandResult>('exec.run', params, {
            signal: options.signal,
            cancellable: true,
            timeoutMs: null
          })
        } catch (error) {
          if (
            (!submitted && options.signal?.aborted && error === options.signal.reason) ||
            (error instanceof HelperRpcCancelledError && error.stage === 'before-send')
          )
            return {
              stdout: '',
              stderr: '',
              code: null,
              signal: 'SIGTERM',
              truncated: false,
              terminationReason: 'cancelled'
            }
          throw error
        }
      },
      spawnBackground: async (command, options) => {
        options.signal?.throwIfAborted()
        options.beforeExec?.()
        options.signal?.throwIfAborted()
        const params = commandParams(command, options, this.path(options.cwd))
        options.signal?.throwIfAborted()
        const spawned = await this.spawnBackgroundWithAbortCleanup(params, options.signal)
        return this.backgroundHandle(spawned)
      }
    }
  }

  private spawnBackgroundWithAbortCleanup(
    params: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<SpawnResult> {
    const rpc = this.client.request<SpawnResult>('exec.spawnBackground', params)
    if (!signal) return rpc
    let aborted = false
    void rpc.then(
      (result) => {
        if (aborted && result?.handleId) {
          void this.client
            .request('exec.terminate', { handleId: result.handleId })
            .catch(() => undefined)
        }
      },
      () => undefined
    )
    return new Promise<SpawnResult>((resolve, reject) => {
      let settled = false
      const onAbort = (): void => {
        if (settled) return
        settled = true
        aborted = true
        reject(new HelperRpcCancelledError('in-flight', signal.reason))
      }
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
      rpc.then(
        (result) => {
          if (settled) return
          settled = true
          signal.removeEventListener('abort', onAbort)
          resolve(result)
        },
        (error: unknown) => {
          if (settled) return
          settled = true
          signal.removeEventListener('abort', onAbort)
          reject(error)
        }
      )
    })
  }

  private path(value: string): string {
    return mapHelperWorkspacePath(value, this.roots.remoteRoot, this.roots.canonicalRoot)
  }

  private backgroundHandle(spawned: SpawnResult): BackgroundProcessHandle {
    return {
      pid: spawned.pid,
      query: () =>
        this.client.request<HelperBackgroundState>('exec.backgroundStatus', {
          handleId: spawned.handleId
        }),
      terminate: () =>
        this.client.request<CommandResult>('exec.terminate', { handleId: spawned.handleId })
    }
  }
}

export async function openHelperWorkspaceHost(
  options: HelperProcessOptions
): Promise<HelperWorkspaceHost> {
  if (!options.session.openStdio) throw new Error('SSH transport does not support helper stdio')
  const command = `${shellQuote(options.remotePath)} serve --root ${shellQuote(options.root)}`
  const process = await options.session.openStdio(command)
  return new HelperWorkspaceHost({
    session: options.session,
    process,
    profile: options.profile,
    glob: options.glob,
    onDisconnect: options.onDisconnect,
    roots: { remoteRoot: options.remoteRoot, canonicalRoot: options.root },
    rpcOptions: options.rpcOptions
  })
}
