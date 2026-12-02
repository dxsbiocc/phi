import { useEffect, useMemo } from 'react'

import type { Project } from '../../../lib/projectTypes'
import { isTerminalBridgeAvailable } from '../lib/terminalBridge'
import { terminalWorkspaceRefFromActiveProject } from '../lib/terminalWorkspaceRef'

/** Reconnect existing terminals after a renderer reload without creating a shell. */
export function useTerminalWorkspaceRestoration(
  bridge: unknown,
  projects: readonly Project[],
  activeProjectId: string | null,
  activePhiSessionId: string | null
): void {
  const activeProject = activeProjectId
    ? projects.find((project) => project.id === activeProjectId)
    : null
  const ready = !activeProjectId || Boolean(activeProject)
  const target = useMemo(
    () => terminalWorkspaceRefFromActiveProject(activeProject, activePhiSessionId),
    [activePhiSessionId, activeProject]
  )

  useEffect(() => {
    if (!isTerminalBridgeAvailable(bridge) || !ready || target === 'remote') return
    let cancelled = false
    // Avoid loading xterm and the terminal controller during startup when no
    // PTYs exist yet; only hydrate the controller if a reload has live shells.
    void bridge
      .list(target)
      .then((result) => {
        if (cancelled || !result.ok || result.value.length === 0) return
        return import('../lib/terminalController').then(({ getTerminalController }) => {
          if (cancelled) return
          return getTerminalController(bridge).restoreWorkspace(target)
        })
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [bridge, ready, target])
}
