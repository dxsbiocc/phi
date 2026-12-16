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
import {
  extractInstalledPluginIdsFromInstallResult,
  filterDesktopMcpToolsForHost
} from './session-discovery-helpers'
import { requestHost } from './ipc'
import { DefaultResourceLoader } from './session-factory'
import { sessions } from './state'
import { loadSkillScriptTools } from './tool-support'
import { recordSessionDeclaredToolClassifications } from './tool-policy-store'
import { loadWorkerMcpRuntime } from './worker-subsystems'
import {
  coreBundledSkillFiles,
  installedCapabilitySkillFiles,
  isInstalledCapabilitySkillFile,
  refreshInstalledCapabilities
} from './capability-refresh'
import { buildSessionAgentDelegationTools, supportsDelegationTool } from './session-agent-tools'
import type { CapabilityActivationController } from './capability-activation'
import type { SessionResourceSnapshot } from './session-resource-input'
import { listInstalledPlugins } from '../../plugins/loader'
import { buildCapabilityCatalogSnapshot } from './capability-prerouter'
import {
  listWrapperCompositionCatalog,
  resetWrapperCompositionCatalogCache
} from '../../wrappers/composition/discovery'
import { extractWrapperManifestTools } from '../../wrappers/composition/manifest'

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
    register(
      tools: readonly PhiTool[],
      signal?: AbortSignal,
      options?: { replaceOwned?: boolean }
    ): Promise<string[]>
  }
  customTools: PhiTool[]
  setSkillTools: (next: ScriptToolDescriptor[]) => void
  onAgentsChanged?: () => void
  resourceSnapshot?: SessionResourceSnapshot
  capabilityController?: CapabilityActivationController
  resolveEcosystemEnvironment?: (ecosystem: 'python' | 'r') => string | undefined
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
    onAgentsChanged,
    resourceSnapshot,
    capabilityController,
    resolveEcosystemEnvironment
  } = deps

  return (result, signal) =>
    refreshInstalledCapabilities(
      result,
      {
        reloadResources: async () => {
          if (!resources || !parentRef.current || sessions.get(sessionId)?.disposing) {
            throw new Error('当前任务已关闭，无法加载新模块')
          }
          const isRemoteHost = record.executionHost === 'ssh' || record.remoteProject != null
          if (!isRemoteHost) {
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
          }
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
          const isRemoteRefresh = record.executionHost === 'ssh' || record.remoteProject != null
          const discovered = isRemoteRefresh
            ? []
            : discoverPhiAgents({
                cwd,
                agentDir,
                scope: 'local'
              }).agents.filter((agent) => !phiAgents.some((existing) => existing.name === agent.name))
          const hadDelegationTools = phiAgents.some(supportsDelegationTool)
          for (const definition of discovered) runnerFor(definition)
          const discoveredAgentTools = buildSessionAgentDelegationTools({
            definitions: discovered,
            runnerFor,
            registry: agentRuns,
            toolOptions: { cwd, ...(isRemoteRefresh ? { remote: true } : {}) },
            includeRunTools: !hadDelegationTools
          })
          const tools = [
            buildSkillRunTool(requestHost, {
              runtimeSessionId: sessionId,
              allowedSkills: liveSkills.allowedSkills,
              ...(resolveEcosystemEnvironment ? { resolveEcosystemEnvironment } : {})
            }),
            ...buildScriptTools(
              enabled.filter((tool) => tool.attachTo.includes('main')),
              requestHost,
              {
                runtimeSessionId: sessionId,
                ...(resolveEcosystemEnvironment ? { resolveEcosystemEnvironment } : {})
              }
            ),
            ...discoveredAgentTools
          ]
          const added = new Set(await capabilityRegistrar.register(tools, refreshSignal))
          customTools.push(...tools.filter((tool) => added.has(tool.name)))
          recordSessionDeclaredToolClassifications(sessionId, tools)
          const accepted = discovered.filter(
            (agent) => agent.invocation === 'host' || added.has(agent.name)
          )
          for (const agent of discovered) {
            if (!accepted.includes(agent)) agentRunners.delete(agent.name)
          }
          phiAgents.push(...accepted)
          if (resourceSnapshot) {
            try {
              const isRemoteHost = record.executionHost === 'ssh' || record.remoteProject != null
              const prevCatalog = resourceSnapshot.capabilityCatalog
              const wrappers = isRemoteHost
                ? (prevCatalog?.installedWrappers ?? [])
                : (() => {
                    resetWrapperCompositionCatalogCache()
                    const prevById = new Map(
                      (prevCatalog?.installedWrappers ?? []).map((item) => [item.id, item])
                    )
                    return listWrapperCompositionCatalog({ agentDir, projectDir: cwd }).map(
                      (entry) => {
                        const prev = prevById.get(entry.manifest.id)
                        const manifestMeta = entry.manifest as {
                          version?: string
                          tags?: readonly string[]
                          platforms?: readonly string[]
                          executionLocality?: string
                          inputs?: Record<string, unknown>
                          outputs?: Record<string, unknown>
                        }
                        const tools = extractWrapperManifestTools(entry.manifest, entry.toolFamily, {
                          wrapperDir: entry.wrapperDir,
                          componentDir: entry.componentDir
                        })
                        return {
                          ...prev,
                          id: entry.manifest.id,
                          title: entry.manifest.name,
                          summary: entry.manifest.summary,
                          ...(entry.packageId ? { packageId: entry.packageId } : {}),
                          ...(tools.length > 0 ? { tools } : {}),
                          ...(manifestMeta.version ? { version: manifestMeta.version } : {}),
                          ...(manifestMeta.tags ? { tags: [...manifestMeta.tags] } : {}),
                          ...(manifestMeta.platforms
                            ? { platforms: [...manifestMeta.platforms] }
                            : {}),
                          ...(manifestMeta.executionLocality
                            ? { executionLocality: manifestMeta.executionLocality }
                            : {})
                        }
                      }
                    )
                  })()
              const newlyInstalledPlugins = extractInstalledPluginIdsFromInstallResult(result)
              const installedPluginIds = isRemoteHost
                ? [
                    ...new Set([
                      ...(prevCatalog?.installedPluginIds ?? []),
                      ...newlyInstalledPlugins
                    ])
                  ].sort()
                : (() => {
                    try {
                      return [
                        ...new Set([
                          ...listInstalledPlugins({ agentDir, projectDir: cwd })
                            .filter((plugin) => plugin.enabled)
                            .map((plugin) => plugin.id),
                          ...newlyInstalledPlugins
                        ])
                      ].sort()
                    } catch {
                      return [
                        ...new Set([
                          ...(prevCatalog?.installedPluginIds ?? []),
                          ...newlyInstalledPlugins
                        ])
                      ].sort()
                    }
                  })()
              const refreshedCatalogPackages = isRemoteHost
                ? (prevCatalog?.catalogPackages ?? [])
                : (() => {
                    try {
                      const fresh = buildCapabilityCatalogSnapshot(agentDir, cwd)
                      return fresh.catalogPackages.length > 0
                        ? fresh.catalogPackages
                        : (prevCatalog?.catalogPackages ?? [])
                    } catch {
                      return prevCatalog?.catalogPackages ?? []
                    }
                  })()
              const prevGen = prevCatalog?.generation ?? 'default'
              const nextGen = `${prevGen.split('#')[0]}#${Date.now()}`
              resourceSnapshot.capabilityCatalog = {
                generation: nextGen,
                installedWrappers: wrappers,
                ...(installedPluginIds.length > 0 ? { installedPluginIds } : {}),
                catalogPackages: refreshedCatalogPackages
              }
            } catch {
              // Wrapper catalog refresh is best-effort on remote/restricted runtimes.
            }
          }
          onAgentsChanged?.()
          capabilityController?.markChanged()
        },
        refreshConnector: async (name) => {
          const entry = sessions.get(sessionId)
          if (!entry || entry.disposing) throw new Error('当前任务已关闭，无法加载新连接器')
          const desktopBindingId = isRecord(record.desktopMcp)
            ? stringValue(record.desktopMcp.bindingId)
            : ''
          if (desktopBindingId) {
            if (capabilityController) {
              await capabilityController.closeDesktopMcp().catch(() => undefined)
            } else {
              await requestHost(
                'mcp.desktop.close',
                { bindingId: desktopBindingId },
                { originSessionId: sessionId }
              )
            }
            let refreshed: Awaited<ReturnType<typeof loadDesktopMcpHostTools>>
            try {
              refreshed = await loadDesktopMcpHostTools({
                sessionId,
                cwd,
                bindingId: desktopBindingId,
                registeredToolNames: customTools
                  .filter((tool) => !tool.name.startsWith('mcp__'))
                  .map((tool) => tool.name)
              })
            } catch (error) {
              if (capabilityController) {
                // Previous desktop binding was closed; retire stale desktop tools cleanly.
                await capabilityController.syncDesktopMcp(undefined).catch(() => undefined)
              }
              throw error
            }
            filterDesktopMcpToolsForHost(refreshed.tools, record, resourceSnapshot)
            if (capabilityController) {
              try {
                // `syncDesktopMcp` stores `refreshed` (including `refreshed.skipped`) so
                // `listUnavailableMcpServers()` stays reconciled without overwriting leased errors.
                await capabilityController.syncDesktopMcp(refreshed, {
                  promoteNewlyAdded: true,
                  signal
                })
              } catch (error) {
                await refreshed.close().catch(() => undefined)
                await capabilityController.syncDesktopMcp(undefined).catch(() => undefined)
                throw error
              }
              return
            }
            const added = new Set(await capabilityRegistrar.register(refreshed.tools, signal))
            customTools.push(...refreshed.tools.filter((tool) => added.has(tool.name)))
            recordSessionDeclaredToolClassifications(sessionId, refreshed.tools)
            return
          }
          const { applyConnectorEnabledForSession } = await loadWorkerMcpRuntime()
          await applyConnectorEnabledForSession(entry, name)
        }
      },
      signal
    )
}
