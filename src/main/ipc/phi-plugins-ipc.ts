// Owns Phi Plugin IPC registration and request orchestration.
// Receives only the lifecycle, workspace, window, and plugin collaborators it uses.
import semver from 'semver'

import { dialog, type BrowserWindow, type IpcMain } from 'electron'

import { errorMessage } from '../../shared/errorCodes'
import { IPC } from '../../shared/ipcChannels'
import type { PhiPluginCatalogDetailResult } from '../../shared/phiPluginDetailTypes'
import type { PhiPluginInstallPreview } from '../../shared/phiPluginTypes'
import { readAppSettings } from '../agent/app-settings'
import { writeAppLog } from '../agent/app-logger'
import type { EnvironmentBuilds } from '../agent/content/environment-builds'
import { collectGarbageAsync } from '../agent/envs/gc'
import { getRuntimeRoot } from '../agent/envs/runtime'
import { runPackageMutation } from '../agent/packages/mutation-queue'
import { createPhiPluginManagementView } from '../agent/plugins/phi-plugin-management-view'
import type { PluginInstallJobs } from '../agent/plugins/plugin-install-jobs'
import {
  installPlugin as installPhiPlugin,
  listInstalledPlugins,
  setPluginEnabled,
  uninstallPlugin as uninstallPhiPlugin,
  upgradePlugin,
  type PluginLifecycleResult,
  type PluginNamespace
} from '../agent/plugins/loader'
import { validatePlugin } from '../agent/plugins/validate'
import { visualizationTemplateCatalog } from '../agent/plugins/visualization-catalog'
import { nativeUiCopy } from '../native-ui-copy'
import { getOfficialWebsitePluginDetail } from '../agent/packages/official-website-plugin-detail'

export interface PhiPluginIpcOptions {
  ipcMain: Pick<IpcMain, 'handle'>
  lifecycle: {
    invalidateAgentSession: () => Promise<void>
    notifyResourcesChanged?: () => void
    logUnexpectedError: (error: unknown) => void
  }
  workspace: {
    agentDir: string
  }
  plugins: {
    installedPluginNamespace: (projectDir?: string) => Promise<PluginNamespace>
    environmentBuilds: Pick<EnvironmentBuilds, 'start'>
    installJobs: Pick<PluginInstallJobs, 'begin'>
  }
  windows: {
    getActiveWindow: () => BrowserWindow | null
  }
}

type PhiPluginIpcContext = ReturnType<typeof createPhiPluginIpcContext>

function createPhiPluginIpcContext(options: PhiPluginIpcOptions): {
  options: PhiPluginIpcOptions
  AGENT_DIR: string
  view: ReturnType<typeof createPhiPluginManagementView>
} {
  const AGENT_DIR = options.workspace.agentDir
  return {
    options,
    AGENT_DIR,
    view: createPhiPluginManagementView(AGENT_DIR)
  }
}

export function registerPhiPluginIpc(options: PhiPluginIpcOptions): void {
  const context = createPhiPluginIpcContext(options)
  registerPhiPluginBrowseIpc(context)
  registerPhiPluginInstallIpc(context)
  registerPhiPluginStateIpc(context)
}

function registerPhiPluginBrowseIpc(context: PhiPluginIpcContext): void {
  const ipcMain = context.options.ipcMain
  const getActiveWindow = context.options.windows.getActiveWindow
  const logUnexpectedError = context.options.lifecycle.logUnexpectedError
  const phiPluginListItems = context.view.listItems
  const phiPluginProblemView = context.view.problem
  const phiPluginInstallPreview = context.view.installPreview
  ipcMain.handle(IPC.phiPlugins.list, async () => phiPluginListItems())
  ipcMain.handle(
    IPC.phiPlugins.catalogDetail,
    async (_, id: unknown): Promise<PhiPluginCatalogDetailResult> => {
      if (typeof id !== 'string') return { status: 'unavailable', reason: 'failed' }
      return getOfficialWebsitePluginDetail(id)
    }
  )
  ipcMain.handle(IPC.phiPlugins.visualizationTemplates, () =>
    visualizationTemplateCatalog({ agentDir: context.AGENT_DIR })
  )
  ipcMain.handle(IPC.phiPlugins.pickDirectory, async () => {
    const window = getActiveWindow()
    const dialogCopy = nativeUiCopy(readAppSettings().uiLanguage)
    const options: Electron.OpenDialogOptions = {
      title: dialogCopy.selectPlugin,
      buttonLabel: dialogCopy.select,
      properties: ['openDirectory']
    }
    const result = window
      ? await dialog.showOpenDialog(window, options)
      : await dialog.showOpenDialog(options)
    return result.canceled ? null : (result.filePaths[0] ?? null)
  })
  ipcMain.handle(IPC.phiPlugins.previewDirectory, async (_, path: unknown) => {
    if (typeof path !== 'string' || path.trim().length === 0) {
      return {
        ok: false,
        path: '',
        problems: [
          phiPluginProblemView({
            level: 'error',
            path: 'path',
            message: 'Select a valid Plugin directory'
          })
        ]
      } satisfies PhiPluginInstallPreview
    }
    try {
      return phiPluginInstallPreview(path)
    } catch (error) {
      logUnexpectedError(error)
      return {
        ok: false,
        path,
        problems: [
          phiPluginProblemView({
            level: 'error',
            path: 'preview',
            message: `Plugin validation failed: ${errorMessage(error)}`
          })
        ]
      } satisfies PhiPluginInstallPreview
    }
  })
}

