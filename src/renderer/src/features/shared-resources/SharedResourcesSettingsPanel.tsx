import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MutableRefObject
} from 'react'
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  MenuItem,
  Stack,
  TextField,
  Typography
} from '@mui/material'
import { formatUserFacingError } from '../../lib/userFacingError'
import {
  LOCAL_RESOURCE_HOST_ID,
  type HostSharedResourceSnapshot,
  type HostStorageProbeResult,
  type ManagedResourceHostSummary,
  type SharedResourceAssetView
} from '../../../../shared/sharedReferenceTypes'
import { PhiIcons } from '../../icons'
import { useUiLanguage } from '../../lib/i18n'
import { HostStoreConfigSection } from './components/HostStoreConfigSection'
import { SharedAssetListSection } from './components/SharedAssetListSection'
import { sharedResourcesCopy } from './lib/sharedResourcesCopy'
import {
  buildHostStoreConfigPayload,
  createHostStoreConfigDraft,
  isHostStoreDraftDirty,
  type HostStoreConfigDraft
} from './lib/sharedResourcesFormat'

const RefreshIcon = PhiIcons.action.refresh
type LocalizedText = () => string
type PatchState = (updater: Partial<PanelState> | ((prev: PanelState) => PanelState)) => void
type InspectHostFn = (
  hostId: string,
  opts?: { refresh?: boolean; syncDraft?: boolean }
) => Promise<void>

interface PanelState {
  hosts: ManagedResourceHostSummary[]
  selectedHostId: string
  hostsLoading: boolean
  hostsError: LocalizedText | null
  snapshot: HostSharedResourceSnapshot | null
  snapshotLoading: boolean
  snapshotRefreshing: boolean
  snapshotError: LocalizedText | null
  draft: HostStoreConfigDraft
  probeResult: HostStorageProbeResult | null
  probing: boolean
  probeError: LocalizedText | null
  saving: boolean
  saveError: LocalizedText | null
  saveNotice: LocalizedText | null
  deletingAssetId: string | null
  deleteError: LocalizedText | null
  deleteNotice: LocalizedText | null
}

function hasSharedResourcesApi(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.api?.sharedResourcesListHosts === 'function' &&
    typeof window.api?.sharedResourcesInspectHost === 'function'
  )
}

function createInitialPanelState(fixedHostId?: string): PanelState {
  const ready = hasSharedResourcesApi()
  return {
    hosts: [],
    selectedHostId: fixedHostId ?? LOCAL_RESOURCE_HOST_ID,
    hostsLoading: ready,
    hostsError: ready ? null : () => sharedResourcesCopy.apiUnavailable,
    snapshot: null,
    snapshotLoading: false,
    snapshotRefreshing: false,
    snapshotError: null,
    draft: createHostStoreConfigDraft(),
    probeResult: null,
    probing: false,
    probeError: null,
    saving: false,
    saveError: null,
    saveNotice: null,
    deletingAssetId: null,
    deleteError: null,
    deleteNotice: null
  }
}

async function runProbeHostStorage(
  hostProfileId: string,
  probeSeqRef: MutableRefObject<number>,
  patch: PatchState
): Promise<void> {
  const seq = ++probeSeqRef.current
  patch({ probing: true, probeError: null })
  try {
    const probeResult = await window.api.sharedResourcesProbeStorage(hostProfileId)
    if (seq === probeSeqRef.current) patch({ probeResult, probing: false })
  } catch (cause) {
    if (seq !== probeSeqRef.current) return
    const msg = formatUserFacingError(cause)
    patch({ probing: false, probeError: () => sharedResourcesCopy.probeFailed(msg) })
  }
}

