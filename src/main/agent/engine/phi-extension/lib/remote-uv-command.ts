import { posix } from 'node:path'

const shellQuote = (value: string): string => "'" + value.replaceAll("'", "'\\''") + "'"
type HostCommand = readonly [string, ...string[]]

export interface RemoteUvRunCommandInput {
  runtimeRoot: string
  prefixPath: string
  args: readonly [string, ...string[]]
}

export function buildRemoteUvRunShellCommand(input: RemoteUvRunCommandInput): string {
  const venvDir = posix.join(input.prefixPath, 'venv')
  const venvBin = posix.join(venvDir, 'bin')
  const isolatedEnv = [
    'HOME="${HOME:-/}"',
    `PATH=${shellQuote(venvBin)}:"\${PATH:-/usr/bin:/bin}"`,
    'TMPDIR="${TMPDIR:-/tmp}"',
    `XDG_CACHE_HOME=${shellQuote(posix.join(input.runtimeRoot, 'cache'))}`,
    `VIRTUAL_ENV=${shellQuote(venvDir)}`,
    `PHI_ENV_PREFIX=${shellQuote(input.prefixPath)}`,
    'PYTHONUTF8=1',
    'PYTHONIOENCODING=utf-8',
    'PYTHONNOUSERSITE=1',
    'PYTHONDONTWRITEBYTECODE=1'
  ]
  const invocation = input.args.map(shellQuote)
  return ['env', '-i', ...isolatedEnv, ...invocation].join(' ')
}

export function buildRemoteUvRunHostCommand(input: RemoteUvRunCommandInput): HostCommand {
  return ['sh', '-c', `exec ${buildRemoteUvRunShellCommand(input)}`, 'phi-uv-run']
}
