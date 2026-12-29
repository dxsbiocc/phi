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
    const filteredGlobal = globalSkills.filter((skill) => !projectNames.has(skill.name))
    const resolvedNames = new Set([...projectNames, ...filteredGlobal.map((skill) => skill.name)])
    const untrustedProjectSources: RemoteSkillSource[] = projectCatalog.entries
      .filter((entry) => entry.trustState === 'pending' && !resolvedNames.has(entry.name))
      .map((entry) => ({
        name: entry.name,
        filePath: entry.relativePath,
        dir: dirname(entry.relativePath),
        insidePlugin: false,
        remoteProject: true,
        remoteUnsupportedReason: `Remote project skill '${entry.name}' (${entry.relativePath}) has not been trusted yet. Ask the user to trust this server project skill in the Skills panel before running its scripts.`
      }))
    return [...projectCatalog.sources, ...filteredGlobal, ...untrustedProjectSources]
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
  remoteSkillProjectContext: (
    cwd?: string,
    run?: { readonly phiSessionId?: string; readonly projectId?: string }
  ) => RemoteProjectSkillContext
  services?: RemoteProjectSkillServices
}

export interface RemoteProjectSkills {
  listRemoteProjectSkills: (
    cwd?: string,
    run?: { readonly phiSessionId?: string; readonly projectId?: string }
  ) => Promise<SkillSummary[]>
}

export function createRemoteProjectSkills(deps: RemoteProjectSkillsDeps): RemoteProjectSkills {
  const services = deps.services ?? defaultServices

  const listRemoteProjectSkills: RemoteProjectSkills['listRemoteProjectSkills'] = async (
    cwd,
    run
  ) => {
    const [globalSkills, projectCatalog] = await Promise.all([
      services.listGlobalSkills(),
      services.loadRemoteProjectSkillCatalog(deps.remoteSkillProjectContext(cwd, run))
    ])
    const trustedNames = new Set(projectCatalog.sources.map((skill) => skill.name))
    return [
      ...globalSkills.filter((skill) => !trustedNames.has(skill.name)),
      ...projectCatalog.summaries
    ]
  }

  return { listRemoteProjectSkills }
}
