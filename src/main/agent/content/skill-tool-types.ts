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

/** Extract the primary Python/R script file path from a `ScriptTool.run` argv, if present. */
export function scriptPathFromRun(run: readonly string[]): string | undefined {
  return run.find((arg) => /\.(?:py|r|rmd)$/i.test(arg.trim()))
}
