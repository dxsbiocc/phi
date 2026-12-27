import { useUiLanguage } from '../../../lib/i18n'
import { useAppSnackbarMessage } from '../../../lib/appSnackbar'
import { wrapperCopy } from '../lib/wrapperCopy'
import { resourceUi } from '../../../lib/resourceUi'
import {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject
} from 'react'
import { Box, Button, CircularProgress, List, Stack, Tooltip, Typography } from '@mui/material'
import type { WrapperCompositionCatalogItem } from '../../../../../shared/wrapperCompositionManifestTypes'
import { CatalogSidebar } from '../../../components/CatalogSidebar'
import { CatalogResourceRow } from '../../../components/CatalogResourceRow'
import { DiscoverButton } from '../../../components/DiscoverButton'
import { SidebarAccordionGroup } from '../../../components/SidebarAccordionGroup'
import { useSidebarExpandedBodyMaxHeight } from '../../../lib/useSidebarExpandedBodyMaxHeight'
import {
  createTrustedDialogRequestCoordinator,
  type TrustedOverlayRequest
} from '../../../lib/trustedOverlayRequests'
import { filterWrappers, selectedWrappers, visibleWrapperTier } from '../lib/wrapperSidebar'
import { groupWrapperPackages, type WrapperPackageGroup } from '../lib/wrapperFamily'
import { parseWrapperCompositionId, wrapperTierLabel } from '../lib/wrapperView'
import { useWrapperRemoval } from '../hooks/useWrapperRemoval'
import { useWrapperUpdates } from '../hooks/useWrapperUpdates'
import type { SnackbarSeverity } from '../../../components/AppSnackbarCard'
import { WrapperCatalogDialog } from './WrapperCatalogDialog'
import { WrapperRemovalDialog } from './WrapperRemovalDialog'
import { WrapperResourceIcon } from './WrapperResourceIcon'
import { WrapperSuiteRemovalDialog } from './WrapperSuiteRemovalDialog'

export interface WrapperSidebarProps {
  visible?: boolean
  catalog: WrapperCompositionCatalogItem[]
  selectedId: string | null
  isLoading: boolean
  sidebarWidth?: number | string
  busyPackageId?: string | null
  onSelect: (entry: WrapperCompositionCatalogItem) => void
  onRefresh: () => Promise<void> | void
  onSetPackageEnabled?: (packageId: string, enabled: boolean) => Promise<boolean | void> | void
  /** App-level notice presenter; removal failures use it instead of an inline sidebar alert. */
  onNotify?: (message: string, severity?: SnackbarSeverity) => void
  showUpdatesOnly?: boolean
  onShowUpdatesOnlyChange?: (value: boolean) => void
  requestTrustedOverlay?: TrustedOverlayRequest
  cancelTrustedOverlay?: (key: string) => void
}

/** Groups tool families by the `<provider>/<tier>/...` id convention of their wrappers. */
const TIER_ORDER = ['workflows', 'subworkflows', 'modules'] as const
const TIER_ORDER_RANK = new Map<string, number>(TIER_ORDER.map((tier, index) => [tier, index]))

function groupByTier(
  packages: WrapperPackageGroup[]
): Array<{ tier: string; packages: WrapperPackageGroup[] }> {
  const byTier = new Map<string, WrapperPackageGroup[]>()
  // Seed every known tier up front so one with no wrappers yet still shows up as an
  // empty group rather than disappearing from the sidebar entirely.
  for (const tier of TIER_ORDER) {
    byTier.set(tier, [])
  }
  for (let i = 0; i < packages.length; i += 1) {
    const group = packages[i]!
    const key = group.tier || '其他'
    const bucket = byTier.get(key)
    if (bucket) bucket.push(group)
    else byTier.set(key, [group])
  }
  const sortedKeys = [...byTier.keys()].sort((a, b) => {
    const ia = TIER_ORDER_RANK.get(a)
    const ib = TIER_ORDER_RANK.get(b)
    if (ia === undefined && ib === undefined) return a < b ? -1 : a > b ? 1 : 0
    if (ia === undefined) return 1
    if (ib === undefined) return -1
    return ia - ib
  })
  return sortedKeys.map((tier) => ({ tier, packages: byTier.get(tier) ?? [] }))
}

