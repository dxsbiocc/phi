import { getUiLocale } from '../../../lib/i18n'
import { useUiLanguage } from '../../../lib/i18n'
import { useAppSnackbarMessage } from '../../../lib/appSnackbar'
import { resourceUi, resourceCategoryLabel, resourceSourceLabel } from '../../../lib/resourceUi'
import { pluginCopy } from '../lib/pluginCopy'
import {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { ConfirmationDialog } from '../../../components/ConfirmationDialog'
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  IconButton,
  Stack,
  Typography
} from '@mui/material'
import { alpha } from '@mui/material/styles'
import { GoCheck, GoPlus, GoSync } from 'react-icons/go'

import type { PackageTrust, PackageUpdateView } from '../../../../../shared/packageManagerTypes'
import type { PluginInstallJob } from '../../../../../shared/pluginInstallJobTypes'
import { formatUserFacingError } from '../../../lib/userFacingError'
import type { PhiPluginInstallPreview } from '../../../../../shared/phiPluginTypes'
import type { ResourceIconRef } from '../../../../../shared/resourceIconTypes'
import { CatalogAddButton } from '../../../components/catalog/CatalogAddButton'
import {
  CatalogBrowseLayout,
  type CatalogBrowseGroup
} from '../../../components/catalog/CatalogBrowseLayout'
import {
  catalogDialogBackdropSlotProps,
  catalogDialogMotionProps,
  catalogDialogPaperSx
} from '../../../components/catalog/catalogPaging'
import { CatalogCardGrid, CatalogRevealCardSlot } from '../../../components/catalog/CatalogCardGrid'
import {
  catalogCardActionButtonSx,
  catalogCardSurfaceSx
} from '../../../components/catalog/catalogMotion'
import { CatalogCardGridSkeleton } from '../../../components/catalog/CatalogSkeleton'
import { useDelayedLoading } from '../../../components/catalog/useDelayedLoading'
import { ResourceIcon } from '../../../components/ResourceIcon'
import {
  refreshBackgroundJobs,
  useActivePluginInstalls
} from '../../jobs/hooks/useBackgroundJobsData'
import { PACKAGE_TRUST_DESCRIPTIONS, PACKAGE_TRUST_LABELS } from '../../../lib/packageTrust'
import {
  catalogPackages,
  installCatalogPackage,
  loadContentCatalog
} from '../../../lib/contentCatalog'
import type { PhiPluginDisplayItem } from '../hooks/usePhiPlugins'
import {
  buildPhiPluginCatalog,
  filterPhiPluginCatalog,
  phiPluginCatalogAction,
  type PhiPluginCatalogAction,
  type PhiPluginCatalogEntry
} from '../lib/phiPluginCatalog'
import { filterPhiPlugins } from '../lib/phiPluginSidebar'
import {
  formatPhiPluginProblems,
  isSemanticUpgrade,
  phiPluginDisplayTitle,
  phiPluginDistributionLabel
} from '../lib/phiPlugins'
import { PhiPluginDetail } from './PhiPluginDetail'

function installIsUpgrade(preview: PhiPluginInstallPreview): boolean {
  return (
    preview.action === 'upgrade' || isSemanticUpgrade(preview.installedVersion, preview.version)
  )
}

function pluginDisplayName(preview: PhiPluginInstallPreview): string {
  const title = preview.title?.trim()
  return title
    ? phiPluginDisplayTitle({ id: preview.id ?? '', title })
    : preview.id?.trim() || pluginCopy.fallbackPlugin
}

function PluginAddedMark({ label }: { label: string }): React.JSX.Element {
  return (
    <Box
      role="img"
      aria-label={label}
      data-phi-plugin-state="added"
      sx={{
        width: 34,
        height: 34,
        display: 'grid',
        placeItems: 'center',
        flexShrink: 0,
        borderRadius: 1.5,
        color: 'success.dark',
        bgcolor: (theme) =>
          alpha(theme.palette.success.main, theme.palette.mode === 'dark' ? 0.28 : 0.16)
      }}
    >
      <GoCheck size={20} aria-hidden="true" />
    </Box>
  )
}

