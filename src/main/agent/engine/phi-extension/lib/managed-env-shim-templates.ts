import { join } from 'node:path'

import type { ManagedEcosystemId, ManagedEcosystemResolution } from './managed-env-shims'

export interface ShimScriptParams {
  readonly shimDir: string
  readonly command: string
  readonly ecosystem: ManagedEcosystemId
  readonly envName: string
  readonly prefix: string
  readonly executablePath: string
  readonly preserveLdLibraryPath?: boolean
}

function posixQuote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'"
}

export function buildPosixShimScript(params: ShimScriptParams): string {
  const { shimDir, command, ecosystem, envName, prefix, executablePath, preserveLdLibraryPath } =
    params
  const prefixBin = join(prefix, 'bin')
  const ldUnsetLine = preserveLdLibraryPath
    ? '# preserve host/module LD_LIBRARY_PATH for explicit external GPU/HPC binding'
    : 'unset LD_LIBRARY_PATH DYLD_LIBRARY_PATH'

  return (
    [
      '#!/bin/sh',
      `# phi-managed-shim: ${ecosystem}:${envName}`,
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
      'if [ "${PHI_BYPASS_MANAGED_SHIMS:-0}" = "1" ]; then',
      '  export PATH="$_PHI_SHIM_BASE_PATH"',
      `  exec ${posixQuote(command)} "$@"`,
      'fi',
      'unset PYTHONHOME PYTHONPATH PYTHONSTARTUP PYTHONUSERBASE VIRTUAL_ENV',
      'unset CONDA_PREFIX CONDA_DEFAULT_ENV CONDA_SHLVL MAMBA_ROOT_PREFIX',
      'unset R_HOME R_LIBS R_LIBS_USER R_LIBS_SITE R_PROFILE_USER R_ENVIRON_USER',
      ldUnsetLine,
      `export CONDA_PREFIX=${posixQuote(prefix)}`,
      `export CONDA_DEFAULT_ENV=${posixQuote(envName)}`,
      'export PYTHONNOUSERSITE=1',
      `export PATH=${posixQuote(`${shimDir}:${prefixBin}`)}` +
        '"${_PHI_SHIM_BASE_PATH:+:$_PHI_SHIM_BASE_PATH}"',
      `exec ${posixQuote(executablePath)} "$@"`
    ].join('\n') + '\n'
  )
}

export function buildWindowsShimScript(params: ShimScriptParams): string {
  const { shimDir, command, ecosystem, envName, prefix, executablePath } = params
  const prefixPaths = [
    prefix,
    join(prefix, 'Scripts'),
    join(prefix, 'Library', 'bin'),
    join(prefix, 'lib', 'R', 'bin', 'x64')
  ].join(';')
  return (
    [
      '@echo off',
      `rem phi-managed-shim: ${ecosystem}:${envName}`,
      'setlocal',
      'if not defined _PHI_SHIM_BASE_PATH (',
      `  set "_PHI_SHIM_BASE_PATH=%PATH:${shimDir};=%"`,
      ')',
      'if "%PHI_BYPASS_MANAGED_SHIMS%"=="1" (',
      '  set "PATH=%_PHI_SHIM_BASE_PATH%"',
      `  "${command}" %*`,
      '  exit /b %ERRORLEVEL%',
      ')',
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
      `set "CONDA_PREFIX=${prefix}"`,
      `set "CONDA_DEFAULT_ENV=${envName}"`,
      'set "PYTHONNOUSERSITE=1"',
      `set "PATH=${shimDir};${prefixPaths};%_PHI_SHIM_BASE_PATH%"`,
      `"${executablePath}" %*`,
      'exit /b %ERRORLEVEL%'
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
    if (res.source === 'external' && res.envName && res.prefix) {
      const ldNote = res.preserveLdLibraryPath ? ' [LD_LIBRARY_PATH preserved]' : ''
      return `- ${primary} -> external bound (${res.envName}: ${res.prefix})${ldNote}`
    }
    if (res.source === 'project' && res.envName) {
      return `- ${primary} -> project managed (${res.envName})${fallbackNote}`
    }
    if (res.source === 'managed' && res.envName) {
      return `- ${primary} -> managed (${res.envName})${fallbackNote}`
    }
    return `- ${primary} -> host (managed ${res.baseName} not installed)${fallbackNote}`
  })
  return [
    '<phi_runtime_environments>',
    'Managed-first command routing is active for main-session bash:',
    ...lines,
    'Invoke `python3` and `Rscript` directly (never hardcode `/usr/bin/python3` or `/usr/local/bin/Rscript`) so Phi automatically routes each ecosystem to its isolated bound/managed environment without cross-ecosystem library conflicts. When an ecosystem is `external bound`, use it directly without rebuilding large CUDA/HPC dependencies; when packages are missing in a managed env, use `env_request` / `env_build` instead of host `pip`/`conda`/`install.packages`.',
    '</phi_runtime_environments>'
  ].join('\n')
}