const DEFAULT_VISIBLE_ENTRY_COUNT = 20
const LOAD_MORE_STEP = 20

/**
 * An invisible row observed against `rootRef` — the currently expanded tier
 * group's own scrollable body. Crossing into view triggers the next page;
 * MUI's `rootMargin` pre-fires slightly before it's actually visible so the
 * next batch is ready before the user hits bottom.
 */
function LoadMoreSentinel({
  rootRef,
  tier,
  totalCount,
  remainingCount,
  onLoadMore
}: {
  rootRef: RefObject<HTMLDivElement | null>
  tier: string
  totalCount: number
  remainingCount: number
  onLoadMore: (tier: string, totalCount: number) => void
}): React.JSX.Element {
  useUiLanguage()
  const sentinelRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    const node = sentinelRef.current
    if (!node) return undefined
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) onLoadMore(tier, totalCount)
      },
      { root: rootRef.current, rootMargin: '160px' }
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [onLoadMore, rootRef, tier, totalCount])

  return (
    <Box
      ref={sentinelRef}
      sx={{ display: 'flex', justifyContent: 'center', py: 1, WebkitAppRegion: 'no-drag' }}
    >
      <Typography variant="caption" color="text.disabled">
        {wrapperCopy.loadMore(remainingCount)}
      </Typography>
    </Box>
  )
}

