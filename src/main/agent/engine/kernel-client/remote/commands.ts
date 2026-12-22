import { posix } from 'node:path'

import { shellQuote } from '../../../wrappers/remote-ssh-session'
import {
  deploymentReadyMarkerCheckCommand,
  deploymentReadyMarkerPath,
  phiKernelReadyMarkerIdentity,
  writeDeploymentReadyMarkerCommand
} from '../../rpc/deployment-ready-marker'
import { deploymentShellFunctions } from '../../rpc/runtime-deployment/remote-commands'
import type { KernelBuildManifestFile, RemoteKernelProfile } from './types'

export interface RemoteKernelPaths {
  readonly root: string
  readonly kernelRoot: string
  readonly directory: string
  readonly executable: string
  readonly native: string
  readonly stagingKernel: string
  readonly stagingNative: string
  readonly readyMarker: string
  readonly home: string
  readonly agentDir: string
}

export function remoteKernelPaths(
  root: string,
  phiVersion: string,
  kernel: KernelBuildManifestFile,
  native: KernelBuildManifestFile,
  homeDirName = 'kernel-home'
): RemoteKernelPaths {
  if (!/^[A-Za-z0-9._-]+$/.test(homeDirName) || homeDirName === '.' || homeDirName === '..') {
    throw new Error(`Invalid remote kernel home directory name: ${homeDirName}`)
  }
  const kernelRoot = posix.join(root, 'kernel')
  const directory = posix.join(kernelRoot, phiVersion, kernel.sha256)
  return {
    root,
    kernelRoot,
    directory,
    executable: posix.join(directory, kernel.name),
    native: posix.join(directory, native.name),
    stagingKernel: posix.join(directory, `.${kernel.name}.${kernel.sha256}.staging`),
    stagingNative: posix.join(directory, `.${native.name}.${native.sha256}.staging`),
    readyMarker: deploymentReadyMarkerPath(directory),
    home: posix.join(root, homeDirName),
    agentDir: posix.join(root, homeDirName, 'agent')
  }
}

/** The compiled kernel and its native addon need GLIBC_2.17 (checked in K0-4 on node3). */
export const GLIBC_MINIMUM_CHECK = `glibc_major=\${glibc_version%%.*}
glibc_rest=\${glibc_version#*.}
glibc_minor=\${glibc_rest%%[!0-9]*}
case "$glibc_major" in ''|*[!0-9]*) fail UNSUPPORTED_PLATFORM "Cannot read the glibc version: $glibc_version" ;; esac
case "$glibc_minor" in ''|*[!0-9]*) fail UNSUPPORTED_PLATFORM "Cannot read the glibc version: $glibc_version" ;; esac
if [ "$glibc_major" -lt 2 ] || { [ "$glibc_major" -eq 2 ] && [ "$glibc_minor" -lt 17 ]; }; then
  fail UNSUPPORTED_PLATFORM "Remote kernel requires glibc 2.17 or newer; detected $glibc_version"
fi`

const SHELL_FUNCTIONS = deploymentShellFunctions('PHI_KERNEL')

function prefix(paths: RemoteKernelPaths): string {
  return `${SHELL_FUNCTIONS}
[ "$(pwd -P)" = ${shellQuote(paths.root)} ] || fail INVALID_ARGUMENT "Runtime root must be canonical and match the host root"`
}

