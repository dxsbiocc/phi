import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'

import { validateAgentFile } from '../agents/definition'
import { validateSkill } from '../content/skill'
import type { PhiTool, PhiToolResult } from '../engine/types'
import { validatePlugin } from '../plugins/validate'

import { errorMessage } from '../../../shared/errorCodes'
import { isRecord } from '../../../shared/guards'

export type ValidatableCapabilityKind = 'skill' | 'agent' | 'plugin'

export interface CapabilityValidationIssue {
  readonly path: string
  readonly message: string
}

export interface CapabilityValidationOutput {
  readonly ok: boolean
  readonly kind: ValidatableCapabilityKind
  readonly resolvedPath: string
  readonly errors: readonly CapabilityValidationIssue[]
  readonly warnings: readonly CapabilityValidationIssue[]
  readonly summary?: Record<string, unknown>
  readonly reloaded?: boolean
  readonly reloadError?: string
}

const MAX_AGENT_FILE_BYTES = 512 * 1024

export function expandHomePath(rawPath: string, homeDir = homedir()): string {
  const trimmed = rawPath.trim()
  if (trimmed === '~') return homeDir
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return join(homeDir, trimmed.slice(2))
  }
  return trimmed
}

function resolveTargetPath(rawPath: string, cwd: string): string {
  const expanded = expandHomePath(rawPath)
  return isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded)
}

function mapIssues(
  items: readonly { readonly path: string; readonly message: string }[]
): CapabilityValidationIssue[] {
  return items.map((item) => ({ path: item.path, message: item.message }))
}

function validateSkillTarget(targetPath: string): CapabilityValidationOutput {
  const stat = statSync(targetPath)
  if (stat.isFile() && basename(targetPath).toLowerCase() !== 'skill.md') {
    return {
      ok: false,
      kind: 'skill',
      resolvedPath: targetPath,
      errors: [
        {
          path: targetPath,
          message: 'Skill validation expects a skill directory or a SKILL.md file.'
        }
      ],
      warnings: []
    }
  }
  const skillDir = stat.isFile() ? dirname(targetPath) : targetPath
  const result = validateSkill(skillDir)
  return {
    ok: result.ok,
    kind: 'skill',
    resolvedPath: skillDir,
    errors: mapIssues(result.errors),
    warnings: mapIssues(result.warnings),
    ...(result.skill
      ? {
          summary: {
            name: result.skill.name,
            description: result.skill.description,
            scriptTools: result.skill.phi?.scripts?.map((tool) => tool.name) ?? [],
            environment: result.skill.phi?.environment
          }
        }
      : {})
  }
}

function validateAgentTarget(targetPath: string): CapabilityValidationOutput {
  const stat = statSync(targetPath)
  if (!stat.isFile()) {
    return {
      ok: false,
      kind: 'agent',
      resolvedPath: targetPath,
      errors: [
        {
          path: targetPath,
          message: 'Agent validation expects a Markdown agent file (e.g. .phi/agents/MyAgent.md).'
        }
      ],
      warnings: []
    }
  }
  if (stat.size > MAX_AGENT_FILE_BYTES) {
    return {
      ok: false,
      kind: 'agent',
      resolvedPath: targetPath,
      errors: [
        {
          path: targetPath,
          message: `Agent definition file exceeds maximum supported size (${MAX_AGENT_FILE_BYTES} bytes).`
        }
      ],
      warnings: []
    }
  }
  const content = readFileSync(targetPath, 'utf8')
  const result = validateAgentFile(targetPath, content, 'phi')
  return {
    ok: result.ok,
    kind: 'agent',
    resolvedPath: targetPath,
    errors: mapIssues(result.errors),
    warnings: mapIssues(result.warnings),
    ...(result.agent
      ? {
          summary: {
            name: result.agent.name,
            description: result.agent.description,
            tools: result.agent.tools,
            skills: result.agent.skills,
            delegationMode: result.agent.delegationMode,
            environment: result.agent.environment
          }
        }
      : {})
  }
}