function registerPhiPluginInstallIpc(context: PhiPluginIpcContext): void {
  const { options, AGENT_DIR, view } = context
  const ipcMain = options.ipcMain
  const invalidateAgentSession = options.lifecycle.invalidateAgentSession
  const logUnexpectedError = options.lifecycle.logUnexpectedError
  const installedPluginNamespace = options.plugins.installedPluginNamespace
  const environmentBuilds = options.plugins.environmentBuilds
  const installJobs = options.plugins.installJobs
  const phiPluginMutation = view.mutation
  const failedPhiPluginMutation = view.failedMutation
  ipcMain.handle(IPC.phiPlugins.installFromDirectory, async (_, path: unknown) => {
    if (typeof path !== 'string' || path.trim().length === 0) {
      return failedPhiPluginMutation('path', 'Select a valid Plugin directory')
    }
    let tracked: ReturnType<PluginInstallJobs['begin']>
    try {
      const validation = validatePlugin(path)
      if (!validation.ok || !validation.plugin) {
        return phiPluginMutation({
          ok: false,
          errors: validation.errors,
          warnings: validation.warnings
        })
      }
      const manifest = validation.plugin.manifest
      const existingBeforeQueue = listInstalledPlugins({ agentDir: AGENT_DIR }).find(
        (plugin) => plugin.id === manifest.id
      )
      if (existingBeforeQueue && !semver.gt(manifest.version, existingBeforeQueue.version)) {
        return failedPhiPluginMutation(
          'version',
          `${existingBeforeQueue.id} ${existingBeforeQueue.version} is already installed. Select a newer version to upgrade.`
        )
      }
      const initialAction = existingBeforeQueue ? 'upgrade' : 'install'
      const job = installJobs.begin({
        pluginId: manifest.id,
        title: manifest.title,
        version: manifest.version,
        action: initialAction
      })
      if (!job) {
        return failedPhiPluginMutation(
          'install',
          `${manifest.title} is already being ${initialAction === 'upgrade' ? 'upgraded' : 'installed'}.`
        )
      }
      tracked = job
      job.step?.('preparing')
      job.step?.('queued')
      return await runPackageMutation(async () => {
        // Re-check installed state inside the serialized queue in case an earlier queued
        // install or upgrade modified the same plugin before this turn started.
        const existing = listInstalledPlugins({ agentDir: AGENT_DIR }).find(
          (plugin) => plugin.id === manifest.id
        )
        if (existing && !semver.gt(manifest.version, existing.version)) {
          job.fail('upgrade-failed')
          return failedPhiPluginMutation(
            'version',
            `${existing.id} ${existing.version} is already installed. Select a newer version to upgrade.`
          )
        }
        const action = existing ? 'upgrade' : 'install'
        const names = await installedPluginNamespace()
        job.step?.('installing')
        let result: PluginLifecycleResult
        if (!existing) {
          result = installPhiPlugin(path, {
            agentDir: AGENT_DIR,
            runtimeRoot: getRuntimeRoot(),
            names,
            source: 'local'
          })
        } else {
          result = await upgradePlugin(path, {
            agentDir: AGENT_DIR,
            runtimeRoot: getRuntimeRoot(),
            names,
            source: 'local',
            build: (descriptor, buildOpts) => {
              job.step?.('building_environment', descriptor.ref)
              return environmentBuilds.start(descriptor, buildOpts)
            }
          })
        }
        if (result.ok) {
          job.step?.('activating')
          await invalidateAgentSession()
          job.succeed()
          options.lifecycle.notifyResourcesChanged?.()
        } else {
          job.fail(action === 'upgrade' ? 'upgrade-failed' : 'install-failed')
          writeAppLog({
            level: 'error',
            event: action === 'upgrade' ? 'plugin_upgrade_failed' : 'plugin_install_failed',
            metadata: {
              pluginId: manifest.id,
              errors: result.errors.map((problem) => problem.message).join('; ')
            }
          })
        }
        return phiPluginMutation(result)
      })
    } catch (error) {
      tracked?.fail(tracked.job.action === 'upgrade' ? 'upgrade-failed' : 'install-failed')
      logUnexpectedError(error)
      return failedPhiPluginMutation(
        'install',
        `Plugin installation failed: ${errorMessage(error)}`
      )
    }
  })
}