const CatalogCard = memo(function CatalogCard({
  icon,
  title,
  summary,
  version,
  trust,
  source,
  action,
  busy,
  busyLabel,
  disabled,
  onOpen,
  onAction
}: {
  icon?: ResourceIconRef
  title: string
  summary: string
  version: string
  trust: PackageTrust
  source?: string
  action: PhiPluginCatalogAction
  busy: boolean
  busyLabel?: string
  disabled: boolean
  onOpen: () => void
  onAction?: () => void
}): React.JSX.Element {
  useUiLanguage()

  const actionLabel =
    action === 'update'
      ? pluginCopy.updateNamed(title)
      : action === 'installed'
        ? pluginCopy.installedNamed(title)
        : pluginCopy.installNamed(title)
  const showTrustChip =
    trust !== 'imported' && resourceSourceLabel(source ?? '') !== PACKAGE_TRUST_LABELS[trust]

  return (
    <Box
      role="button"
      tabIndex={0}
      data-phi-catalog-card="true"
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onOpen()
        }
      }}
      sx={catalogCardSurfaceSx(true)}
    >
      <Box
        data-phi-catalog-card-icon="true"
        sx={{
          width: 42,
          height: 42,
          flexShrink: 0,
          borderRadius: 1.5,
          display: 'grid',
          placeItems: 'center',
          bgcolor: 'action.hover',
          color: 'primary.main'
        }}
      >
        <ResourceIcon icon={icon} kind="plugin" size={42} fallbackSize={23} />
      </Box>
      <Box sx={{ flex: 1, minWidth: 0 }}>
        <Typography noWrap title={title} sx={{ fontWeight: 700 }}>
          {title}
        </Typography>
        <Typography noWrap title={summary} variant="body2" color="text.secondary" sx={{ mt: 0.25 }}>
          {summary}
        </Typography>
        <Stack direction="row" spacing={0.75} useFlexGap sx={{ mt: 1, flexWrap: 'wrap' }}>
          <Chip size="small" label={`v${version}`} />
          {busy ? (
            <Chip size="small" color="info" label={busyLabel ?? pluginCopy.installing} />
          ) : null}
          {source ? (
            <Chip size="small" variant="outlined" label={resourceSourceLabel(source)} />
          ) : null}
          {showTrustChip ? (
            <Chip
              size="small"
              variant="outlined"
              label={PACKAGE_TRUST_LABELS[trust]}
              title={PACKAGE_TRUST_DESCRIPTIONS[trust]}
            />
          ) : null}
        </Stack>
      </Box>
      {busy ? (
        <Box
          role="status"
          aria-label={busyLabel ?? pluginCopy.installing}
          title={busyLabel ?? pluginCopy.installing}
          sx={{ width: 34, height: 34, display: 'grid', placeItems: 'center', flexShrink: 0 }}
        >
          <CircularProgress size={18} />
        </Box>
      ) : action === 'installed' ? (
        <PluginAddedMark label={actionLabel} />
      ) : (
        <IconButton
          disableRipple
          aria-label={actionLabel}
          title={actionLabel}
          size="small"
          disabled={disabled || !onAction}
          onClick={(event) => {
            event.stopPropagation()
            onAction?.()
          }}
          sx={catalogCardActionButtonSx}
        >
          {action === 'update' ? (
            <GoSync size={18} aria-hidden="true" />
          ) : (
            <GoPlus size={18} aria-hidden="true" />
          )}
        </IconButton>
      )}
    </Box>
  )
})

