/** A script tool as the main process describes it to the agent worker. */
export interface ScriptToolDescriptor {
  /** Registered name, `<toolPrefix>_<declaration name>`. */
  name: string
  description: string
  /** The declaration's `args` JSON Schema. */
  parameters: Record<string, unknown>
  attachTo: string[]
  /** Skill directory name. */
  skill: string
  /** Declared approval. A `project-path` argument can still require `write` at call time. */
  approval: 'read' | 'write'
  /** Optional script path from `run` argv used to infer ecosystem (python/r) for session env parity. */
  script?: string
}

/** Extract the primary Python/R script file path or interpreter hint from a `ScriptTool.run` argv. */
export function scriptPathFromRun(run: readonly string[]): string | undefined {
  const first = run[0]?.trim()
  const base = first ? first.split(/[\\/]/).pop()?.toLowerCase() : undefined
  const scriptArg = run.find((arg) => !arg.trim().startsWith('-') && /\.(?:py|r|rmd)$/i.test(arg.trim()))
  if (base === 'python' || base === 'python3' || base === 'pytest' || base === 'python.exe' || base === 'python3.exe') {
    const pyArg = run.find((arg) => /\.py$/i.test(arg.trim()))
    return pyArg ?? 'python3.py'
  }
  if (base === 'rscript' || base === 'r' || base === 'rscript.exe' || base === 'r.exe') {
    const rArg = run.find((arg) => /\.(?:r|rmd)$/i.test(arg.trim()))
    return rArg ?? 'script.R'
  }
  return scriptArg
}