async function runSaveHostConfig(
  host: ManagedResourceHostSummary,
  draft: HostStoreConfigDraft,
  patch: PatchState,
  inspectHost: InspectHostFn
): Promise<void> {
  const payload = buildHostStoreConfigPayload(draft)
  if (!payload.ok) {
    const reason = payload.reason
    patch({
      saveNotice: null,
      saveError: () =>
        reason === 'missing-writable-root'
          ? sharedResourcesCopy.writableRootRequiredError
          : sharedResourcesCopy.writableRootNotAbsoluteError
    })
    return
  }
  patch({ saving: true, saveError: null, saveNotice: null })
  try {
    const saved = await window.api.sharedResourcesSaveConfig(host.hostProfileId, payload.config)
    let stillSelected = false
    patch((prev) => {
      stillSelected = prev.selectedHostId === host.hostProfileId
      return {
        ...prev,
        saving: false,
        hosts: prev.hosts.map((item) =>
          item.hostProfileId === host.hostProfileId
            ? { ...item, configured: true, config: saved }
            : item
        ),
        ...(stillSelected
          ? {
              draft: createHostStoreConfigDraft(saved),
              saveNotice: () => sharedResourcesCopy.configSaved
            }
          : {})
      }
    })
    if (stillSelected) await inspectHost(host.hostProfileId, { refresh: host.remote })
  } catch (cause) {
    const msg = formatUserFacingError(cause)
    patch((prev) =>
      prev.selectedHostId === host.hostProfileId
        ? { ...prev, saving: false, saveError: () => sharedResourcesCopy.saveConfigFailed(msg) }
        : { ...prev, saving: false }
    )
  }
}

async function runDeleteSharedAsset(
  host: ManagedResourceHostSummary,
  asset: SharedResourceAssetView,
  patch: PatchState,
  inspectHost: InspectHostFn
): Promise<void> {
  patch({ deletingAssetId: asset.assetId, deleteError: null, deleteNotice: null })
  try {
    const res = await window.api.sharedResourcesDeleteAsset(
      host.hostProfileId,
      asset.kind,
      asset.fingerprint
    )
    let stillSelected = false
    patch((prev) => {
      stillSelected = prev.selectedHostId === host.hostProfileId
      return {
        ...prev,
        deletingAssetId: null,
        ...(stillSelected
          ? {
              deleteNotice: res.deleted
                ? () => sharedResourcesCopy.assetDeleted(asset.assetId)
                : null
            }
          : {})
      }
    })
    if (stillSelected) {
      await inspectHost(host.hostProfileId, { refresh: host.remote, syncDraft: false })
    }
  } catch (cause) {
    const msg = formatUserFacingError(cause)
    patch((prev) =>
      prev.selectedHostId === host.hostProfileId
        ? {
            ...prev,
            deletingAssetId: null,
            deleteError: () => sharedResourcesCopy.deleteAssetFailed(msg)
          }
        : { ...prev, deletingAssetId: null }
    )
  }
}

function HostSelectorBar(props: {
  hosts: ManagedResourceHostSummary[]
  selectedHost: ManagedResourceHostSummary | null
  loading: boolean
  refreshing: boolean
  disabled: boolean
  onSelectHost: (hostProfileId: string) => void
  onRefresh: () => void
}): React.JSX.Element {
  useUiLanguage()
  const icon = props.refreshing ? (
    <CircularProgress size={14} color="inherit" />
  ) : (
    <RefreshIcon fontSize="small" />
  )
  return (
    <Stack
      direction={{ xs: 'column', sm: 'row' }}
      spacing={1.25}
      sx={{ alignItems: { sm: 'center' } }}
    >
      <TextField
        select
        size="small"
        label={sharedResourcesCopy.hostSelectorLabel}
        value={props.selectedHost?.hostProfileId ?? ''}
        disabled={props.loading || props.hosts.length === 0}
        onChange={(event) => props.onSelectHost(event.target.value)}
        sx={{ minWidth: { sm: 280 }, flex: 1 }}
      >
        {props.hosts.map((host) => (
          <MenuItem key={host.hostProfileId} value={host.hostProfileId}>
            <Stack direction="row" spacing={1} sx={{ width: '100%', alignItems: 'center' }}>
              <Typography variant="body2" sx={{ flex: 1 }}>
                {host.label}
              </Typography>
              <Chip
                size="small"
                variant="outlined"
                label={
                  host.remote
                    ? sharedResourcesCopy.remoteHostBadge
                    : sharedResourcesCopy.localHostBadge
                }
              />
              <Chip
                size="small"
                color={host.configured ? 'success' : 'default'}
                variant="outlined"
                label={
                  host.configured
                    ? sharedResourcesCopy.configuredBadge
                    : sharedResourcesCopy.unconfiguredBadge
                }
              />
            </Stack>
          </MenuItem>
        ))}
      </TextField>
      <Button
        variant="outlined"
        disabled={props.disabled || !props.selectedHost}
        onClick={props.onRefresh}
        startIcon={icon}
        sx={{ minHeight: 40, flexShrink: 0 }}
      >
        {props.refreshing ? sharedResourcesCopy.refreshing : sharedResourcesCopy.refresh}
      </Button>
    </Stack>
  )
}