const WrapperTierGroupAccordion = memo(function WrapperTierGroupAccordion({
  tier,
  packages,
  selectedId,
  visibleCount,
  expanded,
  sidebarVisible,
  groupIndex,
  expandedBodyMaxHeight,
  onExpandedChange,
  onSelect,
  onLoadMore,
  busyPackageId,
  busyReason,
  updatingAll = false,
  updatablePackageIds,
  onSetGroupEnabled,
  onRemoveGroup
}: {
  tier: string
  packages: WrapperPackageGroup[]
  selectedId: string | null
  visibleCount: number
  expanded: boolean
  sidebarVisible: boolean
  groupIndex: number
  expandedBodyMaxHeight: number
  onExpandedChange: (tier: string, expanded: boolean) => void
  onSelect: (entry: WrapperCompositionCatalogItem) => void
  onLoadMore: (tier: string, totalCount: number) => void
  busyPackageId?: string | null
  busyReason?: string
  updatingAll?: boolean
  updatablePackageIds?: ReadonlySet<string>
  onSetGroupEnabled?: (
    group: WrapperPackageGroup,
    enabled: boolean
  ) => Promise<boolean | void> | void
  onRemoveGroup?: (group: WrapperPackageGroup) => Promise<void>
}): React.JSX.Element {
  useUiLanguage()
  const detailsRef = useRef<HTMLDivElement | null>(null)

  // Pagination must never hide the currently selected wrapper — if it's
  // further down than the default page (e.g. its tab was reopened from
  // elsewhere), reveal up through it regardless of how much has loaded in.
  const selectedIndex = selectedId
    ? packages.findIndex((group) =>
        group.hasMember
          ? group.hasMember(selectedId)
          : group.members.some((entry) => entry.id === selectedId)
      )
    : -1
  const effectiveVisibleCount = Math.max(visibleCount, selectedIndex + 1)
  const visiblePackages = packages.slice(0, effectiveVisibleCount)
  const remainingCount = packages.length - visiblePackages.length

  return (
    // Only one tier group is expanded at a time, and none of the three
    // headers ever move — the sidebar's outer list does not scroll at
    // all. The expanded group's own body is capped at a plain, measured
    // `max-height` (see useExpandedBodyMaxHeight) with its own
    // `overflow-y: auto`, so scrolling happens strictly inside that one
    // box. This is deliberately NOT a flexbox/Collapse-internals trick —
    // that fought MUI's own height animation and made content vanish.
    <SidebarAccordionGroup
      expanded={expanded}
      onExpandedChange={(isExpanded) => onExpandedChange(tier, isExpanded)}
      title={wrapperTierLabel(tier)}
      count={packages.length}
      expandedBodyMaxHeight={expandedBodyMaxHeight}
      detailsRef={detailsRef}
      animatedList
      animatedListResetKey={sidebarVisible ? 'open' : 'hidden'}
      animatedListDisabled={!sidebarVisible}
      animatedListGroupIndex={groupIndex}
    >
      {packages.length === 0 ? (
        <Box sx={{ px: 2, py: 1.5 }}>
          <Typography variant="body2" color="text.disabled">
            {wrapperCopy.emptyTier(wrapperTierLabel(tier))}
          </Typography>
        </Box>
      ) : null}
      {visiblePackages.map((group) => {
        const lead = group.members[0]
        const { provider } = parseWrapperCompositionId(lead.id)
        const detail = `${provider} · ${wrapperCopy.toolCount(group.members.length)}`
        const groupBusy = Boolean(
          updatingAll ||
          (busyPackageId &&
            (busyPackageId === group.key || group.packageIds.includes(busyPackageId)))
        )
        const groupHasUpdate = Boolean(
          updatablePackageIds && group.packageIds.some((id) => updatablePackageIds.has(id))
        )
        return (
          <CatalogResourceRow
            key={group.key}
            id={group.key}
            resource="wrappers"
            label={group.name}
            enabled={group.enabled}
            selected={
              group.hasMember
                ? group.hasMember(selectedId)
                : group.members.some((entry) => entry.id === selectedId)
            }
            busy={groupBusy}
            onSelect={() => onSelect(group.open(selectedId))}
            disabledReason={
              busyPackageId && !groupBusy
                ? busyReason
                : group.managed
                  ? undefined
                  : wrapperCopy.customAlwaysAvailable
            }
            onEnabledChange={
              onSetGroupEnabled && group.managed
                ? (enabled) => onSetGroupEnabled(group, enabled)
                : undefined
            }
            onRemove={onRemoveGroup && group.managed ? () => onRemoveGroup(group) : undefined}
            icon={
              <WrapperResourceIcon
                icon={lead.icon}
                tier={group.tier}
                size={32}
                fallbackSize={18}
                borderRadius={1.25}
                enabled={group.enabled}
              />
            }
          >
            <Box sx={{ minWidth: 0, flex: 1 }}>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0 }}>
                <Typography
                  noWrap
                  title={group.name}
                  sx={{
                    fontFamily: 'var(--font-mono)',
                    fontSize: '0.875rem',
                    fontWeight: 600,
                    lineHeight: 1.25,
                    minWidth: 0
                  }}
                >
                  {group.name}
                </Typography>
                {groupHasUpdate ? (
                  <Tooltip title={wrapperCopy.updateBadge}>
                    <Box
                      component="span"
                      aria-label={wrapperCopy.updateBadge}
                      data-phi-wrapper-update-dot={group.key}
                      sx={{
                        width: 7,
                        height: 7,
                        borderRadius: '50%',
                        bgcolor: 'primary.main',
                        flexShrink: 0
                      }}
                    />
                  </Tooltip>
                ) : null}
              </Box>
              <Typography
                noWrap
                title={detail}
                color="text.secondary"
                sx={{ mt: 0.25, fontSize: '0.75rem', lineHeight: 1.25 }}
              >
                {detail}
              </Typography>
            </Box>
          </CatalogResourceRow>
        )
      })}
      {remainingCount > 0 ? (
        <LoadMoreSentinel
          rootRef={detailsRef}
          tier={tier}
          totalCount={packages.length}
          remainingCount={remainingCount}
          onLoadMore={onLoadMore}
        />
      ) : null}
    </SidebarAccordionGroup>
  )
})

