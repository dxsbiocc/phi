import { useUiLanguage } from '../../../lib/i18n'
import { useAppSnackbarMessage } from '../../../lib/appSnackbar'
import { skillCopy } from '../lib/skillCopy'
import { resourceUi, resourceSourceLabel, websiteSourceLabel } from '../../../lib/resourceUi'
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react'
import {
  Alert,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  Stack,
  Typography
} from '@mui/material'
import type {
  PackageRegistryEntryView,
  PackageRegistryView
} from '../../../../../shared/packageManagerTypes'
import { formatUserFacingError } from '../../../lib/userFacingError'
import { ConfirmationDialog } from '../../../components/ConfirmationDialog'
import { ResourceIcon } from '../../../components/ResourceIcon'
import { runResourceUninstallInBackground } from '../../jobs/hooks/useBackgroundJobsData'
import type { SkillSummary } from '../../../types'
import type { PhiSkillCatalogDetail } from '../../../../../shared/phiWebsiteCatalogTypes'
import { CatalogBrowseLayout } from '../../../components/catalog/CatalogBrowseLayout'
import { CatalogAddButton } from '../../../components/catalog/CatalogAddButton'
import { CatalogPagination } from '../../../components/catalog/CatalogPagination'
import { useBusyKeys } from '../../../components/catalog/useBusyKeys'
import { usePackageRemoval } from '../../../components/catalog/usePackageRemoval'
import {
  catalogDialogBackdropSlotProps,
  catalogDialogMotionProps,
  catalogDialogPaperSx,
  getCatalogPage
} from '../../../components/catalog/catalogPaging'
import { loadContentCatalog } from '../../../lib/contentCatalog'
import {
  CatalogResultsTable,
  type CatalogResultRow
} from '../../../components/catalog/CatalogResultsTable'
import { formatPackageSize } from '../../../components/catalog/packageSize'
import { SkillPackageDetailPage } from './SkillPackageDetailPage'
import { OfficialSkillDetailPage } from './OfficialSkillDetailPage'
import { useOfficialSkillCatalog } from '../hooks/useOfficialSkillCatalog'
import {
  fallbackSkillCatalogGroups,
  filterSkillCatalogItems,
  initialSkillCatalogBrowserState,
  installedSkillPackageIds,
  knownSkillCatalogPackages,
  registryPackageForOfficialSkill,
  skillCatalogBrowserReducer,
  skillCatalogItems,
  type SkillCatalogPackage
} from '../lib/skillCatalogBrowser'

export type SkillCatalogDialogProps = {
  open: boolean
  skills: SkillSummary[]
  isSkillsLoading?: boolean
  registry?: PackageRegistryView | null
  registryDir?: string | null
  isRegistryLoading?: boolean
  registryError?: string | null
  onClose: () => void
  onPickRegistryDirectory?: () => Promise<string | null>
  onReadRegistry?: (dir: string) => Promise<PackageRegistryView>
  onInstallPackage?: (registryDir: string, entry: PackageRegistryEntryView) => Promise<void> | void
  onApplyUpdate?: (entry: PackageRegistryEntryView) => Promise<void> | void
  onRefresh?: () => Promise<void> | void
}

function withoutId(ids: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(ids)
  next.delete(id)
  return next
}

