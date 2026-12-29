import { useCallback, useLayoutEffect, useRef } from 'react'
import {
  mcpConnectorCategories,
  type FeaturedMcpConnector
} from '../../../../../shared/mcpConnectorCatalog'
import type { PackageUpdateView } from '../../../../../shared/packageManagerTypes'
import type { CatalogBrowseGroup } from '../../../components/catalog/CatalogBrowseLayout'
import { resourceCategoryLabel } from '../../../lib/resourceUi'
import { formatUserFacingError } from '../../../lib/userFacingError'
import type { McpServerSummary } from '../../../types'
import type {
  ConnectorAuthStatus,
  FeaturedConnectorGridAction
} from '../components/McpFeaturedConnectorCard'
import { connectorCopy } from './connectorCopy'
import { CUSTOM_CONNECTOR_GROUP } from './customConnectorGroup'
import { featuredOAuthStatusFromError } from './featuredAuthStatus'
import { cacheFeaturedToolNames, cachedFeaturedToolNames } from './featuredToolCache'

export function ipcErrorMessage(cause: unknown): string {
  const message = formatUserFacingError(cause)
  return message.replace(/^Error invoking remote method '[^']+': (?:[^:]+: )?/, '')
}

export function apiKeyErrorMessage(cause: unknown): string {
  const message = formatUserFacingError(cause)
  return message.replace(
    /^Error invoking remote method ['"]mcp:setFeaturedApiKey['"]: (?:McpApiKeyValidationError|Error): /,
    ''
  )
}

export function matchingServer(
  connector: FeaturedMcpConnector,
  servers: readonly McpServerSummary[]
): McpServerSummary | undefined {
  return servers.find(
    (server) =>
      server.packageId === connector.id ||
      server.connectorId === connector.id ||
      (connector.url !== undefined &&
        server.url === connector.url &&
        (!connector.apiKey || server.name === connector.id))
  )
}

export function matchingFeaturedConnector(
  connectors: readonly FeaturedMcpConnector[],
  server: McpServerSummary
): FeaturedMcpConnector | undefined {
  return connectors.find(
    (connector) =>
      (server.packageId !== undefined && connector.id === server.packageId) ||
      (server.connectorId !== undefined && connector.id === server.connectorId) ||
      (connector.url !== undefined &&
        server.url === connector.url &&
        (!connector.apiKey || server.name === connector.id))
  )
}

export function buildMcpUpdateIds(updates: readonly PackageUpdateView[]): Set<string> {
  const ids = new Set<string>()
  for (const update of updates) {
    if (update.type === 'mcp') ids.add(update.id)
  }
  return ids
}

export function buildMatchedServersById(
  connectors: readonly FeaturedMcpConnector[],
  servers: readonly McpServerSummary[]
): Map<string, McpServerSummary> {
  const map = new Map<string, McpServerSummary>()
  for (const connector of connectors) {
    const server = matchingServer(connector, servers)
    if (server) map.set(connector.id, server)
  }
  return map
}

export function buildMcpCatalogGroups(
  connectors: readonly FeaturedMcpConnector[],
  customCount: number
): CatalogBrowseGroup[] {
  const countsByCategory = new Map<string, number>()
  for (const entry of connectors) {
    countsByCategory.set(entry.category, (countsByCategory.get(entry.category) ?? 0) + 1)
  }
  return [
    ...mcpConnectorCategories
      .map((category) => ({
        id: category,
        label: resourceCategoryLabel(category),
        count: countsByCategory.get(category) ?? 0
      }))
      .filter((entry) => entry.count > 0),
    {
      id: CUSTOM_CONNECTOR_GROUP,
      label: resourceCategoryLabel(CUSTOM_CONNECTOR_GROUP),
      count: customCount
    }
  ]
}

export interface FeaturedConnectorCardHandlers {
  readonly onOpenDetail: (connector: FeaturedMcpConnector, refresh?: boolean) => void
  readonly onCancelOAuth: (connector: FeaturedMcpConnector) => void
  readonly onRequestAction: (
    connector: FeaturedMcpConnector,
    action: FeaturedConnectorGridAction
  ) => void
  readonly onBuildEnvironment: (connector: FeaturedMcpConnector) => void
  readonly onEnableServer: (server: McpServerSummary) => void
}

export function useFeaturedConnectorCardHandlers(actions: {
  openDetail: (connector: FeaturedMcpConnector, refresh?: boolean) => void
  cancelOAuth: (connector: FeaturedMcpConnector) => void
  requestConnectorAction: (
    connector: FeaturedMcpConnector,
    action: FeaturedConnectorGridAction
  ) => void
  buildEnvironment: (connector: FeaturedMcpConnector) => Promise<void>
  setConnectorEnabled: (server: McpServerSummary, enabled: boolean) => Promise<void>
}): FeaturedConnectorCardHandlers {
  const actionsRef = useRef(actions)
  useLayoutEffect(() => {
    actionsRef.current = actions
  })

  const onOpenDetail = useCallback((connector: FeaturedMcpConnector, refresh = false): void => {
    actionsRef.current.openDetail(connector, refresh)
  }, [])
  const onCancelOAuth = useCallback((connector: FeaturedMcpConnector): void => {
    actionsRef.current.cancelOAuth(connector)
  }, [])
  const onRequestAction = useCallback(
    (connector: FeaturedMcpConnector, action: FeaturedConnectorGridAction): void => {
      actionsRef.current.requestConnectorAction(connector, action)
    },
    []
  )
  const onBuildEnvironment = useCallback((connector: FeaturedMcpConnector): void => {
    void actionsRef.current.buildEnvironment(connector)
  }, [])
  const onEnableServer = useCallback((server: McpServerSummary): void => {
    void actionsRef.current.setConnectorEnabled(server, true)
  }, [])

  return {
    onOpenDetail,
    onCancelOAuth,
    onRequestAction,
    onBuildEnvironment,
    onEnableServer
  }
}

export function probeFeaturedConnectorAuthStatuses(
  entries: readonly FeaturedMcpConnector[],
  isActive: () => boolean,
  onStatus: (id: string, status: ConnectorAuthStatus) => void
): void {
  for (const connector of entries.filter(
    (entry) => entry.oauthAuthorizationOrigin || entry.apiKey
  )) {
    const cachedTools = cachedFeaturedToolNames(connector.id)
    const status = connector.apiKey
      ? typeof window.api.getFeaturedMcpApiKeyStatus === 'function'
        ? window.api.getFeaturedMcpApiKeyStatus(connector.id)
        : Promise.reject(new Error(connectorCopy.keyApiMissing))
      : typeof window.api.getFeaturedMcpAuthStatus === 'function'
        ? window.api.getFeaturedMcpAuthStatus(connector.id)
        : cachedTools !== null
          ? Promise.resolve(true)
          : window.api.listFeaturedMcpTools(connector.id).then((names) => {
              cacheFeaturedToolNames(connector.id, names)
              return true
            })
    void status
      .then((authenticated) => {
        if (isActive()) onStatus(connector.id, authenticated ? 'authenticated' : 'unauthenticated')
      })
      .catch((cause: unknown) => {
        if (!isActive()) return
        const message = ipcErrorMessage(cause)
        onStatus(
          connector.id,
          connector.oauthAuthorizationOrigin
            ? featuredOAuthStatusFromError(message, connector.name)
            : 'unavailable'
        )
      })
  }
}