const CatalogPluginCardItem = memo(function CatalogPluginCardItem({
  id,
  icon,
  title,
  summary,
  version,
  trust,
  source,
  action,
  busy,
  busyLabel,
  disabled,
  entry,
  openDetail,
  onInstallEntry
}: {
  id: string
  icon?: ResourceIconRef
  title: string
  summary: string
  version: string
  trust: PackageTrust
  source?: string
  action: PhiPluginCatalogAction
  busy: boolean
  busyLabel: string
  disabled: boolean
  entry?: PhiPluginCatalogEntry | null
  openDetail: (id: string) => void
  onInstallEntry?: (entry: PhiPluginCatalogEntry, update: boolean) => void
}): React.JSX.Element {
  return (
    <CatalogCard
      icon={icon}
      title={title}
      summary={summary}
      version={version}
      trust={trust}
      source={source}
      action={action}
      busy={busy}
      busyLabel={busyLabel}
      disabled={disabled}
      onOpen={() => openDetail(id)}
      onAction={
        entry && onInstallEntry ? () => onInstallEntry(entry, action === 'update') : undefined
      }
    />
  )
})

const EMPTY_INSTALLING_IDS: ReadonlySet<string> = new Set()

export type PhiPluginCatalogContentProps = {
  open?: boolean
  plugins: readonly PhiPluginDisplayItem[]
  entries: readonly PhiPluginCatalogEntry[]
  updates: readonly PackageUpdateView[]
  loading: boolean
  busyId: string | null
  /** Plugin IDs currently being installed/upgraded locally from this dialog. */
  busyIds?: ReadonlySet<string>
  /** Plugin IDs with a main-process install/upgrade/uninstall still running. */
  installingIds?: ReadonlySet<string>
  /** Active main-process plugin jobs keyed by plugin ID, used to distinguish uninstalling vs installing. */
  activeJobs?: ReadonlyMap<string, PluginInstallJob>
  /** Only the native directory picker may block closing the catalog. */
  pickingDirectory?: boolean
  error?: string | null
  notice?: string | null
  errorForPlugin?: (pluginId: string | null) => string | null
  noticeForPlugin?: (pluginId: string | null) => string | null
  sourceNotice?: string | null
  initialCategory?: string
  onClose: () => void
  onChooseDirectory: () => void
  onInstall: (entry: PhiPluginCatalogEntry, update: boolean) => void
  onClearError: (pluginId?: string | null) => void
  onClearNotice: (pluginId?: string | null) => void
  onRefresh?: () => Promise<void>
  onRefreshCatalog?: () => void
  onSetEnabled: (plugin: PhiPluginDisplayItem, enabled: boolean) => Promise<boolean>
  onUninstall: (plugin: PhiPluginDisplayItem) => Promise<boolean>
}

