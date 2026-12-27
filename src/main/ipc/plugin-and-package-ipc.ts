import { IPC } from '../../shared/ipcChannels'
import { focusAuthWindow } from '../focus-auth-window'
import { registerAgentsIpc } from './agents-ipc'
import { registerGithubSourceIpc } from './github-sources-ipc'
import { registerMcpIpc } from './mcp-ipc'
import { registerPackageCatalogIpc, registerPackageOperationsIpc } from './packages-ipc'
import { registerPhiPluginIpc } from './phi-plugins-ipc'
import { registerPluginInstallJobsIpc } from './plugin-install-jobs-ipc'
import { registerSkillsIpc } from './skills-ipc'
import { registerWrapperPlanIpc } from './wrappers-ipc'

type PluginInstallJobsOptions = Parameters<typeof registerPluginInstallJobsIpc>[0]
type PhiPluginOptions = Parameters<typeof registerPhiPluginIpc>[0]
type PackageCatalogOptions = Parameters<typeof registerPackageCatalogIpc>[0]
type GithubSourceOptions = Parameters<typeof registerGithubSourceIpc>[0]
type SkillsOptions = Parameters<typeof registerSkillsIpc>[0]
type AgentsOptions = Parameters<typeof registerAgentsIpc>[0]
type McpOptions = Parameters<typeof registerMcpIpc>[0]
type WrapperPlanOptions = Parameters<typeof registerWrapperPlanIpc>[0]

export interface RegisterPluginAndPackageIpcOptions {
  readonly ipcMain: PluginInstallJobsOptions['ipcMain']
  readonly pluginInstallJobs: PluginInstallJobsOptions['pluginInstallJobs']
  readonly lifecycle: {
    readonly getAppVersion: PackageCatalogOptions['lifecycle']['getAppVersion']
    readonly invalidateAgentSession: PhiPluginOptions['lifecycle']['invalidateAgentSession']
    readonly notifyResourcesChanged: NonNullable<
      PhiPluginOptions['lifecycle']['notifyResourcesChanged']
    >
    readonly logUnexpectedError: PhiPluginOptions['lifecycle']['logUnexpectedError']
    readonly sendToAllWindows?: PluginInstallJobsOptions['sendToAllWindows']
  }
  readonly workspace: PackageCatalogOptions['workspace']
  readonly windows: PackageCatalogOptions['windows']
  readonly plugins: PackageCatalogOptions['plugins']
  readonly packages: PackageCatalogOptions['packages']
  readonly sources: GithubSourceOptions['sources']
  readonly updates: PackageCatalogOptions['updates'] & {
    readonly clearCachedPackageUpdates: GithubSourceOptions['updates']['clearCachedPackageUpdates']
    readonly getMainWindow: () => {
      isDestroyed(): boolean
      webContents: { send(channel: string, ...args: unknown[]): void }
    } | null
  }
}

export function registerPluginAndPackageIpc(options: RegisterPluginAndPackageIpcOptions): void {
  registerPluginInstallJobsIpc({
    ipcMain: options.ipcMain,
    pluginInstallJobs: options.pluginInstallJobs,
    sendToAllWindows: options.lifecycle.sendToAllWindows
  })
  registerPhiPluginIpc({
    ipcMain: options.ipcMain,
    lifecycle: {
      invalidateAgentSession: options.lifecycle.invalidateAgentSession,
      notifyResourcesChanged: options.lifecycle.notifyResourcesChanged,
      logUnexpectedError: options.lifecycle.logUnexpectedError
    },
    workspace: options.workspace,
    plugins: options.plugins,
    windows: options.windows
  })
  const packagesIpcOptions: PackageCatalogOptions = {
    ipcMain: options.ipcMain,
    lifecycle: {
      getAppVersion: options.lifecycle.getAppVersion,
      invalidateAgentSession: options.lifecycle.invalidateAgentSession,
      notifyResourcesChanged: options.lifecycle.notifyResourcesChanged
    },
    workspace: options.workspace,
    windows: options.windows,
    plugins: options.plugins,
    packages: options.packages,
    updates: options.updates
  }
  registerPackageCatalogIpc(packagesIpcOptions)
  registerGithubSourceIpc({
    ipcMain: options.ipcMain,
    workspace: options.workspace,
    sources: options.sources,
    updates: {
      clearCachedPackageUpdates: options.updates.clearCachedPackageUpdates,
      sendNoAvailableUpdates: () => {
        const mainWindow = options.updates.getMainWindow()
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send(IPC.packages.updatesAvailable, [])
        }
      }
    }
  })
  registerPackageOperationsIpc(packagesIpcOptions)
}

