import { dirname } from 'node:path'
import type { SkillSummary } from '../../../shared/skillTypes'
import {
  loadRemoteProjectSkillCatalog,
  type RemoteProjectSkillContext
} from '../content/remote-project-skill-service'
import { loadedPlugins } from '../plugins/loader'
import { remoteProjectAnchorPath } from '../remote-project-anchor'
import { listGlobalSkills } from '../resources'
import type { RemoteSkillSource } from './types'
import type { RemoteRuntimeTarget } from './workspace'

export function createRemoteRuntimeSkillLister(
  agentDir: string
): (
  _runtimeSessionId?: string,
  target?: RemoteRuntimeTarget
) => Promise<readonly RemoteSkillSource[]> {
  return async (_runtimeSessionId, target) => {
    const plugins = new Map(loadedPlugins({ agentDir }).map((p) => [p.id, p]))
    const globalSkills = (await listGlobalSkills())
      .filter((skill) => skill.enabled)
      .map((skill) => {
        const plugin = skill.sourceId ? plugins.get(skill.sourceId) : undefined
        return {
          name: skill.name,
          filePath: skill.filePath,
          dir: dirname(skill.filePath),
          insidePlugin: skill.sourceCategory === 'plugin',
          ...(plugin
            ? { pluginId: plugin.id, toolPrefix: plugin.toolPrefix, allowedRoot: plugin.dir }
            : {})
        }
      })
    if (!target) return globalSkills
    const projectCatalog = await loadRemoteProjectSkillCatalog({
      sessionId: target.sessionId,
      projectId: target.projectId,
      cwd: remoteProjectAnchorPath(target.projectId, agentDir),
      agentDir
    })
    const projectNames = new Set(projectCatalog.sources.map((skill) => skill.name))
    return [
      ...projectCatalog.sources,
      ...globalSkills.filter((skill) => !projectNames.has(skill.name))
    ]
  }
}

export interface RemoteProjectSkillServices {
  listGlobalSkills: typeof listGlobalSkills
  loadRemoteProjectSkillCatalog: typeof loadRemoteProjectSkillCatalog
}

const defaultServices: RemoteProjectSkillServices = {
  listGlobalSkills,
  loadRemoteProjectSkillCatalog
}

export interface RemoteProjectSkillsDeps {
  remoteSkillProjectContext: (cwd?: string) => RemoteProjectSkillContext
  services?: RemoteProjectSkillServices
}

export interface RemoteProjectSkills {
  listRemoteProjectSkills: (cwd?: string) => Promise<SkillSummary[]>
}

export function createRemoteProjectSkills(deps: RemoteProjectSkillsDeps): RemoteProjectSkills {
  const services = deps.services ?? defaultServices

  const listRemoteProjectSkills: RemoteProjectSkills['listRemoteProjectSkills'] = async (cwd) => {
    const [globalSkills, projectCatalog] = await Promise.all([
      services.listGlobalSkills(),
      services.loadRemoteProjectSkillCatalog(deps.remoteSkillProjectContext(cwd))
    ])
    const trustedNames = new Set(projectCatalog.sources.map((skill) => skill.name))
    return [
      ...globalSkills.filter((skill) => !trustedNames.has(skill.name)),
      ...projectCatalog.summaries
    ]
  }

  return { listRemoteProjectSkills }
}
