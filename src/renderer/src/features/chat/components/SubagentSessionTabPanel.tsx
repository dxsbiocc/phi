import { RemoteProjectFileContext } from '../../../lib/remoteProjectFileContext'
import { useCallback, useMemo, useSyncExternalStore } from 'react'
import type { LocalPathKind } from '../../../components/MarkdownContent'
import type { WorkspaceSubagentTab } from '../../../lib/workspaceResourceTabs'
import { sessionAgentEventStates, subscribeSessionEvents } from '../../../stores/sessionStore'
import SubagentSessionView from '../SubagentSessionView'

/** Reads the same event cache as the parent chat, without activating or starting a session. */
export function SubagentSessionTabPanel({
  tab,
  onOpenLocalPath
}: {
  tab: WorkspaceSubagentTab
  onOpenLocalPath?: (path: string, kind: LocalPathKind) => void
}): React.JSX.Element {
  const subscribe = useCallback(
    (listener: () => void) => subscribeSessionEvents(tab.parentStateKey, listener),
    [tab.parentStateKey]
  )
  const snapshot = useCallback(() => {
    const item = sessionAgentEventStates
      .get(tab.parentStateKey)
      ?.messages.find((message) => message.id === tab.itemId && message.role === 'agent_execution')
    return item?.role === 'agent_execution' ? item : tab.initialItem
  }, [tab.parentStateKey, tab.itemId, tab.initialItem])
  const liveItem = useSyncExternalStore(subscribe, snapshot, snapshot)
  const item = useMemo(() => {
    if (
      liveItem !== tab.initialItem &&
      tab.initialItem.task &&
      tab.initialItem.task !== liveItem.task &&
      tab.initialItem.task.startsWith('## ')
    ) {
      return {
        ...liveItem,
        task: tab.initialItem.task,
        argsPreview: tab.initialItem.argsPreview,
        argsJson: tab.initialItem.argsJson
      }
    }
    return liveItem
  }, [liveItem, tab.initialItem])
  const remoteFiles = useMemo(
    () =>
      tab.remoteFiles
        ? {
            ...tab.remoteFiles,
            openPath: (path: string, kind: LocalPathKind) => onOpenLocalPath?.(path, kind)
          }
        : null,
    [tab.remoteFiles, onOpenLocalPath]
  )
  return (
    <RemoteProjectFileContext.Provider value={remoteFiles}>
      <SubagentSessionView item={item} cwd={tab.cwd} onOpenLocalPath={onOpenLocalPath} />
    </RemoteProjectFileContext.Provider>
  )
}
