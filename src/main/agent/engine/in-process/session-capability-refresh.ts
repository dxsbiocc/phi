import type { CreateAgentSessionResult } from '@oh-my-pi/pi-coding-agent'
import { type PhiAgentDefinition } from '../../agents/definition'
import { discoverPhiAgents } from '../../agents/discovery'
import { type AgentRunFn, AgentRunRegistry } from '../../agents/registry'
import { buildScriptTools, buildSkillRunTool } from '../../content/skill-tools'
import { type ScriptToolDescriptor } from '../../content/skill-tool-types'
import { filterMainScriptTools } from '../../enablement'
import type { PhiTool } from '../types'
import { UnknownRecord, isRecord, stringValue } from './common'
import { loadDesktopMcpHostTools } from './desktop-mcp-host-tools'
import { requestHost } from './ipc'
import { DefaultResourceLoader } from './session-factory'
import { sessions } from './state'
import { loadSkillScriptTools } from './tool-support'
import { loadWorkerMcpRuntime } from './worker-subsystems'
import {
  coreBundledSkillFiles,
  installedCapabilitySkillFiles,
  isInstalledCapabilitySkillFile,
  refreshInstalledCapabilities
} from './capability-refresh'
import { buildSessionAgentDelegationTools, supportsDelegationTool } from './session-agent-tools'

export function createSessionCapabilityRefreshHandler(deps: {
  record: UnknownRecord
  sessionId: string
  cwd: string
  agentDir: string
  resources: DefaultResourceLoader | undefined
  parentRef: { current?: CreateAgentSessionResult }
  getSessionResourceOptions: () => unknown
  setSessionResourceOptions: (next: unknown) => void
  liveSkills: { allowedSkills: string[] }
  phiAgents: PhiAgentDefinition[]
  agentRunners: Map<string, AgentRunFn>
  runnerFor: (definition: PhiAgentDefinition) => AgentRunFn
  agentRuns: AgentRunRegistry
  capabilityRegistrar: {
    register(tools: readonly PhiTool[], signal?: AbortSignal): Promise<string[]>
  }
  customTools: PhiTool[]
  setSkillTools: (next: ScriptToolDescriptor[]) => void
  onAgentsChanged?: () => void
}): (result: unknown, signal?: AbortSignal) => Promise<void> {
  const {
    record,
    sessionId,
    cwd,
    agentDir,
    resources,
    parentRef,
    getSessionResourceOptions,
    setSessionResourceOptions,
    liveSkills,
    phiAgents,
    agentRunners,
    runnerFor,
    agentRuns,
    capabilityRegistrar,
    customTools,
    setSkillTools,
    onAgentsChanged
  } = deps

  return (result, signal) =>
    refreshInstalledCapabilities(
      result,
      {
        reloadResources: async () => {
          if (!resources || !parentRef.current || sessions.get(sessionId)?.disposing) {
            throw new Error('当前任务已关闭，无法加载新模块')
          }
          const files = [
            ...installedCapabilitySkillFiles(agentDir, cwd),
            ...coreBundledSkillFiles()
          ]
          const previousOptions = getSessionResourceOptions()
          const previous = isRecord(previousOptions) ? previousOptions : {}
          const previousFiles = Array.isArray(previous.additionalSkillFiles)
            ? previous.additionalSkillFiles.filter(
                (file): file is string => typeof file === 'string'
              )
            : []
          setSessionResourceOptions({
            ...previous,
            additionalSkillFiles: [
              ...new Set([
                ...previousFiles.filter((file) => !isInstalledCapabilitySkillFile(file, agentDir)),
                ...files
              ])
            ]
          })
          await resources.reload()
        },
        refreshSkills: async () => {
          await parentRef.current?.session.refreshSkills()
        },
        refreshTools: async (refreshSignal) => {
          const refreshed = await loadSkillScriptTools(cwd, undefined, sessionId)
          if (!refreshed) throw new Error('无法读取已安装模块的脚本工具')
          refreshSignal?.throwIfAborted()
          setSkillTools(refreshed)
          const enabled = filterMainScriptTools(refreshed, liveSkills.allowedSkills)
          const discovered = discoverPhiAgents({
            cwd,
            agentDir
          }).agents.filter((agent) => !phiAgents.some((existing) => existing.name === agent.name))
          const hadDelegationTools = phiAgents.some(supportsDelegationTool)
          for (const definition of discovered) runnerFor(definition)
          const discoveredAgentTools = buildSessionAgentDelegationTools({
            definitions: discovered,
            runnerFor,
            registry: agentRuns,
            toolOptions: { cwd },
            includeRunTools: !hadDelegationTools
          })
          const tools = [
            buildSkillRunTool(requestHost, {
              runtimeSessionId: sessionId,
              allowedSkills: liveSkills.allowedSkills
            }),
            ...buildScriptTools(
              enabled.filter((tool) => tool.attachTo.includes('main')),
              requestHost,
              sessionId
            ),
            ...discoveredAgentTools
          ]
          const added = new Set(await capabilityRegistrar.register(tools, refreshSignal))
          customTools.push(...tools.filter((tool) => added.has(tool.name)))
          const accepted = discovered.filter(
            (agent) => agent.invocation === 'host' || added.has(agent.name)
          )
          for (const agent of discovered) {
            if (!accepted.includes(agent)) agentRunners.delete(agent.name)
          }
          phiAgents.push(...accepted)
          onAgentsChanged?.()
        },
        refreshConnector: async (name) => {
          const entry = sessions.get(sessionId)
          if (!entry || entry.disposing) throw new Error('当前任务已关闭，无法加载新连接器')
          const desktopBindingId = isRecord(record.desktopMcp)
            ? stringValue(record.desktopMcp.bindingId)
            : ''
          if (desktopBindingId) {
            await requestHost(
              'mcp.desktop.close',
              { bindingId: desktopBindingId },
              { originSessionId: sessionId }
            )
            const refreshed = await loadDesktopMcpHostTools({
              sessionId,
              cwd,
              bindingId: desktopBindingId,
              registeredToolNames: customTools
                .filter((tool) => !tool.name.startsWith('mcp__'))
                .map((tool) => tool.name)
            })
            const added = new Set(await capabilityRegistrar.register(refreshed.tools, signal))
            customTools.push(...refreshed.tools.filter((tool) => added.has(tool.name)))
            return
          }
          const { applyConnectorEnabledForSession } = await loadWorkerMcpRuntime()
          await applyConnectorEnabledForSession(entry, name)
        }
      },
      signal
    )
}