export function probePrepareReuseCommand(
  paths: RemoteKernelPaths,
  phiVersion: string,
  kernel: KernelBuildManifestFile,
  native: KernelBuildManifestFile
): string {
  const requiredKiB = Math.ceil(((kernel.size + native.size) * 2 + 1024 * 1024) / 1024)
  return `${prefix(paths)}
remote_os=$(uname -s 2>/dev/null || true)
remote_arch=$(uname -m 2>/dev/null || true)
[ "$remote_os" = Linux ] || fail UNSUPPORTED_PLATFORM "Remote kernel requires Linux x64 with glibc; detected $remote_os/$remote_arch"
case "$remote_arch" in x86_64|amd64) ;; *) fail UNSUPPORTED_PLATFORM "Remote kernel requires Linux x64 with glibc; detected $remote_os/$remote_arch" ;; esac
glibc_info=$(getconf GNU_LIBC_VERSION 2>/dev/null || true)
case "$glibc_info" in
  glibc\\ *) glibc_version=$(printf '%s' "$glibc_info" | awk '{print $2}') ;;
  *)
    ldd_info=$(ldd --version 2>&1 | sed -n '1p' || true)
    case "$ldd_info" in *musl*|*Musl*|'') fail UNSUPPORTED_PLATFORM "Remote kernel requires glibc" ;; esac
    case "$ldd_info" in *GLIBC*|*glibc*|*GNU*) glibc_version=$(printf '%s' "$ldd_info" | awk '{print $NF}') ;; *) fail UNSUPPORTED_PLATFORM "Remote kernel requires glibc" ;; esac ;;
esac
${GLIBC_MINIMUM_CHECK}
safe_dir ${shellQuote(paths.kernelRoot)}
safe_dir ${shellQuote(posix.join(paths.kernelRoot, phiVersion))}
safe_dir ${shellQuote(paths.directory)}
safe_dir ${shellQuote(paths.home)}
safe_dir ${shellQuote(paths.agentDir)}
chmod 700 ${shellQuote(paths.kernelRoot)} ${shellQuote(posix.join(paths.kernelRoot, phiVersion))} ${shellQuote(paths.directory)} ${shellQuote(paths.home)} ${shellQuote(paths.agentDir)}
printf 'PHI_KERNEL_PROFILE:linux:x64:glibc:%s\\n' "${'$'}{glibc_version:-unknown}"
marker_status=
if [ -f ${shellQuote(paths.executable)} ] && [ ! -L ${shellQuote(paths.executable)} ] && [ -x ${shellQuote(paths.executable)} ] && [ -f ${shellQuote(paths.native)} ] && [ ! -L ${shellQuote(paths.native)} ]; then
  marker_status=$(
${deploymentReadyMarkerCheckCommand(
  paths.readyMarker,
  phiKernelReadyMarkerIdentity(phiVersion, kernel.sha256, native.sha256),
  'PHI_KERNEL_REUSABLE'
)}
  )
fi
if [ "$marker_status" = PHI_KERNEL_REUSABLE ]; then printf 'PHI_KERNEL_REUSABLE\\n'; exit 0; fi
rm -f -- ${shellQuote(paths.readyMarker)} || fail PERMISSION_DENIED "Cannot clear stale kernel ready marker"
command -v sha256sum >/dev/null 2>&1 || command -v shasum >/dev/null 2>&1 || fail REMOTE_COMMAND_FAILED "Server requires sha256sum or shasum"
available=$(df -Pk ${shellQuote(paths.directory)} | awk 'NR==2 {print $4}')
case "$available" in ''|*[!0-9]*) fail REMOTE_COMMAND_FAILED "Cannot determine runtime disk space" ;; esac
[ "$available" -ge ${requiredKiB} ] || fail INSUFFICIENT_SPACE "Runtime root needs ${requiredKiB} KiB free for kernel staging"
printf 'PHI_KERNEL_DEPLOY\\n'`
}

export function activateKernelCommand(
  paths: RemoteKernelPaths,
  phiVersion: string,
  kernel: KernelBuildManifestFile,
  native: KernelBuildManifestFile
): string {
  return `${prefix(paths)}
[ -f ${shellQuote(paths.stagingKernel)} ] && [ ! -L ${shellQuote(paths.stagingKernel)} ] || fail HASH_MISMATCH "Uploaded kernel staging file is missing or not regular"
[ -f ${shellQuote(paths.stagingNative)} ] && [ ! -L ${shellQuote(paths.stagingNative)} ] || fail HASH_MISMATCH "Uploaded native staging file is missing or not regular"
actual_kernel=$(hash_file ${shellQuote(paths.stagingKernel)} | awk '{print $1}')
[ "$actual_kernel" = ${shellQuote(kernel.sha256)} ] || fail HASH_MISMATCH "Uploaded kernel SHA256 does not match its manifest"
actual_native=$(hash_file ${shellQuote(paths.stagingNative)} | awk '{print $1}')
[ "$actual_native" = ${shellQuote(native.sha256)} ] || fail HASH_MISMATCH "Uploaded native SHA256 does not match its manifest"
chmod 700 ${shellQuote(paths.stagingKernel)}
chmod 600 ${shellQuote(paths.stagingNative)}
[ ! -L ${shellQuote(paths.executable)} ] && [ ! -d ${shellQuote(paths.executable)} ] || fail PERMISSION_DENIED "Kernel destination changed during deployment"
[ ! -L ${shellQuote(paths.native)} ] && [ ! -d ${shellQuote(paths.native)} ] || fail PERMISSION_DENIED "Native destination changed during deployment"
mv -f -- ${shellQuote(paths.stagingKernel)} ${shellQuote(paths.executable)}
mv -f -- ${shellQuote(paths.stagingNative)} ${shellQuote(paths.native)}
${writeDeploymentReadyMarkerCommand(
  paths.readyMarker,
  phiKernelReadyMarkerIdentity(phiVersion, kernel.sha256, native.sha256),
  'fail PERMISSION_DENIED'
)}`
}

