import { useUiLanguage } from '../../../lib/i18n'
import { useAppSnackbarMessage } from '../../../lib/appSnackbar'
import { resourceUi } from '../../../lib/resourceUi'
import { connectorCopy } from '../lib/connectorCopy'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Box, Button, Chip, Divider, Stack, Typography } from '@mui/material'
import type { FeaturedMcpConnector } from '../../../../../shared/mcpConnectorCatalog'
import { formatUserFacingError } from '../../../lib/userFacingError'
import { PhiIcons } from '../../../icons'
import type { McpServerSummary } from '../../../types'
import { featuredAuthFailureNotice, featuredOAuthStatusFromError } from '../lib/featuredAuthStatus'
import {
  cacheFeaturedToolNames,
  cachedFeaturedToolNames,
  clearFeaturedToolNames
} from '../lib/featuredToolCache'
import { ConnectorIcon } from './ConnectorIcon'
import { McpApiKeyDialog } from './McpApiKeyDialog'
import type { ConnectorAuthStatus } from './McpFeaturedConnectorCard'
import { McpFeaturedConnectorDetails } from './McpFeaturedConnectorDetails'
import {
  isRemoteProjectMcpServer,
  type TrustedRemoteProjectMcpServer
} from '../lib/remoteProjectMcpTrust'
import { runResourceUninstallInBackground } from '../../jobs/hooks/useBackgroundJobsData'
import { McpRemoveConfirmDialog, type McpRemoveConfirmTarget } from './McpRemoveConfirmDialog'
import { RemoteProjectMcpTrustPanel } from './RemoteProjectMcpTrustPanel'

export interface McpDetailPanelProps {
  selectedServer: McpServerSummary | null
  onRemoveServer?: (server: McpServerSummary) => Promise<void>
  onRefreshServers?: () => Promise<void>
  initialCatalog?: readonly FeaturedMcpConnector[]
}

const NOOP = (): void => undefined

function commandLine(server: McpServerSummary): string {
  return [server.command, ...(server.args ?? [])].filter(Boolean).join(' ')
}

/**
 * Isolates character-by-character API key typing and inline validation errors
 * inside the modal subtree so editing the secret never re-renders the heavy
 * connector details, tool list, or trust panel underneath.
 */
const McpApiKeyDialogHost = memo(function McpApiKeyDialogHost({
  connector,
  verified,
  installed,
  busy,
  onBusyChange,
  onClose,
  onSaved
}: {
  connector: FeaturedMcpConnector | null
  verified: boolean
  installed: boolean
  busy: boolean
  onBusyChange: (nextBusy: boolean) => void
  onClose: () => void
  onSaved: (connectorId: string) => void
}): React.JSX.Element {
  const [apiKeyInput, setApiKeyInput] = useState('')
  const [apiKeyError, setApiKeyError] = useState<string | null>(null)

  const handleClose = useCallback(() => {
    setApiKeyInput('')
    setApiKeyError(null)
    onClose()
  }, [onClose])

  const handleSubmit = useCallback(async () => {
    const trimmed = apiKeyInput.trim()
    if (!connector?.apiKey || !trimmed) return
    onBusyChange(true)
    setApiKeyError(null)
    try {
      await window.api.setFeaturedMcpApiKey(connector.id, trimmed)
      setApiKeyInput('')
      onSaved(connector.id)
    } catch (cause) {
      setApiKeyError(formatUserFacingError(cause))
    } finally {
      onBusyChange(false)
    }
  }, [apiKeyInput, connector, onBusyChange, onSaved])

  return (
    <McpApiKeyDialog
      connector={connector}
      value={apiKeyInput}
      verified={verified}
      installed={installed}
      busy={busy}
      error={apiKeyError}
      onChange={setApiKeyInput}
      onClose={handleClose}
      onSubmit={() => void handleSubmit()}
    />
  )
})

