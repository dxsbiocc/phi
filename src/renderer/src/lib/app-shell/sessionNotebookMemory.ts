import type { AnalysisNotebookFile } from '../../types'
import type { WorkspaceFileTab } from '../../useWorkspaceFileTabs'

export function syncNotebookTabFileMetadata(
  tabs: WorkspaceFileTab[],
  matchesTab: (tab: WorkspaceFileTab) => boolean,
  file: Pick<AnalysisNotebookFile, 'path' | 'name' | 'relativePath'>
): WorkspaceFileTab[] {
  return tabs.map((tab) =>
    matchesTab(tab)
      ? {
          ...tab,
          path: file.path,
          name: file.name,
          status: file.relativePath,
          absolutePath: file.path
        }
      : tab
  )
}

export function removeDeletedNotebookTabs(
  tabs: WorkspaceFileTab[],
  deletedPath: string,
  activeCwd: string,
  memory: SessionNotebookMemory
): WorkspaceFileTab[] {
  const removed = tabs.filter(
    (tab) => tab.path === deletedPath && (!tab.ownerCwd || tab.ownerCwd === activeCwd)
  )
  const remaining = tabs.filter(
    (tab) => tab.path !== deletedPath || (tab.ownerCwd && tab.ownerCwd !== activeCwd)
  )
  for (const tab of removed) {
    memory.forgetTab(tab.id, remaining)
  }
  return remaining
}

/**
 * Tracks each conversation's last-focused notebook tab (`sessionPath -> tabId`)
 * independently of `WorkspaceFileTab.ownerSessionPath` so:
 * 1. Two sessions in the same project sharing one `notebookWorkspaceTabId` never
 *    clobber each other's remembered notebook view;
 * 2. Closing one notebook in a session that owns two open notebooks falls back
 *    to the session's other open notebook instead of forgetting both;
 * 3. Explicitly focusing the conversation tab (`clearForSession`) or deleting a
 *    session (`deleteSession`) deterministically clears stale restoration entries.
 */
export class SessionNotebookMemory {
  private readonly activeTabIdBySession = new Map<string, string>()
  private readonly tabIdsBySession = new Map<string, Set<string>>()

  remember(sessionPath: string | null | undefined, tabId: string): void {
    if (!sessionPath || !tabId) return
    let owned = this.tabIdsBySession.get(sessionPath)
    if (!owned) {
      owned = new Set()
      this.tabIdsBySession.set(sessionPath, owned)
    }
    owned.delete(tabId)
    owned.add(tabId)
    this.activeTabIdBySession.set(sessionPath, tabId)
  }

  focusConversation(sessionPath: string | null | undefined): void {
    if (!sessionPath) return
    this.activeTabIdBySession.delete(sessionPath)
  }

  deleteSession(sessionPath: string | null | undefined): void {
    if (!sessionPath) return
    this.activeTabIdBySession.delete(sessionPath)
    this.tabIdsBySession.delete(sessionPath)
  }

  forgetTab(tabId: string, openTabs: readonly WorkspaceFileTab[]): void {
    if (!tabId) return
    const openNotebookIds = new Set(
      openTabs.filter((tab) => tab.kind === 'notebook' && tab.id !== tabId).map((tab) => tab.id)
    )
    for (const [sessionPath, owned] of this.tabIdsBySession) {
      owned.delete(tabId)
      for (const candidateId of [...owned]) {
        if (!openNotebookIds.has(candidateId)) owned.delete(candidateId)
      }
      if (owned.size === 0) {
        this.tabIdsBySession.delete(sessionPath)
        this.activeTabIdBySession.delete(sessionPath)
        continue
      }
      if (this.activeTabIdBySession.get(sessionPath) === tabId) {
        const fallbackId = [...owned].at(-1)
        if (fallbackId) this.activeTabIdBySession.set(sessionPath, fallbackId)
        else this.activeTabIdBySession.delete(sessionPath)
      }
    }
  }

  resolveForSession(
    sessionPath: string | null | undefined,
    openTabs: readonly WorkspaceFileTab[]
  ): WorkspaceFileTab | undefined {
    if (!sessionPath) return undefined
    const activeTabId = this.activeTabIdBySession.get(sessionPath)
    if (!activeTabId) return undefined
    const match = openTabs.find((tab) => tab.kind === 'notebook' && tab.id === activeTabId)
    if (match) return match
    this.forgetTab(activeTabId, openTabs)
    const retryTabId = this.activeTabIdBySession.get(sessionPath)
    return retryTabId
      ? openTabs.find((tab) => tab.kind === 'notebook' && tab.id === retryTabId)
      : undefined
  }
}
