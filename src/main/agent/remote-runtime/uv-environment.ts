import { createHash, randomUUID } from 'node:crypto'
import { posix } from 'node:path'

import { parseUvLockRootMetadata, resolvePythonVersionFromLock } from '../envs/uv'
import { shellQuote } from '../wrappers/remote-ssh-session'
import type { CommandResult } from '../workspace-host/types'
import { formatRemoteBuildFailure } from './build-failure-diagnostics'
import { ensureRemoteUvBinary, type EnsureRemoteUvOptions } from './remote-uv-toolchain'
import type { RemoteRuntimeWorkspace } from './types'

const DEFAULT_UV_PYTHON_VERSION = '3.14'
const OFFICIAL_PYPI_INDEX = 'https://pypi.org/simple'
const PYPI_MIRRORS = [
  'https://mirrors.aliyun.com/pypi/simple',
  'https://pypi.tuna.tsinghua.edu.cn/simple'
] as const

const PYTHON_STANDALONE_BASE =
  'https://github.com/astral-sh/python-build-standalone/releases/download'
const PYTHON_INSTALL_MIRRORS = [
  `https://gh-proxy.com/${PYTHON_STANDALONE_BASE}`,
  `https://ghfast.top/${PYTHON_STANDALONE_BASE}`
] as const

export interface MaterializeRemoteUvEnvironmentInput {
  envId: string
  envName: string
  prefix: string
  uvLockText: string
  pyprojectText?: string
  pythonVersion?: string
  addedPackages?: readonly string[]
  signal: AbortSignal
  timeoutMs: number
  maxOutputBytes: number
  toolchain?: EnsureRemoteUvOptions
  onProgress?: (percent: number, message: string) => void
  onCommandFailure?: (result: CommandResult) => Promise<void>
}

export function condaMatchSpecToPep508(spec: string, envName: string): string {
  const trimmed = spec.trim()
  if (/^(?:[^:\s]+::)?(?:r-|bioconductor-)/i.test(trimmed)) {
    throw new Error(
      `Cannot install R/Bioconductor package '${trimmed}' into uv Python environment ${envName}; request it on phi:r@1 or a conda environment instead.`
    )
  }
  if (/^[^:\s]+::/.test(trimmed)) {
    throw new Error(
      `Cannot install conda-channel-prefixed package '${trimmed}' into uv Python environment ${envName}; omit the channel prefix for PyPI packages or use a conda environment instead.`
    )
  }
  const singleEq = /^([A-Za-z0-9_.-]+(?:\[[A-Za-z0-9_,.-]+\])?)\s*=([^=].*)$/.exec(trimmed)
  if (singleEq) {
    return `${singleEq[1]}==${singleEq[2].trim()}`
  }
  return trimmed
}

function syntheticPyprojectToml(meta: {
  name: string
  version: string
  requiresPython?: string
}): string {
  return (
    [
      '[project]',
      `name = ${JSON.stringify(meta.name)}`,
      `version = ${JSON.stringify(meta.version)}`,
      ...(meta.requiresPython ? [`requires-python = ${JSON.stringify(meta.requiresPython)}`] : [])
    ].join('\n') + '\n'
  )
}

function buildIsolatedRemoteUvEnvLines(runtimeRoot: string, stagingPath: string): string[] {
  return [
    'unset VIRTUAL_ENV PYTHONPATH PYTHONHOME CONDA_PREFIX UV_INDEX_URL UV_DEFAULT_INDEX UV_SYSTEM_PYTHON || true',
    `export HOME=${shellQuote(posix.join(stagingPath, 'home'))}`,
    `export XDG_CONFIG_HOME=${shellQuote(posix.join(stagingPath, 'config'))}`,
    `export XDG_CACHE_HOME=${shellQuote(posix.join(runtimeRoot, 'cache'))}`,
    `export TMPDIR=${shellQuote(posix.join(stagingPath, 'tmp'))}`,
    `export UV_CACHE_DIR=${shellQuote(posix.join(runtimeRoot, 'cache', 'uv'))}`,
    `export UV_PYTHON_INSTALL_DIR=${shellQuote(posix.join(runtimeRoot, 'runtimes', 'python'))}`,
    'export UV_NO_BUILD=1',
    'mkdir -p -m 700 -- "$HOME" "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME" "$TMPDIR" "$UV_CACHE_DIR" "$UV_PYTHON_INSTALL_DIR"'
  ]
}