/**
 * A kernel build changes far more often than its native addon, so an unchanged addon from an
 * earlier build is hard-linked into staging, where the upload's verified reuse finds it.
 */
export function linkPreviousNativeCommand(
  paths: RemoteKernelPaths,
  native: KernelBuildManifestFile
): string {
  const staging = shellQuote(paths.stagingNative)
  return `${prefix(paths)}
[ ! -e ${staging} ] || exit 0
for candidate in ${shellQuote(paths.kernelRoot)}/*/*/${shellQuote(native.name)}; do
  [ "$(dirname -- "$candidate")" != ${shellQuote(paths.directory)} ] || continue
  [ -f "$candidate" ] && [ ! -L "$candidate" ] || continue
  [ "$(wc -c < "$candidate" | tr -d ' ')" = ${native.size} ] || continue
  [ "$(hash_file "$candidate" | awk '{print $1}')" = ${shellQuote(native.sha256)} ] || continue
  ln -- "$candidate" ${staging} && exit 0
done`
}

export function cleanupKernelStagingCommand(paths: RemoteKernelPaths): string {
  return `rm -f -- ${shellQuote(paths.stagingKernel)} ${shellQuote(paths.stagingNative)} ${shellQuote(paths.readyMarker)}`
}

export function parseKernelProbeOutput(output: string): {
  profile: RemoteKernelProfile
  reused: boolean
} {
  const match = output.match(/^PHI_KERNEL_PROFILE:linux:x64:glibc:([^:\r\n]+)$/m)
  if (
    !match ||
    (!output.includes('PHI_KERNEL_REUSABLE') && !output.includes('PHI_KERNEL_DEPLOY'))
  ) {
    throw new Error('Remote kernel probe returned an invalid response.')
  }
  return {
    profile: {
      os: 'linux',
      arch: 'x64',
      libc: 'glibc',
      ...(match[1] === 'unknown' ? {} : { glibcVersion: match[1] })
    },
    reused: output.includes('PHI_KERNEL_REUSABLE')
  }
}

/** An upload in progress, or one another Phi just finished, is younger than this. */
const CLEANUP_MIN_AGE_MINUTES = 60

/**
 * Each kernel build takes about 250 MB on the server. After a new one starts, remove the
 * versions nothing needs: keep the running one, the newest settled one before it (for a
 * rollback or another desktop on an older Phi), any a kernel process still runs from, and any
 * touched recently. Sessions and kernel-home live elsewhere and are never touched.
 */
export function cleanupOldKernelsCommand(
  paths: Pick<RemoteKernelPaths, 'kernelRoot' | 'directory'>,
  procRoot = '/proc'
): string {
  return `kernel_root=${shellQuote(paths.kernelRoot)}
current=${shellQuote(paths.directory)}
[ -d "$kernel_root" ] || exit 0
recent() { [ -n "$(find "$1" -maxdepth 0 -mmin -${CLEANUP_MIN_AGE_MINUTES} 2>/dev/null)" ]; }
running=$(for proc in ${shellQuote(procRoot)}/[0-9]*; do readlink "$proc/exe" 2>/dev/null; done)
previous=$(ls -1dt "$kernel_root"/*/*/ 2>/dev/null | sed 's:/$::' | while IFS= read -r dir; do
  [ "$dir" != "$current" ] || continue
  recent "$dir" && continue
  printf '%s' "$dir"
  break
done)
for dir in "$kernel_root"/*/*; do
  [ -d "$dir" ] && [ ! -L "$dir" ] || continue
  [ "$dir" != "$current" ] && [ "$dir" != "$previous" ] || continue
  name=\${dir##*/}
  [ \${#name} -eq 64 ] || continue
  case "$name" in *[!0-9a-f]*) continue ;; esac
  printf '%s\\n' "$running" | grep -qF -- "$dir/" && continue
  recent "$dir" && continue
  rm -rf -- "$dir" && printf 'removed %s\\n' "$name"
done
exit 0`
}
