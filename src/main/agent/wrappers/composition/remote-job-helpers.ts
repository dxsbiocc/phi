import { relative, sep } from 'node:path'
import { createHash } from 'node:crypto'

import type { RemoteHpcSettings } from '../../../../shared/wrapperRemoteTypes'
import type { RemoteConnectionConfig, RemoteSshSession } from '../remote-ssh-session'
import type { WrapperCompositionEntry } from './discovery'
import type { WrapperProcess, WrapperRunResult } from './executor'
import { remoteSharedBundlesRoot, resolveRemoteOutDir, type RemoteRunLayout } from './remote-config'
import {
  readCapabilityProfile,
  readLatestCapabilityProfileForHost
} from '../../workspace-host/capability-profile-store'
import { getPhiAgentDir } from '../../runtime-paths'
import { remoteTransferHostKey } from '../../transfer'
import type { RemoteHelperReadyMarkerIdentity } from '../../remote-helper-marker'
import { raceWithAbort } from '../../host-requests/missing-tool-prompt'

export interface RemoteBundleTargetLike {
  connection: Pick<RemoteConnectionConfig, 'host'>
  workspaceRoot: string
  agentDir?: string
  hpc?: Pick<RemoteHpcSettings, 'remoteCacheRoot'>
}

export class Control {
  cancelled = false
  detached = false
  private readonly abortController = new AbortController()
  private readonly detachController = new AbortController()
  private wake: (() => void) | undefined
  /** Set once the run is launched; called when cancel is requested. */
  onCancel: (() => void) | undefined
  cancel(): void {
    if (this.cancelled) return
    this.cancelled = true
    this.abortController.abort()
    this.onCancel?.()
    this.wake?.()
  }
  abort(): void {
    this.abortController.abort()
  }
  detach(): void {
    if (this.detached) return
    this.detached = true
    this.detachController.abort()
    this.wake?.()
  }
  get signal(): AbortSignal {
    return this.abortController.signal
  }
  get detachSignal(): AbortSignal {
    return this.detachController.signal
  }
  /** Waits `ms`, or less if cancel/detach arrives. */
  async pause(ms: number): Promise<void> {
    if (this.detached) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const elapsed = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms)
    })
    try {
      await Promise.race([elapsed, new Promise<void>((resolve) => (this.wake = resolve))])
    } finally {
      if (timer) clearTimeout(timer)
      this.wake = undefined
    }
  }
}

export const transferContext = (
  target: RemoteBundleTargetLike
): Readonly<{
  hostKey: string
  workspaceId: string
  helperIdentity?: RemoteHelperReadyMarkerIdentity
}> => {
  const agentDir = target.agentDir ?? getPhiAgentDir()
  const profile =
    readCapabilityProfile(
      { hostAlias: target.connection.host, projectRoot: target.workspaceRoot },
      { agentDir }
    ) ?? readLatestCapabilityProfileForHost(target.connection.host, { agentDir })
  return {
    hostKey: remoteTransferHostKey(target.connection.host),
    workspaceId: createHash('sha256').update(target.workspaceRoot).digest('hex'),
    ...(profile?.helperStatus?.state === 'available' && profile.helperReadyMarker
      ? { helperIdentity: profile.helperReadyMarker }
      : {})
  }
}

export const toProcess = (control: Control, done: Promise<WrapperRunResult>): WrapperProcess => ({
  pid: undefined,
  done,
  cancel: () => control.cancel(),
  detach: () => control.detach()
})

export const componentRelPath = (entry: WrapperCompositionEntry, wrappersRoot: string): string =>
  relative(wrappersRoot, entry.componentDir).split(sep).join('/')

/** Makes `outdir` a remote path; see `resolveRemoteOutDir`. */
export const resolveRemoteParams = (
  entry: WrapperCompositionEntry,
  params: Record<string, unknown>,
  layout: Pick<RemoteRunLayout, 'runDir'>
): Record<string, unknown> =>
  entry.manifest.params.outdir?.kind !== 'output'
    ? { ...params }
    : { ...params, outdir: resolveRemoteOutDir(params.outdir, layout.runDir) }

/** Anchors relative `tests/...` fixture paths in `componentDir` for Nextflow when running from `runDir`. */
export const materializeParamsForNextflow = (
  entry: WrapperCompositionEntry,
  params: Record<string, unknown>,
  componentDir: string
): Record<string, unknown> => {
  const out: Record<string, unknown> = { ...params }
  for (const [key, spec] of Object.entries(entry.manifest.params)) {
    const val = out[key]
    if (spec.kind !== 'output' && typeof val === 'string') {
      const normalized = val.startsWith('./') ? val.slice(2) : val
      if (normalized.startsWith('tests/')) {
        out[key] = `${componentDir}/${normalized}`
      }
    }
  }
  return out
}

/**
 * Resolves the host-level shared read-only bundles directory on the remote host:
 * prefers `hpc.remoteCacheRoot`, then a writable `$HOME/.phi/wrappers/bundles`,
 * falling back to `<workspaceRoot>/wrappers/bundles`.
 */
export async function resolveRemoteBundlesRoot(
  session: RemoteSshSession,
  target: RemoteBundleTargetLike,
  signal?: AbortSignal
): Promise<string> {
  const configured = target.hpc?.remoteCacheRoot?.trim()
  if (
    configured &&
    configured.startsWith('/') &&
    !/[\r\n\0]/.test(configured) &&
    !configured.split('/').includes('..')
  ) {
    return remoteSharedBundlesRoot({
      remoteCacheRoot: configured,
      workspaceRoot: target.workspaceRoot
    })
  }
  try {
    const execPromise = session.exec(
      'if [ -n "$HOME" ] && [ "${HOME#/}" != "$HOME" ]; then mkdir -p "$HOME/.phi/wrappers/bundles" 2>/dev/null && test -w "$HOME/.phi/wrappers/bundles" && printf "PHI_REMOTE_HOME=%s\\n" "$HOME"; fi'
    )
    const probe = signal ? await raceWithAbort(execPromise, signal) : await execPromise
    if (probe.code === 0) {
      const homeLine = probe.stdout
        .split(/\r?\n/)
        .map((line) => /^PHI_REMOTE_HOME=(\/[^\r\n\0]+)$/.exec(line.trim())?.[1])
        .find((home): home is string => Boolean(home))
      if (homeLine) {
        return remoteSharedBundlesRoot({
          remoteHome: homeLine,
          workspaceRoot: target.workspaceRoot
        })
      }
    }
  } catch {
    // fall back to workspaceRoot
  }
  return remoteSharedBundlesRoot({ workspaceRoot: target.workspaceRoot })
}
