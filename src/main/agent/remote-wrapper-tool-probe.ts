import type { MissingToolRejectReason } from '../../shared/agentInteractionTypes'
import { resolveMissingToolPath } from './workspace-host/missing-tool-discovery'
import { remoteSessionMissingToolExecution } from './workspace-host/remote-session-execution'
import {
  isNextflowVersionSupported,
  MIN_NEXTFLOW_VERSION,
  parseNextflowVersion
} from './wrappers/composition/nextflow-version'

export type RemoteWrapperToolId = 'nextflow' | 'micromamba' | 'docker' | 'singularity'

export function remoteWrapperToolNames(tool: RemoteWrapperToolId): readonly string[] {
  return tool === 'singularity' ? ['singularity', 'apptainer'] : [tool]
}

const REMOTE_NEXTFLOW_AND_JAVA_PROBE_SCRIPT = [
  'nf_bin=$(command -v -- "$1" 2>/dev/null || printf "%s" "$1")',
  'nf_dir=$(dirname "$nf_bin")',
  'if [ -x "$nf_dir/java" ]; then unset JAVA_HOME JAVA_CMD; export JAVA_CMD="$nf_dir/java"; fi',
  'PATH="$nf_dir:$PATH" NXF_DISABLE_CHECK_LATEST=true NXF_ANSI_LOG=false "$nf_bin" -version',
  'nf_code=$?',
  'printf "\\n__PHI_JAVA_PROBE__\\n"',
  'if [ -x "$nf_dir/java" ]; then "$nf_dir/java" -version 2>&1; else java -version 2>&1; fi',
  'java_code=$?',
  'printf "\\n__PHI_CODES__:%s:%s\\n" "$nf_code" "$java_code"'
].join('\n')

function parseCombinedNextflowJavaProbe(output: string): {
  nfCode: number
  javaCode: number
  nfOutput: string
  javaOutput: string
} | null {
  const marker = '__PHI_JAVA_PROBE__'
  const idx = output.indexOf(marker)
  if (idx === -1) return null
  const nfOutput = output.slice(0, idx)
  const rest = output.slice(idx + marker.length)
  const codeMatch = /__PHI_CODES__:(\d+):(\d+)/.exec(rest)
  if (!codeMatch) return null
  const javaOutput = rest.slice(0, codeMatch.index)
  return {
    nfCode: Number(codeMatch[1]),
    javaCode: Number(codeMatch[2]),
    nfOutput,
    javaOutput
  }
}

function isSupportedJavaOutput(output: string, exitCode: number | null): boolean {
  const major = /(?:openjdk|java) version\s+"?(?:1\.)?(\d+)/i.exec(output)?.[1]
  return exitCode === 0 && Boolean(major) && Number(major) >= 17
}

