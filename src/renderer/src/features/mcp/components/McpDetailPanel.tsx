import { useUiLanguage } from '../../../lib/i18n'
import { useAppSnackbarMessage } from '../../../lib/appSnackbar'
import { resourceUi } from '../../../lib/resourceUi'
import { connectorCopy } from '../lib/connectorCopy'
import { useEffect, useRef, useState } from 'react'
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
import { isRemoteProjectMcpServer } from '../lib/remoteProjectMcpTrust'
import { runResourceUninstallInBackground } from '../../jobs/hooks/useBackgroundJobsData'
import { McpRemoveConfirmDialog, type McpRemoveConfirmTarget } from './McpRemoveConfirmDialog'
import { RemoteProjectMcpTrustPanel } from './RemoteProjectMcpTrustPanel'

export interface McpDetailPanelProps {
  selectedServer: McpServerSummary | null
  onRemoveServer?: (server: McpServerSummary) => Promise<void>
  onRefreshServers?: () => Promise<void>
  initialCatalog?: readonly FeaturedMcpConnector[]
}

function commandLine(server: McpServerSummary): string {
  return [server.command, ...(server.args ?? [])].filter(Boolean).join(' ')
}

export function McpDetailPanel({
  selectedServer,
  onRemoveServer,
  onRefreshServers,
  initialCatalog = []
}: McpDetailPanelProps): React.JSX.Element {
  useUiLanguage()

  const [catalog, setCatalog] = useState<FeaturedMcpConnector[]>(() => [...initialCatalog])
  useEffect(() => {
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
  const connector = selectedServer
    ? catalog.find(
        (entry) =>
          entry.id === selectedServer.packageId ||
          entry.id === selectedServer.connectorId ||
          (entry.url === selectedServer.url && (!entry.apiKey || entry.id === selectedServer.name))
      )
    : undefined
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
  useAppSnackbarMessage(error, 'error', () => setError(null))
  const [pendingRemove, setPendingRemove] = useState<McpRemoveConfirmTarget | null>(null)
  const [apiKeyDialogOpen, setApiKeyDialogOpen] = useState(false)
  const [apiKeyInput, setApiKeyInput] = useState('')
  const [apiKeyError, setApiKeyError] = useState<string | null>(null)
  const toolRequestRef = useRef(0)

  useEffect(() => {
    if (!connector) return
    if (remoteProjectServer && !remoteProjectServer.available) return
    if (!connector.apiKey && !connector.oauthAuthorizationOrigin) return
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

  function refreshTools(): void {
    if (!connector) return
    clearFeaturedToolNames(connector.id)
    setToolRefresh((current) => current + 1)
  }

  function requestRemove(): void {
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
  }

  function confirmRemove(): void {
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
  }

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

  async function authorize(): Promise<void> {
    if (!connector?.oauthAuthorizationOrigin || authorizingId) return
    const targetId = connector.id
    const targetName = connector.name
    authorizingIdRef.current = targetId
    setAuthorizingId(targetId)
    setError(null)
    try {
      await window.api.authorizeFeaturedMcp(targetId)
      setAuthStatusById((current) => ({ ...current, [targetId]: 'authenticated' }))
      refreshTools()
    } catch (cause) {
      const message = formatUserFacingError(cause)
      setError(featuredAuthFailureNotice(message))
      setAuthStatusById((current) => ({
        ...current,
        [targetId]: featuredOAuthStatusFromError(message, targetName)
      }))
    } finally {
      if (authorizingIdRef.current === targetId) {
        authorizingIdRef.current = null
      }
      setAuthorizingId((current) => (current === targetId ? null : current))
    }
  }

  function cancelAuthorize(targetId: string): void {
    if (typeof window.api.cancelFeaturedMcpAuth === 'function') {
      void window.api.cancelFeaturedMcpAuth(targetId).catch(() => undefined)
    }
  }

  async function setEnabled(enabled: boolean): Promise<void> {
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
  }

  async function replaceApiKey(): Promise<void> {
    if (!connector?.apiKey || !apiKeyInput.trim()) return
    setBusy(true)
    setApiKeyError(null)
    try {
      await window.api.setFeaturedMcpApiKey(connector.id, apiKeyInput.trim())
      setAuthStatusById((current) => ({ ...current, [connector.id]: 'authenticated' }))
      setApiKeyInput('')
      setApiKeyDialogOpen(false)
      refreshTools()
    } catch (cause) {
      setApiKeyError(formatUserFacingError(cause))
    } finally {
      setBusy(false)
    }
  }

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
              onAdd={() => undefined}
              onRemove={onRemoveServer && !remoteProjectServer ? () => requestRemove() : undefined}
              onAuthorize={() => void authorize()}
              onCancelAuthorize={() => cancelAuthorize(connector.id)}
              authorizing={authorizingId === connector.id}
              onApiKey={() => setApiKeyDialogOpen(true)}
              onEnabledChange={
                onRefreshServers && !remoteProjectServer
                  ? (enabled) => void setEnabled(enabled)
                  : undefined
              }
              onRetry={refreshTools}
            />
          ) : (
            <>
              <Stack direction="row" spacing={2} sx={{ alignItems: 'flex-start' }}>
                <ConnectorIcon icon={selectedServer.icon} size={72} />
                <Box sx={{ minWidth: 0, flex: 1 }}>
                  <Typography variant="h4" sx={{ fontWeight: 700, overflowWrap: 'anywhere' }}>
                    {selectedServer.name}
                  </Typography>
                  <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
                    {selectedServer.sourcePath ?? connectorCopy.localConfiguration}
                  </Typography>
                  <Chip
                    size="small"
                    variant="outlined"
                    label={
                      remoteProjectServer
                        ? connectorCopy.serverProject
                        : selectedServer.enabled === false
                          ? resourceUi.disabled
                          : connectorCopy.configured
                    }
                    sx={{ mt: 1.5 }}
                  />
                  {selectedServer.userStdio ? (
                    <Chip
                      size="small"
                      color="primary"
                      variant="outlined"
                      label={connectorCopy.customLocal}
                      sx={{ ml: 1 }}
                    />
                  ) : null}
                  {onRefreshServers && !remoteProjectServer && (
                    <Button
                      variant="outlined"
                      disabled={busy}
                      onClick={() => void setEnabled(selectedServer.enabled === false)}
                    >
                      {selectedServer.enabled === false ? resourceUi.enable : resourceUi.disable}
                    </Button>
                  )}
                </Box>
                {(selectedServer.userStdio || (selectedServer.managed && selectedServer.url)) &&
                  onRemoveServer && (
                    <Button
                      color="error"
                      variant="outlined"
                      disabled={busy}
                      onClick={requestRemove}
                    >
                      {resourceUi.remove}
                    </Button>
                  )}
              </Stack>
              <Divider sx={{ my: 4 }} />
              <Typography variant="h6" sx={{ mb: 1, fontWeight: 700 }}>
                {selectedServer.url ? connectorCopy.mcpUrl : connectorCopy.command}
              </Typography>
              <Typography
                component="code"
                sx={{ display: 'block', overflowWrap: 'anywhere', fontFamily: 'var(--font-mono)' }}
              >
                {selectedServer.url ||
                  commandLine(selectedServer) ||
                  connectorCopy.commandNotConfigured}
              </Typography>
              {selectedServer.envKeys?.length ? (
                <Stack direction="row" spacing={1} sx={{ mt: 3, flexWrap: 'wrap' }}>
                  {selectedServer.envKeys.map((key) => (
                    <Chip key={key} size="small" variant="outlined" label={key} />
                  ))}
                </Stack>
              ) : null}
            </>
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
      <McpApiKeyDialog
        connector={apiKeyDialogOpen && connector?.apiKey ? connector : null}
        value={apiKeyInput}
        verified={authStatus === 'authenticated'}
        installed={Boolean(selectedServer)}
        busy={busy}
        error={apiKeyError}
        onChange={setApiKeyInput}
        onClose={() => {
          setApiKeyDialogOpen(false)
          setApiKeyInput('')
          setApiKeyError(null)
        }}
        onSubmit={() => void replaceApiKey()}
      />
      <McpRemoveConfirmDialog
        target={pendingRemove}
        onCancel={() => setPendingRemove(null)}
        onConfirm={confirmRemove}
      />
    </Box>
  )
}
