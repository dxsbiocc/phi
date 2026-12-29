import { spawn, spawnSync } from 'node:child_process'

export type AnalysisNotebookFormatter = 'ruff' | 'black' | 'none'

export interface AnalysisNotebookFormatInput {
  projectCwd: string
  source: string
  language?: string
  lineLength?: number
}

export interface AnalysisNotebookFormatResult {
  source: string
  changed: boolean
  formatter: AnalysisNotebookFormatter
  message?: string
}

export interface NotebookFormatterRunOptions {
  cwd: string
  input: string
  timeoutMs: number
}

export interface NotebookFormatterRunResult {
  status: number | null
  stdout: string
  stderr: string
  errorCode?: string
}

export type NotebookFormatterRunner = (
  command: string,
  args: string[],
  options: NotebookFormatterRunOptions
) => NotebookFormatterRunResult

export type AsyncNotebookFormatterRunner = (
  command: string,
  args: string[],
  options: NotebookFormatterRunOptions
) => Promise<NotebookFormatterRunResult>

const FORMATTER_TIMEOUT_MS = 10_000
const MAX_FORMATTER_OUTPUT_BYTES = 2 * 1024 * 1024

function normalizeLanguage(language: string | undefined): string {
  return language?.trim().toLocaleLowerCase() ?? ''
}

function isPythonLikeLanguage(language: string | undefined): boolean {
  const normalized = normalizeLanguage(language)
  return normalized === 'python' || normalized.startsWith('python')
}

function defaultFormatterRunner(
  command: string,
  args: string[],
  options: NotebookFormatterRunOptions
): NotebookFormatterRunResult {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    input: options.input,
    encoding: 'utf8',
    maxBuffer: MAX_FORMATTER_OUTPUT_BYTES,
    timeout: options.timeoutMs
  })
  const error = result.error as NodeJS.ErrnoException | undefined
  return {
    status: result.status,
    stdout: typeof result.stdout === 'string' ? result.stdout : '',
    stderr: typeof result.stderr === 'string' ? result.stderr : '',
    errorCode: error?.code
  }
}

function formatterMissing(result: NotebookFormatterRunResult): boolean {
  if (result.errorCode === 'ENOENT') return true
  return /No module named black|command not found|not found/i.test(result.stderr)
}

function formatterMessage(result: NotebookFormatterRunResult): string {
  return (result.stderr || result.stdout || 'formatter exited without output').trim().slice(0, 500)
}

function defaultAsyncFormatterRunner(
  command: string,
  args: string[],
  options: NotebookFormatterRunOptions
): Promise<NotebookFormatterRunResult> {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let stdoutBytes = 0
    let stderrBytes = 0
    let settled = false

    const finish = (result: NotebookFormatterRunResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }

    const child = spawn(command, args, {
      cwd: options.cwd,
      stdio: ['pipe', 'pipe', 'pipe']
    })

    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // Ignore kill failures on already-exited child.
      }
      finish({ status: null, stdout, stderr: stderr || 'formatter timed out', errorCode: 'ETIMEDOUT' })
    }, options.timeoutMs)

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length
      if (stdoutBytes <= MAX_FORMATTER_OUTPUT_BYTES) stdout += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.length
      if (stderrBytes <= MAX_FORMATTER_OUTPUT_BYTES) stderr += chunk.toString('utf8')
    })
    child.on('error', (error: NodeJS.ErrnoException) => {
      finish({ status: null, stdout, stderr: stderr || error.message, errorCode: error.code })
    })
    child.on('close', (code) => {
      finish({ status: code, stdout, stderr })
    })

    if (child.stdin) {
      child.stdin.on('error', () => {
        // Ignore EPIPE if formatter exits early.
      })
      child.stdin.end(options.input, 'utf8')
    }
  })
}