const McpCustomServerDetails = memo(function McpCustomServerDetails({
  server,
  remoteProjectServer,
  busy,
  canToggleEnabled,
  canRemove,
  onToggleEnabled,
  onRequestRemove
}: {
  server: McpServerSummary
  remoteProjectServer: TrustedRemoteProjectMcpServer | null
  busy: boolean
  canToggleEnabled: boolean
  canRemove: boolean
  onToggleEnabled: () => void
  onRequestRemove: () => void
}): React.JSX.Element {
  useUiLanguage()
  return (
    <>
      <Stack direction="row" spacing={2} sx={{ alignItems: 'flex-start' }}>
        <ConnectorIcon icon={server.icon} size={72} />
        <Box sx={{ minWidth: 0, flex: 1 }}>
          <Typography variant="h4" sx={{ fontWeight: 700, overflowWrap: 'anywhere' }}>
            {server.name}
          </Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
            {server.sourcePath ?? connectorCopy.localConfiguration}
          </Typography>
          <Chip
            size="small"
            variant="outlined"
            label={
              remoteProjectServer
                ? connectorCopy.serverProject
                : server.enabled === false
                  ? resourceUi.disabled
                  : connectorCopy.configured
            }
            sx={{ mt: 1.5 }}
          />
          {server.userStdio ? (
            <Chip
              size="small"
              color="primary"
              variant="outlined"
              label={connectorCopy.customLocal}
              sx={{ ml: 1 }}
            />
          ) : null}
          {canToggleEnabled ? (
            <Button variant="outlined" disabled={busy} onClick={onToggleEnabled}>
              {server.enabled === false ? resourceUi.enable : resourceUi.disable}
            </Button>
          ) : null}
        </Box>
        {(server.userStdio || (server.managed && server.url)) && canRemove ? (
          <Button color="error" variant="outlined" disabled={busy} onClick={onRequestRemove}>
            {resourceUi.remove}
          </Button>
        ) : null}
      </Stack>
      <Divider sx={{ my: 4 }} />
      <Typography variant="h6" sx={{ mb: 1, fontWeight: 700 }}>
        {server.url ? connectorCopy.mcpUrl : connectorCopy.command}
      </Typography>
      <Typography
        component="code"
        sx={{ display: 'block', overflowWrap: 'anywhere', fontFamily: 'var(--font-mono)' }}
      >
        {server.url || commandLine(server) || connectorCopy.commandNotConfigured}
      </Typography>
      {server.envKeys?.length ? (
        <Stack direction="row" spacing={1} sx={{ mt: 3, flexWrap: 'wrap' }}>
          {server.envKeys.map((key) => (
            <Chip key={key} size="small" variant="outlined" label={key} />
          ))}
        </Stack>
      ) : null}
    </>
  )
})