function PanelAlerts({ state }: { state: PanelState }): React.JSX.Element {
  useUiLanguage()
  const { hostsError, snapshotError, snapshot } = state
  return (
    <>
      {hostsError ? (
        <Alert severity="error" variant="outlined">
          {hostsError()}
        </Alert>
      ) : null}
      {snapshotError ? (
        <Alert severity="error" variant="outlined">
          {snapshotError()}
        </Alert>
      ) : null}
      {snapshot?.fromCache ? (
        <Alert severity="info" variant="outlined">
          {sharedResourcesCopy.cachedSnapshotNotice}
        </Alert>
      ) : null}
      {snapshot?.note ? (
        <Alert severity="info" variant="outlined">
          {snapshot.note}
        </Alert>
      ) : null}
    </>
  )
}

function resolveText(fn: LocalizedText | null): string | null {
  return fn ? fn() : null
}

async function runInspectHost(
  hostId: string,
  inspectSeqRef: MutableRefObject<number>,
  patch: PatchState,
  opts: { refresh?: boolean; syncDraft?: boolean } = {}
): Promise<void> {
  const seq = ++inspectSeqRef.current
  const isRefresh = Boolean(opts.refresh)
  patch({ snapshotLoading: !isRefresh, snapshotRefreshing: isRefresh, snapshotError: null })
  try {
    const res = await window.api.sharedResourcesInspectHost(
      hostId,
      isRefresh ? { refresh: true } : undefined
    )
    if (seq !== inspectSeqRef.current) return
    patch((prev) => ({
      ...prev,
      snapshot: res,
      snapshotLoading: false,
      snapshotRefreshing: false,
      draft: (opts.syncDraft ?? true) ? createHostStoreConfigDraft(res.config) : prev.draft
    }))
  } catch (cause) {
    if (seq !== inspectSeqRef.current) return
    const msg = formatUserFacingError(cause)
    patch({
      snapshotLoading: false,
      snapshotRefreshing: false,
      snapshotError: () => sharedResourcesCopy.inspectHostFailed(msg)
    })
  }
}

function createHostSwitchPatch(
  hostId: string,
  nextHost: ManagedResourceHostSummary | null
): Partial<PanelState> {
  return {
    selectedHostId: hostId,
    snapshot: null,
    snapshotError: null,
    probeResult: null,
    probing: false,
    probeError: null,
    saveError: null,
    saveNotice: null,
    deleteError: null,
    deleteNotice: null,
    draft: createHostStoreConfigDraft(nextHost?.config)
  }
}

const EMPTY_SHARED_ASSETS: SharedResourceAssetView[] = []

