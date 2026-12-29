import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction
} from 'react'
import { remotePathInsideRoot } from '../../../../shared/remoteWorkspacePath'
import type { AnalysisWorkspaceFileTab } from '../../features/analysis/AnalysisView'
import type { FilePreviewPanelState } from '../../features/file-preview/lib/filePreviewState'
import {
  textFileHasUnsavedChanges,
  useTextFileDrafts
} from '../../features/file-preview/lib/textFileDrafts'
import { viewAfterLastFileTab } from '../../features/workspace/lib/workspaceViewMode'
import { useSessionStore } from '../../stores/sessionStore'
import type { AnalysisNotebookFile, AnalysisNotebookFileChange } from '../../types'
import {
  notebookWorkspaceTabId,
  upsertReusableWorkspaceFileTab,
  type WorkspaceFileTab
} from '../../useWorkspaceFileTabs'
import { appCopy } from '../appCopy'
import { absoluteWorkspacePath, fileNameFromPath, filePreviewStatePath } from '../workspacePaths'
import { workspaceFileTabKey } from '../workspaceResourceTabs'
import type { WorkspaceSidebarMode } from '../workspaceSidebar'
import {
  removeDeletedNotebookTabs,
  SessionNotebookMemory,
  syncNotebookTabFileMetadata
} from './sessionNotebookMemory'

type AppWorkspaceView =
  'chat' | 'projects' | 'analysis' | 'runtime' | 'plugins' | 'skills' | 'mcp' | 'wrappers'

export interface UseWorkspaceNotebookTabRoutingOptions {
  activeCwd: string
  activeProjectId: string | null
  activeSessionPath: string | null
  effectiveActiveWorkspaceTabKey: string | null
  workspaceSidebarMode: WorkspaceSidebarMode
  analysisProjectCwd?: string | null
  workspaceFileTabs: WorkspaceFileTab[]
  setWorkspaceFileTabs: Dispatch<SetStateAction<WorkspaceFileTab[]>>
  activeWorkspaceFilePath: string | null
  setActiveWorkspaceFilePath: (path: string | null) => void
  setActiveWorkspaceTabKey: Dispatch<SetStateAction<string | null>>
  filePreview: FilePreviewPanelState | null
  setFilePreview: (state: FilePreviewPanelState | null) => void
  filePreviewCache: Record<string, FilePreviewPanelState>
  clearCachedFilePreview: (path: string) => void
  filePreviewRequestRef: MutableRefObject<number>
  cancelActiveWrapperResultRead: () => void
  loadFilePreview: (path: string, kind?: 'file' | 'directory') => void
  setActiveAnalysisNotebook: (file: AnalysisNotebookFile | null) => void
  activateCachedAnalysisNotebook: (path: string) => AnalysisNotebookFile | null
  forgetCachedAnalysisNotebook: (path: string) => void
  onOpenAnalysisNotebook: (path: string) => Promise<AnalysisNotebookFile | null>
  closeActiveNotebook: () => void
  handleNotebookFileChanged: (change: AnalysisNotebookFileChange) => void
  applyFileOpenConversationLayout: () => void
  setIsConversationDocked: Dispatch<SetStateAction<boolean>>
  navigateToView: (view: AppWorkspaceView) => void
  onSelectSession: (path: string) => Promise<boolean>
  blockRemoteLocalFileAction: () => boolean
  getActiveRemoteProject: () => { canonicalRoot: string } | null
  showSnackbar: (message: string, severity?: 'error' | 'info' | 'success' | 'warning') => void
  showSnackbarError: (error: unknown, fallback: string) => void
  onDeletedActiveFileRef: MutableRefObject<(remainingTabs: WorkspaceFileTab[]) => void>
  deleteSessionNotebookMemoryRef: MutableRefObject<(sessionPath: string) => void>
}

