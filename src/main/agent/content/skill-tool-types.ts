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
  let idx = 0
  while (idx < run.length) {
    const token = run[idx]?.trim() ?? ''
    if (!token) {
      idx += 1
      continue
    }
    const base = token.split(/[\\/]/).pop()?.toLowerCase() ?? ''
    if (base === 'env' || base === 'env.exe') {
      idx += 1
      while (idx < run.length) {
        const next = run[idx]?.trim() ?? ''
        if (next === '-u' || next === '--unset' || next === '-C' || next === '--chdir') {
          idx += 2
          continue
        }
        if (next.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(next)) {
          idx += 1
          continue
        }
        break
      }
      continue
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
      idx += 1
      continue
    }
    break
  }

  const cmd = run[idx]?.trim()
  if (!cmd) return undefined
  const base = cmd.split(/[\\/]/).pop()?.toLowerCase() ?? ''
  const rest = run.slice(idx + 1)

  if (/^(?:python(?:\d+(?:\.\d+)*)?|pytest)(?:\.exe)?$/i.test(base)) {
    const pyArg = rest.find((arg) => !arg.trim().startsWith('-') && /\.py$/i.test(arg.trim()))
    return pyArg ?? 'python3.py'
  }
  if (/^(?:r|rscript)(?:\.exe)?$/i.test(base)) {
    const rArg = rest.find((arg) => !arg.trim().startsWith('-') && /\.(?:r|rmd)$/i.test(arg.trim()))
    return rArg ?? 'script.R'
  }
  if (/\.(?:py|r|rmd)$/i.test(cmd)) {
    return cmd
  }
  return undefined
}
