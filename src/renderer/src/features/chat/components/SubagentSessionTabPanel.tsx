import { RemoteProjectFileContext } from '../../../lib/remoteProjectFileContext'
import { ExpandedStateProvider } from '../../../lib/ExpandedStateProvider'
import type { TabViewStateStore } from '../../../lib/tabViewState'
import { useCallback, useMemo, useSyncExternalStore } from 'react'
import type { LocalPathKind } from '../../../components/MarkdownContent'
import { isAgentExecutionTurnSettled } from '../../../lib/chatRenderGroups'
import type { WorkspaceSubagentTab } from '../../../lib/workspaceResourceTabs'
import {
  pendingUserInteractionsBySession,
  sessionAgentEventStates,
  subscribeSessionEvents,
  useSessionStore
} from '../../../stores/sessionStore'
import SubagentSessionView from '../SubagentSessionView'
import { useSubagentTranscript } from '../hooks/useSubagentTranscript'
import {
  resolveSubagentChildRunKey,
  resolveSubagentParentSessionId
} from '../lib/subagentTranscriptReducer'

/** Reads the same event cache as the parent chat, without activating or starting a session. */
export function SubagentSessionTabPanel({
  tab,
  scrollPositionStore,
  tabViewStateStore,
  onOpenLocalPath
}: {
  tab: WorkspaceSubagentTab
  scrollPositionStore?: Map<string, number>
  tabViewStateStore?: TabViewStateStore
  onOpenLocalPath?: (path: string, kind: LocalPathKind) => void
}): React.JSX.Element {
  const subscribe = useCallback(
    (listener: () => void) => subscribeSessionEvents(tab.parentStateKey, listener),
    [tab.parentStateKey]
  )
  const itemSnapshot = useCallback(() => {
    const found = sessionAgentEventStates
      .get(tab.parentStateKey)
      ?.messages.find((message) => message.id === tab.itemId && message.role === 'agent_execution')
    return found?.role === 'agent_execution' ? found : tab.initialItem
  }, [tab.parentStateKey, tab.itemId, tab.initialItem])
  const settledSnapshot = useCallback(
    () =>
      isAgentExecutionTurnSettled(
        sessionAgentEventStates.get(tab.parentStateKey)?.messages,
        tab.itemId
      ),
    [tab.parentStateKey, tab.itemId]
  )
  const pendingInteractionSnapshot = useCallback(
    () => pendingUserInteractionsBySession.get(tab.parentStateKey) ?? null,
    [tab.parentStateKey]
  )
  const liveItem = useSyncExternalStore(subscribe, itemSnapshot, itemSnapshot)
  const settled = useSyncExternalStore(subscribe, settledSnapshot, settledSnapshot)
  const pendingUserInteraction = useSyncExternalStore(
    subscribe,
    pendingInteractionSnapshot,
    pendingInteractionSnapshot
  )
  const activePendingUserInteraction =
    !settled && liveItem.status === 'running' && !pendingUserInteraction?.a2ui
      ? pendingUserInteraction
      : null
  const onRespondUserInteraction = useSessionStore((state) => state.onRespondAgentUserInteraction)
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
  const parentSessionId = resolveSubagentParentSessionId(tab)
  const childRunKey = resolveSubagentChildRunKey(item)
  const transcript = useSubagentTranscript(parentSessionId, childRunKey)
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
      <ExpandedStateProvider scopeKey={tab.key} store={tabViewStateStore}>
        <SubagentSessionView
          item={item}
          settled={settled}
          cwd={tab.cwd}
          transcript={transcript}
          scrollResetKey={tab.key}
          scrollPositionStore={scrollPositionStore}
          tabViewStateStore={tabViewStateStore}
          pendingUserInteraction={activePendingUserInteraction}
          onRespondUserInteraction={onRespondUserInteraction}
          onOpenLocalPath={onOpenLocalPath}
        />
      </ExpandedStateProvider>
    </RemoteProjectFileContext.Provider>
  )
}