export const McpDetailPanel = memo(function McpDetailPanel({
  selectedServer,
  onRemoveServer,
  onRefreshServers,
  initialCatalog = []
}: McpDetailPanelProps): React.JSX.Element {
  useUiLanguage()

  const [catalog, setCatalog] = useState<FeaturedMcpConnector[]>(() => [...initialCatalog])
  useEffect(() => {
    if (typeof window === 'undefined' || !window.api?.listMcpConnectorCatalog) return
    let active = true
    void window.api
      .listMcpConnectorCatalog()
      .then((entries) => {
        if (active) setCatalog(entries)
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [selectedServer?.id])

  const connector = useMemo(
    () =>
      selectedServer
        ? catalog.find(
            (entry) =>
              entry.id === selectedServer.packageId ||
              entry.id === selectedServer.connectorId ||
              (entry.url === selectedServer.url &&
                (!entry.apiKey || entry.id === selectedServer.name))
          )
        : undefined,
    [catalog, selectedServer]
  )
  const remoteProjectServer =
    selectedServer && isRemoteProjectMcpServer(selectedServer) ? selectedServer : null
  const [authStatusById, setAuthStatusById] = useState<Record<string, ConnectorAuthStatus>>({})
  const authStatus =
    connector && !connector.apiKey && !connector.oauthAuthorizationOrigin
      ? 'unauthenticated'
      : connector
        ? (authStatusById[connector.id] ?? 'checking')
        : 'checking'
  const [toolSnapshot, setToolSnapshot] = useState<{
    connectorId: string
    refresh: number
    names: string[] | null
    error: string | null
  } | null>(null)
  const [toolRefresh, setToolRefresh] = useState(0)
  const canReadTools = Boolean(
    connector &&
    (!remoteProjectServer ||
      (remoteProjectServer.trustState === 'trusted' && remoteProjectServer.available)) &&
    !(connector.signIn === '需要登录' && !connector.oauthAuthorizationOrigin) &&
    (!(connector.apiKey || connector.oauthAuthorizationOrigin) || authStatus === 'authenticated')
  )
  const currentToolSnapshot =
    connector && toolSnapshot?.connectorId === connector.id && toolSnapshot.refresh === toolRefresh
      ? toolSnapshot
      : null
  const toolNames =
    canReadTools && connector
      ? (currentToolSnapshot?.names ?? cachedFeaturedToolNames(connector.id))
      : null
  const toolsError = canReadTools ? (currentToolSnapshot?.error ?? null) : null
  const toolsLoading = canReadTools && toolNames === null && toolsError === null
  const [busy, setBusy] = useState(false)
  const [authorizingId, setAuthorizingId] = useState<string | null>(null)
  const authorizingIdRef = useRef<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const clearError = useCallback(() => setError(null), [])
  useAppSnackbarMessage(error, 'error', clearError)
  const [pendingRemove, setPendingRemove] = useState<McpRemoveConfirmTarget | null>(null)
  const [apiKeyDialogOpen, setApiKeyDialogOpen] = useState(false)
  const toolRequestRef = useRef(0)

  useEffect(() => {
    if (!connector) return
    if (remoteProjectServer && !remoteProjectServer.available) return
    if (!connector.apiKey && !connector.oauthAuthorizationOrigin) return
    if (typeof window === 'undefined' || !window.api) return
    let active = true
    const status = connector.apiKey
      ? window.api.getFeaturedMcpApiKeyStatus(connector.id)
      : window.api.getFeaturedMcpAuthStatus(connector.id)
    void status
      .then((authenticated) => {
        if (active) {
          setAuthStatusById((current) => ({
            ...current,
            [connector.id]: authenticated ? 'authenticated' : 'unauthenticated'
          }))
        }
      })
      .catch((cause: unknown) => {
        if (!active) return
        const message = formatUserFacingError(cause)
        setAuthStatusById((current) => ({
          ...current,
          [connector.id]: connector.oauthAuthorizationOrigin
            ? featuredOAuthStatusFromError(message, connector.name)
            : 'unavailable'
        }))
      })
    return () => {
      active = false
    }
  }, [connector, remoteProjectServer, selectedServer])

  useEffect(() => {
    const request = ++toolRequestRef.current
    if (!connector || !canReadTools || cachedFeaturedToolNames(connector.id) !== null) return
    if (typeof window === 'undefined' || !window.api?.listFeaturedMcpTools) return
    void window.api
      .listFeaturedMcpTools(connector.id)
      .then((names) => {
        cacheFeaturedToolNames(connector.id, names)
        if (request === toolRequestRef.current) {
          setToolSnapshot({ connectorId: connector.id, refresh: toolRefresh, names, error: null })
        }
      })
      .catch((cause: unknown) => {
        if (request === toolRequestRef.current) {
          setToolSnapshot({
            connectorId: connector.id,
            refresh: toolRefresh,
            names: null,
            error: formatUserFacingError(cause)
          })
        }
      })
    return () => {
      toolRequestRef.current += 1
    }
  }, [connector, canReadTools, toolRefresh])

  const refreshTools = useCallback((): void => {
    if (!connector) return
    clearFeaturedToolNames(connector.id)
    setToolRefresh((current) => current + 1)
  }, [connector])

  const requestRemove = useCallback((): void => {
    if (!selectedServer || !onRemoveServer) return
    setPendingRemove({
      id: selectedServer.id,
      name: connector?.name ?? selectedServer.title ?? selectedServer.name,
      clearsAuth: Boolean(connector?.apiKey || connector?.oauthAuthorizationOrigin),
      clearsEnvironment: Boolean(
        selectedServer.packageId || connector?.transport === 'stdio' || selectedServer.userStdio
      ),
      location: selectedServer.url || commandLine(selectedServer) || undefined
    })
  }, [connector, onRemoveServer, selectedServer])

  const confirmRemove = useCallback((): void => {
    if (!selectedServer || !onRemoveServer) {
      setPendingRemove(null)
      return
    }
    const targetServer = selectedServer
    const targetConnector = connector
    const targetName = pendingRemove?.name ?? targetConnector?.name ?? targetServer.name
    setPendingRemove(null)
    setBusy(true)
    setError(null)
    void runResourceUninstallInBackground({
      targetKind: 'connector',
      targetId: targetServer.id,
      title: targetName,
      run: async () => {
        try {
          await onRemoveServer(targetServer)
          if (targetConnector) clearFeaturedToolNames(targetConnector.id)
        } catch (cause) {
          setError(formatUserFacingError(cause))
          throw cause
        } finally {
          setBusy(false)
        }
      }
    })
  }, [connector, onRemoveServer, pendingRemove?.name, selectedServer])

  useEffect(() => {
    const currentId = connector?.id ?? null
    if (authorizingIdRef.current && authorizingIdRef.current !== currentId) {
      const staleId = authorizingIdRef.current
      authorizingIdRef.current = null
      setAuthorizingId(null)
      if (typeof window.api.cancelFeaturedMcpAuth === 'function') {
        void window.api.cancelFeaturedMcpAuth(staleId).catch(() => undefined)
      }
    }
  }, [connector?.id])

  useEffect(
    () => () => {
      const activeId = authorizingIdRef.current
      authorizingIdRef.current = null
      if (activeId && typeof window.api.cancelFeaturedMcpAuth === 'function') {
        void window.api.cancelFeaturedMcpAuth(activeId).catch(() => undefined)
      }
    },
    []
  )

  const handleAuthorize = useCallback((): void => {
    if (!connector?.oauthAuthorizationOrigin || authorizingIdRef.current) return
    const targetId = connector.id
    const targetName = connector.name
    authorizingIdRef.current = targetId
    setAuthorizingId(targetId)
    setError(null)
    void window.api
      .authorizeFeaturedMcp(targetId)
      .then(() => {
        if (authorizingIdRef.current !== targetId) return
        setAuthStatusById((current) => ({ ...current, [targetId]: 'authenticated' }))
        refreshTools()
      })
      .catch((cause: unknown) => {
        if (authorizingIdRef.current !== targetId) return
        const message = formatUserFacingError(cause)
        setError(featuredAuthFailureNotice(message))
        setAuthStatusById((current) => ({
          ...current,
          [targetId]: featuredOAuthStatusFromError(message, targetName)
        }))
      })
      .finally(() => {
        if (authorizingIdRef.current === targetId) {
          authorizingIdRef.current = null
        }
        setAuthorizingId((current) => (current === targetId ? null : current))
      })
  }, [connector, refreshTools])

  const cancelAuthorize = useCallback((targetId: string): void => {
    if (typeof window.api.cancelFeaturedMcpAuth === 'function') {
      void window.api.cancelFeaturedMcpAuth(targetId).catch(() => undefined)
    }
  }, [])

  const setEnabled = useCallback(
    async (enabled: boolean): Promise<void> => {
      if (!selectedServer || !onRefreshServers) return
      setBusy(true)
      setError(null)
      try {
        await window.api.setMcpConnectorEnabled(
          selectedServer.name,
          enabled,
          selectedServer.sourcePath
        )
        await onRefreshServers()
      } catch (cause) {
        setError(formatUserFacingError(cause))
      } finally {
        setBusy(false)
      }
    },
    [onRefreshServers, selectedServer]
  )

  const handleOpenApiKeyDialog = useCallback(() => setApiKeyDialogOpen(true), [])
  const handleCloseApiKeyDialog = useCallback(() => setApiKeyDialogOpen(false), [])
  const handleCancelRemove = useCallback(() => setPendingRemove(null), [])
  const handleApiKeySaved = useCallback(
    (connectorId: string) => {
      setAuthStatusById((current) => ({ ...current, [connectorId]: 'authenticated' }))
      setApiKeyDialogOpen(false)
      refreshTools()
    },
    [refreshTools]
  )
  const handleEnabledChange = useCallback(
    (enabled: boolean) => {
      void setEnabled(enabled)
    },
    [setEnabled]
  )
  const handleToggleCustomServer = useCallback(() => {
    if (!selectedServer) return
    void setEnabled(selectedServer.enabled === false)
  }, [selectedServer, setEnabled])

  return (
    <Box sx={{ flex: 1, minWidth: 0, minHeight: 0, overflow: 'auto' }}>
      {selectedServer ? (
        <Box sx={{ width: '100%', maxWidth: 1000, mx: 'auto', px: { xs: 3, md: 5 }, pt: 3, pb: 5 }}>
          {connector ? (
            <McpFeaturedConnectorDetails
              connector={connector}
              server={selectedServer}
              authStatus={authStatus}
              busy={busy || Boolean(remoteProjectServer && !remoteProjectServer.available)}
              toolNames={toolNames}
              toolsLoading={toolsLoading}
              toolsError={toolsError}
              iconSize={72}
              onAdd={NOOP}
              onRemove={onRemoveServer && !remoteProjectServer ? requestRemove : undefined}
              onAuthorize={handleAuthorize}
              onCancelAuthorize={() => cancelAuthorize(connector.id)}
              authorizing={authorizingId === connector.id}
              onApiKey={handleOpenApiKeyDialog}
              onEnabledChange={
                onRefreshServers && !remoteProjectServer ? handleEnabledChange : undefined
              }
              onRetry={refreshTools}
            />
          ) : (
            <McpCustomServerDetails
              server={selectedServer}
              remoteProjectServer={remoteProjectServer}
              busy={busy}
              canToggleEnabled={Boolean(onRefreshServers && !remoteProjectServer)}
              canRemove={Boolean(onRemoveServer)}
              onToggleEnabled={handleToggleCustomServer}
              onRequestRemove={requestRemove}
            />
          )}
          {remoteProjectServer ? (
            <RemoteProjectMcpTrustPanel server={remoteProjectServer} onChanged={onRefreshServers} />
          ) : null}
        </Box>
      ) : (
        <Stack spacing={1} sx={{ height: '100%', alignItems: 'center', justifyContent: 'center' }}>
          <PhiIcons.entity.mcp color="disabled" />
          <Typography color="text.secondary">{connectorCopy.noServer}</Typography>
        </Stack>
      )}
      <McpApiKeyDialogHost
        connector={apiKeyDialogOpen && connector?.apiKey ? connector : null}
        verified={authStatus === 'authenticated'}
        installed={Boolean(selectedServer)}
        busy={busy}
        onBusyChange={setBusy}
        onClose={handleCloseApiKeyDialog}
        onSaved={handleApiKeySaved}
      />
      <McpRemoveConfirmDialog
        target={pendingRemove}
        onCancel={handleCancelRemove}
        onConfirm={confirmRemove}
      />
    </Box>
  )
})
