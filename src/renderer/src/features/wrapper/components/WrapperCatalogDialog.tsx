import { useUiLanguage } from '../../../lib/i18n'
import { useAppSnackbarMessage } from '../../../lib/appSnackbar'
import { resourceUi, resourceCategoryLabel, resourceSourceLabel } from '../../../lib/resourceUi'
import { localizeWrapperMessage, wrapperCopy } from '../lib/wrapperCopy'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Alert, Box, Button, CircularProgress, Dialog, Tooltip, Typography } from '@mui/material'
import type {
  InstalledPackageView,
  PackageRegistryView,
  PackageUpdateView
} from '../../../../../shared/packageManagerTypes'
import { formatUserFacingError } from '../../../lib/userFacingError'
import type { WrapperCompositionCatalogItem } from '../../../../../shared/wrapperCompositionManifestTypes'
import { CatalogBrowseLayout } from '../../../components/catalog/CatalogBrowseLayout'
import { CatalogAddButton } from '../../../components/catalog/CatalogAddButton'
import { useBusyKeys } from '../../../components/catalog/useBusyKeys'
import { CatalogResultsTable } from '../../../components/catalog/CatalogResultsTable'
import { CatalogPagination } from '../../../components/catalog/CatalogPagination'
import {
  CATALOG_DEFAULT_PAGE_SIZE,
  catalogDialogPaperSx,
  getCatalogPage
} from '../../../components/catalog/catalogPaging'
import {
  filterWrapperCatalogChoices,
  flatWrapperCatalogGroups,
  wrapperCatalogChoices,
  wrapperChoiceAction,
  wrapperChoiceIcon,
  wrapperChoiceNeedsRegistryInstall,
  wrapperCatalogGroups,
  type WrapperCatalogChoice
} from '../lib/wrapperCatalog'
import { installCatalogPackage, loadContentCatalog } from '../../../lib/contentCatalog'
import { summarizeWrapperInstallPlan, type WrapperInstallSummary } from '../lib/wrapperInstallPlan'
import type { OfficialWrapperToolChoice } from '../lib/officialWrapperCatalog'
import {
  wrapperSuiteAction,
  wrapperSuiteBusyKey,
  wrapperSuiteUpdateIds
} from '../lib/wrapperSuiteAction'
import { useWrapperRemoval } from '../hooks/useWrapperRemoval'
import { useWrapperSuiteActions } from '../hooks/useWrapperSuiteActions'
import type { SnackbarSeverity } from '../../../components/AppSnackbarCard'
import { WrapperInstallConfirmDialog } from './WrapperInstallConfirmDialog'
import { WrapperSuiteInstallConfirmDialog } from './WrapperSuiteInstallConfirmDialog'
import { OfficialWrapperCatalog } from './OfficialWrapperCatalog'
import { WrapperPackageDetailPage } from './WrapperPackageDetailPage'
import { WrapperRemovalDialog } from './WrapperRemovalDialog'
import { WrapperResourceIcon } from './WrapperResourceIcon'
import { WrapperSuiteRemovalDialog } from './WrapperSuiteRemovalDialog'

const DIRECTORY_KEY = '__directory__'

export interface WrapperCatalogDialogProps {
  open: boolean
  catalog: WrapperCompositionCatalogItem[]
  onClose: () => void
  onRefresh: () => Promise<void> | void
  onSetPackageEnabled?: (id: string, enabled: boolean) => Promise<boolean | void> | void
  onNotify?: (message: string, severity?: SnackbarSeverity) => void
}

interface CatalogSnapshot {
  registries: PackageRegistryView[]
  installed: InstalledPackageView[]
  updates: PackageUpdateView[]
  error: string | null
  notice: string | null
}

