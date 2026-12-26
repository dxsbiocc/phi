import { posix, win32 } from 'node:path'

import type { ManagedEcosystemId, ManagedEcosystemResolution } from './managed-env-resolution'

export interface ShimScriptParams {
  readonly shimDir: string
  readonly command: string
  readonly ecosystem: ManagedEcosystemId
  readonly envName: string
  readonly prefix: string
  readonly executablePath: string
  readonly preserveLdLibraryPath?: boolean
  readonly rLibs?: string
  readonly isVenv?: boolean
  /** When false, `PHI_BYPASS_MANAGED_SHIMS=1` in the command is ignored (§2.2). Defaults to true for legacy callers. */
  readonly allowHostBypass?: boolean
}

function posixQuote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'"
}

function windowsBatchValue(value: string): string {
  return value.replaceAll('"', '').replaceAll('%', '%%')
}

function sanitizeCommentValue(value: string): string {
  return value.replace(/[\r\n\0]+/g, ' ')
}

export function buildPosixShimScript(params: ShimScriptParams): string {
  const {
    shimDir,
    command,
    ecosystem,
    envName,
    prefix,
    executablePath,
    preserveLdLibraryPath,
    rLibs,
    isVenv,
    allowHostBypass = true
  } = params
  const prefixBin = posix.join(prefix, 'bin')
  const bypassLines = allowHostBypass
    ? [
        'if [ "${PHI_BYPASS_MANAGED_SHIMS:-0}" = "1" ]; then',
        '  export PATH="$_PHI_SHIM_BASE_PATH"',
        '  if [ -z "${LD_LIBRARY_PATH+x}" ] && [ -n "${_PHI_SHIM_BASE_LD_LIBRARY_PATH+x}" ]; then',
        '    export LD_LIBRARY_PATH="$_PHI_SHIM_BASE_LD_LIBRARY_PATH"',
        '  fi',
        '  if [ -z "${DYLD_LIBRARY_PATH+x}" ] && [ -n "${_PHI_SHIM_BASE_DYLD_LIBRARY_PATH+x}" ]; then',
        '    export DYLD_LIBRARY_PATH="$_PHI_SHIM_BASE_DYLD_LIBRARY_PATH"',
        '  fi',
        `  exec ${posixQuote(command)} "$@"`,
        'fi'
      ]
    : ['unset PHI_BYPASS_MANAGED_SHIMS']
  const ldLines = preserveLdLibraryPath
    ? [
        '# preserve host/module LD_LIBRARY_PATH for explicit external GPU/HPC binding',
        'if [ -z "${LD_LIBRARY_PATH+x}" ] && [ -n "${_PHI_SHIM_BASE_LD_LIBRARY_PATH+x}" ]; then',
        '  export LD_LIBRARY_PATH="$_PHI_SHIM_BASE_LD_LIBRARY_PATH"',
        'fi',
        'if [ -z "${DYLD_LIBRARY_PATH+x}" ] && [ -n "${_PHI_SHIM_BASE_DYLD_LIBRARY_PATH+x}" ]; then',
        '  export DYLD_LIBRARY_PATH="$_PHI_SHIM_BASE_DYLD_LIBRARY_PATH"',
        'fi'
      ]
    : ['unset LD_LIBRARY_PATH DYLD_LIBRARY_PATH']
  const envExports = isVenv
    ? [`export VIRTUAL_ENV=${posixQuote(prefix)}`]
    : [
        `export CONDA_PREFIX=${posixQuote(prefix)}`,
        `export CONDA_DEFAULT_ENV=${posixQuote(sanitizeCommentValue(envName))}`
      ]

  const rExports =
    ecosystem === 'r' && rLibs
      ? [`export R_LIBS=${posixQuote(rLibs)}`, "export R_LIBS_USER=''", "export R_LIBS_SITE=''"]
      : []

  return (
    [
      '#!/bin/sh',
      `# phi-managed-shim: ${sanitizeCommentValue(ecosystem)}:${sanitizeCommentValue(envName)}`,
      'if [ -z "${_PHI_SHIM_BASE_PATH+x}" ]; then',
      '  _phi_base=""',
      '  _phi_old_ifs="$IFS"',
      '  set -f',
      '  IFS=":"',
      '  for _phi_p in $PATH; do',
      `    [ "$_phi_p" = ${posixQuote(shimDir)} ] && continue`,
      '    if [ -z "$_phi_base" ]; then _phi_base="$_phi_p"; else _phi_base="$_phi_base:$_phi_p"; fi',
      '  done',
      '  IFS="$_phi_old_ifs"',
      '  set +f',
      '  export _PHI_SHIM_BASE_PATH="$_phi_base"',
      'fi',
      'if [ -z "${_PHI_SHIM_LD_SAVED+x}" ]; then',
      '  export _PHI_SHIM_LD_SAVED=1',
      '  if [ -n "${LD_LIBRARY_PATH+x}" ]; then export _PHI_SHIM_BASE_LD_LIBRARY_PATH="$LD_LIBRARY_PATH"; fi',
      '  if [ -n "${DYLD_LIBRARY_PATH+x}" ]; then export _PHI_SHIM_BASE_DYLD_LIBRARY_PATH="$DYLD_LIBRARY_PATH"; fi',
      'fi',
      ...bypassLines,
      'unset PYTHONHOME PYTHONPATH PYTHONSTARTUP PYTHONUSERBASE VIRTUAL_ENV',
      'unset CONDA_PREFIX CONDA_DEFAULT_ENV CONDA_SHLVL MAMBA_ROOT_PREFIX',
      'unset R_HOME R_LIBS R_LIBS_USER R_LIBS_SITE R_PROFILE_USER R_ENVIRON_USER',
      ...ldLines,
      ...envExports,
      ...rExports,
      'export PYTHONNOUSERSITE=1',
      `export PATH=${posixQuote(`${shimDir}:${prefixBin}`)}` +
        '"${_PHI_SHIM_BASE_PATH:+:$_PHI_SHIM_BASE_PATH}"',
      `exec ${posixQuote(executablePath)} "$@"`
    ].join('\n') + '\n'
  )
}