export interface WorkspaceNotebookTabRoutingResult {
  sessionNotebookMemoryRef: MutableRefObject<SessionNotebookMemory>
  workspaceFileTabsRef: MutableRefObject<WorkspaceFileTab[]>
  handleNotebookFileChangedEvent: (change: AnalysisNotebookFileChange) => void
  onNotebookDirtyChange: (file: { path: string }, dirty: boolean) => void
  onOpenNotebookWorkspaceFile: (path: string) => void
  onOpenSessionFromSidebar: (path: string) => Promise<void>
  onSelectWorkspaceFileTab: (tabLike: AnalysisWorkspaceFileTab) => void
  onCloseWorkspaceFileTab: (tabLike: AnalysisWorkspaceFileTab) => void
  onCloseCurrentFilePreview: () => void
  resolveSessionRememberedNotebook: (
    sessionPath: string | null | undefined
  ) => WorkspaceFileTab | undefined
  focusSessionConversationSurface: (sessionPath: string | null | undefined) => void
  deleteSessionNotebookMemory: (sessionPath: string | null | undefined) => void
}

export function useWorkspaceNotebookTabRouting({
  activeCwd,
  activeProjectId,
  activeSessionPath,
  effectiveActiveWorkspaceTabKey,
  workspaceSidebarMode,
  analysisProjectCwd,
  workspaceFileTabs,
  setWorkspaceFileTabs,
  activeWorkspaceFilePath,
  setActiveWorkspaceFilePath,
  setActiveWorkspaceTabKey,
  filePreview,
  setFilePreview,
  filePreviewCache,
  clearCachedFilePreview,
  filePreviewRequestRef,
  cancelActiveWrapperResultRead,
  loadFilePreview,
  setActiveAnalysisNotebook,
  activateCachedAnalysisNotebook,
  forgetCachedAnalysisNotebook,
  onOpenAnalysisNotebook,
  closeActiveNotebook,
  handleNotebookFileChanged,
  applyFileOpenConversationLayout,
  setIsConversationDocked,
  navigateToView,
  onSelectSession,
  blockRemoteLocalFileAction,
  getActiveRemoteProject,
  showSnackbar,
  showSnackbarError,
  onDeletedActiveFileRef,
  deleteSessionNotebookMemoryRef
}: UseWorkspaceNotebookTabRoutingOptions): WorkspaceNotebookTabRoutingResult {
  const sessionNotebookMemoryRef = useRef<SessionNotebookMemory>(new SessionNotebookMemory())
  const workspaceFileTabsRef = useRef<WorkspaceFileTab[]>(workspaceFileTabs)
  const effectiveActiveWorkspaceTabKeyRef = useRef(effectiveActiveWorkspaceTabKey)
  useLayoutEffect(() => {
    workspaceFileTabsRef.current = workspaceFileTabs
    effectiveActiveWorkspaceTabKeyRef.current = effectiveActiveWorkspaceTabKey
  }, [workspaceFileTabs, effectiveActiveWorkspaceTabKey])

  const focusSessionConversationSurface = useCallback(
    (sessionPath: string | null | undefined): void => {
      sessionNotebookMemoryRef.current.focusConversation(sessionPath)
    },
    []
  )

  const deleteSessionNotebookMemory = useCallback(
    (sessionPath: string | null | undefined): void => {
      sessionNotebookMemoryRef.current.deleteSession(sessionPath)
    },
    []
  )
  useLayoutEffect(() => {
    deleteSessionNotebookMemoryRef.current = deleteSessionNotebookMemory
  }, [deleteSessionNotebookMemory, deleteSessionNotebookMemoryRef])

  const resolveSessionRememberedNotebook = useCallback(
    (sessionPath: string | null | undefined): WorkspaceFileTab | undefined =>
      sessionNotebookMemoryRef.current.resolveForSession(sessionPath, workspaceFileTabsRef.current),
    []
  )

  const handleNotebookFileChangedEvent = useCallback(
    (change: AnalysisNotebookFileChange): void => {
      if (change.projectCwd !== activeCwd && change.projectCwd !== analysisProjectCwd) return
      handleNotebookFileChanged(change)
      if (change.type === 'changed') {
        setWorkspaceFileTabs((tabs) =>
          syncNotebookTabFileMetadata(
            tabs,
            (tab) =>
              (tab.ownerCwd === activeCwd || !tab.ownerCwd) &&
              (tab.path === change.path || tab.path === change.file.path),
            change.file
          )
        )
        if (activeWorkspaceFilePath === change.path) {
          setActiveWorkspaceFilePath(change.file.path)
        }
        return
      }
      if (change.type === 'deleted') {
        setWorkspaceFileTabs((tabs) =>
          removeDeletedNotebookTabs(tabs, change.path, activeCwd, sessionNotebookMemoryRef.current)
        )
        if (activeWorkspaceFilePath === change.path) {
          setActiveWorkspaceFilePath(null)
        }
      }
    },
    [
      activeCwd,
      activeWorkspaceFilePath,
      analysisProjectCwd,
      handleNotebookFileChanged,
      setActiveWorkspaceFilePath,
      setWorkspaceFileTabs
    ]
  )

  const onNotebookDirtyChange = useCallback(
    (file: { path: string }, dirty: boolean): void => {
      setWorkspaceFileTabs((tabs) => {
        const current = tabs.find(
          (tab) =>
            tab.kind === 'notebook' &&
            tab.path === file.path &&
            (!tab.ownerProjectId || tab.ownerProjectId === activeProjectId) &&
            (!tab.ownerCwd || tab.ownerCwd === activeCwd)
        )
        if (!current || Boolean(current.dirty) === dirty) return tabs
        const updated = { ...current, dirty }
        return dirty
          ? tabs.map((tab) => (tab.id === current.id ? updated : tab))
          : upsertReusableWorkspaceFileTab(tabs, updated)
      })
    },
    [activeCwd, activeProjectId, setWorkspaceFileTabs]
  )

  const blockNotebookWorkspaceOpen = useCallback(
    (path: string): boolean => {
      if (useSessionStore.getState().activeProjectLocation?.kind !== 'ssh') {
        return blockRemoteLocalFileAction()
      }
      const scope = getActiveRemoteProject()
      if (scope && remotePathInsideRoot(path, scope.canonicalRoot)) return false
      showSnackbarError(new Error(appCopy.wrongRemoteNotebook), appCopy.openNotebookFailed)
      return true
    },
    [blockRemoteLocalFileAction, getActiveRemoteProject, showSnackbarError]
  )

  const onOpenNotebookWorkspaceFile = useCallback(
    (path: string): void => {
      if (blockNotebookWorkspaceOpen(path)) return
      const session = useSessionStore.getState()
      const normalizedPath = absoluteWorkspacePath(session.activeCwd, path)
      const tabId = notebookWorkspaceTabId(session.activeProjectId, normalizedPath)
      sessionNotebookMemoryRef.current.remember(session.activeSessionPath, tabId)
      const title = fileNameFromPath(normalizedPath)
      filePreviewRequestRef.current += 1
      setFilePreview(null)
      setActiveWorkspaceTabKey(workspaceFileTabKey(tabId))
      setWorkspaceFileTabs((tabs) => {
        const nextTab: WorkspaceFileTab = {
          id: tabId,
          path: normalizedPath,
          name: title,
          status: normalizedPath,
          absolutePath: normalizedPath,
          kind: 'notebook',
          pathKind: 'file',
          ownerProjectId: session.activeProjectId,
          ownerSessionPath: session.activeSessionPath,
          ownerCwd: session.activeCwd
        }
        return upsertReusableWorkspaceFileTab(tabs, nextTab)
      })
      setActiveWorkspaceFilePath(normalizedPath)
      navigateToView('analysis')
      applyFileOpenConversationLayout()
      const cachedFile = activateCachedAnalysisNotebook(normalizedPath)
      if (cachedFile) {
        setWorkspaceFileTabs((tabs) =>
          syncNotebookTabFileMetadata(tabs, (tab) => tab.id === tabId, cachedFile)
        )
        setActiveWorkspaceFilePath(cachedFile.path)
        return
      }
      void onOpenAnalysisNotebook(normalizedPath).then((file) => {
        if (!file) return
        setWorkspaceFileTabs((tabs) =>
          syncNotebookTabFileMetadata(tabs, (tab) => tab.id === tabId, file)
        )
        const stillOpen = workspaceFileTabsRef.current.some((tab) => tab.id === tabId)
        if (stillOpen && effectiveActiveWorkspaceTabKeyRef.current === tabId) {
          setActiveWorkspaceFilePath(file.path)
        }
      })
    },
    [
      activateCachedAnalysisNotebook,
      applyFileOpenConversationLayout,
      blockNotebookWorkspaceOpen,
      filePreviewRequestRef,
      navigateToView,
      onOpenAnalysisNotebook,
      setActiveWorkspaceFilePath,
      setActiveWorkspaceTabKey,
      setFilePreview,
      setWorkspaceFileTabs
    ]
  )

  const showCachedOrLoadFilePreview = useCallback(
    (tab: WorkspaceFileTab): void => {
      const cachedPreview = filePreviewCache[tab.path] ?? null
      if (cachedPreview) {
        filePreviewRequestRef.current += 1
        setFilePreview(cachedPreview)
        return
      }
      loadFilePreview(tab.path, tab.pathKind)
    },
    [filePreviewCache, filePreviewRequestRef, loadFilePreview, setFilePreview]
  )

  const onOpenSessionFromSidebar = useCallback(
    async (path: string): Promise<void> => {
      const rememberedNotebook = resolveSessionRememberedNotebook(path)
      if (rememberedNotebook) {
        const switched = await onSelectSession(path)
        if (!switched || useSessionStore.getState().activeSessionPath !== path) return
        const currentNotebook = resolveSessionRememberedNotebook(path) ?? rememberedNotebook
        setActiveWorkspaceTabKey(workspaceFileTabKey(currentNotebook.id))
        setActiveWorkspaceFilePath(currentNotebook.path)
        navigateToView('analysis')
        applyFileOpenConversationLayout()
        if (!activateCachedAnalysisNotebook(currentNotebook.path)) {
          onOpenNotebookWorkspaceFile(currentNotebook.path)
        }
        return
      }
      setIsConversationDocked(false)
      const switched = await onSelectSession(path)
      if (!switched || useSessionStore.getState().activeSessionPath !== path) return
      navigateToView('chat')
    },
    [
      activateCachedAnalysisNotebook,
      applyFileOpenConversationLayout,
      navigateToView,
      onOpenNotebookWorkspaceFile,
      onSelectSession,
      resolveSessionRememberedNotebook,
      setActiveWorkspaceFilePath,
      setActiveWorkspaceTabKey,
      setIsConversationDocked
    ]
  )

  const [pendingNotebookTab, setPendingNotebookTab] = useState<{
    id: string
    path: string
    ownerSessionPath: string
    ownerCwd: string
  } | null>(null)

  const onSelectWorkspaceFileTab = useCallback(
    (tabLike: AnalysisWorkspaceFileTab): void => {
      const tab = workspaceFileTabs.find((item) => item.id === tabLike.id)
      if (!tab) return
      if (
        tab.kind === 'notebook' &&
        (tab.ownerProjectId
          ? tab.ownerProjectId !== activeProjectId
          : tab.ownerCwd && tab.ownerCwd !== activeCwd)
      ) {
        if (!tab.ownerSessionPath) {
          showSnackbar(appCopy.selectNotebookProject, 'warning')
          return
        }
        sessionNotebookMemoryRef.current.remember(tab.ownerSessionPath, tab.id)
        setPendingNotebookTab({
          id: tab.id,
          path: tab.path,
          ownerSessionPath: tab.ownerSessionPath,
          ownerCwd: tab.ownerCwd ?? activeCwd
        })
        void onOpenSessionFromSidebar(tab.ownerSessionPath).catch((error) => {
          setPendingNotebookTab(null)
          showSnackbarError(error, appCopy.openNotebookFailed)
        })
        return
      }
      if (
        tab.kind === 'notebook' &&
        tab.ownerProjectId === activeProjectId &&
        (tab.ownerCwd !== activeCwd ||
          (activeSessionPath && tab.ownerSessionPath !== activeSessionPath))
      ) {
        setWorkspaceFileTabs((tabs) =>
          tabs.map((item) =>
            item.id === tab.id
              ? {
                  ...item,
                  ownerCwd: activeCwd,
                  ownerSessionPath: activeSessionPath ?? item.ownerSessionPath
                }
              : item
          )
        )
      }
      setActiveWorkspaceTabKey(workspaceFileTabKey(tab.id))
      setActiveWorkspaceFilePath(tab.path)
      navigateToView('analysis')
      if (tab.kind === 'notebook') {
        sessionNotebookMemoryRef.current.remember(activeSessionPath, tab.id)
        if (!activateCachedAnalysisNotebook(tab.path)) {
          onOpenNotebookWorkspaceFile(tab.path)
        }
        return
      }
      showCachedOrLoadFilePreview(tab)
    },
    [
      activeCwd,
      activeProjectId,
      activeSessionPath,
      activateCachedAnalysisNotebook,
      navigateToView,
      onOpenNotebookWorkspaceFile,
      onOpenSessionFromSidebar,
      setActiveWorkspaceFilePath,
      setActiveWorkspaceTabKey,
      setWorkspaceFileTabs,
      showCachedOrLoadFilePreview,
      showSnackbar,
      showSnackbarError,
      workspaceFileTabs
    ]
  )

  useEffect(() => {
    if (
      !pendingNotebookTab ||
      activeCwd !== pendingNotebookTab.ownerCwd ||
      activeSessionPath !== pendingNotebookTab.ownerSessionPath
    ) {
      return
    }
    let cancelled = false
    void Promise.resolve().then(() => {
      const session = useSessionStore.getState()
      if (
        cancelled ||
        session.activeCwd !== pendingNotebookTab.ownerCwd ||
        session.activeSessionPath !== pendingNotebookTab.ownerSessionPath
      ) {
        return
      }
      if (!workspaceFileTabs.some((tab) => tab.id === pendingNotebookTab.id)) {
        setPendingNotebookTab(null)
        return
      }
      setPendingNotebookTab(null)
      onOpenNotebookWorkspaceFile(pendingNotebookTab.path)
    })
    return () => {
      cancelled = true
    }
  }, [
    activeCwd,
    activeSessionPath,
    onOpenNotebookWorkspaceFile,
    pendingNotebookTab,
    workspaceFileTabs
  ])

  const continueAfterRemovedFileTabs = useCallback(
    (remainingTabs: WorkspaceFileTab[]): void => {
      const nextTab = remainingTabs.at(-1) ?? null
      cancelActiveWrapperResultRead()
      if (!nextTab) {
        filePreviewRequestRef.current += 1
        setFilePreview(null)
        setActiveWorkspaceFilePath(null)
        setActiveWorkspaceTabKey(null)
        closeActiveNotebook()
        navigateToView(viewAfterLastFileTab(workspaceSidebarMode))
        return
      }
      if (nextTab.kind === 'notebook') {
        onSelectWorkspaceFileTab(nextTab)
        return
      }
      setActiveWorkspaceTabKey(workspaceFileTabKey(nextTab.id))
      setActiveWorkspaceFilePath(nextTab.path)
      setActiveAnalysisNotebook(null)
      showCachedOrLoadFilePreview(nextTab)
    },
    [
      cancelActiveWrapperResultRead,
      closeActiveNotebook,
      filePreviewRequestRef,
      navigateToView,
      onSelectWorkspaceFileTab,
      setActiveAnalysisNotebook,
      setActiveWorkspaceFilePath,
      setActiveWorkspaceTabKey,
      setFilePreview,
      showCachedOrLoadFilePreview,
      workspaceSidebarMode
    ]
  )

  useLayoutEffect(() => {
    onDeletedActiveFileRef.current = continueAfterRemovedFileTabs
  }, [continueAfterRemovedFileTabs, onDeletedActiveFileRef])

  const onCloseWorkspaceFileTab = useCallback(
    (tabLike: AnalysisWorkspaceFileTab): void => {
      const closingTab = workspaceFileTabs.find((tab) => tab.id === tabLike.id)
      if (!closingTab) return
      if (
        closingTab.dirty ||
        (closingTab.kind !== 'notebook' && textFileHasUnsavedChanges(closingTab.path))
      ) {
        showSnackbar(appCopy.saveFileFirst, 'warning')
        return
      }
      const remainingTabs = workspaceFileTabs.filter((tab) => tab.id !== closingTab.id)
      if (closingTab.kind === 'notebook') {
        sessionNotebookMemoryRef.current.forgetTab(closingTab.id, remainingTabs)
      } else {
        useTextFileDrafts.getState().release(closingTab.path)
      }
      setWorkspaceFileTabs(remainingTabs)
      if (closingTab.kind !== 'notebook') clearCachedFilePreview(closingTab.path)
      if (
        closingTab.kind === 'notebook' &&
        closingTab.ownerCwd === activeCwd &&
        (!closingTab.ownerProjectId || closingTab.ownerProjectId === activeProjectId)
      ) {
        forgetCachedAnalysisNotebook(closingTab.path)
      }

      if (workspaceFileTabKey(closingTab.id) !== effectiveActiveWorkspaceTabKey) {
        if (
          closingTab.kind !== 'notebook' &&
          filePreview &&
          filePreviewStatePath(filePreview) === closingTab.path
        ) {
          cancelActiveWrapperResultRead()
          filePreviewRequestRef.current += 1
          setFilePreview(null)
        }
        return
      }

      continueAfterRemovedFileTabs(remainingTabs)
    },
    [
      activeCwd,
      activeProjectId,
      cancelActiveWrapperResultRead,
      clearCachedFilePreview,
      continueAfterRemovedFileTabs,
      effectiveActiveWorkspaceTabKey,
      filePreview,
      filePreviewRequestRef,
      forgetCachedAnalysisNotebook,
      setFilePreview,
      setWorkspaceFileTabs,
      showSnackbar,
      workspaceFileTabs
    ]
  )

  const onCloseCurrentFilePreview = useCallback((): void => {
    if (!filePreview) return
    const previewPath = filePreviewStatePath(filePreview)
    const previewTab = workspaceFileTabs.find(
      (tab) => tab.kind !== 'notebook' && tab.path === previewPath
    )
    if (previewTab) {
      onCloseWorkspaceFileTab(previewTab)
      return
    }
    filePreviewRequestRef.current += 1
    clearCachedFilePreview(previewPath)
    setFilePreview(null)
    if (activeWorkspaceFilePath === previewPath) {
      setActiveWorkspaceFilePath(null)
    }
  }, [
    activeWorkspaceFilePath,
    clearCachedFilePreview,
    filePreview,
    filePreviewRequestRef,
    onCloseWorkspaceFileTab,
    setActiveWorkspaceFilePath,
    setFilePreview,
    workspaceFileTabs
  ])

  return {
    sessionNotebookMemoryRef,
    workspaceFileTabsRef,
    handleNotebookFileChangedEvent,
    onNotebookDirtyChange,
    onOpenNotebookWorkspaceFile,
    onOpenSessionFromSidebar,
    onSelectWorkspaceFileTab,
    onCloseWorkspaceFileTab,
    onCloseCurrentFilePreview,
    resolveSessionRememberedNotebook,
    focusSessionConversationSurface,
    deleteSessionNotebookMemory
  }
}
