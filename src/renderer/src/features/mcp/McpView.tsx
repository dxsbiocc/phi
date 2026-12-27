import { useUiLanguage } from '../../lib/i18n'
import {
  buildBigramPostingCorpus,
  queryBigramPostingCorpus,
  type BigramPostingCorpus
} from '../../lib/fastSubstringFilter'
import { resourceUi } from '../../lib/resourceUi'
import { resourceCategoryLabel, resourceCategorySearchTerms } from '../../lib/resourceUi'
import { connectorCopy } from './lib/connectorCopy'
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent
} from 'react'
import {
  ANIMATED_LIST_VIEWPORT_STYLE,
  ANIMATED_LIST_VIEWPORT_SX,
  useAnimatedList
} from '../../lib/useAnimatedList'
import { Box, Chip, List, Tooltip, Typography } from '@mui/material'
import type { McpServerSummary } from '../../types'
import { mcpConnectorCategories } from '../../../../shared/mcpConnectorCatalog'
import { McpConnectorCatalogDialog } from './components/McpConnectorCatalogDialog'
import { CatalogResourceRow } from '../../components/CatalogResourceRow'
import { ConnectorIcon } from './components/ConnectorIcon'
import { isRemoteProjectMcpServer } from './lib/remoteProjectMcpTrust'
import { McpDetailPanel as McpDetail, type McpDetailPanelProps } from './components/McpDetailPanel'
import { SidebarAccordionGroup } from '../../components/SidebarAccordionGroup'
import { DiscoverButton } from '../../components/DiscoverButton'
import { CatalogSidebar } from '../../components/CatalogSidebar'
import { AppResizeSeparator } from '../../components/app-shell/AppResizeSeparator'
import { ResourceWorkspaceDetailPage } from '../../components/ResourceWorkspaceDetailPage'
import {
  createTrustedDialogRequestCoordinator,
  type TrustedOverlayRequest
} from '../../lib/trustedOverlayRequests'

type SidebarWidth = number | string

export type McpViewProps = {
  servers: McpServerSummary[]
  activeServerId: string | null
  sidebarWidth: number
  onSelectServer: (id: string) => void
  onStartSidebarResize: (event: MouseEvent<HTMLDivElement>) => void
}

export type McpSidebarProps = {
  visible?: boolean
  servers: McpServerSummary[]
  activeServerId: string | null
  sidebarWidth?: SidebarWidth
  onSelectServer: (server: McpServerSummary) => void
  onRefreshServers?: () => Promise<void>
  requestTrustedOverlay?: TrustedOverlayRequest
  cancelTrustedOverlay?: (key: string) => void
  localConnectorsAllowed?: boolean
  notice?: string
  onRegisterConnectorDialogCloser?: (close: () => void) => () => void
  onOpenConnectorJob?: (jobId: string) => void
}

export type McpDetailProps = McpDetailPanelProps

const MCP_CATEGORY_ORDER: readonly string[] = [...mcpConnectorCategories, '其他']

function selectedServerFromList(
  servers: readonly McpServerSummary[],
  activeServerId: string | null
): McpServerSummary | null {
  return servers.find((server) => server.id === activeServerId) ?? null
}

function serverCategory(server: McpServerSummary): string {
  return server.category ?? '其他'
}

interface CachedMcpServerCorpus {
  readonly language: string
  readonly snapshot: readonly McpServerSummary[]
  readonly corpus: BigramPostingCorpus<McpServerSummary>
}

const MCP_SERVER_CORPUS_CACHE = new WeakMap<readonly McpServerSummary[], CachedMcpServerCorpus>()

function sameElementRefs<T>(left: readonly T[], right: readonly T[]): boolean {
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false
  }
  return true
}

function getMcpServerCorpus(
  servers: readonly McpServerSummary[],
  uiLanguage: string
): BigramPostingCorpus<McpServerSummary> {
  const hit = MCP_SERVER_CORPUS_CACHE.get(servers)
  if (hit && hit.language === uiLanguage && sameElementRefs(hit.snapshot, servers)) {
    return hit.corpus
  }
  const corpus = buildBigramPostingCorpus(servers, (server) =>
    [
      server.name,
      server.title,
      server.command,
      server.url,
      server.sourcePath,
      server.category,
      ...resourceCategorySearchTerms(serverCategory(server)),
      ...(server.args ?? []),
      ...(server.envKeys ?? [])
    ]
      .filter(Boolean)
      .join('\n')
      .toLowerCase()
  )
  MCP_SERVER_CORPUS_CACHE.set(servers, {
    language: uiLanguage,
    snapshot: servers.slice(),
    corpus
  })
  return corpus
}