export function PhiPluginCatalogContent({
  open = true,
  plugins,
  entries,
  updates,
  loading,
  busyId,
  busyIds = EMPTY_INSTALLING_IDS,
  installingIds = EMPTY_INSTALLING_IDS,
  activeJobs,
  pickingDirectory = false,
  error,
  notice,
  errorForPlugin,
  noticeForPlugin,
  sourceNotice,
  initialCategory = 'all',
  onClose,
  onChooseDirectory,
  onInstall,
  onClearError,
  onClearNotice,
  onRefresh,
  onRefreshCatalog,
  onSetEnabled,
  onUninstall
}: PhiPluginCatalogContentProps): React.JSX.Element {
  const uiLanguage = useUiLanguage()

  const [category, setCategory] = useState(initialCategory)
  const [query, setQuery] = useState('')
  const deferredQuery = useDeferredValue(query)
  const [page, setPage] = useState<'list' | 'detail'>('list')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const installedIds = useMemo(() => new Set(plugins.map((plugin) => plugin.id)), [plugins])
  const activeBusyIds = useMemo(() => {
    const merged = new Set<string>(installingIds)
    if (activeJobs) {
      for (const id of activeJobs.keys()) merged.add(id)
    }
    for (const id of busyIds) merged.add(id)
    if (busyId) merged.add(busyId)
    return merged
  }, [activeJobs, busyId, busyIds, installingIds])
  const isInstalling = useCallback(
    (id: string | null): boolean => id !== null && activeBusyIds.has(id),
    [activeBusyIds]
  )
  const busyLabelFor = (id: string): string =>
    activeJobs?.get(id)?.action === 'uninstall' ? pluginCopy.uninstalling : pluginCopy.installing
  const catalog = useMemo(() => {
    void uiLanguage // Invalidate localized presentation.
    return buildPhiPluginCatalog(plugins, entries)
  }, [plugins, entries, uiLanguage])
  const browseGroups = useMemo((): CatalogBrowseGroup[] => {
    void uiLanguage // Invalidate labels and localized search without changing selection.

    const counts = new Map<string, number>()
    for (const item of catalog) {
      counts.set(item.category, (counts.get(item.category) ?? 0) + 1)
    }
    const categories = [...counts.entries()]
      .sort(([left], [right]) =>
        resourceCategoryLabel(left).localeCompare(resourceCategoryLabel(right), getUiLocale())
      )
      .map(([id, count]) => ({
        id,
        label: resourceCategoryLabel(id),
        count
      }))
    return [
      { id: 'all', label: pluginCopy.allPlugins, count: catalog.length },
      { id: 'installed', label: resourceUi.installed, count: plugins.length },
      ...categories
    ]
  }, [catalog, plugins.length, uiLanguage])
  const normalizedQuery = deferredQuery.trim().toLowerCase()
  const visiblePlugins = useMemo(
    () => (normalizedQuery ? filterPhiPlugins(plugins, deferredQuery) : plugins),
    [deferredQuery, normalizedQuery, plugins]
  )
  const visibleItems = useMemo(
    () => filterPhiPluginCatalog(catalog, category, deferredQuery),
    [catalog, category, deferredQuery]
  )
  const installedSelected = category === 'installed'
  const showCardSkeleton = useDelayedLoading(
    loading && (installedSelected ? visiblePlugins.length === 0 : visibleItems.length === 0)
  )
  const selectedPlugin = selectedId
    ? (plugins.find((plugin) => plugin.id === selectedId) ?? null)
    : null
  const selectedCatalogItem = selectedId
    ? (catalog.find((item) => item.id === selectedId) ?? null)
    : null
  const selectedEntry = selectedCatalogItem?.entry ?? null
  const selectedAction = selectedEntry
    ? phiPluginCatalogAction(selectedEntry, installedIds, updates)
    : selectedPlugin
      ? 'installed'
      : 'install'
  const showingDetail =
    page === 'detail' && selectedId !== null && (selectedPlugin !== null || selectedEntry !== null)
  const selectedGroup = browseGroups.find((group) => group.id === category) ??
    browseGroups[0] ?? {
      id: 'all',
      label: pluginCopy.allPlugins,
      count: catalog.length
    }

  const openDetail = useCallback((id: string): void => {
    setSelectedId(id)
    setPage('detail')
  }, [])

  const backToList = useCallback((): void => {
    setPage('list')
  }, [])

  const selectCategory = useCallback((next: string): void => {
    setCategory(next)
    setPage('list')
  }, [])

  useAppSnackbarMessage(showingDetail ? null : error, 'error', () => onClearError())
  useAppSnackbarMessage(showingDetail ? null : notice, 'success', () => onClearNotice())
  useAppSnackbarMessage(showingDetail ? null : (sourceNotice ?? null), 'info')

  return (
    <CatalogBrowseLayout
      title={resourceUi.plugins}
      closeLabel={pluginCopy.closeCatalog}
      groups={browseGroups}
      selectedGroupId={selectedGroup.id}
      onGroupChange={selectCategory}
      query={query}
      onQueryChange={setQuery}
      searchLabel={pluginCopy.searchCatalog}
      hideSearch={showingDetail}
      heading={
        showingDetail ? (
          <Button onClick={backToList} sx={{ px: 0, minWidth: 0 }}>
            {pluginCopy.backToCatalog}
          </Button>
        ) : normalizedQuery ? (
          pluginCopy.searchResults
        ) : undefined
      }
      scrollContent={!showingDetail}
      onClose={onClose}
      busy={pickingDirectory}
      loading={!showingDetail && loading}
      refreshLabel={loading ? pluginCopy.loadingCatalog : resourceUi.refresh}
      onRefresh={!showingDetail ? onRefreshCatalog : undefined}
      actions={
        showingDetail ? undefined : (
          <CatalogAddButton
            label={pluginCopy.installDirectory}
            disabled={pickingDirectory}
            onClick={onChooseDirectory}
          />
        )
      }
    >
      {showingDetail ? (
        <Box sx={{ flex: 1, minHeight: 0, height: '100%', overflow: 'hidden' }}>
          <CatalogDetailSection
            selectedPlugin={selectedPlugin}
            selectedId={selectedId}
            isInstalling={isInstalling}
            activeBusyIds={activeBusyIds}
            error={(errorForPlugin ? errorForPlugin(selectedId) : undefined) ?? error}
            notice={(noticeForPlugin ? noticeForPlugin(selectedId) : undefined) ?? notice}
            onClearError={() => onClearError(selectedId)}
            onClearNotice={() => onClearNotice(selectedId)}
            onRefresh={onRefresh ?? (async () => undefined)}
            onSetEnabled={onSetEnabled}
            onUninstall={onUninstall}
            catalogEntry={selectedPlugin ? null : selectedEntry}
            catalogAction={selectedAction}
            installBusy={isInstalling(selectedId)}
            onInstall={
              selectedEntry
                ? () => onInstall(selectedEntry, selectedAction === 'update')
                : undefined
            }
          />
        </Box>
      ) : (
        <>
          {showCardSkeleton ? (
            <CatalogCardGridSkeleton />
          ) : (
            <CatalogCardGrid active={open}>
              {installedSelected
                ? visiblePlugins.map((plugin) => (
                    <CatalogRevealCardSlot key={plugin.id}>
                      <CatalogPluginCardItem
                        id={plugin.id}
                        icon={plugin.icon}
                        title={plugin.title}
                        summary={plugin.summary}
                        version={plugin.version}
                        trust={plugin.trust}
                        source={phiPluginDistributionLabel(plugin.distribution)}
                        action="installed"
                        busy={isInstalling(plugin.id)}
                        busyLabel={busyLabelFor(plugin.id)}
                        disabled
                        openDetail={openDetail}
                      />
                    </CatalogRevealCardSlot>
                  ))
                : visibleItems.map((item) => {
                    const entry = item.entry
                    const action = entry
                      ? phiPluginCatalogAction(entry, installedIds, updates)
                      : 'installed'
                    const itemBusy = isInstalling(item.id)
                    return (
                      <CatalogRevealCardSlot key={item.id}>
                        <CatalogPluginCardItem
                          id={item.id}
                          icon={item.icon}
                          title={item.title}
                          summary={item.summary}
                          version={item.version}
                          trust={item.trust}
                          source={item.source}
                          action={action}
                          busy={itemBusy}
                          busyLabel={busyLabelFor(item.id)}
                          disabled={itemBusy}
                          entry={entry}
                          openDetail={openDetail}
                          onInstallEntry={onInstall}
                        />
                      </CatalogRevealCardSlot>
                    )
                  })}
            </CatalogCardGrid>
          )}
          {!loading &&
          ((installedSelected && visiblePlugins.length === 0) ||
            (!installedSelected && visibleItems.length === 0)) ? (
            <Typography variant="body2" color="text.secondary">
              {normalizedQuery
                ? pluginCopy.noCatalogMatches
                : installedSelected
                  ? pluginCopy.noneInstalled
                  : pluginCopy.noCategoryPlugins}
            </Typography>
          ) : null}
        </>
      )}
    </CatalogBrowseLayout>
  )
}