export function buildWindowsShimScript(params: ShimScriptParams): string {
  const {
    shimDir,
    command,
    ecosystem,
    envName,
    prefix,
    executablePath,
    rLibs,
    isVenv,
    allowHostBypass = true
  } = params
  const safeShimDir = windowsBatchValue(shimDir)
  const safePrefix = windowsBatchValue(prefix)
  const safeEnvName = windowsBatchValue(sanitizeCommentValue(envName))
  const safeEcosystem = sanitizeCommentValue(ecosystem)
  const safeCommand = windowsBatchValue(command)
  const safeExec = windowsBatchValue(executablePath)
  const bypassJump = allowHostBypass
    ? [
        'set "_phi_bypass=%PHI_BYPASS_MANAGED_SHIMS%"',
        'if defined _phi_bypass if "%_phi_bypass:"=%"=="1" goto :phi_bypass'
      ]
    : ['set "PHI_BYPASS_MANAGED_SHIMS="']
  const bypassTarget = allowHostBypass
    ? [
        ':phi_bypass',
        'set "PATH=%_PHI_SHIM_BASE_PATH%"',
        `"${safeCommand}" %*`,
        'exit /b %ERRORLEVEL%'
      ]
    : []
  const prefixPaths = [
    safePrefix,
    windowsBatchValue(win32.join(prefix, 'Scripts')),
    windowsBatchValue(win32.join(prefix, 'Library', 'bin')),
    windowsBatchValue(win32.join(prefix, 'bin', 'x64')),
    windowsBatchValue(win32.join(prefix, 'bin')),
    windowsBatchValue(win32.join(prefix, 'lib', 'R', 'bin', 'x64')),
    windowsBatchValue(win32.join(prefix, 'lib', 'R', 'bin'))
  ].join(';')
  const shimStripLines = shimDir.includes('%')
    ? [
        `set "_phi_shim=${safeShimDir}"`,
        'setlocal EnableDelayedExpansion',
        'for /f delims^=^ eol^= %%S in ("!_phi_shim!") do (',
        '  set "_phi_tmp=!_phi_tmp:;%%S;=;!"',
        '  set "_phi_tmp=!_phi_tmp:;%%S;=;!"',
        ')',
        'for /f delims^=^ eol^= %%T in ("!_phi_tmp!") do (',
        '  endlocal',
        '  set "_phi_tmp=%%T"',
        ')'
      ]
    : [
        `set "_phi_tmp=%_phi_tmp:;${safeShimDir};=;%"`,
        `set "_phi_tmp=%_phi_tmp:;${safeShimDir};=;%"`
      ]
  const envExports = isVenv
    ? [`set "VIRTUAL_ENV=${safePrefix}"`]
    : [`set "CONDA_PREFIX=${safePrefix}"`, `set "CONDA_DEFAULT_ENV=${safeEnvName}"`]
  const rExports = ecosystem === 'r' && rLibs ? [`set "R_LIBS=${windowsBatchValue(rLibs)}"`] : []
  return (
    [
      '@echo off',
      `rem phi-managed-shim: ${safeEcosystem}:${safeEnvName}`,
      'setlocal DisableDelayedExpansion',
      'if not defined _PHI_SHIM_BASE_PATH if defined PATH set "_PHI_SHIM_BASE_PATH=%PATH%"',
      'if not defined _PHI_SHIM_BASE_PATH goto :phi_after_base',
      'set "_phi_tmp=;%_PHI_SHIM_BASE_PATH%;"',
      ...shimStripLines,
      'if "%_phi_tmp:"=%"==";" set "_PHI_SHIM_BASE_PATH=" & goto :phi_after_base',
      'set "_PHI_SHIM_BASE_PATH=%_phi_tmp:~1,-1%"',
      ':phi_after_base',
      ...bypassJump,
      'set "PYTHONHOME="',
      'set "PYTHONPATH="',
      'set "PYTHONSTARTUP="',
      'set "PYTHONUSERBASE="',
      'set "VIRTUAL_ENV="',
      'set "CONDA_PREFIX="',
      'set "CONDA_DEFAULT_ENV="',
      'set "CONDA_SHLVL="',
      'set "MAMBA_ROOT_PREFIX="',
      'set "R_HOME="',
      'set "R_LIBS="',
      'set "R_LIBS_USER="',
      'set "R_LIBS_SITE="',
      'set "R_PROFILE_USER="',
      'set "R_ENVIRON_USER="',
      ...envExports,
      ...rExports,
      'set "PYTHONNOUSERSITE=1"',
      'if not defined _PHI_SHIM_BASE_PATH goto :phi_path_nobase',
      `set "PATH=${safeShimDir};${prefixPaths};%_PHI_SHIM_BASE_PATH%"`,
      'goto :phi_exec',
      ':phi_path_nobase',
      `set "PATH=${safeShimDir};${prefixPaths}"`,
      ':phi_exec',
      `"${safeExec}" %*`,
      'exit /b %ERRORLEVEL%',
      ...bypassTarget
    ].join('\r\n') + '\r\n'
  )
}