export async function hasSupportedRemoteJava(
  nextflowPath: string,
  cwd: string,
  execution: ReturnType<typeof remoteSessionMissingToolExecution>,
  signal?: AbortSignal
): Promise<boolean> {
  const java = await execution.run(
    [
      'sh',
      '-c',
      'nf_bin=$(command -v -- "$1" 2>/dev/null || printf "%s" "$1"); nf_dir=$(dirname "$nf_bin"); if [ -x "$nf_dir/java" ]; then unset JAVA_HOME JAVA_CMD; "$nf_dir/java" -version; else java -version; fi',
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
  return isSupportedJavaOutput(`${java.stdout}\n${java.stderr}`, java.code)
}

export async function validateRemoteToolChoice(
  tool: RemoteWrapperToolId,
  enteredPath: string,
  cwd: string,
  execution: ReturnType<typeof remoteSessionMissingToolExecution>,
  signal?: AbortSignal
): Promise<{ ok: true; path: string } | { ok: false; error: MissingToolRejectReason }> {
  let selected: Awaited<ReturnType<typeof resolveMissingToolPath>> | undefined
  for (const name of remoteWrapperToolNames(tool)) {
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
  if (tool !== 'nextflow') {
    const version = await execution.run([selected.path, '--version'] as const, {
      cwd,
      timeoutMs: 15_000,
      maxOutputBytes: 16 * 1024,
      ...(signal ? { signal } : {})
    })
    if (version.code !== 0 || version.terminationReason) return { ok: false, error: 'no-version' }
    return { ok: true, path: selected.path }
  }

  const combined = await execution.run(
    ['sh', '-c', REMOTE_NEXTFLOW_AND_JAVA_PROBE_SCRIPT, 'phi-nextflow-version', selected.path],
    { cwd, timeoutMs: 15_000, maxOutputBytes: 16 * 1024, ...(signal ? { signal } : {}) }
  )
  if (combined.terminationReason) return { ok: false, error: 'no-version' }
  const raw = `${combined.stdout}\n${combined.stderr}`
  const parsed = parseCombinedNextflowJavaProbe(raw)
  if (parsed) {
    if (parsed.nfCode !== 0) return { ok: false, error: 'no-version' }
    const parsedVersion = parseNextflowVersion(parsed.nfOutput)
    if (!parsedVersion || !isNextflowVersionSupported(parsedVersion)) {
      return { ok: false, error: 'no-version' }
    }
    if (!isSupportedJavaOutput(parsed.javaOutput, parsed.javaCode)) {
      return { ok: false, error: 'java-too-old' }
    }
    return { ok: true, path: selected.path }
  }
  // Fallback for mocked execution harnesses that intercept `-version` without running shell markers.
  if (combined.code !== 0) return { ok: false, error: 'no-version' }
  const parsedVersion = parseNextflowVersion(raw)
  if (!parsedVersion || !isNextflowVersionSupported(parsedVersion)) {
    return { ok: false, error: 'no-version' }
  }
  const javaOk = await hasSupportedRemoteJava(selected.path, cwd, execution, signal)
  if (!javaOk) return { ok: false, error: 'java-too-old' }
  return { ok: true, path: selected.path }
}

export async function probeRemoteNextflowCompatibility(
  nextflowCommand: string,
  cwd: string,
  execution: ReturnType<typeof remoteSessionMissingToolExecution>,
  signal?: AbortSignal
): Promise<{ checkId: 'nextflow' | 'java'; message: string } | undefined> {
  const combined = await execution.run(
    [
      'sh',
      '-c',
      REMOTE_NEXTFLOW_AND_JAVA_PROBE_SCRIPT,
      'phi-remote-nextflow-compat',
      nextflowCommand
    ],
    { cwd, timeoutMs: 15_000, maxOutputBytes: 16 * 1024, ...(signal ? { signal } : {}) }
  )
  const raw = `${combined.stdout}\n${combined.stderr}`
  const parsed = parseCombinedNextflowJavaProbe(raw)
  if (parsed) {
    const parsedVersion = parseNextflowVersion(parsed.nfOutput)
    if (parsed.nfCode === 0 && parsedVersion && !isNextflowVersionSupported(parsedVersion)) {
      return {
        checkId: 'nextflow',
        message: `Nextflow ${parsedVersion} at ${nextflowCommand} is older than required ${MIN_NEXTFLOW_VERSION}`
      }
    }
    if (
      parsed.nfCode === 0 &&
      parsedVersion &&
      !isSupportedJavaOutput(parsed.javaOutput, parsed.javaCode)
    ) {
      return {
        checkId: 'java',
        message: `Java for Nextflow (${nextflowCommand}) is missing or older than Java 17`
      }
    }
    return undefined
  }
  const parsedVersion = parseNextflowVersion(raw)
  if (combined.code === 0 && parsedVersion && !isNextflowVersionSupported(parsedVersion)) {
    return {
      checkId: 'nextflow',
      message: `Nextflow ${parsedVersion} at ${nextflowCommand} is older than required ${MIN_NEXTFLOW_VERSION}`
    }
  }
  if (combined.code === 0 && parsedVersion) {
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
