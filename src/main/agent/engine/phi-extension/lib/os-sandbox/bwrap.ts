import { spawnSync } from 'node:child_process'
import { readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { posixShellQuote } from '../process-ownership-headers'
import { wrapPosixSandboxCommand } from './seatbelt'
import type { OsSandboxPolicy, OsSandboxProbeResult, WrappedSandboxCommand } from './types'

export const LINUX_BWRAP_BIN = 'bwrap'

const GPU_DEVICE_NAME_RE = /^(?:nvidia(?:\d+|ctl|-uvm|-uvm-tools|-modeset|-caps)|dri|kfd)$/

export type BwrapPathKind = 'dir' | 'file' | 'missing'

export type BwrapPathClassifier = (target: string) => BwrapPathKind

/**
 * Discovers Linux GPU/accelerator device nodes (NVIDIA CUDA, AMD ROCm, DRI)
 * so scientific workloads (`nvidia-smi`, PyTorch, AlphaFold, scVI) keep GPU
 * access inside `bwrap --dev /dev` without ever exposing disk or memory devices.
 */
export function collectLinuxGpuDevicePaths(devDir = '/dev'): string[] {
  try {
    return readdirSync(devDir)
      .filter((name) => GPU_DEVICE_NAME_RE.test(name))
      .sort()
      .map((name) => join(devDir, name))
  } catch {
    return []
  }
}

export function defaultBwrapPathClassifier(target: string): BwrapPathKind {
  try {
    // Follow symlinks so symlinked directories (e.g. ~/.ssh -> /nfs/.../.ssh)
    // are still classified as 'dir' and masked with --tmpfs / mounted with --bind.
    // Dangling symlinks throw ENOENT and safely classify as 'missing'.
    const stat = statSync(target)
    if (stat.isDirectory()) return 'dir'
    if (stat.isFile()) return 'file'
    return 'missing'
  } catch {
    return 'missing'
  }
}

/**
 * Builds the `bwrap` argument list for a given `OsSandboxPolicy`.
 *
 * Mount order is security-critical (later mounts override earlier ones):
 * 1. `--ro-bind / /`, `--dev /dev`, `--proc /proc`
 * 2. `--bind` for existing writable roots (`cwd`, `/tmp`, `extraAllowedWriteRoots`)
 * 3. `--ro-bind-try` for `deniedWriteRoots` (managed runtime, shared reference stores)
 * 4. `--tmpfs` for existing sensitive directories (`~/.ssh`, `~/.aws`, `~/.phi/sessions`)
 * 5. `--ro-bind /dev/null` for existing sensitive files (`~/.phi/auth.json`, `~/.netrc`)
 */
function appendBwrapWritableMounts(
  args: string[],
  policy: OsSandboxPolicy,
  classifyPath: BwrapPathClassifier
): void {
  for (const root of policy.writableRoots) {
    const kind = classifyPath(root)
    if (kind === 'dir' || kind === 'file') {
      const bindFlag = root === policy.cwd ? '--bind' : '--bind-try'
      args.push(bindFlag, root, root)
    }
  }
  for (const root of policy.deniedWriteRoots) {
    args.push('--ro-bind-try', root, root)
  }
}

function appendBwrapSensitiveMasks(
  args: string[],
  policy: OsSandboxPolicy,
  classifyPath: BwrapPathClassifier
): void {
  for (const dir of policy.deniedReadDirs) {
    if (classifyPath(dir) === 'dir') {
      args.push('--tmpfs', dir)
    }
  }
  for (const file of policy.deniedReadFiles) {
    if (classifyPath(file) === 'file') {
      args.push('--ro-bind-try', '/dev/null', file)
    }
  }
}

export function buildBwrapArgs(
  policy: OsSandboxPolicy,
  classifyPath: BwrapPathClassifier = defaultBwrapPathClassifier,
  gpuDevicePaths: readonly string[] = process.platform === 'linux'
    ? collectLinuxGpuDevicePaths()
    : [],
  effectiveCwd?: string
): string[] {
  const args: string[] = ['--ro-bind', '/', '/', '--dev', '/dev']

  for (const devPath of gpuDevicePaths) {
    args.push('--dev-bind-try', devPath, devPath)
  }

  args.push('--proc', '/proc')
  appendBwrapWritableMounts(args, policy, classifyPath)
  appendBwrapSensitiveMasks(args, policy, classifyPath)

  if (!policy.allowNetwork) {
    args.push('--unshare-net')
  }

  args.push('--die-with-parent')

  const targetCwd = effectiveCwd ?? policy.cwd
  if (classifyPath(targetCwd) === 'dir') {
    args.push('--chdir', targetCwd)
  }

  return args
}

export function compileBwrapCommandPrefix(
  policy: OsSandboxPolicy,
  classifyPath: BwrapPathClassifier = defaultBwrapPathClassifier,
  bwrapBin: string = LINUX_BWRAP_BIN,
  effectiveCwd?: string
): string {
  const args = buildBwrapArgs(policy, classifyPath, undefined, effectiveCwd)
  const quotedArgs = args.map((arg) => posixShellQuote(arg)).join(' ')
  return `${posixShellQuote(bwrapBin)} ${quotedArgs} -- /bin/bash -c`
}

export function probeBwrap(
  platform: NodeJS.Platform = process.platform,
  bwrapBin: string = LINUX_BWRAP_BIN
): OsSandboxProbeResult {
  if (platform !== 'linux') {
    return { backend: 'none', available: false, reason: 'not-linux' }
  }
  const probe = spawnSync(
    bwrapBin,
    [
      '--ro-bind',
      '/',
      '/',
      '--dev',
      '/dev',
      '--proc',
      '/proc',
      '--die-with-parent',
      '--',
      '/bin/bash',
      '-c',
      'echo ok'
    ],
    {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'pipe']
    }
  )
  if (probe.status === 0 && (probe.stdout ?? '').trim() === 'ok') {
    return { backend: 'bwrap', available: true }
  }
  return {
    backend: 'none',
    available: false,
    reason: 'bwrap-unavailable-or-no-userns'
  }
}

export function wrapBwrapCommand(command: string, compiledPrefix: string): WrappedSandboxCommand {
  return wrapPosixSandboxCommand(compiledPrefix, command, 'bwrap')
}