function CatalogDetailSection({
  selectedPlugin,
  selectedId,
  isInstalling,
  activeBusyIds,
  error,
  notice,
  onClearError,
  onClearNotice,
  onRefresh,
  onSetEnabled,
  onUninstall,
  catalogEntry,
  catalogAction,
  installBusy,
  onInstall
}: {
  selectedPlugin: PhiPluginDisplayItem | null
  selectedId: string | null
  isInstalling: (id: string | null) => boolean
  activeBusyIds: ReadonlySet<string>
  error?: string | null
  notice?: string | null
  onClearError: () => void
  onClearNotice: () => void
  onRefresh: () => Promise<void>
  onSetEnabled: (plugin: PhiPluginDisplayItem, enabled: boolean) => Promise<boolean>
  onUninstall: (plugin: PhiPluginDisplayItem) => Promise<boolean>
  catalogEntry: PhiPluginCatalogEntry | null
  catalogAction: PhiPluginCatalogAction
  installBusy: boolean
  onInstall?: () => void
}): React.JSX.Element {
  return (
    <PhiPluginDetail
      plugin={selectedPlugin}
      busyPluginId={selectedId && isInstalling(selectedId) ? selectedId : null}
      busyPluginIds={activeBusyIds}
      error={error ?? null}
      notice={notice ?? null}
      onClearError={onClearError}
      onClearNotice={onClearNotice}
      onRefresh={onRefresh}
      onSetEnabled={onSetEnabled}
      onUninstall={onUninstall}
      catalogEntry={catalogEntry}
      catalogAction={catalogAction}
      installBusy={installBusy}
      onInstall={onInstall}
    />
  )
}

