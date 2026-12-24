import { isRecord } from '../../../shared/guards'
import { scriptToolsOf, validateSkill } from '../content/skill'
import { loadedPlugins, type LoadedPlugin } from '../plugins/loader'
import { listActiveSkillPackages } from './store'
import type { PackageType } from './manifest'

export interface RemoteSessionSyncFailure {
  readonly name: string
  readonly reason: string
}

export interface RemoteSessionSyncSummary {
  readonly enabledSkillNames: string[]
  readonly failedSkills?: readonly RemoteSessionSyncFailure[]
  readonly addedAgents?: readonly string[]
  readonly updatedAgents?: readonly string[]
  readonly removedAgents?: readonly string[]
  readonly requiresSessionRefresh?: boolean
  readonly changedAgents?: readonly string[]
}

export interface ActivatedCapabilityUsage {
  readonly type: PackageType
  readonly id: string
  readonly skills?: readonly string[]
  readonly specialists?: readonly string[]
  readonly mainTools?: readonly string[]
  readonly specialistTools?: Readonly<Record<string, readonly string[]>>
  readonly environments?: readonly string[]
  readonly environmentUsageNote?: string
}

export interface ProjectedInstallPackage {
  readonly type: PackageType
  readonly id: string
  readonly version: string
}

export interface ProjectInstallResultOptions {
  readonly agentDir?: string
  readonly executionHost?: 'local' | 'ssh'
  readonly sync?: RemoteSessionSyncSummary
}

const VALID_PACKAGE_TYPES = new Set<PackageType>(['plugin', 'skill', 'wrapper', 'mcp'])

function isPackageType(value: unknown): value is PackageType {
  return typeof value === 'string' && VALID_PACKAGE_TYPES.has(value as PackageType)
}

interface TargetIdentity {
  readonly type: PackageType
  readonly id: string
  readonly version?: string
}

function collectInstallTargets(result: Record<string, unknown>): TargetIdentity[] {
  const seen = new Set<string>()
  const targets: TargetIdentity[] = []
  const push = (type: unknown, id: unknown, version?: unknown): void => {
    if (!isPackageType(type) || typeof id !== 'string' || !id.trim()) return
    const trimmed = id.trim()
    const key = `${type}:${trimmed}`
    if (seen.has(key)) return
    seen.add(key)
    targets.push({
      type,
      id: trimmed,
      ...(typeof version === 'string' && version.trim() ? { version: version.trim() } : {})
    })
  }

  if (isRecord(result.root)) {
    push(result.root.type, result.root.id, result.root.version)
  }
  if (Array.isArray(result.usage)) {
    for (const entry of result.usage) {
      if (isRecord(entry)) push(entry.type, entry.id, entry.version)
    }
  }
  return targets
}

function safeLoadedPlugins(agentDir: string | undefined): Map<string, LoadedPlugin> {
  if (!agentDir) return new Map()
  try {
    return new Map(loadedPlugins({ agentDir }).map((plugin) => [plugin.id, plugin]))
  } catch {
    return new Map()
  }
}

function safeActiveSkillPackageDirs(agentDir: string | undefined): Map<string, string> {
  if (!agentDir) return new Map()
  try {
    return new Map(listActiveSkillPackages(agentDir).map((pkg) => [pkg.id, pkg.dir]))
  } catch {
    return new Map()
  }
}

function summarizePluginUsage(
  target: TargetIdentity,
  plugin: LoadedPlugin | undefined,
  sync?: RemoteSessionSyncSummary
): ActivatedCapabilityUsage {
  const base: ActivatedCapabilityUsage = {
    type: 'plugin',
    id: target.id
  }
  if (!plugin) return base

  const syncedNames = sync ? new Set(sync.enabledSkillNames) : undefined
  const agentsBlocked = sync?.requiresSessionRefresh === true
  const specialists = agentsBlocked ? [] : plugin.agents.map((agent) => agent.name)

  const mainSkills: string[] = []
  const mainTools: string[] = []
  const specialistToolsMap = new Map<string, string[]>()

  for (const skill of plugin.skills) {
    if (syncedNames && !syncedNames.has(skill.name)) continue
    const attachTo = skill.phi?.attachTo ?? ['main']
    if (attachTo.includes('main')) {
      mainSkills.push(`skill://${skill.name}`)
    }
    for (const tool of scriptToolsOf(skill, { prefix: plugin.toolPrefix })) {
      if (tool.attachTo.includes('main')) {
        mainTools.push(tool.name)
      }
      if (agentsBlocked) continue
      for (const owner of tool.attachTo) {
        if (owner === 'main') continue
        const bucket = specialistToolsMap.get(owner) ?? []
        if (!bucket.includes(tool.name)) bucket.push(tool.name)
        specialistToolsMap.set(owner, bucket)
      }
    }
  }

  const specialistTools: Record<string, readonly string[]> = {}
  for (const [owner, tools] of specialistToolsMap.entries()) {
    if (tools.length > 0) specialistTools[owner] = [...new Set(tools)].sort()
  }
  const environments = Object.values(plugin.environments).map((env) => `plugin:${env.name}`)
  const environmentUsageNote =
    specialists.length > 0 && environments.length > 0
      ? 'Delegating to this plugin specialist automatically prepares and binds its managed environment; you usually do not need to call env_build manually from the main session.'
      : undefined

  return {
    ...base,
    ...(mainSkills.length > 0 ? { skills: [...new Set(mainSkills)].sort() } : {}),
    ...(specialists.length > 0 ? { specialists: [...new Set(specialists)].sort() } : {}),
    ...(mainTools.length > 0 ? { mainTools: [...new Set(mainTools)].sort() } : {}),
    ...(Object.keys(specialistTools).length > 0 ? { specialistTools } : {}),
    ...(environments.length > 0 ? { environments: [...new Set(environments)].sort() } : {}),
    ...(environmentUsageNote ? { environmentUsageNote } : {})
  }
}