function validatePluginTarget(targetPath: string): CapabilityValidationOutput {
  const stat = statSync(targetPath)
  if (stat.isFile() && basename(targetPath) !== 'phi-package.yaml') {
    return {
      ok: false,
      kind: 'plugin',
      resolvedPath: targetPath,
      errors: [
        {
          path: targetPath,
          message: 'Plugin validation expects a plugin directory or a phi-package.yaml file.'
        }
      ],
      warnings: []
    }
  }
  const pluginDir = stat.isFile() ? dirname(targetPath) : targetPath
  const result = validatePlugin(pluginDir)
  return {
    ok: result.ok,
    kind: 'plugin',
    resolvedPath: pluginDir,
    errors: mapIssues(result.errors),
    warnings: mapIssues(result.warnings),
    ...(result.plugin
      ? {
          summary: {
            id: result.plugin.manifest.id,
            version: result.plugin.manifest.version,
            title: result.plugin.manifest.title,
            toolPrefix: result.plugin.manifest.toolPrefix,
            agents: result.plugin.agents.map((agent) => agent.name),
            skills: result.plugin.skills.map((skill) => skill.name),
            environments: Object.keys(result.plugin.environments),
            nextStep:
              'Install this local plugin via Settings -> Plugins -> Install from local directory.'
          }
        }
      : {})
  }
}

export function validateCapabilityTarget(input: {
  kind: ValidatableCapabilityKind
  path: string
  cwd: string
}): CapabilityValidationOutput {
  const targetPath = resolveTargetPath(input.path, input.cwd)

  if (!existsSync(targetPath)) {
    return {
      ok: false,
      kind: input.kind,
      resolvedPath: targetPath,
      errors: [{ path: targetPath, message: `Path does not exist: ${targetPath}` }],
      warnings: []
    }
  }

  try {
    if (input.kind === 'skill') return validateSkillTarget(targetPath)
    if (input.kind === 'agent') return validateAgentTarget(targetPath)
    return validatePluginTarget(targetPath)
  } catch (error) {
    return {
      ok: false,
      kind: input.kind,
      resolvedPath: targetPath,
      errors: [
        { path: targetPath, message: `Unable to read capability target: ${errorMessage(error)}` }
      ],
      warnings: []
    }
  }
}

function formatValidationText(result: CapabilityValidationOutput): string {
  const lines: string[] = [
    `${result.ok ? 'VALID' : 'INVALID'} ${result.kind}: ${result.resolvedPath}`
  ]
  if (result.errors.length > 0) {
    lines.push(`Errors (${result.errors.length}):`)
    for (const issue of result.errors) {
      lines.push(`- [${issue.path}] ${issue.message}`)
    }
  }
  if (result.warnings.length > 0) {
    lines.push(`Warnings (${result.warnings.length}):`)
    for (const issue of result.warnings) {
      lines.push(`- [${issue.path}] ${issue.message}`)
    }
  }
  if (result.summary) {
    lines.push(`Summary: ${JSON.stringify(result.summary)}`)
  }
  if (result.reloaded) {
    lines.push('Session capabilities reloaded; newly authored skills/agents are now active.')
  } else if (result.reloadError) {
    lines.push(`Validation passed, but session reload did not run: ${result.reloadError}`)
  }
  return lines.join('\n')
}

function parseValidateInput(params: unknown): {
  kind: ValidatableCapabilityKind
  path: string
  reload: boolean
} {
  const record = isRecord(params) ? params : {}
  const kind = record.kind
  const rawPath = record.path
  if (kind !== 'skill' && kind !== 'agent' && kind !== 'plugin') {
    throw new Error('capability_validate requires kind to be "skill", "agent", or "plugin".')
  }
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    throw new Error('capability_validate requires a non-empty path.')
  }
  return { kind, path: rawPath, reload: record.reload === true }
}