export interface RegisterCapabilityResourceIpcOptions {
  readonly ipcMain: SkillsOptions['ipcMain']
  readonly lifecycle: {
    readonly getAppVersion: SkillsOptions['lifecycle']['getAppVersion']
    readonly invalidateResourceSessions: SkillsOptions['lifecycle']['invalidateAgentSession']
    readonly invalidateAgentSession: McpOptions['lifecycle']['invalidateAgentSession']
    readonly notifyResourcesChanged: SkillsOptions['lifecycle']['notifyResourcesChanged']
    readonly sendToAllWindows: McpOptions['lifecycle']['sendToAllWindows']
  }
  readonly workspace: {
    readonly agentDir: string
    readonly bundledDir: string
    readonly getCurrentCwd: () => string
    readonly isRemoteResourceScope: SkillsOptions['workspace']['isRemoteResourceScope']
    readonly remoteSkillProjectContext: SkillsOptions['workspace']['remoteSkillProjectContext']
    readonly listRemoteProjectSkills: SkillsOptions['workspace']['listRemoteProjectSkills']
    readonly currentRemoteAnalysisProject: AgentsOptions['workspace']['currentRemoteAnalysisProject']
  }
  readonly plugins: SkillsOptions['plugins']
  readonly packages: McpOptions['packages']
  readonly customAuthorization: McpOptions['customAuthorization']
  readonly wrappersIpcOptions: WrapperPlanOptions
}

export function registerCapabilityResourceIpc(options: RegisterCapabilityResourceIpcOptions): void {
  registerSkillsIpc({
    ipcMain: options.ipcMain,
    lifecycle: {
      invalidateAgentSession: options.lifecycle.invalidateResourceSessions,
      invalidateMcpSession: () => options.lifecycle.invalidateAgentSession(),
      getAppVersion: options.lifecycle.getAppVersion,
      notifyResourcesChanged: options.lifecycle.notifyResourcesChanged
    },
    workspace: {
      agentDir: options.workspace.agentDir,
      getCurrentCwd: options.workspace.getCurrentCwd,
      isRemoteResourceScope: options.workspace.isRemoteResourceScope,
      remoteSkillProjectContext: options.workspace.remoteSkillProjectContext,
      listRemoteProjectSkills: options.workspace.listRemoteProjectSkills
    },
    plugins: options.plugins
  })
  registerAgentsIpc({
    ipcMain: options.ipcMain,
    lifecycle: { invalidateAgentSession: options.lifecycle.invalidateResourceSessions },
    workspace: {
      agentDir: options.workspace.agentDir,
      bundledDir: options.workspace.bundledDir,
      getCurrentCwd: options.workspace.getCurrentCwd,
      currentRemoteAnalysisProject: options.workspace.currentRemoteAnalysisProject,
      isRemoteResourceScope: options.workspace.isRemoteResourceScope
    }
  })
  registerMcpIpc({
    ipcMain: options.ipcMain,
    lifecycle: {
      getAppVersion: options.lifecycle.getAppVersion,
      invalidateAgentSession: options.lifecycle.invalidateAgentSession,
      sendToAllWindows: options.lifecycle.sendToAllWindows,
      focusAuthWindow: (sender) => focusAuthWindow({ sender })
    },
    workspace: {
      agentDir: options.workspace.agentDir,
      getCurrentCwd: options.workspace.getCurrentCwd,
      isRemoteResourceScope: options.workspace.isRemoteResourceScope,
      resolveRemoteProjectContext: options.workspace.remoteSkillProjectContext
    },
    packages: options.packages,
    customAuthorization: options.customAuthorization
  })
  registerWrapperPlanIpc(options.wrappersIpcOptions)
}