export type PhiPluginCatalogDialogProps = {
  open: boolean
  plugins: readonly PhiPluginDisplayItem[]
  feedbackError: string | null
  feedbackNotice: string | null
  errorForPlugin?: (pluginId: string | null) => string | null
  noticeForPlugin?: (pluginId: string | null) => string | null
  onClose: () => void
  onChanged: () => Promise<void>
  onClearError: (pluginId?: string | null) => void
  onClearNotice: (pluginId?: string | null) => void
  onClearFeedback: () => void
  onShowError: (message: string) => void
  onInstallFromDirectory: (path: string, description: string, pluginId?: string) => Promise<boolean>
  onSetEnabled: (plugin: PhiPluginDisplayItem, enabled: boolean) => Promise<boolean>
  onUninstall: (plugin: PhiPluginDisplayItem) => Promise<boolean>
}

export function PhiPluginCatalogDialog({
  open,
  plugins,
  feedbackError,
  feedbackNotice,
  errorForPlugin,
  noticeForPlugin,
  onClose,
  onChanged,
  onClearError,
  onClearNotice,
  onClearFeedback,
  onShowError,
  onInstallFromDirectory,
  onSetEnabled,
  onUninstall
}: PhiPluginCatalogDialogProps): React.JSX.Element {
  useUiLanguage()

  const installing = useActivePluginInstalls(open)
  const installingIds = useMemo(() => new Set(installing.keys()), [installing])
  const [entries, setEntries] = useState<PhiPluginCatalogEntry[]>([])
  const [updates, setUpdates] = useState<PackageUpdateView[]>([])
  const [loading, setLoading] = useState(true)
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set())
  const [error, setError] = useState<string | null>(null)
  const [sourceNotice, setSourceNotice] = useState<string | null>(null)
  const [pickingDirectory, setPickingDirectory] = useState(false)
  const [pendingInstall, setPendingInstall] = useState<PhiPluginInstallPreview | null>(null)
  const inFlightIdsRef = useRef<Set<string>>(new Set())
  const installingIdsRef = useRef(installingIds)
  useLayoutEffect(() => {
    installingIdsRef.current = installingIds
  }, [installingIds])
  const catalogRequestRef = useRef(0)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const fetchCatalog = useCallback(
    async (
      forceRefresh = false
    ): Promise<{
      entries: PhiPluginCatalogEntry[]
      updates: PackageUpdateView[]
      error: string | null
      notice: string | null
    }> => {
      const [catalog, availableUpdates] = await Promise.all([
        loadContentCatalog(window.api, { forceRefresh }),
        window.api.listPackageUpdates().catch(() => [])
      ])
      return {
        entries: catalogPackages(catalog.registries, 'plugin').map(({ entry, registry }) => ({
          ...entry,
          registryPath: registry.dir,
          registryLabel: registry.label ?? registry.id,
          trust: registry.trust
        })),
        updates: availableUpdates,
        error: catalog.errors.join('\n') || null,
        notice: catalog.notices.join('\n') || null
      }
    },
    []
  )

  const syncCatalog = useCallback(
    async (forceRefresh = false): Promise<void> => {
      const request = ++catalogRequestRef.current
      const catalog = await fetchCatalog(forceRefresh)
      if (!mountedRef.current || request !== catalogRequestRef.current) return
      setEntries(catalog.entries)
      setUpdates(catalog.updates)
      setError(catalog.error)
      setSourceNotice(catalog.notice)
    },
    [fetchCatalog]
  )

  const refreshCatalog = useCallback(async (): Promise<void> => {
    setLoading(true)
    try {
      await Promise.all([syncCatalog(true), onChanged()])
    } catch (cause) {
      if (mountedRef.current) setError(formatUserFacingError(cause))
    } finally {
      if (mountedRef.current) setLoading(false)
    }
  }, [onChanged, syncCatalog])

  useEffect(() => {
    if (!open) return
    let active = true
    void Promise.resolve().then(() => {
      if (active) setLoading(true)
    })
    void syncCatalog()
      .catch((cause) => {
        if (active && mountedRef.current) setError(formatUserFacingError(cause))
      })
      .finally(() => {
        if (active && mountedRef.current) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [open, syncCatalog])

  const beginLocalBusy = useCallback((id: string): boolean => {
    if (inFlightIdsRef.current.has(id) || installingIdsRef.current.has(id)) return false
    inFlightIdsRef.current.add(id)
    setBusyIds(new Set(inFlightIdsRef.current))
    return true
  }, [])

  const endLocalBusy = useCallback((id: string): void => {
    inFlightIdsRef.current.delete(id)
    if (mountedRef.current) setBusyIds(new Set(inFlightIdsRef.current))
  }, [])

  const install = useCallback(
    async (entry: PhiPluginCatalogEntry, update: boolean): Promise<void> => {
      if (!beginLocalBusy(entry.id)) return
      setError(null)
      const needsFallbackPoll = typeof window.api?.onPluginInstallJobsChanged !== 'function'
      const jobPollTimer = needsFallbackPoll
        ? window.setTimeout(() => {
            void refreshBackgroundJobs().catch(() => undefined)
          }, 0)
        : null
      try {
        if (update) await window.api.applyPackageUpdate('plugin', entry.id)
        else await installCatalogPackage(window.api, entry.registryPath, entry)
        await Promise.all([syncCatalog(), onChanged()])
      } catch (cause) {
        if (mountedRef.current) setError(formatUserFacingError(cause))
      } finally {
        if (jobPollTimer !== null) window.clearTimeout(jobPollTimer)
        endLocalBusy(entry.id)
        if (needsFallbackPoll) void refreshBackgroundJobs().catch(() => undefined)
      }
    },
    [beginLocalBusy, endLocalBusy, onChanged, syncCatalog]
  )

  const handleInstall = useCallback(
    (entry: PhiPluginCatalogEntry, update: boolean): void => {
      void install(entry, update)
    },
    [install]
  )

  async function choosePluginDirectory(): Promise<void> {
    if (pickingDirectory) return
    setPickingDirectory(true)
    setError(null)
    onClearFeedback()
    try {
      const path = await window.api.pickPhiPluginDirectory()
      if (!path) return
      const preview = await window.api.previewPhiPluginDirectory(path)
      if (!preview.ok) {
        onShowError(pluginCopy.invalidDirectory(formatPhiPluginProblems(preview.problems)))
        return
      }
      if (preview.action === 'same-or-older') {
        onShowError(pluginCopy.newerDirectoryRequired(preview.installedVersion))
        return
      }
      setPendingInstall(preview)
    } catch (cause) {
      onShowError(pluginCopy.readDirectoryFailed(formatUserFacingError(cause)))
    } finally {
      if (mountedRef.current) setPickingDirectory(false)
    }
  }

  async function confirmInstall(): Promise<void> {
    const preview = pendingInstall
    if (!preview) return
    const pluginId = preview.id?.trim() || '__install__'
    if (!beginLocalBusy(pluginId)) {
      setPendingInstall(null)
      return
    }
    const upgrade = installIsUpgrade(preview)
    setPendingInstall(null)
    setError(null)
    const needsFallbackPoll = typeof window.api?.onPluginInstallJobsChanged !== 'function'
    const jobPollTimer = needsFallbackPoll
      ? window.setTimeout(() => {
          void refreshBackgroundJobs().catch(() => undefined)
        }, 0)
      : null
    try {
      await onInstallFromDirectory(
        preview.path,
        upgrade ? pluginCopy.upgradeAction : pluginCopy.installAction,
        pluginId
      )
    } finally {
      if (jobPollTimer !== null) window.clearTimeout(jobPollTimer)
      endLocalBusy(pluginId)
      if (needsFallbackPoll) void refreshBackgroundJobs().catch(() => undefined)
    }
  }

  function close(): void {
    if (pickingDirectory) return
    setPendingInstall(null)
    onClose()
  }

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
        }
      }}
    >
      <PhiPluginCatalogContent
        open={open}
        plugins={plugins}
        entries={entries}
        updates={updates}
        loading={loading}
        busyId={null}
        busyIds={busyIds}
        installingIds={installingIds}
        activeJobs={installing}
        pickingDirectory={pickingDirectory}
        error={error ?? feedbackError}
        notice={feedbackNotice}
        errorForPlugin={(id) => error ?? errorForPlugin?.(id) ?? feedbackError}
        noticeForPlugin={noticeForPlugin}
        sourceNotice={sourceNotice}
        onClose={close}
        onChooseDirectory={() => void choosePluginDirectory()}
        onInstall={handleInstall}
        onClearError={(pluginId) => {
          setError(null)
          onClearError(pluginId)
        }}
        onClearNotice={(pluginId) => {
          onClearNotice(pluginId)
        }}
        onRefresh={onChanged}
        onRefreshCatalog={() => void refreshCatalog()}
        onSetEnabled={onSetEnabled}
        onUninstall={onUninstall}
      />

      <ConfirmationDialog open={pendingInstall !== null} onClose={() => setPendingInstall(null)}>
        <DialogTitle>
          {pendingInstall && installIsUpgrade(pendingInstall)
            ? pluginCopy.upgradeTitle
            : pluginCopy.installTitle}
        </DialogTitle>
        <DialogContent>
          {pendingInstall ? (
            <Stack spacing={1.5}>
              <DialogContentText>
                {installIsUpgrade(pendingInstall)
                  ? pluginCopy.upgradeDescription(
                      pluginDisplayName(pendingInstall),
                      pendingInstall.installedVersion,
                      pendingInstall.version
                    )
                  : pluginCopy.installDescription(
                      pluginDisplayName(pendingInstall),
                      pendingInstall.version
                    )}
              </DialogContentText>
              {pendingInstall.summary ? (
                <Typography variant="body2" color="text.secondary">
                  {pendingInstall.summary}
                </Typography>
              ) : null}
              <Typography
                component="code"
                variant="caption"
                sx={{
                  p: 1.25,
                  borderRadius: 1,
                  bgcolor: 'action.hover',
                  fontFamily: 'var(--font-mono)',
                  overflowWrap: 'anywhere'
                }}
              >
                {pendingInstall.path}
              </Typography>
              {pendingInstall.problems.length > 0 ? (
                <Alert severity="warning" variant="outlined">
                  {formatPhiPluginProblems(pendingInstall.problems)}
                </Alert>
              ) : null}
            </Stack>
          ) : null}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setPendingInstall(null)}>{resourceUi.cancel}</Button>
          <Button variant="contained" onClick={() => void confirmInstall()}>
            {pendingInstall && installIsUpgrade(pendingInstall)
              ? pluginCopy.confirmUpgrade
              : pluginCopy.confirmInstall}
          </Button>
        </DialogActions>
      </ConfirmationDialog>
    </Dialog>
  )
}