function isWithinRoot(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

export function isPathWithinPhiHome(rawPath: string, homeDir = homedir()): boolean {
  const trimmed = rawPath.trim()
  if (trimmed !== '~' && !trimmed.startsWith('~/') && !trimmed.startsWith('~\\')) {
    return false
  }
  const resolvedTarget = resolve(expandHomePath(trimmed, homeDir))
  const resolvedRoot = resolve(join(homeDir, '.phi'))
  if (!isWithinRoot(resolvedRoot, resolvedTarget)) return false
  if (!existsSync(resolvedTarget) || !existsSync(resolvedRoot)) return true
  try {
    return isWithinRoot(realpathSync(resolvedRoot), realpathSync(resolvedTarget))
  } catch {
    return false
  }
}

function buildRemotePathError(
  kind: ValidatableCapabilityKind,
  rawPath: string
): CapabilityValidationOutput {
  return {
    ok: false,
    kind,
    resolvedPath: rawPath.trim(),
    errors: [
      {
        path: rawPath.trim(),
        message:
          'capability_validate runs on the local desktop host and cannot inspect remote SSH workspace paths; pass a local ~/.phi/... path for user-global skills/agents.'
      }
    ],
    warnings: []
  }
}

async function applyOptionalReload(
  output: CapabilityValidationOutput,
  options: {
    reload: boolean
    isRemoteHost: boolean
    onReload?: (signal?: AbortSignal) => Promise<void>
    signal?: AbortSignal
  }
): Promise<CapabilityValidationOutput> {
  if (!options.reload || !output.ok || output.kind === 'plugin') return output
  if (options.isRemoteHost || !options.onReload) {
    return {
      ...output,
      reloaded: false,
      reloadError:
        'Hot-reload is only supported in local sessions; start a new session to load changes.'
    }
  }
  try {
    await options.onReload(options.signal)
    return { ...output, reloaded: true }
  } catch (error) {
    options.signal?.throwIfAborted()
    return { ...output, reloaded: false, reloadError: errorMessage(error) }
  }
}

export function buildCapabilityValidateTool(options: {
  cwd: string
  executionHost?: 'local' | 'ssh'
  onReload?: (signal?: AbortSignal) => Promise<void>
}): PhiTool {
  return {
    name: 'capability_validate',
    label: '校验能力定义',
    description:
      'Validate an authored Phi skill directory (SKILL.md), agent definition (.md), or plugin directory (phi-package.yaml) against Phi runtime contracts. Always call this after authoring or editing a skill, agent, or plugin. Supports ~ paths (e.g. ~/.phi/skills/<slug>). Set reload=true after a valid local skill or agent edit to hot-reload it into the active session.',
    site: 'runtime',
    approval: 'read',
    concurrency: 'shared',
    loadMode: 'essential',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'path'],
      properties: {
        kind: {
          type: 'string',
          enum: ['skill', 'agent', 'plugin'],
          description: 'Capability contract to validate against.'
        },
        path: {
          type: 'string',
          minLength: 1,
          maxLength: 1000,
          description:
            'Absolute, home (~/.phi/...), or project-relative path to the skill directory (or SKILL.md), agent .md file, or plugin directory (or phi-package.yaml).'
        },
        reload: {
          type: 'boolean',
          description:
            'When true and validation succeeds for a local skill or agent, hot-reload session skills and agents immediately.'
        }
      }
    },
    async execute(_toolCallId, params, _onUpdate, ctx, signal): Promise<PhiToolResult> {
      signal?.throwIfAborted()
      const { kind, path: rawPath, reload } = parseValidateInput(params)
      const isRemoteHost = options.executionHost === 'ssh'

      if (isRemoteHost && !isPathWithinPhiHome(rawPath)) {
        const remoteError = buildRemotePathError(kind, rawPath)
        return {
          content: [{ type: 'text', text: formatValidationText(remoteError) }],
          details: remoteError
        }
      }

      const baseCwd = typeof ctx?.cwd === 'string' && ctx.cwd.trim() ? ctx.cwd : options.cwd
      const validated = validateCapabilityTarget({ kind, path: rawPath, cwd: baseCwd })
      const output = await applyOptionalReload(validated, {
        reload,
        isRemoteHost,
        onReload: options.onReload,
        signal
      })

      return {
        content: [{ type: 'text', text: formatValidationText(output) }],
        details: output
      }
    }
  }
}
