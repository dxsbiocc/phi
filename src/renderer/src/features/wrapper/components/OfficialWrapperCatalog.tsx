import * as ReactModule from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Button, CircularProgress, Typography } from '@mui/material'
import type {
  PhiWrapperCatalogDetail,
  PhiWrapperCatalogGroup,
  PhiWrapperCatalogTool,
  PhiWrapperGroupsPage
} from '../../../../../shared/phiWebsiteCatalogTypes'
import { CatalogBrowseLayout } from '../../../components/catalog/CatalogBrowseLayout'
import { CatalogPagination } from '../../../components/catalog/CatalogPagination'
import { CatalogResultsTable } from '../../../components/catalog/CatalogResultsTable'
import { CATALOG_DEFAULT_PAGE_SIZE } from '../../../components/catalog/catalogPaging'
import { useUiLanguage } from '../../../lib/i18n'
import { resourceUi } from '../../../lib/resourceUi'
import {
  loadOfficialWrapperDetail,
  loadOfficialWrapperGroups,
  loadOfficialWrapperSuiteTools,
  officialWrapperCategoryGroups,
  officialWrapperDefaultToolId,
  officialWrapperGroupChoices,
  officialWrapperGroupIcon,
  officialWrapperGroupRowDetails,
  officialWrapperGroupTitle,
  officialWrapperGroupsQuery,
  officialWrapperToolChoices,
  shouldResetOfficialWrapperCatalog,
  type OfficialWrapperCatalogApi,
  type OfficialWrapperToolChoice
} from '../lib/officialWrapperCatalog'
import type { WrapperCatalogChoice } from '../lib/wrapperCatalog'
import { wrapperCopy } from '../lib/wrapperCopy'
import { OfficialWrapperSuiteSplitView } from './OfficialWrapperSuiteSplitView'
import { WrapperResourceIcon } from './WrapperResourceIcon'

export { OfficialWrapperSuiteSplitView as OfficialWrapperSuiteView }

const safeMemo: typeof ReactModule.memo =
  typeof ReactModule.memo === 'function'
    ? ReactModule.memo
    : (((component: unknown) => component) as typeof ReactModule.memo)

const GROUP_PREFETCH_CONCURRENCY = 4