function useSharedResourcesController(
  fixedHostId?: string,
  hostLabel?: string
): {
  state: PanelState
  selectedHost: ManagedResourceHostSummary | null
  selectHost: (hostId: string) => void
  refreshHost: () => void
  updateDraft: (updater: (prev: HostStoreConfigDraft) => HostStoreConfigDraft) => void
  probeStorage: () => Promise<void>
  saveConfig: () => Promise<void>
  deleteAsset: (asset: SharedResourceAssetView) => Promise<void>
  clearSaveError: () => void
  clearSaveNotice: () => void
  clearDeleteError: () => void
  clearDeleteNotice: () => void
} {
  const [state, setState] = useState<PanelState>(() => createInitialPanelState(fixedHostId))
  const mountedRef = useRef(true)
  const inspectSeqRef = useRef(0)
  const probeSeqRef = useRef(0)

  const patch = useCallback<PatchState>((updater) => {
    if (!mountedRef.current) return
    setState((prev) => (typeof updater === 'function' ? updater(prev) : { ...prev, ...updater }))
  }, [])

  const inspectHost = useCallback<InspectHostFn>(
    (hostId, opts) => runInspectHost(hostId, inspectSeqRef, patch, opts),
    [patch]
  )

  useEffect(() => {
    let cancelled = false
    mountedRef.current = true
    if (!hasSharedResourcesApi()) return undefined
    patch({
      hostsLoading: true,
      hostsError: null,
      snapshot: null,
      probeResult: null,
      saveNotice: null
    })
    void window.api
      .sharedResourcesListHosts()
      .then(async (hosts) => {
        if (cancelled) return
        const matched = fixedHostId
          ? hosts.find((h) => h.hostProfileId === fixedHostId)
          : (hosts.find((h) => h.hostProfileId === LOCAL_RESOURCE_HOST_ID) ?? hosts[0])
        const initial: ManagedResourceHostSummary | undefined =
          matched ??
          (fixedHostId
            ? {
                hostProfileId: fixedHostId,
                label: hostLabel || fixedHostId,
                remote: fixedHostId !== LOCAL_RESOURCE_HOST_ID,
                configured: false
              }
            : undefined)
        const nextHosts = matched || !initial ? hosts : [...hosts, initial]
        patch({
          hosts: nextHosts,
          hostsLoading: false,
          selectedHostId: initial?.hostProfileId ?? fixedHostId ?? LOCAL_RESOURCE_HOST_ID,
          draft: createHostStoreConfigDraft(initial?.config)
        })
        if (initial) await inspectHost(initial.hostProfileId)
      })
      .catch((cause) => {
        if (cancelled) return
        patch({
          hostsLoading: false,
          hostsError: () => sharedResourcesCopy.loadHostsFailed(formatUserFacingError(cause))
        })
      })
    return (): void => {
      cancelled = true
      mountedRef.current = false
      inspectSeqRef.current += 1
      probeSeqRef.current += 1
    }
  }, [fixedHostId, hostLabel, inspectHost, patch])

  const selectedHost =
    state.hosts.find((h) => h.hostProfileId === state.selectedHostId) ?? state.hosts[0] ?? null
  const latestRef = useRef({ selectedHost, hosts: state.hosts, draft: state.draft })
  useLayoutEffect(() => {
    latestRef.current = { selectedHost, hosts: state.hosts, draft: state.draft }
  })

  const selectHost = useCallback(
    (hostId: string): void => {
      const { selectedHost: currentHost, hosts: currentHosts } = latestRef.current
      if (hostId === currentHost?.hostProfileId) return
      const next = currentHosts.find((h) => h.hostProfileId === hostId) ?? null
      probeSeqRef.current += 1
      patch(createHostSwitchPatch(hostId, next))
      void inspectHost(hostId)
    },
    [inspectHost, patch]
  )
  const refreshHost = useCallback((): void => {
    const currentHost = latestRef.current.selectedHost
    if (currentHost) void inspectHost(currentHost.hostProfileId, { refresh: true })
  }, [inspectHost])
  const updateDraft = useCallback(
    (updater: (prev: HostStoreConfigDraft) => HostStoreConfigDraft): void => {
      patch((prev) => ({ ...prev, saveError: null, saveNotice: null, draft: updater(prev.draft) }))
    },
    [patch]
  )
  const probeStorage = useCallback((): Promise<void> => {
    const currentHost = latestRef.current.selectedHost
    return currentHost
      ? runProbeHostStorage(currentHost.hostProfileId, probeSeqRef, patch)
      : Promise.resolve()
  }, [patch])
  const saveConfig = useCallback((): Promise<void> => {
    const { selectedHost: currentHost, draft: currentDraft } = latestRef.current
    return currentHost
      ? runSaveHostConfig(currentHost, currentDraft, patch, inspectHost)
      : Promise.resolve()
  }, [inspectHost, patch])
  const deleteAsset = useCallback(
    (asset: SharedResourceAssetView): Promise<void> => {
      const currentHost = latestRef.current.selectedHost
      return currentHost
        ? runDeleteSharedAsset(currentHost, asset, patch, inspectHost)
        : Promise.resolve()
    },
    [inspectHost, patch]
  )
  const clearSaveError = useCallback((): void => patch({ saveError: null }), [patch])
  const clearSaveNotice = useCallback((): void => patch({ saveNotice: null }), [patch])
  const clearDeleteError = useCallback((): void => patch({ deleteError: null }), [patch])
  const clearDeleteNotice = useCallback((): void => patch({ deleteNotice: null }), [patch])

  return {
    state,
    selectedHost,
    selectHost,
    refreshHost,
    updateDraft,
    probeStorage,
    saveConfig,
    deleteAsset,
    clearSaveError,
    clearSaveNotice,
    clearDeleteError,
    clearDeleteNotice
  }
}