export const McpSidebar = memo(function McpSidebar({
  visible = true,
  servers,
  activeServerId,
  sidebarWidth = '100%',
  onSelectServer,
  onRefreshServers,
  requestTrustedOverlay,
  cancelTrustedOverlay,
  localConnectorsAllowed = true,
  notice,
  onRegisterConnectorDialogCloser,
  onOpenConnectorJob
}: McpSidebarProps): React.JSX.Element {
  const uiLanguage = useUiLanguage()

  const [query, setQuery] = useState('')
  const [catalogOpen, setCatalogOpen] = useState(false)
  const [catalogPending, setCatalogPending] = useState(false)
  const catalogDialogs = useMemo(
    () =>
      createTrustedDialogRequestCoordinator({
        request: requestTrustedOverlay,
        cancel: cancelTrustedOverlay,
        onCancel: () => {
          setCatalogPending(false)
        }
      }),
    [requestTrustedOverlay, cancelTrustedOverlay]
  )
  const closeCatalog = useCallback((): void => {
    catalogDialogs.cancel('mcp-sidebar-catalog')
    setCatalogPending(false)
    setCatalogOpen(false)
  }, [catalogDialogs])
  useEffect(() => () => catalogDialogs.dispose(), [catalogDialogs])
  useEffect(
    () => onRegisterConnectorDialogCloser?.(closeCatalog),
    [closeCatalog, onRegisterConnectorDialogCloser]
  )
  if (!visible && (catalogOpen || catalogPending)) {
    setCatalogOpen(false)
    setCatalogPending(false)
  }
  useLayoutEffect(() => {
    if (!visible) catalogDialogs.cancel('mcp-sidebar-catalog')
  }, [visible, catalogDialogs])
  const openCatalog = (): void => {
    if (!visible) return
    catalogDialogs.cancel('mcp-sidebar-catalog')
    setCatalogPending(true)
    catalogDialogs.request('mcp-sidebar-catalog', () => {
      setCatalogPending(false)
      setCatalogOpen(true)
    })
  }
  const [expandedCategory, setExpandedCategory] = useState<string | null>(() => {
    const activeServer = servers.find((server) => server.id === activeServerId)
    return activeServer ? serverCategory(activeServer) : null
  })
  const normalizedQuery = query.trim().toLowerCase()
  const filteredServers = useMemo(() => {
    if (!normalizedQuery) return servers
    return queryBigramPostingCorpus(getMcpServerCorpus(servers, uiLanguage), normalizedQuery)
  }, [normalizedQuery, servers, uiLanguage])
  const selectedServer = selectedServerFromList(filteredServers, activeServerId)
  const groups = useMemo(() => {
    if (filteredServers.length === 0) return []
    const byCategory = new Map<string, McpServerSummary[]>()
    for (let i = 0; i < filteredServers.length; i += 1) {
      const server = filteredServers[i]!
      const category = serverCategory(server)
      const bucket = byCategory.get(category)
      if (bucket) bucket.push(server)
      else byCategory.set(category, [server])
    }
    const ordered: Array<{ category: string; entries: McpServerSummary[] }> = []
    for (let i = 0; i < MCP_CATEGORY_ORDER.length; i += 1) {
      const category = MCP_CATEGORY_ORDER[i]!
      const entries = byCategory.get(category)
      if (entries && entries.length > 0) {
        ordered.push({ category, entries })
      }
    }
    return ordered
  }, [filteredServers])

  async function setConnectorEnabled(server: McpServerSummary, enabled: boolean): Promise<void> {
    await window.api.setMcpConnectorEnabled(server.name, enabled, server.sourcePath)
    await onRefreshServers?.()
  }

  const visibleCategory =
    expandedCategory !== '' && groups.some((group) => group.category === expandedCategory)
      ? expandedCategory
      : expandedCategory === '' && !normalizedQuery
        ? null
        : (groups[0]?.category ?? null)
  const listRef = useRef<HTMLUListElement | null>(null)
  const listTrackRef = useRef<HTMLDivElement | null>(null)
  useAnimatedList(listRef, {
    contentRef: listTrackRef,
    resetKey: visible ? 'open' : 'hidden',
    enabled: visible
  })

  return (
    <CatalogSidebar
      title={resourceUi.connectors}
      resource="connectors"
      width={sidebarWidth}
      query={query}
      onQueryChange={setQuery}
      searchPlaceholder={connectorCopy.searchConnectors}
      summary={connectorCopy.connectorCount(servers.length)}
      notice={notice}
      action={
        onRefreshServers ? (
          <DiscoverButton expanded={catalogOpen || catalogPending} onClick={openCatalog} />
        ) : undefined
      }
    >
      <List
        ref={listRef}
        data-phi-animated-list="true"
        style={ANIMATED_LIST_VIEWPORT_STYLE}
        disablePadding
        sx={{
          position: 'relative',
          overflowX: 'hidden',
          overflowY: 'auto',
          ...ANIMATED_LIST_VIEWPORT_SX,
          flex: 1,
          minHeight: 0,
          py: 1,
          WebkitAppRegion: 'no-drag'
        }}
      >
        <Box ref={listTrackRef}>
          {groups.length === 0 ? (
            <Box sx={{ px: 1.5, py: 2 }}>
              <Typography variant="body2" color="text.secondary">
                {normalizedQuery ? connectorCopy.noConfiguredMatches : connectorCopy.noConfigured}
              </Typography>
            </Box>
          ) : (
            groups.map((group) => (
              <SidebarAccordionGroup
                key={resourceCategoryLabel(group.category)}
                expanded={visibleCategory === group.category}
                onExpandedChange={(isExpanded) =>
                  setExpandedCategory(isExpanded ? group.category : '')
                }
                title={
                  <Box
                    component="span"
                    aria-label={`${resourceCategoryLabel(group.category)} · ${group.entries.length}`}
                  >
                    {resourceCategoryLabel(group.category)}
                  </Box>
                }
                count={group.entries.length}
              >
                {group.entries.map((server) => {
                  const label = server.title ?? server.name
                  const active = server.enabled !== false
                  const isSelected = selectedServer?.id === server.id
                  return (
                    <CatalogResourceRow
                      key={server.id}
                      id={server.id}
                      resource="connectors"
                      label={label}
                      enabled={active}
                      selected={isSelected}
                      onSelect={() => {
                        setExpandedCategory(group.category)
                        onSelectServer(server)
                      }}
                      onEnabledChange={
                        isRemoteProjectMcpServer(server)
                          ? undefined
                          : (enabled) => setConnectorEnabled(server, enabled)
                      }
                      icon={<ConnectorIcon icon={server.icon} size={32} />}
                    >
                      <Tooltip
                        title={connectorCopy.configuredTooltip(label, active)}
                        enterDelay={450}
                      >
                        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0 }}>
                          <Typography
                            component="span"
                            noWrap
                            sx={{
                              display: 'block',
                              minWidth: 0,
                              flex: 1,
                              fontSize: '0.875rem',
                              fontWeight: isSelected ? 600 : 500,
                              color: isSelected
                                ? 'primary.main'
                                : active
                                  ? 'text.primary'
                                  : 'text.secondary'
                            }}
                          >
                            {label}
                          </Typography>
                          {server.userStdio ? (
                            <Chip
                              size="small"
                              variant="outlined"
                              label={connectorCopy.customLocal}
                            />
                          ) : null}
                        </Box>
                      </Tooltip>
                    </CatalogResourceRow>
                  )
                })}
              </SidebarAccordionGroup>
            ))
          )}
        </Box>
      </List>
      {visible && onRefreshServers && (
        <McpConnectorCatalogDialog
          open={catalogOpen}
          servers={servers}
          localConnectorsAllowed={localConnectorsAllowed}
          onOpenConnectorJob={onOpenConnectorJob}
          onClose={closeCatalog}
          onRefresh={onRefreshServers}
        />
      )}
    </CatalogSidebar>
  )
})

export { McpDetail }

export default function McpView({
  servers,
  activeServerId,
  sidebarWidth,
  onSelectServer,
  onStartSidebarResize
}: McpViewProps): React.JSX.Element {
  useUiLanguage()
  const selectedServer = selectedServerFromList(servers, activeServerId)
  const handleSelectServer = useCallback(
    (server: McpServerSummary): void => {
      onSelectServer(server.id)
    },
    [onSelectServer]
  )

  return (
    <>
      <McpSidebar
        servers={servers}
        activeServerId={activeServerId}
        sidebarWidth={sidebarWidth}
        onSelectServer={handleSelectServer}
      />
      <AppResizeSeparator
        label={connectorCopy.resizeSidebar}
        onMouseDown={onStartSidebarResize}
        showDividerLine
      />
      <ResourceWorkspaceDetailPage title={selectedServer?.name ?? 'MCP'}>
        <McpDetail selectedServer={selectedServer} />
      </ResourceWorkspaceDetailPage>
    </>
  )
}