export const OfficialWrapperGroupsView = safeMemo(function OfficialWrapperGroupsView({
  page,
  categoryId,
  query,
  loading,
  busy,
  rowsPerPage,
  registryChoices = [],
  registryLoading = false,
  suiteToolsBySuite,
  actions,
  feedback,
  renderSuiteAction,
  renderPendingGroupAction,
  onCategoryChange,
  onQueryChange,
  onPageChange,
  onRowsPerPageChange,
  onOpen,
  onRefresh,
  onClose
}: {
  page?: PhiWrapperGroupsPage
  categoryId: string
  query: string
  loading: boolean
  busy: boolean
  rowsPerPage: number
  registryChoices?: readonly WrapperCatalogChoice[]
  registryLoading?: boolean
  suiteToolsBySuite?: Readonly<Record<string, readonly PhiWrapperCatalogTool[]>>
  actions?: React.ReactNode
  feedback?: React.ReactNode
  renderSuiteAction?: (
    suite: string,
    choices: readonly OfficialWrapperToolChoice[]
  ) => React.ReactNode
  renderPendingGroupAction?: (group: PhiWrapperCatalogGroup) => React.ReactNode
  onCategoryChange: (id: string) => void
  onQueryChange: (value: string) => void
  onPageChange: (page: number) => void
  onRowsPerPageChange: (size: number) => void
  onOpen: (group: PhiWrapperCatalogGroup) => void
  onRefresh?: () => void
  onClose: () => void
}): React.JSX.Element {
  const language = useUiLanguage()
  const categories = useMemo(
    () =>
      page
        ? officialWrapperCategoryGroups(page)
        : [{ id: 'all', label: wrapperCopy.allWrapperGroups, count: 0 }],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [language, page]
  )
  const selectedCategory = categories.some((category) => category.id === categoryId)
    ? categoryId
    : 'all'
  const groupsBySuite = useMemo(() => {
    const map = new Map<string, PhiWrapperCatalogGroup>()
    for (const item of page?.items ?? []) {
      map.set(item.suite, item)
    }
    return map
  }, [page?.items])

  const handleOpenRow = useCallback(
    (suite: string): void => {
      const group = groupsBySuite.get(suite)
      if (group) onOpen(group)
    },
    [groupsBySuite, onOpen]
  )

  const rows = useMemo(
    () =>
      (page?.items ?? []).map((group) => {
        const resolved = officialWrapperGroupChoices(
          group,
          registryChoices,
          suiteToolsBySuite?.[group.suite]
        )
        const action =
          renderSuiteAction && !registryLoading && resolved.choices ? (
            renderSuiteAction(group.suite, resolved.choices)
          ) : renderPendingGroupAction ? (
            renderPendingGroupAction(group)
          ) : (
            <Button
              size="small"
              variant="contained"
              disabled
              aria-label={`${resourceUi.install} ${group.suite}`}
              data-phi-wrapper-suite-action="true"
            >
              {registryLoading ? <CircularProgress size={16} /> : resourceUi.install}
            </Button>
          )
        return {
          rowKey: group.suite,
          id: group.suite,
          icon: (
            <WrapperResourceIcon
              icon={officialWrapperGroupIcon(resolved.choices)}
              tier={group.category || group.categoryLabel}
            />
          ),
          title: officialWrapperGroupTitle(group, resolved.choices),
          summary: '',
          metadata: group.categoryLabel,
          details: officialWrapperGroupRowDetails(group),
          action
        }
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      language,
      page?.items,
      registryChoices,
      registryLoading,
      renderPendingGroupAction,
      renderSuiteAction,
      suiteToolsBySuite
    ]
  )

  const isRefreshing = loading || registryLoading
  return (
    <CatalogBrowseLayout
      title={wrapperCopy.wrapperGroups}
      closeLabel={wrapperCopy.closeCatalog}
      groups={categories}
      selectedGroupId={selectedCategory}
      onGroupChange={onCategoryChange}
      query={query}
      onQueryChange={onQueryChange}
      searchLabel={wrapperCopy.searchWrapperGroups}
      onClose={onClose}
      busy={busy}
      loading={isRefreshing}
      refreshLabel={isRefreshing ? resourceUi.loading : resourceUi.refresh}
      onRefresh={onRefresh}
      page={Math.max(0, (page?.page ?? 1) - 1)}
      rowsPerPage={rowsPerPage}
      actions={actions}
      footer={
        page ? (
          <CatalogPagination
            count={page.total}
            page={Math.max(0, page.page - 1)}
            rowsPerPage={rowsPerPage}
            onPageChange={onPageChange}
            onRowsPerPageChange={onRowsPerPageChange}
          />
        ) : null
      }
    >
      {feedback}
      <CatalogResultsTable
        label={wrapperCopy.wrapperGroupList}
        nameLabel={wrapperCopy.wrapperGroups}
        metadataLabel={wrapperCopy.category}
        detailsLabel={wrapperCopy.tools}
        rowAttribute="data-phi-wrapper-catalog-group"
        loading={loading && !page}
        onOpen={handleOpenRow}
        rows={rows}
      />
      {!loading && !page?.items.length ? (
        <Typography color="text.secondary" sx={{ py: 4 }}>
          {wrapperCopy.noWrapperGroups}
        </Typography>
      ) : null}
    </CatalogBrowseLayout>
  )
})

export const OfficialWrapperCatalog = safeMemo(function OfficialWrapperCatalog({
  open,
  resetEpoch = 0,
  api,
  registryChoices,
  registryLoading,
  busy,
  onRefreshRegistry,
  onMissingRegistryEntry,
  actions,
  feedback,
  renderSuiteAction,
  onInstallSuite,
  onUnavailable,
  onClose
}: {
  open: boolean
  resetEpoch?: number
  api: OfficialWrapperCatalogApi
  registryChoices: readonly WrapperCatalogChoice[]
  registryLoading: boolean
  busy: boolean
  onRefreshRegistry?: () => void
  onMissingRegistryEntry?: () => void
  actions?: React.ReactNode
  feedback?: React.ReactNode
  renderSuiteAction: (
    suite: string,
    choices: readonly OfficialWrapperToolChoice[]
  ) => React.ReactNode
  onInstallSuite?: (
    suite: string,
    choices: readonly OfficialWrapperToolChoice[]
  ) => Promise<void> | void
  onUnavailable: () => void
  onClose: () => void
}): React.JSX.Element {
  const [groupsPage, setGroupsPage] = useState<PhiWrapperGroupsPage>()
  const [cachedGroupPages, setCachedGroupPages] = useState<Record<string, PhiWrapperGroupsPage>>({})
  const [refreshRevision, setRefreshRevision] = useState(0)
  const [groupQuery, setGroupQuery] = useState('')
  const [categoryId, setCategoryId] = useState('all')
  const [groupPage, setGroupPage] = useState(0)
  const [groupPageSize, setGroupPageSize] = useState(CATALOG_DEFAULT_PAGE_SIZE)
  const [selectedSuite, setSelectedSuite] = useState<string>()
  const [selectedGroup, setSelectedGroup] = useState<PhiWrapperCatalogGroup>()
  const [suiteTools, setSuiteTools] = useState<PhiWrapperCatalogTool[]>()
  const [suiteToolsBySuite, setSuiteToolsBySuite] = useState<
    Record<string, PhiWrapperCatalogTool[]>
  >({})
  const [prefetchSettledSuites, setPrefetchSettledSuites] = useState<Set<string>>(() => new Set())
  const [prefetchSession, setPrefetchSession] = useState(0)
  const inFlightPrefetchSuitesRef = useRef<Set<string>>(new Set())
  const resolvingSuitesRef = useRef<Set<string>>(new Set())
  const prefetchEpochRef = useRef(0)
  const [resolvingSuites, setResolvingSuites] = useState<Set<string>>(() => new Set())
  const [toolQuery, setToolQuery] = useState('')
  const [selectedToolId, setSelectedToolId] = useState<string>()
  const [suiteDetail, setSuiteDetail] = useState<PhiWrapperCatalogDetail>()
  const [groupsLoading, setGroupsLoading] = useState(true)
  const [toolsLoading, setToolsLoading] = useState(false)
  const [detailLoading, setDetailLoading] = useState(false)
  const [wasOpen, setWasOpen] = useState(open)
  const [lastResetEpoch, setLastResetEpoch] = useState(resetEpoch)
  const shouldReset = shouldResetOfficialWrapperCatalog({
    open,
    wasOpen,
    resetEpoch,
    lastResetEpoch
  })
  if (open !== wasOpen) setWasOpen(open)
  if (resetEpoch !== lastResetEpoch) setLastResetEpoch(resetEpoch)
  if (shouldReset) {
    setPrefetchSession((value) => value + 1)
    setPrefetchSettledSuites(new Set())
    setResolvingSuites(new Set())
    setSelectedSuite(undefined)
    setSelectedGroup(undefined)
    setSuiteTools(undefined)
    setSelectedToolId(undefined)
    setSuiteDetail(undefined)
    setToolQuery('')
    setToolsLoading(false)
    setDetailLoading(false)
    setGroupQuery('')
    setCategoryId('all')
    setGroupPage(0)
    setGroupPageSize(CATALOG_DEFAULT_PAGE_SIZE)
  }
  const groupQueryKey = `${refreshRevision}\u0000${categoryId}\u0000${groupQuery.trim()}\u0000${groupPage}\u0000${groupPageSize}`
  const cachedGroupsPage = cachedGroupPages[groupQueryKey]

  useEffect(() => {
    if (!open || selectedSuite || cachedGroupsPage) return undefined
    let active = true
    void loadOfficialWrapperGroups(
      api,
      officialWrapperGroupsQuery(groupQuery, categoryId, groupPage, groupPageSize)
    ).then((result) => {
      if (!active) return
      if (result.source === 'fallback') return onUnavailable()
      setGroupsPage(result.data)
      setCachedGroupPages((current) => ({ ...current, [groupQueryKey]: result.data }))
      setGroupsLoading(false)
    })
    return () => {
      active = false
    }
  }, [
    api,
    cachedGroupsPage,
    categoryId,
    groupPage,
    groupPageSize,
    groupQuery,
    groupQueryKey,
    onUnavailable,
    open,
    selectedSuite
  ])

  const activeGroupsPage = cachedGroupsPage ?? groupsPage

  useEffect(() => {
    prefetchEpochRef.current += 1
    inFlightPrefetchSuitesRef.current.clear()
    resolvingSuitesRef.current.clear()
    return () => {
      prefetchEpochRef.current += 1
      inFlightPrefetchSuitesRef.current.clear()
      resolvingSuitesRef.current.clear()
    }
  }, [open, prefetchSession])

  useEffect(() => {
    if (
      !open ||
      selectedSuite ||
      registryLoading ||
      !activeGroupsPage ||
      !api.listOfficialWrapperTools
    ) {
      return
    }
    const pendingSuites = activeGroupsPage.items
      .filter(
        (group) =>
          !suiteToolsBySuite[group.suite] &&
          !prefetchSettledSuites.has(group.suite) &&
          !inFlightPrefetchSuitesRef.current.has(group.suite) &&
          !officialWrapperGroupChoices(group, registryChoices, undefined).authoritative
      )
      .map((group) => group.suite)
    if (pendingSuites.length === 0) return

    const epoch = prefetchEpochRef.current
    for (const suite of pendingSuites) inFlightPrefetchSuitesRef.current.add(suite)
    let cursor = 0
    const worker = async (): Promise<void> => {
      while (prefetchEpochRef.current === epoch && cursor < pendingSuites.length) {
        const suite = pendingSuites[cursor++]!
        try {
          const result = await loadOfficialWrapperSuiteTools(api, suite)
          if (prefetchEpochRef.current !== epoch) continue
          if (result.source === 'official') {
            setSuiteToolsBySuite((current) =>
              current[suite] ? current : { ...current, [suite]: result.data }
            )
          }
          setPrefetchSettledSuites((current) => {
            if (current.has(suite)) return current
            const next = new Set(current)
            next.add(suite)
            return next
          })
        } finally {
          if (prefetchEpochRef.current === epoch) {
            inFlightPrefetchSuitesRef.current.delete(suite)
          }
        }
      }
    }
    void Promise.all(
      Array.from({ length: Math.min(GROUP_PREFETCH_CONCURRENCY, pendingSuites.length) }, () =>
        worker()
      )
    )
  }, [
    activeGroupsPage,
    api,
    open,
    prefetchSettledSuites,
    registryChoices,
    registryLoading,
    selectedSuite,
    suiteToolsBySuite
  ])

  useEffect(() => {
    if (!open || !selectedSuite || suiteTools) return undefined
    let active = true
    void loadOfficialWrapperSuiteTools(api, selectedSuite).then((result) => {
      if (!active) return
      if (result.source === 'fallback') return onUnavailable()
      const firstToolId = officialWrapperDefaultToolId(result.data)
      setSuiteToolsBySuite((current) => ({ ...current, [selectedSuite]: result.data }))
      setSuiteTools(result.data)
      setToolsLoading(false)
      setSuiteDetail(undefined)
      setSelectedToolId(firstToolId)
      setDetailLoading(Boolean(firstToolId))
    })
    return () => {
      active = false
    }
  }, [api, onUnavailable, open, selectedSuite, suiteTools])

  useEffect(() => {
    if (!open || !selectedSuite || !selectedToolId) return undefined
    let active = true
    void loadOfficialWrapperDetail(api, selectedToolId).then((result) => {
      if (!active) return
      if (result.source === 'fallback') return onUnavailable()
      setSuiteDetail(result.data)
      setDetailLoading(false)
    })
    return () => {
      active = false
    }
  }, [api, onUnavailable, open, selectedSuite, selectedToolId])

  const toolChoices = useMemo(
    () => officialWrapperToolChoices(suiteTools ?? [], registryChoices),
    [registryChoices, suiteTools]
  )

  const hasMissingRegistryEntry = useMemo(() => {
    if (registryLoading || !open) return false
    if (toolChoices.some(({ choice }) => !choice.installed && !choice.registryEntry)) return true
    for (const group of activeGroupsPage?.items ?? []) {
      const resolved = officialWrapperGroupChoices(
        group,
        registryChoices,
        suiteToolsBySuite[group.suite]
      ).choices
      if (resolved?.some(({ choice }) => !choice.installed && !choice.registryEntry)) return true
    }
    return false
  }, [
    activeGroupsPage?.items,
    open,
    registryChoices,
    registryLoading,
    suiteToolsBySuite,
    toolChoices
  ])

  useEffect(() => {
    if (hasMissingRegistryEntry) onMissingRegistryEntry?.()
  }, [hasMissingRegistryEntry, onMissingRegistryEntry])

  const installPendingGroup = useCallback(
    async (group: PhiWrapperCatalogGroup): Promise<void> => {
      if (
        !open ||
        !onInstallSuite ||
        !api.listOfficialWrapperTools ||
        resolvingSuitesRef.current.has(group.suite) ||
        resolvingSuites.has(group.suite)
      ) {
        return
      }
      const epoch = prefetchEpochRef.current
      resolvingSuitesRef.current.add(group.suite)
      setResolvingSuites((current) => new Set(current).add(group.suite))
      try {
        const result = await loadOfficialWrapperSuiteTools(api, group.suite)
        if (prefetchEpochRef.current !== epoch) return
        if (result.source === 'fallback') {
          onUnavailable()
          return
        }
        setSuiteToolsBySuite((current) => ({ ...current, [group.suite]: result.data }))
        const resolved = officialWrapperToolChoices(result.data, registryChoices)
        if (prefetchEpochRef.current !== epoch) return
        if (resolved.length > 0) await onInstallSuite(group.suite, resolved)
      } finally {
        resolvingSuitesRef.current.delete(group.suite)
        if (prefetchEpochRef.current === epoch) {
          setResolvingSuites((current) => {
            if (!current.has(group.suite)) return current
            const next = new Set(current)
            next.delete(group.suite)
            return next
          })
        }
      }
    },
    [api, onInstallSuite, onUnavailable, open, registryChoices, resolvingSuites]
  )

  const selectedGroupFallbackChoices = useMemo(
    () =>
      selectedGroup
        ? officialWrapperGroupChoices(selectedGroup, registryChoices, suiteTools).choices
        : undefined,
    [registryChoices, selectedGroup, suiteTools]
  )

  const resetSuite = useCallback((): void => {
    setSelectedSuite(undefined)
    setSelectedGroup(undefined)
    setSuiteTools(undefined)
    setSelectedToolId(undefined)
    setSuiteDetail(undefined)
    setToolQuery('')
    setToolsLoading(false)
    setDetailLoading(false)
  }, [])

  const renderPendingGroupAction = useCallback(
    (group: PhiWrapperCatalogGroup): React.ReactNode => {
      const resolving = resolvingSuites.has(group.suite)
      const prefetching =
        Boolean(api.listOfficialWrapperTools) &&
        !suiteToolsBySuite[group.suite] &&
        !prefetchSettledSuites.has(group.suite)
      const canResolve = Boolean(onInstallSuite && api.listOfficialWrapperTools)
      return (
        <Button
          size="small"
          variant="contained"
          disabled={busy || registryLoading || resolving || prefetching || !canResolve}
          onClick={() => void installPendingGroup(group)}
          aria-label={`${resourceUi.install} ${group.suite}`}
          data-phi-wrapper-suite-action="true"
        >
          {registryLoading || resolving ? <CircularProgress size={16} /> : resourceUi.install}
        </Button>
      )
    },
    [
      api.listOfficialWrapperTools,
      busy,
      installPendingGroup,
      onInstallSuite,
      prefetchSettledSuites,
      registryLoading,
      resolvingSuites,
      suiteToolsBySuite
    ]
  )

  const handleCategoryChange = useCallback((id: string): void => {
    setGroupsLoading(true)
    setCategoryId(id)
    setGroupPage(0)
  }, [])

  const handleQueryChange = useCallback((value: string): void => {
    setGroupsLoading(true)
    setGroupQuery(value)
    setGroupPage(0)
  }, [])

  const handlePageChange = useCallback((nextPage: number): void => {
    setGroupsLoading(true)
    setGroupPage(nextPage)
  }, [])

  const handleRowsPerPageChange = useCallback((size: number): void => {
    setGroupsLoading(true)
    setGroupPageSize(size)
    setGroupPage(0)
  }, [])

  const handleOpenGroup = useCallback(
    (group: PhiWrapperCatalogGroup): void => {
      const cached = suiteToolsBySuite[group.suite]
      const firstToolId = cached ? officialWrapperDefaultToolId(cached) : undefined
      setSelectedGroup(group)
      setSuiteTools(cached)
      setSelectedToolId(firstToolId)
      setSuiteDetail(undefined)
      setToolQuery('')
      setDetailLoading(Boolean(firstToolId))
      setToolsLoading(!cached)
      setSelectedSuite(group.suite)
    },
    [suiteToolsBySuite]
  )

  if (selectedSuite) {
    return (
      <OfficialWrapperSuiteSplitView
        suite={selectedSuite}
        choices={toolChoices}
        fallbackChoices={selectedGroupFallbackChoices}
        selectedToolId={selectedToolId}
        detail={suiteDetail}
        query={toolQuery}
        loading={registryLoading || toolsLoading}
        detailLoading={detailLoading}
        busy={busy}
        feedback={feedback}
        renderSuiteAction={renderSuiteAction}
        onQueryChange={setToolQuery}
        onSelect={(id) => {
          if (id === selectedToolId) return
          setSuiteDetail(undefined)
          setDetailLoading(true)
          setSelectedToolId(id)
        }}
        onBack={resetSuite}
        onClose={onClose}
      />
    )
  }
  return (
    <OfficialWrapperGroupsView
      page={activeGroupsPage}
      categoryId={categoryId}
      query={groupQuery}
      loading={cachedGroupsPage ? false : groupsLoading}
      busy={busy}
      rowsPerPage={groupPageSize}
      registryChoices={registryChoices}
      registryLoading={registryLoading}
      suiteToolsBySuite={suiteToolsBySuite}
      actions={actions}
      feedback={feedback}
      renderSuiteAction={renderSuiteAction}
      renderPendingGroupAction={renderPendingGroupAction}
      onCategoryChange={handleCategoryChange}
      onQueryChange={handleQueryChange}
      onPageChange={handlePageChange}
      onRowsPerPageChange={handleRowsPerPageChange}
      onRefresh={() => {
        prefetchEpochRef.current += 1
        inFlightPrefetchSuitesRef.current.clear()
        resolvingSuitesRef.current.clear()
        setResolvingSuites(new Set())
        setGroupsLoading(true)
        setCachedGroupPages({})
        setPrefetchSettledSuites(new Set())
        setSuiteToolsBySuite({})
        setRefreshRevision((value) => value + 1)
        onRefreshRegistry?.()
      }}
      onOpen={handleOpenGroup}
      onClose={onClose}
    />
  )
})