function PanelHostBody({
  controller
}: {
  controller: ReturnType<typeof useSharedResourcesController>
}): React.JSX.Element {
  useUiLanguage()
  const { state, selectedHost } = controller
  if (state.hostsLoading) {
    return (
      <Stack direction="row" spacing={1.25} sx={{ py: 2, alignItems: 'center' }}>
        <CircularProgress size={16} />
        <Typography variant="body2" color="text.secondary">
          {sharedResourcesCopy.loadingHosts}
        </Typography>
      </Stack>
    )
  }
  if (!selectedHost) {
    return (
      <Typography variant="body2" color="text.secondary">
        {sharedResourcesCopy.noHostsAvailable}
      </Typography>
    )
  }
  const savedConfig = state.snapshot ? state.snapshot.config : selectedHost.config
  const assets = state.snapshot ? state.snapshot.assets : EMPTY_SHARED_ASSETS
  const totalSizeBytes = state.snapshot ? state.snapshot.totalSizeBytes : 0
  return (
    <Stack spacing={2.5}>
      <HostStoreConfigSection
        host={selectedHost}
        snapshot={state.snapshot}
        draft={state.draft}
        probeResult={state.probeResult}
        probing={state.probing}
        saving={state.saving}
        probeError={resolveText(state.probeError)}
        saveError={resolveText(state.saveError)}
        saveNotice={resolveText(state.saveNotice)}
        onClearSaveError={controller.clearSaveError}
        onClearSaveNotice={controller.clearSaveNotice}
        dirty={isHostStoreDraftDirty(state.draft, savedConfig)}
        onDraftChange={controller.updateDraft}
        onProbe={controller.probeStorage}
        onSave={controller.saveConfig}
      />
      <SharedAssetListSection
        key={selectedHost.hostProfileId}
        assets={assets}
        totalSizeBytes={totalSizeBytes}
        loading={state.snapshotLoading}
        deletingAssetId={state.deletingAssetId}
        deleteError={resolveText(state.deleteError)}
        deleteNotice={resolveText(state.deleteNotice)}
        onClearDeleteError={controller.clearDeleteError}
        onClearDeleteNotice={controller.clearDeleteNotice}
        onDeleteAsset={controller.deleteAsset}
      />
    </Stack>
  )
}

export interface SharedResourcesSettingsPanelProps {
  hostProfileId?: string
  hostLabel?: string
  embedded?: boolean
}

export function SharedResourcesSettingsPanel({
  hostProfileId,
  hostLabel,
  embedded = false
}: SharedResourcesSettingsPanelProps = {}): React.JSX.Element {
  useUiLanguage()
  const controller = useSharedResourcesController(hostProfileId, hostLabel)
  const { state, selectedHost } = controller
  const busy =
    state.hostsLoading ||
    state.snapshotLoading ||
    state.snapshotRefreshing ||
    state.saving ||
    state.deletingAssetId !== null
  const showHostSelector = !hostProfileId && !embedded
  const refreshIcon = state.snapshotRefreshing ? (
    <CircularProgress size={14} color="inherit" />
  ) : (
    <RefreshIcon fontSize="small" />
  )

  return (
    <Stack spacing={2.5}>
      {showHostSelector ? (
        <>
          <Box>
            <Typography variant="h5">{sharedResourcesCopy.title}</Typography>
            <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5, maxWidth: 760 }}>
              {sharedResourcesCopy.subtitle}
            </Typography>
          </Box>
          <HostSelectorBar
            hosts={state.hosts}
            selectedHost={selectedHost}
            loading={state.hostsLoading}
            refreshing={state.snapshotRefreshing}
            disabled={busy}
            onSelectHost={controller.selectHost}
            onRefresh={controller.refreshHost}
          />
        </>
      ) : (
        <Stack
          direction={{ xs: 'column', sm: 'row' }}
          spacing={1.5}
          sx={{ justifyContent: 'space-between', alignItems: { sm: 'center' } }}
        >
          <Box sx={{ minWidth: 0 }}>
            <Typography variant="h6" sx={{ fontWeight: 750 }}>
              {sharedResourcesCopy.title}
            </Typography>
            <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5, maxWidth: 760 }}>
              {sharedResourcesCopy.subtitle}
            </Typography>
          </Box>
          <Button
            size="small"
            variant="outlined"
            disabled={busy || !selectedHost}
            onClick={controller.refreshHost}
            startIcon={refreshIcon}
            sx={{ minHeight: 36, flexShrink: 0 }}
          >
            {state.snapshotRefreshing
              ? sharedResourcesCopy.refreshing
              : sharedResourcesCopy.refresh}
          </Button>
        </Stack>
      )}
      <PanelAlerts state={state} />
      <PanelHostBody controller={controller} />
    </Stack>
  )
}