export function WrapperCatalogDialog({
  open,
  catalog,
  onClose,
  onRefresh,
  onSetPackageEnabled,
  onNotify
}: WrapperCatalogDialogProps): React.JSX.Element {
  const language = useUiLanguage()
  const websiteCatalogApi = typeof window === 'undefined' ? {} : window.api
  const [query, setQuery] = useState('')
  const [groupId, setGroupId] = useState('all')
  const [page, setPage] = useState(0)
  const [rowsPerPage, setRowsPerPage] = useState(CATALOG_DEFAULT_PAGE_SIZE)
  const [registries, setRegistries] = useState<PackageRegistryView[]>([])
  const [installedPackages, setInstalledPackages] = useState<InstalledPackageView[]>([])
  const [updates, setUpdates] = useState<PackageUpdateView[]>([])
  const [loading, setLoading] = useState(true)
  const [wasOpen, setWasOpen] = useState(open)
  const [autoRefreshingRegistry, setAutoRefreshingRegistry] = useState(false)
  const busy = useBusyKeys()
  const [error, setError] = useState<string | null>(null)
  const [sourceNotice, setSourceNotice] = useState<string | null>(null)
  const [catalogMode, setCatalogMode] = useState<'official' | 'fallback'>('official')
  const [detailId, setDetailId] = useState<string | null>(null)
  const [resetEpoch, setResetEpoch] = useState(0)
  const [pendingInstall, setPendingInstall] = useState<{
    choice: WrapperCatalogChoice
    summary: WrapperInstallSummary
  } | null>(null)
  const autoRefreshedStaleRegistryRef = useRef(false)
  const autoRefreshSeqRef = useRef(0)
  const catalogRequestSeqRef = useRef(0)
  const openRef = useRef(open)
  if (open !== wasOpen) {
    setWasOpen(open)
    if (open) {
      setLoading(true)
      setAutoRefreshingRegistry(false)
      setDetailId(null)
      setPendingInstall(null)
      setError(null)
      setCatalogMode('official')
      setPage(0)
      setRowsPerPage(CATALOG_DEFAULT_PAGE_SIZE)
      setGroupId('all')
      setQuery('')
    }
  }

  const applySnapshot = useCallback((snapshot: CatalogSnapshot): void => {
    setRegistries(snapshot.registries)
    setInstalledPackages(snapshot.installed)
    setUpdates(snapshot.updates)
    setError(snapshot.error)
    setSourceNotice(snapshot.notice)
  }, [])

  const readCatalog = useCallback(async (forceRefresh = false): Promise<CatalogSnapshot> => {
    const packageUpdates = window.api.listPackageUpdates
      ? window.api
          .listPackageUpdates()
          .then((result) => result.filter((update) => update.type === 'wrapper'))
          .catch(() => [] as PackageUpdateView[])
      : Promise.resolve([] as PackageUpdateView[])
    const [sources, installed] = await Promise.all([
      loadContentCatalog(window.api, { forceRefresh }),
      window.api.listInstalledPackages()
    ])
    return {
      registries: sources.registries,
      installed,
      updates: await packageUpdates,
      error: sources.errors.join('\n') || null,
      notice: sources.notices.join('\n') || null
    }
  }, [])

  const readSequencedCatalog = useCallback(
    async (forceRefresh = false): Promise<void> => {
      const seq = ++catalogRequestSeqRef.current
      try {
        const snapshot = await readCatalog(forceRefresh)
        if (openRef.current && seq === catalogRequestSeqRef.current) applySnapshot(snapshot)
      } finally {
        if (openRef.current && seq === catalogRequestSeqRef.current) setLoading(false)
      }
    },
    [applySnapshot, readCatalog]
  )

  /** Group actions refresh the wrapper catalog once after all sequential work finishes. */
  const refreshCatalog = useCallback(async (): Promise<void> => {
    await onRefresh()
    await readSequencedCatalog()
  }, [onRefresh, readSequencedCatalog])

  const manualRefresh = useCallback(async (): Promise<void> => {
    const seq = ++catalogRequestSeqRef.current
    setLoading(true)
    setError(null)
    try {
      await onRefresh()
      const snapshot = await readCatalog(true)
      if (openRef.current && seq === catalogRequestSeqRef.current) applySnapshot(snapshot)
    } catch (cause) {
      if (openRef.current && seq === catalogRequestSeqRef.current) {
        setError(formatUserFacingError(cause))
      }
    } finally {
      if (openRef.current && seq === catalogRequestSeqRef.current) setLoading(false)
    }
  }, [applySnapshot, onRefresh, readCatalog])

  const refreshStaleRegistryOnce = useCallback((): void => {
    if (autoRefreshedStaleRegistryRef.current || loading || autoRefreshingRegistry) return
    autoRefreshedStaleRegistryRef.current = true
    const seq = ++catalogRequestSeqRef.current
    const autoSeq = ++autoRefreshSeqRef.current
    setAutoRefreshingRegistry(true)
    void readCatalog(true)
      .then((snapshot) => {
        if (openRef.current && seq === catalogRequestSeqRef.current) applySnapshot(snapshot)
      })
      .catch(() => undefined)
      .finally(() => {
        if (autoSeq === autoRefreshSeqRef.current) setAutoRefreshingRegistry(false)
        if (openRef.current && seq === catalogRequestSeqRef.current) setLoading(false)
      })
  }, [applySnapshot, autoRefreshingRegistry, loading, readCatalog])
  const removal = useWrapperRemoval(refreshCatalog, onNotify)
  useEffect(() => {
    openRef.current = open
    if (!open) {
      catalogRequestSeqRef.current += 1
      autoRefreshSeqRef.current += 1
      return undefined
    }
    autoRefreshedStaleRegistryRef.current = false
    autoRefreshSeqRef.current += 1
    let active = true
    const seq = ++catalogRequestSeqRef.current
    void readCatalog()
      .then((data) => {
        if (active && seq === catalogRequestSeqRef.current) applySnapshot(data)
      })
      .catch((cause) => {
        if (active && seq === catalogRequestSeqRef.current) setError(formatUserFacingError(cause))
      })
      .finally(() => {
        if (active && seq === catalogRequestSeqRef.current) setLoading(false)
      })
    const unsubscribe =
      typeof window.api.onPackageResourcesChanged === 'function'
        ? window.api.onPackageResourcesChanged(() => {
            const eventSeq = ++catalogRequestSeqRef.current
            void readCatalog()
              .then((data) => {
                if (active && eventSeq === catalogRequestSeqRef.current) applySnapshot(data)
              })
              .catch(() => undefined)
              .finally(() => {
                if (active && eventSeq === catalogRequestSeqRef.current) setLoading(false)
              })
          })
        : undefined
    return () => {
      active = false
      catalogRequestSeqRef.current += 1
      unsubscribe?.()
    }
  }, [applySnapshot, open, readCatalog])

  const choices = useMemo(
    () => wrapperCatalogChoices(catalog, registries, installedPackages),
    [catalog, registries, installedPackages]
  )
  const updateIds = useMemo(() => wrapperSuiteUpdateIds(updates), [updates])
  const suiteActions = useWrapperSuiteActions({
    busy,
    updateIds,
    refresh: refreshCatalog,
    clearError: () => setError(null),
    onError: setError,
    onSetPackageEnabled,
    onNotify
  })
  const groups = useMemo(
    () => wrapperCatalogGroups(choices),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Copy proxy reads depend on the UI language.
    [choices, language]
  )
  const fallbackGroups = useMemo(
    () => flatWrapperCatalogGroups(choices),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- Copy proxy reads depend on the UI language.
    [choices, language]
  )
  const selectedGroupId = groups.some((group) => group.id === groupId) ? groupId : 'all'
  if (groupId !== selectedGroupId) {
    setGroupId(selectedGroupId)
    setPage(0)
  }
  const filtered = useMemo(
    () =>
      filterWrapperCatalogChoices(
        choices,
        query,
        catalogMode === 'fallback' ? 'all' : selectedGroupId
      ),
    [catalogMode, choices, query, selectedGroupId]
  )
  const result = getCatalogPage(filtered, groupId === selectedGroupId ? page : 0, rowsPerPage)
  if (!loading && page !== result.page) setPage(result.page)
  const visibleChoices = result.rows
  const detailChoice = detailId ? choices.find((choice) => choice.id === detailId) : undefined

  const showRegistryFallback = useCallback((): void => {
    setCatalogMode('fallback')
    setDetailId(null)
    setGroupId('all')
    setQuery('')
    setPage(0)
  }, [])

  async function enableChoice(choice: WrapperCatalogChoice, refresh: boolean): Promise<void> {
    if (onSetPackageEnabled) {
      if ((await onSetPackageEnabled(choice.id, true)) === false)
        throw new Error(wrapperCopy.enableFailed)
      return
    }
    await window.api.setEnablement(`wrapper:${choice.id}`, true, { type: 'global' })
    if (refresh) await onRefresh()
  }

  async function add(choice: WrapperCatalogChoice, confirmed = false): Promise<void> {
    if (busy.has(choice.id)) return
    busy.start(choice.id)
    setError(null)
    try {
      if (wrapperChoiceNeedsRegistryInstall(choice)) {
        if (!choice.registryPath || !choice.registryEntry)
          throw new Error(wrapperCopy.noInstallSource)
        const plan = await window.api.planPackageInstall(
          choice.registryPath,
          'wrapper',
          choice.id,
          choice.registryEntry.version
        )
        const summary = summarizeWrapperInstallPlan(plan, choice.id)
        if (summary.needsConfirmation && !confirmed) {
          setPendingInstall({ choice, summary })
          return
        }
        const installed = await installCatalogPackage(
          window.api,
          choice.registryPath,
          choice.registryEntry
        )
        setInstalledPackages(installed)
      }
      await enableChoice(choice, true)
      await readSequencedCatalog()
    } catch (cause) {
      setError(formatUserFacingError(cause))
    } finally {
      busy.finish(choice.id)
    }
  }

  function renderAction(choice: WrapperCatalogChoice): React.JSX.Element {
    const { label, kind } = wrapperChoiceAction(choice)
    const removing = kind === 'remove'
    const working = busy.has(choice.id) || removal.busyId === choice.id
    const missingRegistryEntry = !choice.installed && !choice.registryEntry
    const button = (
      <Button
        size="small"
        variant={removing ? 'outlined' : 'contained'}
        color={removing ? 'error' : 'primary'}
        disabled={working || missingRegistryEntry}
        onClick={() => void (removing ? removal.request(choice.id) : add(choice))}
        aria-label={`${label} ${choice.title}`}
      >
        {working ? <CircularProgress size={16} /> : label}
      </Button>
    )
    return missingRegistryEntry ? (
      <Tooltip title={wrapperCopy.noInstallSource}>
        <span style={{ display: 'inline-flex' }}>{button}</span>
      </Tooltip>
    ) : (
      button
    )
  }

  function renderSuiteAction(
    suite: string,
    choices: readonly OfficialWrapperToolChoice[]
  ): React.JSX.Element {
    const action = wrapperSuiteAction(choices, updateIds)
    const working = busy.has(wrapperSuiteBusyKey(suite))
    const missingRegistryEntry =
      action.kind === 'install' &&
      choices.some(
        ({ choice }) =>
          wrapperChoiceNeedsRegistryInstall(choice) &&
          (!choice.registryPath || !choice.registryEntry)
      )
    const onClick =
      action.kind === 'uninstall'
        ? () => void suiteActions.requestRemoval(suite, choices)
        : action.kind === 'update'
          ? () => void suiteActions.update(suite, choices)
          : () => void suiteActions.install(suite, choices)
    const button = (
      <Button
        size="small"
        variant={action.kind === 'uninstall' ? 'outlined' : 'contained'}
        color={action.kind === 'uninstall' ? 'error' : 'primary'}
        disabled={working || missingRegistryEntry}
        onClick={onClick}
        aria-label={`${action.label} ${suite}`}
        data-phi-wrapper-suite-action="true"
      >
        {working ? <CircularProgress size={16} /> : action.label}
      </Button>
    )
    return missingRegistryEntry ? (
      <Tooltip title={wrapperCopy.noInstallSource}>
        <span style={{ display: 'inline-flex' }}>{button}</span>
      </Tooltip>
    ) : (
      button
    )
  }

  async function chooseDirectory(): Promise<void> {
    if (busy.has(DIRECTORY_KEY)) return
    busy.start(DIRECTORY_KEY)
    setError(null)
    try {
      const path = await window.api.pickPackageRegistryDirectory()
      if (!path) return
      const registry = await window.api.readPackageRegistry(path)
      setRegistries((current) => [...current.filter((entry) => entry.id !== registry.id), registry])
    } catch (cause) {
      setError(formatUserFacingError(cause))
    } finally {
      busy.finish(DIRECTORY_KEY)
    }
  }

  function close(): void {
    if (busy.any) return
    onClose()
  }

  function resetAfterClose(): void {
    autoRefreshedStaleRegistryRef.current = false
    autoRefreshSeqRef.current += 1
    setLoading(true)
    setAutoRefreshingRegistry(false)
    setDetailId(null)
    setPendingInstall(null)
    suiteActions.cancelInstall()
    suiteActions.cancelRemoval()
    setError(null)
    setCatalogMode('official')
    setPage(0)
    setRowsPerPage(CATALOG_DEFAULT_PAGE_SIZE)
    setGroupId('all')
    setQuery('')
    setResetEpoch((value) => value + 1)
  }

  const catalogAlertError = error ?? (!onNotify ? removal.error : null)
  useAppSnackbarMessage(
    catalogAlertError ? localizeWrapperMessage(catalogAlertError) : null,
    'error',
    () => {
      if (error) setError(null)
      else removal.clearError()
    }
  )

  return (
    <Dialog
      open={open}
      onClose={close}
      maxWidth={false}
      aria-label={wrapperCopy.catalog}
      slotProps={{
        paper: {
          sx: catalogDialogPaperSx
        },
        transition: {
          onExited: resetAfterClose
        }
      }}
    >
      {catalogMode === 'official' ? (
        <OfficialWrapperCatalog
          open={open}
          resetEpoch={resetEpoch}
          api={websiteCatalogApi}
          registryChoices={choices}
          registryLoading={loading || autoRefreshingRegistry}
          busy={busy.any || removal.removing}
          onRefreshRegistry={() => void manualRefresh()}
          onMissingRegistryEntry={refreshStaleRegistryOnce}
          actions={
            <CatalogAddButton
              label={wrapperCopy.addDirectory}
              disabled={busy.has(DIRECTORY_KEY)}
              onClick={() => void chooseDirectory()}
            />
          }
          feedback={
            <>
              {(error ?? (!onNotify ? removal.error : null)) ? (
                <Alert
                  severity="error"
                  sx={{ mb: 2 }}
                  onClose={error ? undefined : removal.clearError}
                >
                  {localizeWrapperMessage(error ?? removal.error ?? '')}
                </Alert>
              ) : null}
              {sourceNotice ? (
                <Alert severity="info" sx={{ mb: 2 }}>
                  {sourceNotice}
                </Alert>
              ) : null}
            </>
          }
          renderSuiteAction={renderSuiteAction}
          onInstallSuite={(suite, suiteChoices) => suiteActions.install(suite, suiteChoices)}
          onUnavailable={showRegistryFallback}
          onClose={close}
        />
      ) : detailChoice ? (
        <WrapperPackageDetailPage
          choice={detailChoice}
          catalog={catalog}
          action={renderAction(detailChoice)}
          onBack={() => setDetailId(null)}
        />
      ) : (
        <CatalogBrowseLayout
          title={resourceUi.wrappers}
          closeLabel={wrapperCopy.closeCatalog}
          groups={fallbackGroups}
          selectedGroupId="all"
          onGroupChange={() => undefined}
          query={query}
          onQueryChange={(value) => {
            setQuery(value)
            setPage(0)
          }}
          searchLabel={wrapperCopy.searchCatalog}
          onClose={close}
          busy={busy.any}
          loading={loading}
          refreshLabel={loading ? resourceUi.loading : resourceUi.refresh}
          onRefresh={() => void manualRefresh()}
          page={result.page}
          rowsPerPage={rowsPerPage}
          actions={
            <CatalogAddButton
              label={wrapperCopy.addDirectory}
              disabled={busy.has(DIRECTORY_KEY)}
              onClick={() => void chooseDirectory()}
            />
          }
          footer={
            !loading || choices.length > 0 ? (
              <CatalogPagination
                count={filtered.length}
                page={result.page}
                rowsPerPage={rowsPerPage}
                onPageChange={setPage}
                onRowsPerPageChange={(size) => {
                  setRowsPerPage(size)
                  setPage(0)
                }}
              />
            ) : null
          }
        >
          <Alert severity="info" variant="outlined" sx={{ mb: 2 }}>
            {wrapperCopy.websiteCatalogUnavailable}
          </Alert>
          {sourceNotice ? (
            <Alert severity="info" sx={{ mb: 2 }}>
              {sourceNotice}
            </Alert>
          ) : null}
          {loading && choices.length === 0 ? (
            <Box sx={{ display: 'grid', placeItems: 'center', py: 6 }}>
              <CircularProgress size={22} />
            </Box>
          ) : (
            <>
              <CatalogResultsTable
                label={wrapperCopy.catalogList}
                nameLabel={resourceUi.tools}
                detailsLabel={wrapperCopy.categoryVersion}
                rowAttribute="data-phi-wrapper-catalog-choice"
                onOpen={setDetailId}
                rows={visibleChoices.map((choice) => {
                  return {
                    rowKey: choice.id,
                    id: choice.id,
                    icon: (
                      <WrapperResourceIcon
                        icon={wrapperChoiceIcon(choice)}
                        tier={choice.category}
                      />
                    ),
                    title: choice.title,
                    summary: '',
                    metadata: resourceSourceLabel(choice.metadata),
                    details: `${resourceCategoryLabel(choice.category)}${choice.version ? ` · v${choice.version}` : ''}`,
                    action: renderAction(choice)
                  }
                })}
              />
              {!loading && filtered.length === 0 ? (
                <Typography color="text.secondary" sx={{ py: 4 }}>
                  {query.trim() ? wrapperCopy.noMatches : wrapperCopy.emptyGroup}
                </Typography>
              ) : null}
            </>
          )}
        </CatalogBrowseLayout>
      )}
      <WrapperRemovalDialog
        target={removal.pending}
        removing={removal.removing}
        onClose={removal.cancel}
        onConfirm={removal.confirm}
      />
      <WrapperInstallConfirmDialog
        title={pendingInstall?.choice.title ?? ''}
        summary={pendingInstall?.summary ?? null}
        onCancel={() => setPendingInstall(null)}
        onConfirm={() => {
          const target = pendingInstall?.choice
          setPendingInstall(null)
          if (target) void add(target, true)
        }}
      />
      <WrapperSuiteInstallConfirmDialog
        suite={suiteActions.pendingInstall?.suite ?? null}
        summary={suiteActions.pendingInstall?.summary ?? null}
        onCancel={suiteActions.cancelInstall}
        onConfirm={() => void suiteActions.confirmInstall()}
      />
      <WrapperSuiteRemovalDialog
        suite={suiteActions.pendingRemoval?.suite ?? null}
        targets={suiteActions.pendingRemoval?.previews ?? []}
        removing={busy.has(
          suiteActions.pendingRemoval ? wrapperSuiteBusyKey(suiteActions.pendingRemoval.suite) : ''
        )}
        onClose={suiteActions.cancelRemoval}
        onConfirm={() => void suiteActions.confirmRemoval()}
      />
    </Dialog>
  )
}
