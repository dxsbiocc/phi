import { realpathSync, statSync } from 'node:fs'
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path'

import { runInEnvironment, type PhiPlatform, type RunResult } from '../envs'
import { applyOverrides } from '../envs/project-environments'
import type { ValidatedSkill } from './skill'
import { describeEnvironment, readyEnvironment, resolveSkillEnvironment } from './environment-refs'

/** Matches remote skill execution (`RemoteSkillService`) and `script-tools.ts` (10 min). */
export const DEFAULT_SKILL_RUN_TIMEOUT_MS = 10 * 60_000
const MAX_SKILL_RUN_TIMEOUT_MS = 2_147_483_647

export function validateSkillRunTimeoutMs(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined) return DEFAULT_SKILL_RUN_TIMEOUT_MS
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_SKILL_RUN_TIMEOUT_MS) {
    throw new RangeError(
      `Invalid skill script timeoutMs: expected a finite number in (0, ${MAX_SKILL_RUN_TIMEOUT_MS}]`
    )
  }
  return timeoutMs
}

const INTERPRETERS: Readonly<Record<string, string>> = {
  '.py': 'python',
  '.R': 'Rscript',
  '.r': 'Rscript',
  '.sh': 'bash',
  '.js': 'node',
  '.mjs': 'node',
  '.pl': 'perl'
}

export interface SkillRunResult {
  envId: string
  resolvedCommand: string
  exitCode: number | null
  terminated?: 'timeout' | 'aborted'
  stdout: string
  stderr: string
  truncated: { stdout: boolean; stderr: boolean }
  durationMs: number
  warnings: string[]
}

export interface RunSkillScriptInput {
  root: string
  projectDir: string
  skill: ValidatedSkill
  script: string
  args?: string[]
  cwd?: string
  sessionEnvironment?: string
  pluginId?: string
  agentDir?: string
  environmentsDir?: string
  platform?: PhiPlatform
  signal?: AbortSignal
  onOutput?: (chunk: { stream: 'stdout' | 'stderr'; text: string }) => void
  timeoutMs?: number
}

export async function runSkillScript(input: RunSkillScriptInput): Promise<SkillRunResult> {
  const timeoutMs = validateSkillRunTimeoutMs(input.timeoutMs)
  const scriptPath = resolveSkillScript(input.skill.dir, input.script)
  const interpreter = interpreterFor(input.script)
  const cwd = resolveProjectCwd(input.projectDir, input.cwd)
  const choice = resolveSkillEnvironment(input.skill, input.sessionEnvironment, input.script)
  const applied = applyOverrides(choice.ref, input.projectDir)
  const descriptor = describeEnvironment(applied.ref, {
    skill: input.skill,
    projectDir: input.projectDir,
    pluginId: input.pluginId,
    agentDir: input.agentDir,
    environmentsDir: input.environmentsDir,
    platform: input.platform
  })
  const env = readyEnvironment(input.root, descriptor)
  const run = await runInEnvironment(env, [interpreter, scriptPath, ...(input.args ?? [])], {
    cwd,
    signal: input.signal,
    onOutput: input.onOutput,
    timeoutMs
  })
  return toSkillRunResult(run, [...choice.warnings, ...applied.warnings])
}

function interpreterFor(script: string): string {
  const interpreter = INTERPRETERS[extname(script)]
  if (!interpreter) throw new Error(`unsupported script extension for '${script}'`)
  return interpreter
}

function normalizeSkillScriptPath(script: string): string {
  const withoutDotSlash = script.startsWith('./') ? script.slice(2) : script
  if (withoutDotSlash.startsWith('scripts/')) {
    return withoutDotSlash.slice('scripts/'.length)
  }
  return withoutDotSlash
}

function resolveSkillScript(skillDir: string, script: string): string {
  if (script.length === 0 || isAbsolute(script)) {
    throw new Error(`script path must be relative to scripts/: '${script}'`)
  }
  if (script.split('/').includes('..')) {
    throw new Error(`script path must stay inside scripts/: '${script}'`)
  }
  const scriptsDir = join(skillDir, 'scripts')
  const normalized = normalizeSkillScriptPath(script)
  const candidates = normalized !== script ? [script, normalized] : [script]
  let realFile: string | undefined
  let realScripts: string | undefined
  let realSkill: string | undefined
  for (const candidate of candidates) {
    const absolute = resolve(scriptsDir, candidate)
    if (!isInside(resolve(scriptsDir), absolute)) {
      throw new Error(`script path must stay inside scripts/: '${script}'`)
    }
    try {
      realFile = realpathSync(absolute)
      realScripts = realpathSync(scriptsDir)
      realSkill = realpathSync(skillDir)
      break
    } catch {
      // Try normalized candidate (e.g. "scripts/foo.py" -> "foo.py") if available.
    }
  }
  if (!realFile || !realScripts || !realSkill) {
    throw new Error(`script '${script}' does not exist`)
  }
  if (!isInside(realScripts, realFile) || !isInside(realSkill, realFile)) {
    throw new Error(`script '${script}' resolves outside scripts/`)
  }
  if (!statSync(realFile).isFile()) {
    throw new Error(`script '${script}' is not a file`)
  }
  return realFile
}

function resolveProjectCwd(projectDir: string, cwd: string | undefined): string {
  const requested = cwd === undefined || cwd === '' ? '.' : cwd
  if (isAbsolute(requested)) {
    throw new Error(`cwd must be project-relative: '${requested}'`)
  }
  const absolute = resolve(projectDir, requested)
  if (!isInside(resolve(projectDir), absolute)) {
    throw new Error(`cwd must stay inside the project: '${requested}'`)
  }
  let real: string
  let realRoot: string
  try {
    real = realpathSync(absolute)
    realRoot = realpathSync(projectDir)
  } catch {
    throw new Error(`cwd does not exist: '${requested}'`)
  }
  if (!isInside(realRoot, real)) {
    throw new Error(`cwd must stay inside the project: '${requested}'`)
  }
  if (!statSync(real).isDirectory()) {
    throw new Error(`cwd is not a directory: '${requested}'`)
  }
  return real
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function toSkillRunResult(run: RunResult, warnings: string[]): SkillRunResult {
  const result: SkillRunResult = {
    envId: run.envId,
    resolvedCommand: run.resolvedCommand,
    exitCode: run.exitCode,
    stdout: run.stdout,
    stderr: run.stderr,
    truncated: run.truncated,
    durationMs: run.durationMs,
    warnings
  }
  if (run.terminated) result.terminated = run.terminated
  return result
}
