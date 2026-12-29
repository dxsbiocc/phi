import { useCallback, useEffect, useMemo, useState } from 'react'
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
  const [catalogLoading, setCatalogLoading] = useState(true)
  const [authStatusById, setAuthStatusById] = useState<Record<string, ConnectorAuthStatus>>({})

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
    if (!open) return
    let active = true
    void Promise.resolve().then(() => {
      if (active) setCatalogLoading(true)
    })
    void window.api
      .listPackageUpdates()
      .catch(() => [])
      .then((availableUpdates) => {
        if (active) setUpdates(availableUpdates)
      })
    void loadContentCatalog(window.api)
      .then((catalog) => {
        if (!active) return
        setSourceError(catalog.errors.join('\n') || null)
        setSourceNotice(catalog.notices.join('\n') || null)
      })
      .catch((cause: unknown) => {
        if (active) setSourceError(ipcErrorMessage(cause))
      })
    void window.api
      .listMcpConnectorCatalog()
      .then((entries) => {
        if (!active) return
        setConnectors(entries)
        probeConnectorAuthStatuses(entries, () => active)
      })
      .catch((cause: unknown) => {
        if (active) setError(ipcErrorMessage(cause))
      })
      .finally(() => {
        if (active) setCatalogLoading(false)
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
    const [nextConnectors, nextUpdates] = await Promise.all([
      window.api.listMcpConnectorCatalog(),
      window.api.listPackageUpdates()
    ])
    setConnectors(nextConnectors)
    setUpdates(nextUpdates)
  }, [])

  const manualRefreshCatalog = useCallback(async (): Promise<void> => {
    if (catalogLoading) return
    setCatalogLoading(true)
    setError(null)
    try {
      const [, catalog, nextConnectors, nextUpdates] = await Promise.all([
        Promise.resolve(onRefresh()),
        loadContentCatalog(window.api, { forceRefresh: true }).catch((cause: unknown) => {
          setSourceError(ipcErrorMessage(cause))
          return null
        }),
        window.api.listMcpConnectorCatalog(),
        window.api.listPackageUpdates().catch(() => [])
      ])
      if (catalog) {
        setSourceError(catalog.errors.join('\n') || null)
        setSourceNotice(catalog.notices.join('\n') || null)
      }
      setConnectors(nextConnectors)
      setUpdates(nextUpdates)
      probeConnectorAuthStatuses(nextConnectors, () => true)
    } catch (cause) {
      setError(ipcErrorMessage(cause))
    } finally {
      setCatalogLoading(false)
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