export function SkillCatalogDialog({
  open,
  skills,
  isSkillsLoading = false,
  registry,
  isRegistryLoading = false,
  registryError = null,
  onClose,
  onPickRegistryDirectory,
  onReadRegistry,
  onInstallPackage,
  onApplyUpdate,
  onRefresh
}: SkillCatalogDialogProps): React.JSX.Element {
  const uiLanguage = useUiLanguage()

  const [localRegistry, setLocalRegistry] = useState<PackageRegistryView | null>(null)
  const [loadingRegistry, setLoadingRegistry] = useState(false)
  const installing = useBusyKeys()
  const [actionError, setActionError] = useState<string | null>(null)
  const [installedDuringSession, setInstalledDuringSession] = useState<Set<string>>(new Set())
  const [removedDuringSession, setRemovedDuringSession] = useState<Set<string>>(new Set())
  const [installedSnapshot, setInstalledSnapshot] = useState<Set<string> | null>(null)
  const [updateIds, setUpdateIds] = useState<Set<string>>(new Set())
  const [knownRegistries, setKnownRegistries] = useState<PackageRegistryView[]>([])
  const [loadingKnownRegistries, setLoadingKnownRegistries] = useState(false)
  const [sourceError, setSourceError] = useState<string | null>(null)
  const [sourceNotice, setSourceNotice] = useState<string | null>(null)
  const [detailId, setDetailId] = useState<string | null>(null)
  const [websiteRevision, setWebsiteRevision] = useState(0)
  const [websiteDetail, setWebsiteDetail] = useState<PhiSkillCatalogDetail | null>(null)
  const [pendingUninstall, setPendingUninstall] = useState<{
    id: string
    title: string
    version?: string
  } | null>(null)
  const reloadRef = useRef<(() => void) | null>(null)
  const [browser, dispatchBrowser] = useReducer(
    skillCatalogBrowserReducer,
    initialSkillCatalogBrowserState
  )
  const websiteCatalog = useOfficialSkillCatalog({
    open,
    revision: websiteRevision,
    requestedGroupId: browser.groupId,
    query: browser.query,
    page: browser.page,
    pageSize: browser.rowsPerPage
  })

  useEffect(() => {
    if (!open) {
      reloadRef.current = null
      return
    }
    let active = true
    let revision = 0
    const reload = (): void => {
      if (!active) return
      const request = ++revision
      const current = (): boolean => active && request === revision
      setWebsiteRevision((value) => value + 1)
      void Promise.resolve().then(() => {
        if (current()) setLoadingKnownRegistries(true)
      })
      void loadContentCatalog(window.api, { forceRefresh: true })
        .then((catalog) => {
          if (!current()) return
          setKnownRegistries(catalog.registries)
          setSourceError(catalog.errors.join('\n') || null)
          setSourceNotice(catalog.notices.join('\n') || null)
        })
        .catch((cause) => {
          if (current()) setSourceError(formatUserFacingError(cause))
        })
        .finally(() => {
          if (current()) setLoadingKnownRegistries(false)
        })
      void Promise.resolve()
        .then(() => window.api.listPackageUpdates?.())
        .then((updates) => {
          if (current() && updates) {
            setUpdateIds(
              new Set(
                updates.filter((update) => update.type === 'skill').map((update) => update.id)
              )
            )
          }
        })
        .catch(() => undefined)
      void Promise.resolve()
        .then(() => window.api.listInstalledPackages?.())
        .then((installed) => {
          if (!current() || !installed) return
          setInstalledSnapshot(
            new Set(installed.filter((entry) => entry.type === 'skill').map((entry) => entry.id))
          )
          setInstalledDuringSession(new Set())
          setRemovedDuringSession(new Set())
        })
        .catch(() => undefined)
    }
    reloadRef.current = reload
    reload()
    const unsubscribe = window.api.onPackageResourcesChanged?.(reload)
    return () => {
      active = false
      reloadRef.current = null
      unsubscribe?.()
    }
  }, [open])

  const displayedRegistry = registry === undefined ? localRegistry : registry
  const packages = useMemo(
    () => knownSkillCatalogPackages([...knownRegistries, displayedRegistry ?? null]),
    [displayedRegistry, knownRegistries]
  )
  const installedPackageIds = useMemo(
    () =>
      installedSkillPackageIds(
        installedSnapshot ? [] : skills,
        new Set([...(installedSnapshot ?? []), ...installedDuringSession]),
        removedDuringSession
      ),
    [installedDuringSession, installedSnapshot, removedDuringSession, skills]
  )
  const afterRemoval = useCallback(async (): Promise<void> => {
    await onRefresh?.()
  }, [onRefresh])
  const removal = usePackageRemoval(
    useCallback(async (id: string) => {
      await window.api.uninstallPackage('skill', id)
      setInstalledDuringSession((current) => withoutId(current, id))
      setRemovedDuringSession((current) => new Set(current).add(id))
    }, []),
    afterRemoval
  )
  const registryLoading = loadingRegistry || loadingKnownRegistries || isRegistryLoading
  const websiteUnavailable = websiteCatalog.status === 'unavailable'
  const error =
    actionError ?? registryError ?? (websiteUnavailable ? null : sourceError) ?? removal.error
  const fallbackItems = useMemo(
    () => skillCatalogItems(isRegistryLoading || loadingRegistry || registryError ? [] : packages),
    [isRegistryLoading, loadingRegistry, packages, registryError]
  )
  const matchingFallbackItems = useMemo(() => {
    void uiLanguage // Invalidate localized presentation.
    return filterSkillCatalogItems(fallbackItems, 'all', browser.query)
  }, [browser.query, fallbackItems, uiLanguage])
  const fallbackPage = getCatalogPage(matchingFallbackItems, browser.page, browser.rowsPerPage)
  const groups = websiteUnavailable
    ? fallbackSkillCatalogGroups(fallbackItems.length)
    : websiteCatalog.groups
  const selectedGroupId = websiteUnavailable ? 'all' : websiteCatalog.selectedGroupId
  const page = websiteUnavailable
    ? fallbackPage.page
    : Math.max(0, (websiteCatalog.page?.page ?? 1) - 1)
  const visibleFallbackItems = websiteUnavailable ? fallbackPage.rows : []
  const resultCount = websiteUnavailable
    ? matchingFallbackItems.length
    : (websiteCatalog.page?.total ?? 0)
  const loading = websiteUnavailable ? registryLoading : websiteCatalog.isLoading
  useEffect(() => {
    if (!open) return
    dispatchBrowser({
      type: 'reconcile',
      groupIds: groups.map((group) => group.id),
      fallbackGroupId: groups[0]?.id ?? 'all',
      ready: !loading && !isSkillsLoading && !registryError,
      page
    })
  }, [groups, isSkillsLoading, loading, open, page, registryError])

  function close(): void {
    onClose()
  }

  function resetAfterClose(): void {
    dispatchBrowser({ type: 'close' })
    setActionError(null)
    setDetailId(null)
    setWebsiteDetail(null)
    setPendingUninstall(null)
  }

  function confirmPackageUninstall(): void {
    const target = pendingUninstall
    if (!target) return
    setPendingUninstall(null)
    setActionError(null)
    void runResourceUninstallInBackground({
      targetKind: 'skill',
      targetId: target.id,
      title: target.title,
      version: target.version,
      run: async () => {
        if (removal.isRemoving(target.id)) return
        await window.api.uninstallPackage('skill', target.id)
        setInstalledDuringSession((current) => withoutId(current, target.id))
        setRemovedDuringSession((current) => new Set(current).add(target.id))
        await afterRemoval()
      },
      onError: (message) => setActionError(skillCopy.uninstallFailed(message))
    })
  }

  async function chooseRegistry(): Promise<void> {
    if (!onPickRegistryDirectory || !onReadRegistry) return
    setLoadingRegistry(true)
    setActionError(null)
    try {
      const dir = await onPickRegistryDirectory()
      if (!dir) return
      const nextRegistry = await onReadRegistry(dir)
      setLocalRegistry(nextRegistry)
    } catch (cause) {
      setActionError(skillCopy.readCatalogFailed(formatUserFacingError(cause)))
    } finally {
      setLoadingRegistry(false)
    }
  }

  async function install(
    entry: PackageRegistryEntryView & { registryDir?: string }
  ): Promise<void> {
    const updating = updateIds.has(entry.id)
    const sourceDir = entry.registryDir
    if (updating ? !onApplyUpdate : !onInstallPackage || !sourceDir) return
    if (installing.has(entry.id)) return
    installing.start(entry.id)
    setActionError(null)
    try {
      if (updating) await onApplyUpdate?.(entry)
      else await onInstallPackage?.(sourceDir!, entry)
      setInstalledDuringSession((current) => new Set(current).add(entry.id))
      setRemovedDuringSession((current) => withoutId(current, entry.id))
      setUpdateIds((current) => {
        const next = new Set(current)
        next.delete(entry.id)
        return next
      })
      await onRefresh?.()
    } catch (cause) {
      setActionError(skillCopy.installFailed(formatUserFacingError(cause)))
    } finally {
      installing.finish(entry.id)
    }
  }

  function renderAction(id: string, title: string, entry?: SkillCatalogPackage): React.JSX.Element {
    const installed = installedPackageIds.has(id)
    const updateAvailable = installed && updateIds.has(id)
    const removing = installed && !updateAvailable
    const working = installing.has(id) || removal.isRemoving(id)
    const label = installing.has(id)
      ? updateAvailable
        ? resourceUi.updating
        : resourceUi.installing
      : removal.isRemoving(id)
        ? skillCopy.uninstalling
        : updateAvailable
          ? resourceUi.update
          : installed
            ? resourceUi.uninstall
            : entry
              ? resourceUi.install
              : skillCopy.installSourceUnavailable
    return (
      <Button
        size="small"
        variant={removing ? 'outlined' : 'contained'}
        color={removing ? 'error' : 'primary'}
        disabled={
          working ||
          (!removing && (!entry || (updateAvailable ? !onApplyUpdate : !onInstallPackage)))
        }
        onClick={() =>
          void (removing
            ? setPendingUninstall({ id, title, version: entry?.version })
            : entry
              ? install(entry)
              : undefined)
        }
        aria-label={`${updateAvailable ? resourceUi.update : installed ? resourceUi.uninstall : resourceUi.install} ${title}`}
      >
        {label}
      </Button>
    )
  }

  const fallbackRows: CatalogResultRow[] = visibleFallbackItems.map(({ entry }) => ({
    rowKey: `package:${entry.id}@${entry.version}`,
    id: entry.id,
    icon: <ResourceIcon icon={entry.icon} kind="skill" sx={{ color: 'primary.main' }} />,
    title: entry.title,
    summary: entry.summary,
    metadata: resourceSourceLabel(entry.registryLabel ?? skillCopy.packagesGroup),
    details: `v${entry.version} · ${formatPackageSize(entry.size)}`,
    action: renderAction(entry.id, entry.title, entry)
  }))
  const websiteRows: CatalogResultRow[] = (websiteCatalog.page?.items ?? []).map((item) => {
    const entry = registryPackageForOfficialSkill(item, packages)
    return {
      rowKey: `website:${item.id}@${item.version}`,
      id: item.id,
      icon: <ResourceIcon icon={entry?.icon} kind="skill" sx={{ color: 'primary.main' }} />,
      title: item.title,
      summary: item.description ?? '',
      metadata: websiteSourceLabel(item.source),
      details: `v${item.version} · ${item.sizeLabel ?? formatPackageSize(item.sizeBytes ?? 0)}`,
      action: renderAction(item.id, item.title, entry)
    }
  })
  const rows = websiteUnavailable ? fallbackRows : websiteRows
  const detailEntry = detailId
    ? fallbackItems.find((item) => item.entry.id === detailId)?.entry
    : undefined
  const websiteDetailItem =
    !websiteUnavailable && detailId
      ? websiteCatalog.page?.items.find((item) => item.id === detailId)
      : undefined
  const websiteDetailSlug = websiteDetailItem?.slug

  const { markUnavailable: markWebsiteCatalogUnavailable, status: websiteCatalogStatus } =
    websiteCatalog

  useEffect(() => {
    if (!open || websiteCatalogStatus !== 'available' || !websiteDetailSlug) return undefined
    let active = true
    void Promise.resolve()
      .then(() => {
        setWebsiteDetail(null)
        return window.api.getOfficialSkillDetail(websiteDetailSlug)
      })
      .then((result) => {
        if (!active) return
        if (result.status === 'unavailable') {
          setDetailId(null)
          markWebsiteCatalogUnavailable()
          return
        }
        setWebsiteDetail(result.data)
      })
      .catch(() => {
        if (!active) return
        setDetailId(null)
        markWebsiteCatalogUnavailable()
      })
    return () => {
      active = false
    }
  }, [markWebsiteCatalogUnavailable, open, websiteCatalogStatus, websiteDetailSlug])

  const officialDetailPackage = websiteDetailItem
    ? registryPackageForOfficialSkill(websiteDetailItem, packages)
    : undefined

  useAppSnackbarMessage(error, 'error', () => {
    setActionError(null)
    removal.clearError()
  })

  return (
    <Dialog
      open={open}
      onClose={installing.any ? undefined : close}
      keepMounted
      aria-label={skillCopy.catalogTitle}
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
      {websiteDetail && websiteDetail.slug === websiteDetailSlug ? (
        <OfficialSkillDetailPage
          detail={websiteDetail}
          installed={installedPackageIds.has(websiteDetail.slug)}
          action={renderAction(websiteDetail.slug, websiteDetail.title, officialDetailPackage)}
          closeDisabled={installing.any}
          onBack={() => {
            setDetailId(null)
            setWebsiteDetail(null)
          }}
          onClose={close}
        />
      ) : detailEntry && websiteUnavailable ? (
        <SkillPackageDetailPage
          entry={detailEntry}
          installed={installedPackageIds.has(detailEntry.id)}
          action={renderAction(detailEntry.id, detailEntry.title, detailEntry)}
          closeDisabled={installing.any}
          onBack={() => setDetailId(null)}
          onClose={close}
        />
      ) : (
        <CatalogBrowseLayout
          title={skillCopy.catalogTitle}
          closeLabel={skillCopy.closeCatalog}
          groups={groups}
          selectedGroupId={selectedGroupId}
          onGroupChange={(groupId) => dispatchBrowser({ type: 'group', groupId })}
          query={browser.query}
          onQueryChange={(query) => dispatchBrowser({ type: 'query', query })}
          page={page}
          rowsPerPage={browser.rowsPerPage}
          searchLabel={skillCopy.searchCatalog}
          onClose={close}
          busy={installing.any}
          loading={loading || isSkillsLoading}
          refreshLabel={
            loading
              ? websiteUnavailable
                ? skillCopy.loadingCatalog
                : skillCopy.loadingWebsiteCatalog
              : isSkillsLoading
                ? skillCopy.loadingInstalled
                : resourceUi.refresh
          }
          onRefresh={() => reloadRef.current?.()}
          actions={
            <CatalogAddButton
              label={skillCopy.addCatalog}
              disabled={loading || !onPickRegistryDirectory || !onReadRegistry}
              onClick={() => void chooseRegistry()}
            />
          }
          footer={
            <CatalogPagination
              count={resultCount}
              page={page}
              rowsPerPage={browser.rowsPerPage}
              onPageChange={(nextPage) => dispatchBrowser({ type: 'page', page: nextPage })}
              onRowsPerPageChange={(rowsPerPage) =>
                dispatchBrowser({ type: 'page-size', rowsPerPage })
              }
            />
          }
        >
          {websiteUnavailable ? (
            <Alert severity="info" sx={{ mb: 2 }}>
              {skillCopy.websiteUnavailableFallback}
            </Alert>
          ) : sourceNotice ? (
            <Alert severity="info" sx={{ mb: 2 }}>
              {sourceNotice}
            </Alert>
          ) : null}
          <CatalogResultsTable
            label={skillCopy.catalogResults}
            nameLabel={resourceUi.skill}
            detailsLabel={skillCopy.versionAndSize}
            rows={rows}
            rowAttribute="data-phi-skill-catalog-card"
            loading={loading || (isSkillsLoading && skills.length === 0)}
            onOpen={setDetailId}
          />
          {resultCount === 0 && !loading && !(isSkillsLoading && skills.length === 0) ? (
            <Typography variant="body2" color="text.secondary" sx={{ py: 3 }}>
              {browser.query.trim()
                ? skillCopy.noMatches
                : displayedRegistry
                  ? skillCopy.emptyCatalog
                  : skillCopy.emptySources}
            </Typography>
          ) : null}
        </CatalogBrowseLayout>
      )}
      <ConfirmationDialog
        open={pendingUninstall !== null}
        onClose={() => setPendingUninstall(null)}
        data-phi-skill-uninstall-dialog="true"
      >
        <DialogTitle>
          {pendingUninstall ? skillCopy.uninstallPackageTitle(pendingUninstall.title) : ''}
        </DialogTitle>
        <DialogContent>
          {pendingUninstall ? (
            <Stack spacing={1.25}>
              <DialogContentText>{skillCopy.uninstallPackageDescription}</DialogContentText>
              <Typography variant="caption" color="text.secondary">
                {skillCopy.uninstallBackgroundHint}
              </Typography>
              <Typography
                component="code"
                variant="caption"
                sx={{ fontFamily: 'var(--font-mono)' }}
              >
                {pendingUninstall.id}
                {pendingUninstall.version ? ` · v${pendingUninstall.version}` : ''}
              </Typography>
            </Stack>
          ) : null}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setPendingUninstall(null)}>{resourceUi.cancel}</Button>
          <Button color="error" variant="contained" onClick={() => confirmPackageUninstall()}>
            {skillCopy.confirmUninstallAction}
          </Button>
        </DialogActions>
      </ConfirmationDialog>
    </Dialog>
  )
}