function formatterCandidates(lineLength: number): Array<{
  formatter: Exclude<AnalysisNotebookFormatter, 'none'>
  command: string
  args: string[]
}> {
  return [
    {
      formatter: 'ruff',
      command: 'ruff',
      args: ['format', '--line-length', String(lineLength), '--stdin-filename', 'cell.py', '-']
    },
    {
      formatter: 'black',
      command: 'python',
      args: ['-m', 'black', '--quiet', '--line-length', String(lineLength), '-']
    },
    {
      formatter: 'black',
      command: 'python3',
      args: ['-m', 'black', '--quiet', '--line-length', String(lineLength), '-']
    }
  ]
}

export async function formatNotebookCellSourceAsync(
  input: AnalysisNotebookFormatInput,
  options: { runner?: AsyncNotebookFormatterRunner } = {}
): Promise<AnalysisNotebookFormatResult> {
  const source = input.source
  if (!isPythonLikeLanguage(input.language)) {
    return {
      source,
      changed: false,
      formatter: 'none',
      message: 'Only Python notebook cell formatting is currently supported.'
    }
  }

  const runner = options.runner ?? defaultAsyncFormatterRunner
  const lineLength = Math.max(40, Math.min(input.lineLength ?? 88, 200))
  let lastFailure: string | undefined

  for (const candidate of formatterCandidates(lineLength)) {
    const result = await runner(candidate.command, candidate.args, {
      cwd: input.projectCwd,
      input: source,
      timeoutMs: FORMATTER_TIMEOUT_MS
    })
    if (result.status === 0 && result.stdout.length > 0) {
      return {
        source: result.stdout,
        changed: result.stdout !== source,
        formatter: candidate.formatter
      }
    }
    if (formatterMissing(result)) {
      lastFailure = formatterMessage(result)
      continue
    }
    lastFailure = formatterMessage(result)
  }

  return {
    source,
    changed: false,
    formatter: 'none',
    message:
      lastFailure ??
      'No Python formatter was found. Install ruff or black in the project environment.'
  }
}

export function formatNotebookCellSource(
  input: AnalysisNotebookFormatInput,
  options: { runner?: NotebookFormatterRunner } = {}
): AnalysisNotebookFormatResult {
  const source = input.source
  if (!isPythonLikeLanguage(input.language)) {
    return {
      source,
      changed: false,
      formatter: 'none',
      message: 'Only Python notebook cell formatting is currently supported.'
    }
  }

  const runner = options.runner ?? defaultFormatterRunner
  const lineLength = Math.max(40, Math.min(input.lineLength ?? 88, 200))
  const candidates: Array<{
    formatter: Exclude<AnalysisNotebookFormatter, 'none'>
    command: string
    args: string[]
  }> = [
    {
      formatter: 'ruff',
      command: 'ruff',
      args: ['format', '--line-length', String(lineLength), '--stdin-filename', 'cell.py', '-']
    },
    {
      formatter: 'black',
      command: 'python',
      args: ['-m', 'black', '--quiet', '--line-length', String(lineLength), '-']
    },
    {
      formatter: 'black',
      command: 'python3',
      args: ['-m', 'black', '--quiet', '--line-length', String(lineLength), '-']
    }
  ]
  let lastFailure: string | undefined

  for (const candidate of candidates) {
    const result = runner(candidate.command, candidate.args, {
      cwd: input.projectCwd,
      input: source,
      timeoutMs: FORMATTER_TIMEOUT_MS
    })
    if (result.status === 0 && result.stdout.length > 0) {
      return {
        source: result.stdout,
        changed: result.stdout !== source,
        formatter: candidate.formatter
      }
    }
    if (formatterMissing(result)) {
      lastFailure = formatterMessage(result)
      continue
    }
    lastFailure = formatterMessage(result)
  }

  return {
    source,
    changed: false,
    formatter: 'none',
    message:
      lastFailure ??
      'No Python formatter was found. Install ruff or black in the project environment.'
  }
}
