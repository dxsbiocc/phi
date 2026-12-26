import { useUiLanguage } from '../../../lib/i18n'
import { useAppSnackbarMessage } from '../../../lib/appSnackbar'
import { resourceUi } from '../../../lib/resourceUi'
import { resourceCategoryLabel } from '../../../lib/resourceUi'
import { connectorCopy } from '../lib/connectorCopy'
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import { Alert, Button, Dialog, Typography } from '@mui/material'
import {
  mcpConnectorCategories,
  type McpConnectorSetupProgress,
  type FeaturedMcpConnector,
  type LocalMcpConnectorRequest,
  type RemoteMcpConnectorOptions
} from '../../../../../shared/mcpConnectorCatalog'
import { formatUserFacingError } from '../../../lib/userFacingError'
import type { PackageUpdateView } from '../../../../../shared/packageManagerTypes'
import { loadContentCatalog } from '../../../lib/contentCatalog'
import { CatalogBrowseLayout } from '../../../components/catalog/CatalogBrowseLayout'
import {
  catalogDialogBackdropSlotProps,
  catalogDialogMotionProps,
  catalogDialogPaperSx
} from '../../../components/catalog/catalogPaging'
import { CatalogCardGrid, CatalogRevealCardSlot } from '../../../components/catalog/CatalogCardGrid'
import { CatalogCardGridSkeleton } from '../../../components/catalog/CatalogSkeleton'
import { useDelayedLoading } from '../../../components/catalog/useDelayedLoading'
import type { McpServerSummary } from '../../../types'
import { featuredAuthFailureNotice, featuredOAuthStatusFromError } from '../lib/featuredAuthStatus'
import {
  filterFeaturedConnectors,
  type ConnectorInstallFilter,
  type ConnectorSignInFilter,
  type ConnectorSort
} from '../lib/featuredConnectorFilters'
import {
  cacheFeaturedToolNames,
  cachedFeaturedToolNames,
  clearFeaturedToolNames
} from '../lib/featuredToolCache'
import { McpCatalogAuxiliaryDialogs } from './McpCatalogAuxiliaryDialogs'
import { McpConnectorCatalogToolbar } from './McpConnectorCatalogToolbar'
import { McpCatalogAddMenu } from './McpCatalogAddMenu'
import { McpFeaturedConnectorCard, type ConnectorAuthStatus } from './McpFeaturedConnectorCard'
import { McpFeaturedConnectorDetails } from './McpFeaturedConnectorDetails'
import { useCustomConnectorCatalogEntries } from '../hooks/useCustomConnectorCatalogEntries'
import {
  connectorSetupActive,
  localConnectorToolsPrerequisite
} from '../lib/connectorSetupPresentation'
import type { LocalConnectorInitialDraft } from '../lib/localConnectorDraft'
import {
  CUSTOM_CONNECTOR_GROUP,
  type CustomConnectorServerEntry
} from '../lib/customConnectorGroup'
import { McpCustomConnectorDetail } from './McpCustomConnectorDetail'
import { McpCustomConnectorGroup } from './McpCustomConnectorGroup'
import { McpRemoveConfirmDialog, type McpRemoveConfirmTarget } from './McpRemoveConfirmDialog'
import { runResourceUninstallInBackground } from '../../jobs/hooks/useBackgroundJobsData'
import {
  apiKeyErrorMessage,
  ipcErrorMessage,
  matchingServer,
  probeFeaturedConnectorAuthStatuses
} from '../lib/connectorCatalogHelpers'

type CatalogPage = 'list' | 'detail'
type CatalogGroup = (typeof mcpConnectorCategories)[number] | typeof CUSTOM_CONNECTOR_GROUP
type ImportedConnectorAction = 'install' | 'oauth' | 'api-key'

export interface McpConnectorCatalogDialogProps {
  open: boolean
  servers: McpServerSummary[]
  localConnectorsAllowed?: boolean
  onOpenConnectorJob?: (jobId: string) => void
  onClose: () => void
  onRefresh: () => Promise<void>
}