function summarizeSkillUsage(
  target: TargetIdentity,
  skillDir: string | undefined,
  sync?: RemoteSessionSyncSummary
): ActivatedCapabilityUsage {
  const syncedNames = sync ? new Set(sync.enabledSkillNames) : undefined
  let skillName = target.id
  let mainTools: string[] = []

  if (skillDir) {
    try {
      const validated = validateSkill(skillDir, { insidePlugin: false })
      if (validated.ok && validated.skill) {
        skillName = validated.skill.name
        if (!syncedNames || syncedNames.has(skillName)) {
          mainTools = scriptToolsOf(validated.skill, { prefix: skillName })
            .filter((tool) => tool.attachTo.includes('main'))
            .map((tool) => tool.name)
        }
      }
    } catch {
      // Best-effort metadata inspection; fall back to logical target ID.
    }
  }

  const skills = !syncedNames || syncedNames.has(skillName) ? [`skill://${skillName}`] : []

  return {
    type: 'skill',
    id: target.id,
    ...(skills.length > 0 ? { skills } : {}),
    ...(mainTools.length > 0 ? { mainTools: [...new Set(mainTools)].sort() } : {})
  }
}

function projectPackages(
  result: Record<string, unknown>,
  targets: readonly TargetIdentity[]
): ProjectedInstallPackage[] | undefined {
  if (!Array.isArray(result.packages)) return undefined
  const targetKeys = new Set(targets.map((target) => `${target.type}:${target.id}`))
  const projected: ProjectedInstallPackage[] = []
  const seen = new Set<string>()
  for (const item of result.packages) {
    if (!isRecord(item) || !isPackageType(item.type) || typeof item.id !== 'string') continue
    const key = `${item.type}:${item.id}`
    if (targetKeys.size > 0 && !targetKeys.has(key)) continue
    if (seen.has(key)) continue
    seen.add(key)
    projected.push({
      type: item.type,
      id: item.id,
      version: typeof item.version === 'string' ? item.version : ''
    })
  }
  return projected
}

/**
 * Projects an internal CapabilityService install result into a location-transparent,
 * Ack-aware receipt safe to send to both local and remote kernels (and their LLMs).
 *
 * Never exposes host filesystem paths (`dir`, `path`) or unrelated installed packages.
 */
export function projectInstallResultForKernel(
  result: unknown,
  options: ProjectInstallResultOptions
): unknown {
  if (!isRecord(result) || result.ok !== true) return result

  const targets = collectInstallTargets(result)
  const plugins = safeLoadedPlugins(options.agentDir)
  const skillDirs = safeActiveSkillPackageDirs(options.agentDir)
  const sync = options.executionHost === 'ssh' ? options.sync : undefined

  const usage: ActivatedCapabilityUsage[] = targets.map((target) => {
    if (target.type === 'plugin') {
      return summarizePluginUsage(target, plugins.get(target.id), sync)
    }
    if (target.type === 'skill') {
      return summarizeSkillUsage(target, skillDirs.get(target.id), sync)
    }
    return {
      type: target.type,
      id: target.id
    }
  })

  const packages = projectPackages(result, targets)
  const projected: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(result)) {
    if (key === 'packages' || key === 'usage' || key === 'dir' || key === 'path') continue
    projected[key] = value
  }
  if (packages !== undefined) projected.packages = packages
  if (usage.length > 0) projected.usage = usage

  if (options.executionHost === 'ssh') {
    projected.executionLocality = 'remote_synced'
    if (result.installed !== true && result.status === 'already_ready' && sync) {
      projected.reconciled = true
    }
    if (sync) {
      if (sync.failedSkills && sync.failedSkills.length > 0) {
        projected.remoteSync = {
          syncedSkills: [...sync.enabledSkillNames],
          failedSkills: sync.failedSkills.map((item) => ({ ...item }))
        }
      }
      if (sync.requiresSessionRefresh === true) {
        projected.requiresSessionRefresh = true
        if (sync.changedAgents && sync.changedAgents.length > 0) {
          projected.changedAgents = [...sync.changedAgents]
        }
        if (result.status === 'already_ready') {
          projected.message =
            '能力已同步到远端，但部分 Specialist 定义发生变化或重载失败，需重新打开当前会话后生效。'
        }
      }
    }
  }

  return projected
}
