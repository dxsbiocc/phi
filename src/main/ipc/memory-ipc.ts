import type { IpcMain } from 'electron'

import { IPC } from '../../shared/ipcChannels'
import type { ProjectMemoryBatchClearResult } from '../../shared/projectMemoryTypes'
import { getPhiEngine } from '../agent/engine/in-process-engine'
import { createProjectMemoryAccess } from '../agent/memory/project-memory-access'
import type { Project } from '../agent/projects'

export interface MemoryIpcOptions {
  ipcMain: Pick<IpcMain, 'handle'>
  workspace: {
    agentDir: string
  }
  projects: {
    requireProject: (id: string) => Project
  }
}

export function registerMemoryIpc(options: MemoryIpcOptions): void {
  const ipcMain = options.ipcMain
  const requireProject = options.projects.requireProject
  const { projectMemoryTarget, projectMemorySnapshot, projectMemorySnapshotFromFiles } =
    createProjectMemoryAccess({
      agentDir: options.workspace.agentDir,
      requireProject
    })

  ipcMain.handle(IPC.memory.snapshot, async (_, id: string) => projectMemorySnapshot(id))
  ipcMain.handle(IPC.memory.deleteLesson, async (_, id: string, index: unknown, text: unknown) => {
    const project = requireProject(id)
    const files = await getPhiEngine().memory.deleteLesson({
      ...projectMemoryTarget(project),
      index,
      text
    })
    return files ? projectMemorySnapshotFromFiles(project, files) : projectMemorySnapshot(id)
  })
  ipcMain.handle(IPC.memory.saveEmpirical, async (_, id: string, input: unknown) => {
    const project = requireProject(id)
    const files = await getPhiEngine().memory.saveEmpirical({
      ...projectMemoryTarget(project),
      input
    })
    return files ? projectMemorySnapshotFromFiles(project, files) : projectMemorySnapshot(id)
  })
  ipcMain.handle(IPC.memory.deleteEmpirical, async (_, id: string, entryId: unknown) => {
    const project = requireProject(id)
    const files = await getPhiEngine().memory.deleteEmpirical({
      ...projectMemoryTarget(project),
      id: entryId
    })
    return files ? projectMemorySnapshotFromFiles(project, files) : projectMemorySnapshot(id)
  })
  ipcMain.handle(IPC.memory.clear, async (_, id: string) => {
    const project = requireProject(id)
    await getPhiEngine().memory.clear(projectMemoryTarget(project))
    return projectMemorySnapshot(id)
  })
  ipcMain.handle(
    IPC.memory.clearBatch,
    async (_, ids: unknown): Promise<ProjectMemoryBatchClearResult> => {
      if (!Array.isArray(ids)) throw new Error('项目列表无效')
      const uniqueIds = [
        ...new Set(ids.filter((id): id is string => typeof id === 'string' && id.trim().length > 0))
      ]
      const cleared: string[] = []
      const failed: Array<{ id: string; error: string }> = []
      for (const id of uniqueIds) {
        try {
          const project = requireProject(id)
          await getPhiEngine().memory.clear(projectMemoryTarget(project))
          cleared.push(id)
        } catch (error) {
          failed.push({
            id,
            error: error instanceof Error ? error.message : String(error)
          })
        }
      }
      return { cleared, failed }
    }
  )
}