export function McpConnectorCatalogDialog({
  open,
  servers,
  localConnectorsAllowed = true,
  onOpenConnectorJob,
  onClose,
  onRefresh
}: McpConnectorCatalogDialogProps): React.JSX.Element {
  const uiLanguage = useUiLanguage()

  const [page, setPage] = useState<CatalogPage>('list')
  const [catalogConnectors, setConnectors] = useState<FeaturedMcpConnector[]>([])
  const [updates, setUpdates] = useState<PackageUpdateView[]>([])
  const [catalogLoading, setCatalogLoading] = useState(true)
  const [group, setGroup] = useState<CatalogGroup>('生产力')
  const [selectedId, setSelectedId] = useState('')
  const [query, setQuery] = useState('')
  const deferredQuery = useDeferredValue(query)
  const [signInFilter, setSignInFilter] = useState<ConnectorSignInFilter>('all')
  const [installFilter, setInstallFilter] = useState<ConnectorInstallFilter>('all')
  const [sort, setSort] = useState<ConnectorSort>('default')
  const [customOpen, setCustomOpen] = useState(false)
  const [customInitialDraft, setCustomInitialDraft] = useState<LocalConnectorInitialDraft>()
  const [githubImportOpen, setGithubImportOpen] = useState(false)
  const [sourcesOpen, setSourcesOpen] = useState(false)
  const [pendingImportedAction, setPendingImportedAction] = useState<{
    connector: FeaturedMcpConnector
    action: ImportedConnectorAction
  } | null>(null)
  const [customError, setCustomError] = useState<string | null>(null)
  const [customAuthorizingName, setCustomAuthorizingName] = useState<string | null>(null)
  const savedCustomAuthRef = useRef<{
    name: string
    url: string
    oauth: RemoteMcpConnectorOptions['oauth'] | null
  } | null>(null)
  const [apiKeyInput, setApiKeyInput] = useState('')
  const [apiKeyDialogId, setApiKeyDialogId] = useState<string | null>(null)
  const [apiKeyError, setApiKeyError] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [authorizingId, setAuthorizingId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [sourceNotice, setSourceNotice] = useState<string | null>(null)
  const [sourceError, setSourceError] = useState<string | null>(null)
  const [toolNames, setToolNames] = useState<string[] | null>(null)
  const [toolsLoading, setToolsLoading] = useState(false)
  const [toolsError, setToolsError] = useState<string | null>(null)
  const [authStatusById, setAuthStatusById] = useState<Record<string, ConnectorAuthStatus>>({})
  const [pendingRemove, setPendingRemove] = useState<
    (McpRemoveConfirmTarget & { server: McpServerSummary; custom: boolean }) | null
  >(null)
  const toolRequestRef = useRef(0)
  const onSetupChange = useCallback(
    (progress: McpConnectorSetupProgress) => {
      if (page !== 'detail' || selectedId !== progress.id) return
      if (progress.phase === 'ready' && progress.toolNames) {
        setToolNames(progress.toolNames)
        setToolsError(null)
        setToolsLoading(false)
      } else if (progress.phase === 'failed') {
        setToolNames(null)
        setToolsError(progress.error ?? connectorCopy.localStartFailed)
        setToolsLoading(false)
      } else if (progress.phase === 'removed') {
        setToolNames(null)
        setToolsError(null)
        setToolsLoading(false)
      }
    },
    [page, selectedId]
  )
  const showReadyCustomGroup = useCallback(() => {
    setGroup(CUSTOM_CONNECTOR_GROUP)
    setQuery('')
  }, [])
  const { entries: customEntries, setupById } = useCustomConnectorCatalogEntries({
    open,
    servers,
    page,
    onSetupChange,
    onReady: showReadyCustomGroup
  })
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
  const catalogGroups = useMemo(() => {
    void uiLanguage
    return [
      ...mcpConnectorCategories
        .map((category) => ({
          id: category,
          label: resourceCategoryLabel(category),
          count: connectors.filter((entry) => entry.category === category).length
        }))
        .filter((entry) => entry.count > 0),
      {
        id: CUSTOM_CONNECTOR_GROUP,
        label: resourceCategoryLabel(CUSTOM_CONNECTOR_GROUP),
        count: customEntries.length
      }
    ]
  }, [connectors, customEntries.length, uiLanguage])

  const probeConnectorAuthStatuses = useCallback(
    (entries: readonly FeaturedMcpConnector[], isActive: () => boolean): void => {
      probeFeaturedConnectorAuthStatuses(entries, isActive, (id, status) =>
        setAuthStatusById((current) => ({ ...current, [id]: status }))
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
    // Updates and the content-source notices can wait on a slow website snapshot sync;
    // they must never hold back the connector list itself.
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
  }, [open, probeConnectorAuthStatuses])
  const selected = connectors.find((connector) => connector.id === selectedId)
  const selectedCustom = customEntries.find(
    (entry): entry is CustomConnectorServerEntry =>
      entry.kind === 'server' && entry.server.id === selectedId
  )
  const apiKeyDialogConnector =
    connectors.find((connector) => connector.id === apiKeyDialogId && connector.apiKey) ?? null
  const selectedAuthStatus = authStatusById[selectedId] ?? 'checking'
  const normalizedQuery = deferredQuery.trim().toLowerCase()
  const filteredFeatured = useMemo(() => {
    void uiLanguage // Invalidate localized presentation.
    return group === CUSTOM_CONNECTOR_GROUP
      ? []
      : filterFeaturedConnectors(connectors, {
          category: group,
          query: deferredQuery,
          signIn: signInFilter,
          install: installFilter,
          sort,
          isInstalled: (connector) => connector.added || Boolean(matchingServer(connector, servers))
        })
  }, [connectors, deferredQuery, group, installFilter, servers, signInFilter, sort, uiLanguage])
  const showCardSkeleton = useDelayedLoading(catalogLoading && filteredFeatured.length === 0)

  async function refreshCatalog(): Promise<void> {
    const [nextConnectors, nextUpdates] = await Promise.all([
      window.api.listMcpConnectorCatalog(),
      window.api.listPackageUpdates()
    ])
    setConnectors(nextConnectors)
    setUpdates(nextUpdates)
  }

  async function manualRefreshCatalog(): Promise<void> {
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
  }

  async function addConnector(connector: FeaturedMcpConnector): Promise<void> {
    setBusy(connector.id)
    setError(null)
    try {
      await window.api.installMcpConnector(connector.id, connector.version, connector.registryDir)
      await onRefresh()
      await refreshCatalog()
    } catch (cause) {
      setError(formatUserFacingError(cause))
      await Promise.allSettled([onRefresh(), refreshCatalog()])
    } finally {
      setBusy(null)
    }
  }

  function runConnectorAction(
    connector: FeaturedMcpConnector,
    action: ImportedConnectorAction
  ): void {
    if (action === 'api-key') openApiKeyDialog(connector)
    else if (action === 'oauth') void connectOAuth(connector)
    else void addConnector(connector)
  }

  function requestConnectorAction(
    connector: FeaturedMcpConnector,
    action: ImportedConnectorAction
  ): void {
    if (connector.source?.trust === 'imported') {
      setPendingImportedAction({ connector, action })
      return
    }
    runConnectorAction(connector, action)
  }

  async function buildEnvironment(connector: FeaturedMcpConnector): Promise<void> {
    setBusy(connector.id)
    setError(null)
    try {
      await window.api.buildMcpConnectorEnvironment(connector.id)
      await onRefresh()
      await refreshCatalog()
    } catch (cause) {
      setError(formatUserFacingError(cause))
      await Promise.allSettled([onRefresh(), refreshCatalog()])
    } finally {
      setBusy(null)
    }
  }

  async function setConnectorEnabled(server: McpServerSummary, enabled: boolean): Promise<void> {
    setBusy(server.name)
    setError(null)
    try {
      await window.api.setMcpConnectorEnabled(server.name, enabled, server.sourcePath)
      await onRefresh()
      await refreshCatalog()
    } catch (cause) {
      setError(ipcErrorMessage(cause))
    } finally {
      setBusy(null)
    }
  }

  async function remove(server: McpServerSummary): Promise<void> {
    if (!server.packageId && !server.url) return
    setBusy(server.name)
    setError(null)
    try {
      if (server.packageId) await window.api.uninstallMcpConnector(server.packageId)
      else if (server.url) await window.api.removeRemoteMcpConnector(server.name, server.url)
      const connector = connectors.find(
        (entry) => entry.id === server.packageId || entry.url === server.url
      )
      if (connector) clearFeaturedToolNames(connector.id)
      if (connector?.apiKey) {
        await window.api.clearFeaturedMcpApiKey(connector.id)
        toolRequestRef.current += 1
        setToolNames(null)
        setToolsError(null)
        setToolsLoading(false)
        setAuthStatusById((current) => ({ ...current, [connector.id]: 'unauthenticated' }))
      }
      await onRefresh()
      await refreshCatalog()
    } catch (cause) {
      setError(formatUserFacingError(cause))
    } finally {
      setBusy(null)
    }
  }

  async function removeCustomConnector(server: McpServerSummary): Promise<void> {
    setBusy(server.name)
    setError(null)
    try {
      if (server.userStdio) await window.api.removeLocalMcpConnector(server.name)
      else if (server.url) await window.api.removeRemoteMcpConnector(server.name, server.url)
      else throw new Error(connectorCopy.cannotRemove)
      await onRefresh()
      setPendingRemove(null)
      setPage('list')
    } catch (cause) {
      setError(ipcErrorMessage(cause))
      throw cause
    } finally {
      setBusy(null)
    }
  }
  async function refreshOAuthStatus(connector: FeaturedMcpConnector): Promise<void> {
    try {
      const authenticated = await window.api.getFeaturedMcpAuthStatus(connector.id)
      setAuthStatusById((current) => ({
        ...current,
        [connector.id]: authenticated ? 'authenticated' : 'unauthenticated'
      }))
    } catch (cause) {
      const message = formatUserFacingError(cause)
      setAuthStatusById((current) => ({
        ...current,
        [connector.id]: featuredOAuthStatusFromError(message, connector.name)
      }))
    }
  }

  async function connectOAuth(connector: FeaturedMcpConnector): Promise<void> {
    if (!connector.oauthAuthorizationOrigin || authorizingId) return
    if (typeof window.api.authorizeFeaturedMcp !== 'function') {
      setError(connectorCopy.authApiMissing)
      return
    }
    toolRequestRef.current += 1
    setAuthorizingId(connector.id)
    setAuthStatusById((current) => ({ ...current, [connector.id]: 'unauthenticated' }))
    setError(null)
    setToolsError(null)
    setToolsLoading(false)
    try {
      await window.api.authorizeFeaturedMcp(connector.id)
      setAuthStatusById((current) => ({ ...current, [connector.id]: 'authenticated' }))
      clearFeaturedToolNames(connector.id)
      if (!matchingServer(connector, servers)) {
        await window.api.installMcpConnector(connector.id, connector.version, connector.registryDir)
        await onRefresh()
        await refreshCatalog()
      }
      const names = await window.api.listFeaturedMcpTools(connector.id)
      cacheFeaturedToolNames(connector.id, names)
      setToolNames(names)
    } catch (cause) {
      const message = formatUserFacingError(cause)
      await refreshOAuthStatus(connector)
      setError(featuredAuthFailureNotice(message))
    } finally {
      setAuthorizingId((current) => (current === connector.id ? null : current))
    }
  }

  function cancelOAuth(connector: FeaturedMcpConnector): void {
    if (typeof window.api.cancelFeaturedMcpAuth === 'function') {
      void window.api.cancelFeaturedMcpAuth(connector.id)
    }
  }

  function openApiKeyDialog(connector: FeaturedMcpConnector): void {
    setApiKeyDialogId(connector.id)
    setApiKeyInput('')
    setApiKeyError(null)
  }

  function closeApiKeyDialog(): void {
    setApiKeyDialogId(null)
    setApiKeyInput('')
    setApiKeyError(null)
  }

  async function connectApiKey(connector: FeaturedMcpConnector): Promise<void> {
    if (!connector.apiKey) return
    const key = apiKeyInput.trim()
    if (!key && authStatusById[connector.id] !== 'authenticated') return
    setBusy(connector.id)
    setApiKeyError(null)
    setToolsError(null)
    try {
      if (key) {
        await window.api.setFeaturedMcpApiKey(connector.id, key)
        setApiKeyInput('')
        setAuthStatusById((current) => ({ ...current, [connector.id]: 'authenticated' }))
      }
      clearFeaturedToolNames(connector.id)
      if (!matchingServer(connector, servers)) {
        await window.api.installMcpConnector(connector.id, connector.version, connector.registryDir)
        await onRefresh()
        await refreshCatalog()
      }
      closeApiKeyDialog()
      const request = ++toolRequestRef.current
      try {
        const names = await window.api.listFeaturedMcpTools(connector.id)
        cacheFeaturedToolNames(connector.id, names)
        if (
          request === toolRequestRef.current &&
          page === 'detail' &&
          selectedId === connector.id
        ) {
          setToolNames(names)
        }
      } catch (cause) {
        if (
          request === toolRequestRef.current &&
          page === 'detail' &&
          selectedId === connector.id
        ) {
          setToolsError(formatUserFacingError(cause))
        }
      }
    } catch (cause) {
      setApiKeyError(apiKeyErrorMessage(cause))
    } finally {
      setBusy(null)
    }
  }

  function openDetail(connector: FeaturedMcpConnector, refresh = false): void {
    setSelectedId(connector.id)
    setApiKeyInput('')
    setPage('detail')
    setError(null)
    if (!refresh) setToolNames(null)
    setToolsError(null)
    const request = ++toolRequestRef.current
    if (
      localConnectorToolsPrerequisite(connector) ||
      (connector.transport === 'stdio' && connector.setup?.phase === 'failed' && !refresh) ||
      (connector.signIn === '需要登录' && !connector.oauthAuthorizationOrigin) ||
      ((connector.apiKey || connector.oauthAuthorizationOrigin) &&
        authStatusById[connector.id] !== 'authenticated')
    ) {
      setToolsLoading(false)
      return
    }
    if (refresh) clearFeaturedToolNames(connector.id)
    const cached = cachedFeaturedToolNames(connector.id)
    if (cached !== null) {
      setToolNames(cached)
      setToolsLoading(false)
      return
    }
    if (typeof window.api.listFeaturedMcpTools !== 'function') {
      setToolsLoading(false)
      setToolsError(connectorCopy.connectorApiMissing)
      return
    }
    setToolsLoading(true)
    void window.api
      .listFeaturedMcpTools(connector.id)
      .then((names) => {
        if (request === toolRequestRef.current) {
          cacheFeaturedToolNames(connector.id, names)
          setToolNames(names)
        }
      })
      .catch((cause: unknown) => {
        if (request === toolRequestRef.current) {
          const message = ipcErrorMessage(cause)
          const staleCatalog =
            connector.signIn === '无需登录' &&
            (message.includes(
              'This Connector requires authorization before its tools can be read'
            ) ||
              message.includes('该连接器需要授权，暂无法读取实际工具列表'))
          setToolsError(
            staleCatalog
              ? connectorCopy.runtimeRefreshNeeded
              : /No handler registered for ['"]mcp:featuredTools['"]/.test(message)
                ? connectorCopy.toolsApiMissing
                : message
          )
        }
      })
      .finally(() => {
        if (request === toolRequestRef.current) setToolsLoading(false)
      })
  }
  function openCustomDetail(entry: CustomConnectorServerEntry): void {
    setSelectedId(entry.server.id)
    setPendingRemove(null)
    setPage('detail')
    setError(null)
  }

  function close(): void {
    if (customAuthorizingName) {
      void window.api.cancelRemoteMcpAuth(customAuthorizingName)
    }
    if (authorizingId && typeof window.api.cancelFeaturedMcpAuth === 'function') {
      void window.api.cancelFeaturedMcpAuth(authorizingId)
    }
    toolRequestRef.current += 1
    onClose()
  }

  function resetAfterClose(): void {
    setAuthStatusById({})
    setApiKeyInput('')
    setApiKeyDialogId(null)
    setApiKeyError(null)
    setCustomOpen(false)
    setCustomInitialDraft(undefined)
    setGithubImportOpen(false)
    setSourcesOpen(false)
    setPendingImportedAction(null)
    savedCustomAuthRef.current = null
    setCustomError(null)
    setCustomAuthorizingName(null)
    setSignInFilter('all')
    setInstallFilter('all')
    setSort('default')
    setPendingRemove(null)
    setPage('list')
  }

  async function addCustom(
    name: string,
    url: string,
    options?: RemoteMcpConnectorOptions
  ): Promise<void> {
    setBusy(name)
    setCustomError(null)
    try {
      const previous = savedCustomAuthRef.current
      const retryOptions =
        previous?.name === name && previous.url === url
          ? { ...options, expectedOAuth: previous.oauth }
          : options
      await window.api.addRemoteMcpConnector(name, url, retryOptions)
      savedCustomAuthRef.current = { name, url, oauth: options?.oauth ?? null }
      await onRefresh()
      if (options?.oauth?.clientId) {
        setCustomAuthorizingName(name)
        await window.api.authorizeRemoteMcpConnector(name)
        for (const connector of connectors.filter(
          (entry) => entry.url === url && entry.oauthAuthorizationOrigin
        )) {
          clearFeaturedToolNames(connector.id)
          await refreshOAuthStatus(connector)
        }
      }
      await refreshCatalog()
      savedCustomAuthRef.current = null
      setGroup(CUSTOM_CONNECTOR_GROUP)
      setPage('list')
      setCustomOpen(false)
    } catch (cause) {
      setCustomError(featuredAuthFailureNotice(ipcErrorMessage(cause)))
    } finally {
      setCustomAuthorizingName(null)
      setBusy(null)
    }
  }

  async function addLocal(request: LocalMcpConnectorRequest): Promise<void> {
    setBusy(request.name)
    setCustomError(null)
    try {
      await window.api.startLocalConnectorAdd(request)
      setCustomOpen(false)
    } catch (cause) {
      setCustomError(ipcErrorMessage(cause))
    } finally {
      setBusy(null)
    }
  }

  function openGroup(nextGroup: CatalogGroup): void {
    toolRequestRef.current += 1
    setGroup(nextGroup)
    setPage('list')
    setQuery('')
    setError(null)
    setApiKeyInput('')
    setPendingRemove(null)
  }

  function connectorCard(connector: FeaturedMcpConnector, key = connector.id): React.JSX.Element {
    const server = matchingServer(connector, servers)
    const updateAvailable = updates.some(
      (update) => update.type === 'mcp' && update.id === connector.id
    )
    return (
      <McpFeaturedConnectorCard
        key={key}
        connector={connector}
        installed={connector.added || Boolean(server)}
        enabled={server?.enabled !== false}
        updateAvailable={updateAvailable}
        authStatus={authStatusById[connector.id] ?? 'checking'}
        busy={busy !== null || connectorSetupActive(connector.setup)}
        authorizing={authorizingId === connector.id}
        onOpen={() => openDetail(connector)}
        onRetry={() => openDetail(connector, true)}
        onCancel={() => cancelOAuth(connector)}
        onAdd={() => requestConnectorAction(connector, connector.apiKey ? 'api-key' : 'install')}
        onAuthorize={() =>
          requestConnectorAction(connector, connector.apiKey ? 'api-key' : 'oauth')
        }
        onBuildEnvironment={() => void buildEnvironment(connector)}
        onEnable={server ? () => void setConnectorEnabled(server, true) : undefined}
      />
    )
  }
  useAppSnackbarMessage(
    error && !(page === 'detail' && group === CUSTOM_CONNECTOR_GROUP) ? error : null,
    'error',
    () => setError(null)
  )
  return (
    <Dialog
      open={open}
      onClose={close}
      maxWidth={false}
      {...catalogDialogMotionProps}
      slotProps={{
        backdrop: catalogDialogBackdropSlotProps,
        paper: {
          sx: catalogDialogPaperSx
        },
        transition: {
          onExited: resetAfterClose
        }
      }}
    >
      <CatalogBrowseLayout
        title={resourceUi.connectors}
        closeLabel={connectorCopy.closeCatalog}
        groups={catalogGroups}
        selectedGroupId={group}
        onGroupChange={(id) => openGroup(id as CatalogGroup)}
        query={query}
        onQueryChange={setQuery}
        searchLabel={connectorCopy.searchConnectors}
        hideSearch={page === 'detail'}
        heading={
          page === 'detail' ? (
            <Button onClick={() => openGroup(group)} sx={{ px: 0, minWidth: 0 }}>
              {connectorCopy.backToGroup(resourceCategoryLabel(group))}
            </Button>
          ) : normalizedQuery ? (
            connectorCopy.searchResults
          ) : undefined
        }
        filters={
          page === 'list' ? (
            <McpConnectorCatalogToolbar
              signIn={signInFilter}
              install={installFilter}
              sort={sort}
              onSignInChange={setSignInFilter}
              onInstallChange={setInstallFilter}
              onSortChange={setSort}
            />
          ) : undefined
        }
        scrollContent
        onClose={close}
        busy={busy !== null}
        loading={page === 'list' && catalogLoading}
        refreshLabel={catalogLoading ? connectorCopy.loadingConnectors : resourceUi.refresh}
        onRefresh={page === 'list' ? () => void manualRefreshCatalog() : undefined}
        actions={
          page === 'list' ? (
            <McpCatalogAddMenu
              onCustom={() => {
                savedCustomAuthRef.current = null
                setCustomError(null)
                setCustomInitialDraft(undefined)
                setCustomOpen(true)
              }}
              onGithub={() => setGithubImportOpen(true)}
              onManageSources={() => setSourcesOpen(true)}
            />
          ) : undefined
        }
      >
        {sourceError ? (
          <Alert severity="error" sx={{ mb: 2 }}>
            {sourceError}
          </Alert>
        ) : null}
        {sourceNotice ? (
          <Alert severity="info" sx={{ mb: 2 }}>
            {sourceNotice}
          </Alert>
        ) : null}
        {page === 'detail' && group === CUSTOM_CONNECTOR_GROUP && selectedCustom ? (
          <McpCustomConnectorDetail
            entry={selectedCustom}
            busy={busy !== null}
            error={error}
            confirmingRemove={false}
            onEnabledChange={(enabled) => void setConnectorEnabled(selectedCustom.server, enabled)}
            onRequestRemove={() =>
              setPendingRemove({
                id: selectedCustom.server.id,
                name: selectedCustom.name,
                clearsEnvironment: Boolean(selectedCustom.server.userStdio),
                location: selectedCustom.server.url || selectedCustom.subtitle || undefined,
                server: selectedCustom.server,
                custom: true
              })
            }
            onCancelRemove={() => setPendingRemove(null)}
            onConfirmRemove={() => void removeCustomConnector(selectedCustom.server)}
          />
        ) : page === 'detail' && selected ? (
          <McpFeaturedConnectorDetails
            connector={selected}
            server={matchingServer(selected, servers)}
            authStatus={selectedAuthStatus}
            busy={busy !== null || connectorSetupActive(selected.setup)}
            authorizing={authorizingId === selected.id}
            updateAvailable={updates.some(
              (update) => update.type === 'mcp' && update.id === selected.id
            )}
            onCancelAuthorize={() => cancelOAuth(selected)}
            toolNames={toolNames}
            toolsLoading={toolsLoading}
            toolsError={toolsError}
            onAdd={() => requestConnectorAction(selected, 'install')}
            onRemove={() => {
              const server = matchingServer(selected, servers)
              if (server) {
                setPendingRemove({
                  id: selected.id,
                  name: selected.name,
                  clearsAuth: Boolean(selected.apiKey || selected.oauthAuthorizationOrigin),
                  clearsEnvironment: Boolean(server.packageId || selected.transport === 'stdio'),
                  location: server.url || server.command || undefined,
                  server,
                  custom: false
                })
              }
            }}
            onAuthorize={() => requestConnectorAction(selected, 'oauth')}
            onApiKey={() => requestConnectorAction(selected, 'api-key')}
            onBuildEnvironment={() => void buildEnvironment(selected)}
            onEnabledChange={(enabled) => {
              const server = matchingServer(selected, servers)
              if (server) void setConnectorEnabled(server, enabled)
            }}
            onRetry={() => openDetail(selected, true)}
          />
        ) : group === CUSTOM_CONNECTOR_GROUP ? (
          <McpCustomConnectorGroup
            active={open}
            entries={customEntries}
            query={query}
            signIn={signInFilter}
            install={installFilter}
            sort={sort}
            busy={busy !== null}
            onOpen={openCustomDetail}
            onViewJob={(jobId) => onOpenConnectorJob?.(jobId)}
          />
        ) : (
          <>
            {showCardSkeleton ? (
              <CatalogCardGridSkeleton />
            ) : (
              <CatalogCardGrid active={open}>
                {filteredFeatured.map((connector) => (
                  <CatalogRevealCardSlot key={connector.id}>
                    {connectorCard(connector)}
                  </CatalogRevealCardSlot>
                ))}
              </CatalogCardGrid>
            )}
            {!catalogLoading && filteredFeatured.length === 0 && (
              <Typography color="text.secondary" sx={{ mt: 2 }}>
                {normalizedQuery || signInFilter !== 'all' || installFilter !== 'all'
                  ? connectorCopy.noMatches
                  : connectorCopy.emptyGroup}
              </Typography>
            )}
          </>
        )}
      </CatalogBrowseLayout>
      <McpCatalogAuxiliaryDialogs
        customOpen={customOpen}
        busy={busy !== null}
        authorizingCustom={customAuthorizingName !== null}
        customError={customError}
        localAvailable={localConnectorsAllowed}
        initialDraft={customInitialDraft}
        onCloseCustom={() => {
          if (customAuthorizingName) {
            void window.api.cancelRemoteMcpAuth(customAuthorizingName).catch((cause: unknown) => {
              setCustomError(ipcErrorMessage(cause))
            })
            return
          }
          if (busy !== null) return
          savedCustomAuthRef.current = null
          setCustomInitialDraft(undefined)
          setCustomOpen(false)
          setCustomError(null)
        }}
        onSubmitRemote={(name, url, options) => void addCustom(name, url, options)}
        onSubmitLocal={addLocal}
        githubImportOpen={githubImportOpen}
        onCloseGithub={() => setGithubImportOpen(false)}
        onGithubImported={async (source) => {
          await refreshCatalog()
          setSourceNotice(connectorCopy.sourceImported(source.repo, source.sha))
        }}
        onUseLocalDraft={(draft) => {
          setGithubImportOpen(false)
          setCustomError(null)
          setCustomInitialDraft({
            tab: 'local',
            name: draft.suggestedName,
            runtimeHint: draft.runtimeHint,
            command: draft.command,
            args: draft.args,
            ...(draft.setup ? { setup: draft.setup } : {})
          })
          setCustomOpen(true)
        }}
        sourcesOpen={sourcesOpen}
        onCloseSources={() => setSourcesOpen(false)}
        onSourcesChanged={refreshCatalog}
        pendingImportedConnector={pendingImportedAction?.connector ?? null}
        onCancelImported={() => setPendingImportedAction(null)}
        onConfirmImported={() => {
          if (!pendingImportedAction) return
          const pending = pendingImportedAction
          setPendingImportedAction(null)
          runConnectorAction(pending.connector, pending.action)
        }}
        apiKeyConnector={apiKeyDialogConnector}
        apiKeyInput={apiKeyInput}
        apiKeyVerified={
          apiKeyDialogConnector
            ? authStatusById[apiKeyDialogConnector.id] === 'authenticated'
            : false
        }
        apiKeyInstalled={
          apiKeyDialogConnector ? Boolean(matchingServer(apiKeyDialogConnector, servers)) : false
        }
        apiKeyError={apiKeyError ? apiKeyErrorMessage(apiKeyError) : null}
        onApiKeyChange={setApiKeyInput}
        onCloseApiKey={closeApiKeyDialog}
        onSubmitApiKey={() => {
          if (apiKeyDialogConnector) void connectApiKey(apiKeyDialogConnector)
        }}
      />
      <McpRemoveConfirmDialog
        target={pendingRemove}
        onCancel={() => setPendingRemove(null)}
        onConfirm={() => {
          const target = pendingRemove
          if (!target) return
          setPendingRemove(null)
          void runResourceUninstallInBackground({
            targetKind: 'connector',
            targetId: target.id,
            title: target.name,
            run: () =>
              target.custom ? removeCustomConnector(target.server) : remove(target.server)
          })
        }}
      />
    </Dialog>
  )
}