const PRIMARY_COMMAND_BY_ECOSYSTEM: Readonly<Record<ManagedEcosystemId, string>> = {
  python: 'python3',
  r: 'Rscript'
}

export function formatManagedRuntimeEnvironmentsBlock(
  resolutions: readonly ManagedEcosystemResolution[]
): string {
  const lines = resolutions.map((res) => {
    const primary = PRIMARY_COMMAND_BY_ECOSYSTEM[res.ecosystem] ?? res.ecosystem
    const fallbackNote = res.unavailableExternalBinding
      ? ` (external binding ${res.unavailableExternalBinding.prefix} unavailable on this host; fell back)`
      : ''
    const lockNote = res.lockSha256 ? ` [lock:${res.lockSha256.slice(0, 12)}]` : ''
    if (res.conflict) {
      return `- ${primary} -> CONFLICT (${res.conflict.kind}: ${res.conflict.message}; ${res.conflict.recoveryHint})`
    }
    if (res.source === 'locked' && res.envName) {
      return `- ${primary} -> locked (${res.envName}${res.prefix ? `: ${res.prefix}` : ''})${lockNote}`
    }
    if (res.source === 'local_extension' && res.envName) {
      return `- ${primary} -> run-local extension (${res.envName}${res.prefix ? `: ${res.prefix}` : ''})${lockNote}`
    }
    if (res.source === 'session_default' && res.envName) {
      return `- ${primary} -> session default (${res.envName}${res.prefix ? `: ${res.prefix}` : ''})${lockNote}`
    }
    if (res.source === 'external' && res.envName && res.prefix) {
      const ldNote = res.preserveLdLibraryPath ? ' [LD_LIBRARY_PATH preserved]' : ''
      return `- ${primary} -> external bound (${res.envName}: ${res.prefix})${ldNote}${lockNote}`
    }
    if (res.source === 'project' && res.envName) {
      return `- ${primary} -> project managed (${res.envName})${lockNote}${fallbackNote}`
    }
    if (res.source === 'managed' && res.envName) {
      return `- ${primary} -> managed (${res.envName})${lockNote}${fallbackNote}`
    }
    return `- ${primary} -> host (no project-bound ${res.baseName} yet; call \`env_diagnose(topic="managed", package="<pkg>")\` to check existing managed envs or \`env_request\` to bind/provision)${fallbackNote}`
  })
  return [
    '<phi_runtime_environments>',
    'Managed-first command routing is active for main-session bash:',
    ...lines,
    'Invoke `python3` and `Rscript` directly (never hardcode `/usr/bin/python3` or `/usr/local/bin/Rscript`) so Phi automatically routes each ecosystem to its isolated bound/managed environment without cross-ecosystem library conflicts. When an ecosystem is `external bound`, use it directly without rebuilding large CUDA/HPC dependencies; when packages are missing in a managed env, use `env_request` / `env_build` instead of host `pip`/`conda`/`install.packages`.',
    '</phi_runtime_environments>'
  ].join('\n')
}
