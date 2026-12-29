import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type {
  FeaturedMcpConnector,
  McpConnectorSetupProgress
} from '../../../../../shared/mcpConnectorCatalog'
import type { PackageUpdateView } from '../../../../../shared/packageManagerTypes'
import { loadContentCatalog } from '../../../lib/contentCatalog'
import type { McpServerSummary } from '../../../types'
import type { ConnectorAuthStatus } from '../components/McpFeaturedConnectorCard'
import {
  buildMatchedServersById,
  buildMcpCatalogGroups,
  buildMcpUpdateIds,
  ipcErrorMessage,
  probeFeaturedConnectorAuthStatuses
} from '../lib/connectorCatalogHelpers'

export interface UseMcpConnectorCatalogStateInput {
  open: boolean
  servers: McpServerSummary[]
  setupById: Record<string, McpConnectorSetupProgress>
  customEntriesCount: number
  uiLanguage: string
  onRefresh: () => Promise<void>
  setError: (message: string | null) => void
  setSourceError: (message: string | null) => void
  setSourceNotice: (message: string | null) => void
}

export interface McpConnectorCatalogState {
  connectors: FeaturedMcpConnector[]
  catalogLoading: boolean
  mcpUpdateIds: Set<string>
  matchedServersById: Map<string, McpServerSummary>
  catalogGroups: ReturnType<typeof buildMcpCatalogGroups>
  authStatusById: Record<string, ConnectorAuthStatus>
  setAuthStatusById: React.Dispatch<React.SetStateAction<Record<string, ConnectorAuthStatus>>>
  refreshCatalog: () => Promise<void>
  manualRefreshCatalog: () => Promise<void>
  resetAuthStatuses: () => void
}

/**
 * Isolates MCP connector catalog fetching, auth probing, and derived view-model
 * indexing from `McpConnectorCatalogDialog` rendering and modal flows.
 */