export const WrapperSidebar = memo(function WrapperSidebar({
  visible = true,
  catalog,
  selectedId,
  isLoading,
  sidebarWidth = '100%',
  onSelect,
  onRefresh,
  onSetPackageEnabled,
  busyPackageId,
  onNotify,
  showUpdatesOnly: controlledUpdatesOnly,
  onShowUpdatesOnlyChange,
  requestTrustedOverlay,
  cancelTrustedOverlay
}: WrapperSidebarProps): React.JSX.Element {
  useUiLanguage()
  const removal = useWrapperRemoval(onRefresh, onNotify)
  const wrapperUpdates = useWrapperUpdates(onRefresh, onNotify)
  const [uncontrolledUpdatesOnly, setUncontrolledUpdatesOnly] = useState(false)
  const showUpdatesOnly = controlledUpdatesOnly ?? uncontrolledUpdatesOnly
  const setShowUpdatesOnly = useCallback(
    (next: boolean): void => {
      if (onShowUpdatesOnlyChange) onShowUpdatesOnlyChange(next)
      else setUncontrolledUpdatesOnly(next)
    },
    [onShowUpdatesOnlyChange]
  )
  const updatablePackageIds = useMemo(
    () => new Set(wrapperUpdates.updates.map((item) => item.id)),
    [wrapperUpdates.updates]
  )
  const [busyGroupKey, setBusyGroupKey] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const deferredQuery = useDeferredValue(query)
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
  useEffect(() => () => catalogDialogs.dispose(), [catalogDialogs])
  if (!visible && (catalogOpen || catalogPending)) {
    setCatalogOpen(false)
    setCatalogPending(false)
  }
  useLayoutEffect(() => {
    if (!visible) catalogDialogs.cancel('wrapper-sidebar-catalog')
  }, [visible, catalogDialogs])
  const openCatalog = (): void => {
    if (!visible) return
    catalogDialogs.cancel('wrapper-sidebar-catalog')
    setCatalogPending(true)
    catalogDialogs.request('wrapper-sidebar-catalog', () => {
      setCatalogPending(false)
      setCatalogOpen(true)
    })
  }
  const chosenCatalog = useMemo(() => selectedWrappers(catalog), [catalog])
  const chosenPackages = useMemo(() => groupWrapperPackages(chosenCatalog), [chosenCatalog])
  const hasActiveFilter = Boolean(deferredQuery.trim()) || showUpdatesOnly
  const filteredCatalog = useMemo(() => {
    if (!hasActiveFilter) return chosenCatalog
    const byQuery = deferredQuery.trim()
      ? filterWrappers(chosenCatalog, deferredQuery)
      : chosenCatalog
    if (!showUpdatesOnly) return byQuery
    return byQuery.filter((entry) =>
      Boolean(entry.packageId && updatablePackageIds.has(entry.packageId))
    )
  }, [chosenCatalog, deferredQuery, hasActiveFilter, showUpdatesOnly, updatablePackageIds])
  const groups = useMemo(() => {
    const targetPackages = hasActiveFilter ? groupWrapperPackages(filteredCatalog) : chosenPackages
    const grouped = groupByTier(targetPackages)
    return hasActiveFilter ? grouped.filter((group) => group.packages.length > 0) : grouped
  }, [chosenPackages, filteredCatalog, hasActiveFilter])
  const [visibleCounts, setVisibleCounts] = useState<Record<string, number>>({})
  const listRef = useRef<HTMLUListElement | null>(null)
  const selectedTier = selectedId ? parseWrapperCompositionId(selectedId).tier : null

  const [manualExpandedTier, setManualExpandedTier] = useState<string | null | undefined>(undefined)
  const [trackedSelectedTier, setTrackedSelectedTier] = useState(selectedTier)
  if (selectedTier !== trackedSelectedTier) {
    setTrackedSelectedTier(selectedTier)
    if (selectedTier) setManualExpandedTier(selectedTier)
  }

  const expandedTier =
    manualExpandedTier !== undefined
      ? manualExpandedTier
      : (selectedTier ?? groups[0]?.tier ?? null)

  const effectiveUpdateCount = wrapperUpdates.updates.length
  useEffect(() => {
    if (showUpdatesOnly && effectiveUpdateCount === 0 && !wrapperUpdates.updatingAll) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- Auto-reset the updates-only filter when the last pending update clears.
      setShowUpdatesOnly(false)
    }
  }, [showUpdatesOnly, effectiveUpdateCount, wrapperUpdates.updatingAll, setShowUpdatesOnly])
  const visibleTier = visibleWrapperTier(
    groups,
    expandedTier,
    showUpdatesOnly && !deferredQuery.trim() ? 'updates' : deferredQuery
  )
  const expandedBodyMaxHeight = useSidebarExpandedBodyMaxHeight(listRef, groups.length, visible)

  const handleLoadMore = useCallback((tier: string, totalCount: number): void => {
    setVisibleCounts((counts) => ({
      ...counts,
      [tier]: Math.min((counts[tier] ?? DEFAULT_VISIBLE_ENTRY_COUNT) + LOAD_MORE_STEP, totalCount)
    }))
  }, [])

  const handleExpandedChange = useCallback((tier: string, isExpanded: boolean): void => {
    setManualExpandedTier(isExpanded ? tier : null)
  }, [])

  const handleSetGroupEnabled = useCallback(
    async (group: WrapperPackageGroup, enabled: boolean): Promise<boolean> => {
      if (!onSetPackageEnabled || group.packageIds.length === 0) return false
      if (group.packageIds.length === 1) {
        return (await onSetPackageEnabled(group.packageIds[0], enabled)) !== false
      }
      setBusyGroupKey(group.key)
      try {
        for (const packageId of group.packageIds) {
          const ok = await onSetPackageEnabled(packageId, enabled)
          if (ok === false) return false
        }
        return true
      } finally {
        setBusyGroupKey(null)
      }
    },
    [onSetPackageEnabled]
  )

  const handleRemoveGroup = useCallback(
    (group: WrapperPackageGroup): Promise<void> =>
      removal.requestGroup(group.key, group.name, group.packageIds),
    [removal]
  )

  useAppSnackbarMessage(!onNotify ? removal.error : null, 'error', removal.clearError)

  const summaryText = wrapperCopy.sidebarSummary(
    chosenPackages.length,
    chosenPackages.filter((group) => group.enabled).length
  )
  const showUpdatesCard = effectiveUpdateCount > 0 || showUpdatesOnly

  return (
    <CatalogSidebar
      title={resourceUi.wrappers}
      resource="wrappers"
      width={sidebarWidth}
      query={query}
      onQueryChange={setQuery}
      searchPlaceholder={wrapperCopy.searchWrappers}
      summary={showUpdatesCard ? null : summaryText}
      action={<DiscoverButton expanded={catalogOpen} onClick={openCatalog} />}
    >
      {showUpdatesCard ? (
        <Box
          data-phi-wrapper-updates-banner="true"
          sx={{
            mt: 1,
            px: 1.25,
            py: 0.875,
            borderRadius: 1.5,
            border: 1,
            borderColor: 'divider',
            bgcolor: (theme) =>
              theme.palette.mode === 'dark' ? 'rgba(0, 155, 125, 0.12)' : 'rgba(0, 155, 125, 0.06)',
            flexShrink: 0,
            WebkitAppRegion: 'no-drag'
          }}
        >
          <Stack
            direction="row"
            spacing={0.5}
            sx={{ alignItems: 'center', mb: 0.75, minWidth: 0, flexWrap: 'nowrap' }}
          >
            <Typography variant="caption" color="text.secondary" noWrap>
              {summaryText}
            </Typography>
            <Typography variant="caption" color="text.disabled" aria-hidden="true">
              ·
            </Typography>
            <Typography
              variant="caption"
              noWrap
              sx={{
                fontWeight: 600,
                color: effectiveUpdateCount > 0 ? 'primary.main' : 'text.secondary'
              }}
            >
              {effectiveUpdateCount > 0
                ? wrapperCopy.updatesAvailableBanner(effectiveUpdateCount)
                : wrapperCopy.noUpdatesPending}
            </Typography>
          </Stack>
          <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center', width: '100%' }}>
            <Button
              size="small"
              variant={showUpdatesOnly ? 'contained' : 'outlined'}
              onClick={() => setShowUpdatesOnly(!showUpdatesOnly)}
              sx={{
                flex: 1,
                minWidth: 0,
                fontSize: '0.72rem',
                py: 0.25,
                px: 1,
                minHeight: 26,
                textTransform: 'none',
                whiteSpace: 'nowrap'
              }}
            >
              {showUpdatesOnly ? wrapperCopy.showAllWrappers : wrapperCopy.updatesOnlyFilter}
            </Button>
            {effectiveUpdateCount > 0 ? (
              <Button
                size="small"
                variant="contained"
                disabled={wrapperUpdates.updatingAll || Boolean(wrapperUpdates.updatingPackageId)}
                onClick={() =>
                  void wrapperUpdates.updateAll().then((ok) => {
                    if (ok) setShowUpdatesOnly(false)
                  })
                }
                startIcon={
                  wrapperUpdates.updatingAll ? (
                    <CircularProgress size={11} color="inherit" />
                  ) : undefined
                }
                sx={{
                  flex: 1,
                  minWidth: 0,
                  fontSize: '0.72rem',
                  py: 0.25,
                  px: 1,
                  minHeight: 26,
                  textTransform: 'none',
                  whiteSpace: 'nowrap'
                }}
              >
                {wrapperUpdates.updatingAll
                  ? wrapperCopy.updatingAllWrappers
                  : wrapperCopy.updateAllWrappers}
              </Button>
            ) : null}
          </Stack>
        </Box>
      ) : null}
      <List
        ref={listRef}
        disablePadding
        sx={{
          // The outer list itself never scrolls and never moves — all three
          // headers stay exactly where they are. Only the expanded group's
          // own body scrolls, capped at a measured max-height (see
          // useExpandedBodyMaxHeight / WrapperTierGroupAccordion).
          overflow: 'hidden',
          flex: 1,
          minHeight: 0,
          py: 1,
          WebkitAppRegion: 'no-drag'
        }}
      >
        {isLoading && catalog.length === 0 ? (
          <Box sx={{ display: 'flex', justifyContent: 'center', py: 3 }}>
            <CircularProgress size={20} />
          </Box>
        ) : filteredCatalog.length === 0 ? (
          <Box sx={{ px: 1.5, py: 2 }}>
            <Typography variant="body2" color="text.secondary">
              {showUpdatesOnly && effectiveUpdateCount === 0
                ? wrapperCopy.noUpdatesPending
                : query.trim() || showUpdatesOnly
                  ? wrapperCopy.noMatches
                  : wrapperCopy.noWrappers}
            </Typography>
          </Box>
        ) : (
          groups.map((group, groupIndex) => (
            <WrapperTierGroupAccordion
              key={group.tier}
              tier={group.tier}
              packages={group.packages}
              selectedId={selectedId}
              visibleCount={visibleCounts[group.tier] ?? DEFAULT_VISIBLE_ENTRY_COUNT}
              expanded={group.tier === visibleTier}
              sidebarVisible={visible}
              groupIndex={groupIndex}
              expandedBodyMaxHeight={expandedBodyMaxHeight}
              onExpandedChange={handleExpandedChange}
              onSelect={onSelect}
              onLoadMore={handleLoadMore}
              busyPackageId={
                wrapperUpdates.updatingPackageId ?? removal.busyId ?? busyGroupKey ?? busyPackageId
              }
              busyReason={
                wrapperUpdates.updatingPackageId || wrapperUpdates.updatingAll
                  ? wrapperCopy.updatingWrapper
                  : undefined
              }
              updatingAll={wrapperUpdates.updatingAll}
              updatablePackageIds={updatablePackageIds}
              onSetGroupEnabled={onSetPackageEnabled ? handleSetGroupEnabled : undefined}
              onRemoveGroup={handleRemoveGroup}
            />
          ))
        )}
      </List>
      {visible && (
        <WrapperCatalogDialog
          open={catalogOpen}
          catalog={catalog}
          onRefresh={onRefresh}
          onSetPackageEnabled={onSetPackageEnabled}
          onNotify={onNotify}
          onClose={() => {
            catalogDialogs.cancel('wrapper-sidebar-catalog')
            setCatalogPending(false)
            setCatalogOpen(false)
          }}
        />
      )}
      <WrapperRemovalDialog
        target={visible ? removal.pending : null}
        removing={removal.removing}
        onClose={removal.cancel}
        onConfirm={removal.confirm}
      />
      <WrapperSuiteRemovalDialog
        suite={visible && removal.pendingSuite ? removal.pendingSuite.suite : null}
        targets={removal.pendingSuite?.previews ?? []}
        removing={removal.removing}
        onClose={removal.cancel}
        onConfirm={removal.confirmSuite}
      />
    </CatalogSidebar>
  )
})