async function executeTrackedPluginUninstall(
  context: PhiPluginIpcContext,
  id: string
): Promise<ReturnType<PhiPluginIpcContext['view']['mutation']>> {
  const { options, AGENT_DIR, view } = context
  const existing = listInstalledPlugins({ agentDir: AGENT_DIR }).find((plugin) => plugin.id === id)
  const existingTitle = existing?.manifest?.title ?? existing?.id
  const job = existing
    ? options.plugins.installJobs.begin({
        pluginId: existing.id,
        title: existingTitle ?? existing.id,
        version: existing.version,
        action: 'uninstall'
      })
    : undefined
  if (existing && !job) {
    return view.failedMutation(
      'uninstall',
      `${existingTitle ?? existing.id} is already being modified.`
    )
  }
  try {
    job?.step?.('queued')
    let pendingGc: Promise<unknown> | undefined
    const result = await runPackageMutation(async () => {
      job?.step?.('uninstalling')
      return uninstallPhiPlugin(id, {
        agentDir: AGENT_DIR,
        runtimeRoot: getRuntimeRoot(),
        garbageCollect: (runtimeRoot) => {
          pendingGc = collectGarbageAsync(runtimeRoot)
          return { removed: [], orphans: [], skipped: [], logsRemoved: 0 }
        }
      })
    })
    if (pendingGc) {
      job?.step?.('cleaning_up')
      await pendingGc
    }
    if (result.ok) {
      job?.step?.('activating')
      await options.lifecycle.invalidateAgentSession()
      job?.succeed()
      options.lifecycle.notifyResourcesChanged?.()
    } else {
      job?.fail('uninstall-failed')
    }
    return view.mutation(result)
  } catch (error) {
    job?.fail('uninstall-failed')
    options.lifecycle.logUnexpectedError(error)
    return view.failedMutation('uninstall', `Could not uninstall Plugin: ${errorMessage(error)}`)
  }
}

function registerPhiPluginStateIpc(context: PhiPluginIpcContext): void {
  const { options, AGENT_DIR, view } = context
  const ipcMain = options.ipcMain
  const logUnexpectedError = options.lifecycle.logUnexpectedError
  const installedPluginNamespace = options.plugins.installedPluginNamespace
  const phiPluginMutation = view.mutation
  const failedPhiPluginMutation = view.failedMutation
  ipcMain.handle(IPC.phiPlugins.setEnabled, async (_, id: unknown, enabled: unknown) => {
    if (typeof id !== 'string' || id.length === 0 || typeof enabled !== 'boolean') {
      return failedPhiPluginMutation('request', 'Invalid Plugin ID or enabled state')
    }
    try {
      const result = setPluginEnabled(id, enabled, {
        agentDir: AGENT_DIR,
        names: await installedPluginNamespace()
      })
      if (result.ok) {
        await options.lifecycle.invalidateAgentSession()
        options.lifecycle.notifyResourcesChanged?.()
      }
      return phiPluginMutation(result)
    } catch (error) {
      logUnexpectedError(error)
      return failedPhiPluginMutation(
        'enabled',
        `Could not update Plugin state: ${errorMessage(error)}`
      )
    }
  })
  ipcMain.handle(IPC.phiPlugins.uninstall, async (_, id: unknown) => {
    if (typeof id !== 'string' || id.length === 0) {
      return failedPhiPluginMutation('id', 'Invalid Plugin ID')
    }
    return executeTrackedPluginUninstall(context, id)
  })
}