export function useMcpConnectorCatalogState({
  open,
  servers,
  setupById,
  customEntriesCount,
  uiLanguage,
  onRefresh,
  setError,
  setSourceError,
  setSourceNotice
}: UseMcpConnectorCatalogStateInput): McpConnectorCatalogState {
  const [catalogConnectors, setConnectors] = useState<FeaturedMcpConnector[]>([])
  const [updates, setUpdates] = useState<PackageUpdateView[]>([])
  const [settledForOpen, setSettledForOpen] = useState(false)
  const [manualRefreshing, setManualRefreshing] = useState(false)
  const [authStatusById, setAuthStatusById] = useState<Record<string, ConnectorAuthStatus>>({})
  const mountedRef = useRef(true)
  const openRef = useRef(open)
  const catalogRequestRef = useRef(0)

  useLayoutEffect(() => {
    openRef.current = open
  }, [open])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      catalogRequestRef.current += 1
    }
  }, [])

  const catalogLoading = (open && !settledForOpen) || manualRefreshing

  const probeConnectorAuthStatuses = useCallback(
    (entries: readonly FeaturedMcpConnector[], isActive: () => boolean): void => {
      probeFeaturedConnectorAuthStatuses(entries, isActive, (id, status) =>
        setAuthStatusById((current) =>
          current[id] === status ? current : { ...current, [id]: status }
        )
      )
    },
    []
  )

  useEffect(() => {
    if (!open) {
      catalogRequestRef.current += 1
      queueMicrotask(() => {
        if (mountedRef.current && !openRef.current) {
          setSettledForOpen(false)
          setManualRefreshing(false)
        }
      })
      return
    }
    let active = true
    const request = ++catalogRequestRef.current
    const isCurrent = (): boolean =>
      active && mountedRef.current && openRef.current && request === catalogRequestRef.current

    void window.api
      .listPackageUpdates()
      .catch(() => [])
      .then((availableUpdates) => {
        if (isCurrent()) setUpdates(availableUpdates)
      })
    void loadContentCatalog(window.api)
      .then((catalog) => {
        if (!isCurrent()) return
        setSourceError(catalog.errors.join('\n') || null)
        setSourceNotice(catalog.notices.join('\n') || null)
      })
      .catch((cause: unknown) => {
        if (isCurrent()) setSourceError(ipcErrorMessage(cause))
      })
    void window.api
      .listMcpConnectorCatalog()
      .then((entries) => {
        if (!isCurrent()) return
        setConnectors(entries)
        probeConnectorAuthStatuses(entries, isCurrent)
      })
      .catch((cause: unknown) => {
        if (isCurrent()) setError(ipcErrorMessage(cause))
      })
      .finally(() => {
        if (isCurrent()) setSettledForOpen(true)
      })
    return () => {
      active = false
    }
  }, [open, probeConnectorAuthStatuses, setError, setSourceError, setSourceNotice])

  const connectors = useMemo(
    () =>
      catalogConnectors.map((connector) => {
        const live = setupById[connector.id]
        return live && live.revision >= (connector.setup?.revision ?? -1)
          ? { ...connector, setup: live }
          : connector
      }),
    [catalogConnectors, setupById]
  )
  const mcpUpdateIds = useMemo(() => buildMcpUpdateIds(updates), [updates])
  const matchedServersById = useMemo(
    () => buildMatchedServersById(connectors, servers),
    [connectors, servers]
  )
  const catalogGroups = useMemo(() => {
    void uiLanguage
    return buildMcpCatalogGroups(connectors, customEntriesCount)
  }, [connectors, customEntriesCount, uiLanguage])

  const refreshCatalog = useCallback(async (): Promise<void> => {
    const request = ++catalogRequestRef.current
    const isCurrent = (): boolean =>
      mountedRef.current && openRef.current && request === catalogRequestRef.current
    try {
      const [nextConnectors, nextUpdates] = await Promise.all([
        window.api.listMcpConnectorCatalog(),
        window.api.listPackageUpdates().catch(() => [])
      ])
      if (!isCurrent()) return
      setConnectors(nextConnectors)
      setUpdates(nextUpdates)
      probeConnectorAuthStatuses(nextConnectors, isCurrent)
    } finally {
      if (isCurrent()) setSettledForOpen(true)
    }
  }, [probeConnectorAuthStatuses])

  const manualRefreshCatalog = useCallback(async (): Promise<void> => {
    if (catalogLoading) return
    const request = ++catalogRequestRef.current
    const isCurrent = (): boolean =>
      mountedRef.current && openRef.current && request === catalogRequestRef.current
    setManualRefreshing(true)
    setError(null)
    try {
      const [, catalog, nextConnectors, nextUpdates] = await Promise.all([
        Promise.resolve(onRefresh()),
        loadContentCatalog(window.api, { forceRefresh: true }).catch((cause: unknown) => {
          if (isCurrent()) setSourceError(ipcErrorMessage(cause))
          return null
        }),
        window.api.listMcpConnectorCatalog(),
        window.api.listPackageUpdates().catch(() => [])
      ])
      if (!isCurrent()) return
      if (catalog) {
        setSourceError(catalog.errors.join('\n') || null)
        setSourceNotice(catalog.notices.join('\n') || null)
      }
      setConnectors(nextConnectors)
      setUpdates(nextUpdates)
      probeConnectorAuthStatuses(nextConnectors, isCurrent)
    } catch (cause) {
      if (isCurrent()) setError(ipcErrorMessage(cause))
    } finally {
      if (mountedRef.current && request === catalogRequestRef.current) {
        setManualRefreshing(false)
        setSettledForOpen(true)
      }
    }
  }, [
    catalogLoading,
    onRefresh,
    probeConnectorAuthStatuses,
    setError,
    setSourceError,
    setSourceNotice
  ])

  const resetAuthStatuses = useCallback((): void => {
    setAuthStatusById({})
  }, [])

  return {
    connectors,
    catalogLoading,
    mcpUpdateIds,
    matchedServersById,
    catalogGroups,
    authStatusById,
    setAuthStatusById,
    refreshCatalog,
    manualRefreshCatalog,
    resetAuthStatuses
  }
}
