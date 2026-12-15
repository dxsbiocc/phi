import { BrowserWindow, dialog, type IpcMain } from 'electron'

import { IPC } from '../../shared/ipcChannels'
import { errorMessage } from '../../shared/errorCodes'
import type { EnvironmentStorageConfigPatch } from '../../shared/environmentTypes'
import { isRecord } from '../../shared/guards'
import { writeAppLog } from '../agent/app-logger'
import type { EnvironmentBuilds } from '../agent/content/environment-builds'
import { createManagedEnvironmentActions, listManagedEnvironments } from '../agent/environment'
import { collectGarbage } from '../agent/envs/gc'
import { getRuntimeRoot } from '../agent/envs/runtime'
import {
  getEnvironmentStorageConfig,
  probeLocalEnvironmentStorage,
  saveEnvironmentStorageConfig
} from '../agent/envs/storage-config'
import { cleanupInactiveMcpVersions } from '../agent/packages/mcp-version-cleanup'

export interface ManagedEnvironmentsIpcOptions {
  ipcMain: Pick<IpcMain, 'handle'>
  agentDir: string
  builds: EnvironmentBuilds
}

export function registerManagedEnvironmentsIpc(options: ManagedEnvironmentsIpcOptions): void {
  const { ipcMain, agentDir: AGENT_DIR, builds: environmentBuilds } = options
  const managedEnvironmentActions = createManagedEnvironmentActions({
    root: () => getRuntimeRoot(AGENT_DIR),
    agentDir: AGENT_DIR,
    builds: environmentBuilds,
    collect: (root, collectOptions) => {
      const result = collectGarbage(root, collectOptions)
      if (!collectOptions?.dryRun) cleanupInactiveMcpVersions(AGENT_DIR, root)
      return result
    },
    catalog: (projectDir, includeDynamic) =>
      listManagedEnvironments({
        ...(projectDir ? { projectDir } : {}),
        builds: environmentBuilds.list(),
        includeDynamic,
        onSkillDiscoveryError: (error) =>
          writeAppLog({
            level: 'warn',
            event: 'managed_environment_skill_discovery_failed',
            metadata: { reason: errorMessage(error) }
          })
      })
  })
  ipcMain.handle(
    IPC.managedEnvironments.list,
    async (_, projectCwd: unknown, includeDynamic: unknown) => {
      try {
        return await managedEnvironmentActions.list(projectCwd, includeDynamic)
      } catch (error) {
        throw new Error(`读取托管环境失败：${errorMessage(error)}`)
      }
    }
  )
  ipcMain.handle(
    IPC.managedEnvironments.build,
    async (_, ref: unknown, projectCwd: unknown, pluginId: unknown) => {
      try {
        return await managedEnvironmentActions.build(ref, projectCwd, pluginId)
      } catch (error) {
        throw new Error(`启动环境构建失败：${errorMessage(error)}`)
      }
    }
  )
  ipcMain.handle(IPC.managedEnvironments.rebuild, async (_, envId: unknown) => {
    try {
      await managedEnvironmentActions.rebuild(envId)
    } catch (error) {
      throw new Error(`重新构建环境失败：${errorMessage(error)}`)
    }
  })
  ipcMain.handle(IPC.managedEnvironments.check, async (_, envId: unknown) => {
    try {
      return await managedEnvironmentActions.check(envId)
    } catch (error) {
      throw new Error(`检查环境失败：${errorMessage(error)}`)
    }
  })
  ipcMain.handle(IPC.managedEnvironments.remove, async (_, envId: unknown, options?: unknown) => {
    try {
      return await managedEnvironmentActions.remove(envId, options)
    } catch (error) {
      throw new Error(`删除环境失败：${errorMessage(error)}`)
    }
  })
  ipcMain.handle(IPC.managedEnvironments.clean, async () => {
    try {
      return await managedEnvironmentActions.clean()
    } catch (error) {
      throw new Error(`清理环境失败：${errorMessage(error)}`)
    }
  })
  ipcMain.handle(IPC.managedEnvironments.trimCache, async () => {
    try {
      return await managedEnvironmentActions.trimCache()
    } catch (error) {
      throw new Error(`清理包缓存失败：${errorMessage(error)}`)
    }
  })
  ipcMain.handle(IPC.managedEnvironments.getStorageConfig, async () => {
    try {
      return getEnvironmentStorageConfig(AGENT_DIR)
    } catch (error) {
      throw new Error(`读取环境存储配置失败：${errorMessage(error)}`)
    }
  })
  ipcMain.handle(IPC.managedEnvironments.saveStorageConfig, async (_, patch: unknown) => {
    try {
      if (!isRecord(patch)) throw new Error('环境存储配置参数无效')
      const normalized: EnvironmentStorageConfigPatch = {}
      if ('runtimeRoot' in patch) {
        if (patch.runtimeRoot !== null && typeof patch.runtimeRoot !== 'string') {
          throw new Error('runtimeRoot 必须是路径字符串或 null')
        }
        normalized.runtimeRoot = patch.runtimeRoot
      }
      if ('sharedEnvRoots' in patch) {
        if (
          !Array.isArray(patch.sharedEnvRoots) ||
          patch.sharedEnvRoots.some((item) => typeof item !== 'string')
        ) {
          throw new Error('sharedEnvRoots 必须是路径字符串数组')
        }
        normalized.sharedEnvRoots = patch.sharedEnvRoots as string[]
      }
      return saveEnvironmentStorageConfig(normalized, AGENT_DIR)
    } catch (error) {
      throw new Error(`保存环境存储配置失败：${errorMessage(error)}`)
    }
  })
  ipcMain.handle(IPC.managedEnvironments.probeStorage, async () => {
    try {
      return probeLocalEnvironmentStorage(AGENT_DIR)
    } catch (error) {
      throw new Error(`探测本地环境目录失败：${errorMessage(error)}`)
    }
  })
  ipcMain.handle(IPC.managedEnvironments.pickStorageDirectory, async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? BrowserWindow.getFocusedWindow()
    const options: Electron.OpenDialogOptions = {
      properties: ['openDirectory', 'createDirectory']
    }
    const result = win
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options)
    if (result.canceled || result.filePaths.length === 0) return null
    return result.filePaths[0] ?? null
  })
}