function throwForTermination(result: CommandResult): void {
  if (result.terminationReason === 'cancelled') {
    throw new Error('Remote environment creation cancelled')
  }
  if (result.terminationReason === 'timeout') {
    throw new Error('Remote environment creation timed out')
  }
}

export async function materializeRemoteUvEnvironment(
  workspace: RemoteRuntimeWorkspace,
  input: MaterializeRemoteUvEnvironmentInput
): Promise<void> {
  const { signal, envId, envName, prefix, uvLockText } = input
  signal.throwIfAborted()

  const pythonVersion =
    input.pythonVersion ?? resolvePythonVersionFromLock(uvLockText) ?? DEFAULT_UV_PYTHON_VERSION
  const lockDigest = createHash('sha256').update(uvLockText).digest('hex')
  const pep508Added = (input.addedPackages ?? []).map((spec) =>
    condaMatchSpecToPep508(spec, envName)
  )

  input.onProgress?.(10, `Checking remote uv toolchain for ${envName}...`)
  const uvBinary = await ensureRemoteUvBinary(workspace, signal, {
    ...input.toolchain,
    onStatus: (msg) => input.onProgress?.(12, msg)
  })
  signal.throwIfAborted()

  const stagingName = `.uv-staging-${envId.slice(0, 12)}-${randomUUID()}`
  const stagingRel = posix.join('envs', stagingName)
  const stagingAbs = posix.join(workspace.runtimeRoot, stagingRel)
  const stagingVenv = posix.join(stagingAbs, 'venv')
  const stagingPython = posix.join(stagingVenv, 'bin', 'python')
  const exportedReq = posix.join(stagingAbs, 'requirements.txt')
  const mirrorReq = posix.join(stagingAbs, 'requirements.mirror.txt')

  const rootMeta = parseUvLockRootMetadata(uvLockText)
  await workspace.runtimeHost.fs.mkdirp(posix.join(stagingRel, 'spec'))
  await workspace.runtimeHost.fs.writeAtomic(posix.join(stagingRel, 'uv.lock'), uvLockText)
  await workspace.runtimeHost.fs.writeAtomic(posix.join(stagingRel, 'spec', 'uv.lock'), uvLockText)
  if (input.pyprojectText !== undefined) {
    await workspace.runtimeHost.fs.writeAtomic(
      posix.join(stagingRel, 'pyproject.toml'),
      input.pyprojectText
    )
    await workspace.runtimeHost.fs.writeAtomic(
      posix.join(stagingRel, 'spec', 'pyproject.toml'),
      input.pyprojectText
    )
  } else if (rootMeta) {
    await workspace.runtimeHost.fs.writeAtomic(
      posix.join(stagingRel, 'spec', 'pyproject.toml'),
      syntheticPyprojectToml(rootMeta)
    )
    await workspace.runtimeHost.fs.writeAtomic(
      posix.join(stagingRel, 'spec', 'uv.lock'),
      rootMeta.normalizedLockText
    )
  }

  if (rootMeta) {
    await workspace.runtimeHost.fs.mkdirp(posix.join(stagingRel, 'export-fallback'))
    await workspace.runtimeHost.fs.writeAtomic(
      posix.join(stagingRel, 'export-fallback', 'pyproject.toml'),
      syntheticPyprojectToml(rootMeta)
    )
    await workspace.runtimeHost.fs.writeAtomic(
      posix.join(stagingRel, 'export-fallback', 'uv.lock'),
      rootMeta.normalizedLockText
    )
  }

  const runStageStep = async (label: string, lines: readonly string[]): Promise<void> => {
    const script = [
      'set -eu',
      'umask 077',
      `if [ -L ${shellQuote(workspace.runtimeRoot)} ] || [ -L ${shellQuote(posix.join(workspace.runtimeRoot, 'envs'))} ] || [ -L ${shellQuote(stagingAbs)} ]; then exit 42; fi`,
      ...buildIsolatedRemoteUvEnvLines(workspace.runtimeRoot, stagingAbs),
      ...lines
    ].join('\n')
    const result = await workspace.projectHost.exec.run(['sh', '-c', script, 'phi-remote-uv'], {
      cwd: workspace.projectRoot,
      signal,
      timeoutMs: input.timeoutMs,
      maxOutputBytes: input.maxOutputBytes
    })
    throwForTermination(result)
    if (result.code === 0) return
    if (result.code === 42) {
      throw new Error('The remote uv environment path contains an unsafe symlink')
    }
    await input.onCommandFailure?.(result)
    throw new Error(
      formatRemoteBuildFailure({
        backend: 'uv',
        label,
        detail: `${result.stderr}\n${result.stdout}`,
        exitCode: result.code
      })
    )
  }

  try {
    input.onProgress?.(22, `Preparing remote Python ${pythonVersion} runtime for ${envName}...`)
    const pythonMirrors = PYTHON_INSTALL_MIRRORS.map(shellQuote).join(' ')
    await runStageStep('Python runtime creation', [
      `if ! ${shellQuote(uvBinary)} venv --python ${shellQuote(pythonVersion)} --managed-python --relocatable ${shellQuote(stagingVenv)}; then`,
      '  phi_venv_ok=0',
      `  for phi_py_mirror in ${pythonMirrors}; do`,
      `    rm -rf -- ${shellQuote(stagingVenv)}`,
      `    if UV_PYTHON_INSTALL_MIRROR="$phi_py_mirror" ${shellQuote(uvBinary)} venv --python ${shellQuote(pythonVersion)} --managed-python --relocatable ${shellQuote(stagingVenv)}; then`,
      '      phi_venv_ok=1',
      '      break',
      '    fi',
      '  done',
      '  [ "$phi_venv_ok" -eq 1 ]',
      'fi'
    ])
    signal.throwIfAborted()

    input.onProgress?.(45, `Exporting hash-pinned requirements for ${envName}...`)
    const specDir = posix.join(stagingAbs, 'spec')
    const fallbackDir = posix.join(stagingAbs, 'export-fallback')
    const exportCmd = `${shellQuote(uvBinary)} export --frozen --no-emit-project --no-header --emit-find-links --output-file ${shellQuote(exportedReq)}`
    await runStageStep('uv.lock export', [
      `if ! (cd -- ${shellQuote(specDir)} && ${exportCmd}); then`,
      ...(rootMeta ? [`  (cd -- ${shellQuote(fallbackDir)} && ${exportCmd})`] : ['  exit 1']),
      'fi'
    ])
    signal.throwIfAborted()

    input.onProgress?.(65, `Installing verified Python wheels for ${envName}...`)
    const mirrorCandidates = PYPI_MIRRORS.map(shellQuote).join(' ')
    await runStageStep('wheel sync', [
      'phi_mirror=""',
      `for phi_idx in ${mirrorCandidates}; do`,
      '  if command -v curl >/dev/null 2>&1; then',
      '    if curl -fsSI --connect-timeout 2 --max-time 3 "$phi_idx/pip/" >/dev/null 2>&1; then phi_mirror="$phi_idx"; break; fi',
      '  elif command -v wget >/dev/null 2>&1; then',
      '    if wget -q --spider -T 3 "$phi_idx/pip/" >/dev/null 2>&1; then phi_mirror="$phi_idx"; break; fi',
      '  fi',
      'done',
      'if [ -n "$phi_mirror" ]; then',
      `  grep -Ev '^[[:space:]]*--(index-url|extra-index-url)([[:space:]=]|$)' ${shellQuote(exportedReq)} > ${shellQuote(mirrorReq)} || true`,
      `  if ! ${shellQuote(uvBinary)} pip sync --python ${shellQuote(stagingPython)} --require-hashes --only-binary :all: --default-index "$phi_mirror" ${shellQuote(mirrorReq)}; then`,
      `    ${shellQuote(uvBinary)} pip sync --python ${shellQuote(stagingPython)} --require-hashes --only-binary :all: ${shellQuote(exportedReq)}`,
      '  fi',
      'else',
      `  ${shellQuote(uvBinary)} pip sync --python ${shellQuote(stagingPython)} --require-hashes --only-binary :all: ${shellQuote(exportedReq)}`,
      'fi'
    ])
    signal.throwIfAborted()

    if (pep508Added.length > 0) {
      input.onProgress?.(
        85,
        `Installing requested Python packages (${pep508Added.join(', ')}) into ${envName}...`
      )
      const quotedSpecs = pep508Added.map(shellQuote).join(' ')
      await runStageStep('extra package installation', [
        'phi_mirror=""',
        `for phi_idx in ${mirrorCandidates}; do`,
        '  if command -v curl >/dev/null 2>&1; then',
        '    if curl -fsSI --connect-timeout 2 --max-time 3 "$phi_idx/pip/" >/dev/null 2>&1; then phi_mirror="$phi_idx"; break; fi',
        '  elif command -v wget >/dev/null 2>&1; then',
        '    if wget -q --spider -T 3 "$phi_idx/pip/" >/dev/null 2>&1; then phi_mirror="$phi_idx"; break; fi',
        '  fi',
        'done',
        'if [ -n "$phi_mirror" ]; then',
        `  if ! ${shellQuote(uvBinary)} pip install --python ${shellQuote(stagingPython)} --only-binary :all: --default-index "$phi_mirror" ${quotedSpecs}; then`,
        `    ${shellQuote(uvBinary)} pip install --python ${shellQuote(stagingPython)} --only-binary :all: --default-index ${shellQuote(OFFICIAL_PYPI_INDEX)} ${quotedSpecs}`,
        '  fi',
        'else',
        `  ${shellQuote(uvBinary)} pip install --python ${shellQuote(stagingPython)} --only-binary :all: ${quotedSpecs}`,
        'fi'
      ])
      signal.throwIfAborted()
    }

    input.onProgress?.(95, `Activating remote Python environment ${envName}...`)
    const readyPayload = `${JSON.stringify({ lockDigest, pythonVersion }, null, 2)}\n`
    await workspace.runtimeHost.fs.writeAtomic(
      posix.join(stagingRel, '.phi-uv-ready.json'),
      readyPayload
    )

    await runStageStep('environment activation', [
      `rm -rf -- ${shellQuote(posix.join(stagingAbs, 'spec'))} ${shellQuote(posix.join(stagingAbs, 'export-fallback'))} ${shellQuote(posix.join(stagingAbs, 'home'))} ${shellQuote(posix.join(stagingAbs, 'config'))} ${shellQuote(posix.join(stagingAbs, 'tmp'))} ${shellQuote(exportedReq)} ${shellQuote(mirrorReq)}`,
      `[ -x ${shellQuote(stagingPython)} ] || { printf 'uv venv python executable missing\\n' >&2; exit 46; }`,
      `phi_target=${shellQuote(prefix)}`,
      'if [ -L "$phi_target" ]; then exit 42; fi',
      'phi_old=""',
      'if [ -e "$phi_target" ]; then',
      `  phi_old="$phi_target.old-$$-${randomUUID().slice(0, 8)}"`,
      '  mv -- "$phi_target" "$phi_old"',
      'fi',
      `if ! mv -- ${shellQuote(stagingAbs)} "$phi_target"; then`,
      '  if [ -n "$phi_old" ] && [ ! -e "$phi_target" ]; then mv -- "$phi_old" "$phi_target" 2>/dev/null || true; fi',
      '  exit 47',
      'fi',
      'if [ -n "$phi_old" ]; then rm -rf -- "$phi_old" 2>/dev/null || true; fi'
    ])
  } catch (error) {
    await workspace
      .execWithInput(`rm -rf -- ${shellQuote(stagingAbs)}\n`, {
        timeoutMs: 10_000,
        maxOutputBytes: 16 * 1024
      })
      .catch(() => undefined)
    throw error
  }
}
