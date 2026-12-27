import { memo, useCallback, useMemo, useState } from 'react'
import { useAppSnackbarMessage } from '../../../lib/appSnackbar'
import {
  Alert,
  Box,
  Button,
  Chip,
  CircularProgress,
  Divider,
  MenuItem,
  Paper,
  Stack,
  TextField,
  Typography
} from '@mui/material'
import type { SharedResourceAssetView } from '../../../../../shared/sharedReferenceTypes'
import { PhiIcons } from '../../../icons'
import { getUiLocale, useUiLanguage } from '../../../lib/i18n'
import { sharedResourcesCopy } from '../lib/sharedResourcesCopy'
import {
  ALL_ASSET_KINDS_FILTER,
  collectAssetKinds,
  filterSharedAssets,
  formatAssetLabels,
  formatResourceBytes,
  summarizeAssetProvenance
} from '../lib/sharedResourcesFormat'

const DeleteIcon = PhiIcons.action.delete

export interface SharedAssetListSectionProps {
  assets: SharedResourceAssetView[]
  totalSizeBytes: number
  loading: boolean
  deletingAssetId: string | null
  deleteError: string | null
  deleteNotice: string | null
  onClearDeleteError?: () => void
  onClearDeleteNotice?: () => void
  onDeleteAsset: (asset: SharedResourceAssetView) => Promise<void>
}

function formatIsoTimestamp(iso: string | undefined, locale: 'en-US' | 'zh-CN'): string {
  if (!iso) return sharedResourcesCopy.neverUsed
  const parsed = new Date(iso)
  return Number.isNaN(parsed.getTime()) ? iso : parsed.toLocaleString(locale)
}

function AssetDeleteConfirmation({
  deleting,
  onCancel,
  onConfirm
}: {
  deleting: boolean
  onCancel: () => void
  onConfirm: () => void
}): React.JSX.Element {
  useUiLanguage()
  return (
    <Alert
      severity="warning"
      variant="outlined"
      action={
        <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
          <Button size="small" disabled={deleting} onClick={onCancel}>
            {sharedResourcesCopy.cancelDelete}
          </Button>
          <Button
            size="small"
            color="error"
            variant="contained"
            disabled={deleting}
            startIcon={deleting ? <CircularProgress size={14} color="inherit" /> : undefined}
            onClick={onConfirm}
          >
            {deleting ? sharedResourcesCopy.deletingAsset : sharedResourcesCopy.confirmDelete}
          </Button>
        </Stack>
      }
    >
      {sharedResourcesCopy.deleteConfirmHint}
    </Alert>
  )
}

const AssetMetadataBlock = memo(function AssetMetadataBlock({
  asset
}: {
  asset: SharedResourceAssetView
}): React.JSX.Element {
  useUiLanguage()
  const locale = getUiLocale()
  const labels = formatAssetLabels(asset.labels)
  const upstream = asset.upstreamAssetIds ?? []

  return (
    <Stack spacing={0.75}>
      {labels.length > 0 ? (
        <Stack direction="row" spacing={0.5} useFlexGap sx={{ flexWrap: 'wrap' }}>
          {labels.map((label) => (
            <Chip key={label.key} size="small" variant="outlined" label={label.text} />
          ))}
        </Stack>
      ) : null}

      <Stack spacing={0.25}>
        <Typography
          variant="caption"
          color="text.secondary"
          title={asset.payloadPath}
          sx={{ fontFamily: 'var(--font-mono)', wordBreak: 'break-all' }}
        >
          {sharedResourcesCopy.pathLabel}: {asset.payloadPath}
        </Typography>
        <Typography variant="caption" color="text.secondary">
          {sharedResourcesCopy.createdAtLabel}: {formatIsoTimestamp(asset.createdAt, locale)}
          {asset.lastUsedAt
            ? ` · ${sharedResourcesCopy.lastUsedAtLabel}: ${formatIsoTimestamp(asset.lastUsedAt, locale)}`
            : ''}
        </Typography>
        {upstream.length > 0 ? (
          <Typography
            variant="caption"
            color="text.secondary"
            sx={{ fontFamily: 'var(--font-mono)', wordBreak: 'break-all' }}
          >
            {sharedResourcesCopy.upstreamLabel}: {upstream.join(', ')}
          </Typography>
        ) : null}
      </Stack>
    </Stack>
  )
})

const SharedAssetRow = memo(function SharedAssetRow({
  asset,
  confirming,
  deleting,
  disabled,
  onRequestDelete,
  onCancelDelete,
  onConfirmDelete
}: {
  asset: SharedResourceAssetView
  confirming: boolean
  deleting: boolean
  disabled: boolean
  onRequestDelete: (assetId: string) => void
  onCancelDelete: () => void
  onConfirmDelete: (asset: SharedResourceAssetView) => void
}): React.JSX.Element {
  useUiLanguage()
  return (
    <Box sx={{ p: 2 }}>
      <Stack spacing={1}>
        <Stack
          direction={{ xs: 'column', sm: 'row' }}
          spacing={1}
          sx={{ alignItems: { sm: 'flex-start' }, justifyContent: 'space-between' }}
        >
          <Box sx={{ minWidth: 0 }}>
            <Stack
              direction="row"
              spacing={0.75}
              useFlexGap
              sx={{ alignItems: 'center', flexWrap: 'wrap' }}
            >
              <Typography
                variant="body2"
                sx={{ fontFamily: 'var(--font-mono)', fontWeight: 600, wordBreak: 'break-all' }}
              >
                {asset.assetId}
              </Typography>
              <Chip size="small" variant="outlined" label={asset.kind} />
              <Chip size="small" label={formatResourceBytes(asset.sizeBytes)} />
            </Stack>
            <Typography variant="caption" color="text.secondary" component="div" sx={{ mt: 0.5 }}>
              {sharedResourcesCopy.wrapperLabel}: {summarizeAssetProvenance(asset)}
            </Typography>
          </Box>
          {!confirming ? (
            <Button
              size="small"
              color="error"
              variant="outlined"
              disabled={disabled}
              startIcon={<DeleteIcon fontSize="small" />}
              onClick={() => onRequestDelete(asset.assetId)}
              sx={{ flexShrink: 0, alignSelf: { xs: 'flex-start', sm: 'center' } }}
            >
              {sharedResourcesCopy.deleteAsset}
            </Button>
          ) : null}
        </Stack>

        <AssetMetadataBlock asset={asset} />

        {confirming ? (
          <AssetDeleteConfirmation
            deleting={deleting}
            onCancel={onCancelDelete}
            onConfirm={() => onConfirmDelete(asset)}
          />
        ) : null}
      </Stack>
    </Box>
  )
})

function SharedAssetListBody({
  assets,
  filteredAssets,
  loading,
  confirmingAssetId,
  deletingAssetId,
  onRequestDelete,
  onCancelDelete,
  onConfirmDelete
}: {
  assets: SharedResourceAssetView[]
  filteredAssets: SharedResourceAssetView[]
  loading: boolean
  confirmingAssetId: string | null
  deletingAssetId: string | null
  onRequestDelete: (assetId: string) => void
  onCancelDelete: () => void
  onConfirmDelete: (asset: SharedResourceAssetView) => void
}): React.JSX.Element {
  useUiLanguage()
  if (loading && assets.length === 0) {
    return (
      <Stack direction="row" spacing={1.25} sx={{ p: 3, alignItems: 'center' }}>
        <CircularProgress size={16} />
        <Typography variant="body2" color="text.secondary">
          {sharedResourcesCopy.loadingSnapshot}
        </Typography>
      </Stack>
    )
  }
  if (assets.length === 0) {
    return (
      <Box sx={{ p: 3 }}>
        <Typography variant="body2" color="text.secondary">
          {sharedResourcesCopy.noAssetsYet}
        </Typography>
      </Box>
    )
  }
  if (filteredAssets.length === 0) {
    return (
      <Box sx={{ p: 3 }}>
        <Typography variant="body2" color="text.secondary">
          {sharedResourcesCopy.noMatchingAssets}
        </Typography>
      </Box>
    )
  }
  return (
    <Stack divider={<Divider flexItem />}>
      {filteredAssets.map((asset) => (
        <SharedAssetRow
          key={asset.assetId}
          asset={asset}
          confirming={confirmingAssetId === asset.assetId}
          deleting={deletingAssetId === asset.assetId}
          disabled={deletingAssetId !== null}
          onRequestDelete={onRequestDelete}
          onCancelDelete={onCancelDelete}
          onConfirmDelete={onConfirmDelete}
        />
      ))}
    </Stack>
  )
}

const AssetFilterToolbar = memo(function AssetFilterToolbar({
  kinds,
  selectedKind,
  query,
  onSelectKind,
  onQueryChange
}: {
  kinds: string[]
  selectedKind: string
  query: string
  onSelectKind: (kind: string) => void
  onQueryChange: (value: string) => void
}): React.JSX.Element {
  useUiLanguage()
  return (
    <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5}>
      <TextField
        select
        size="small"
        label={sharedResourcesCopy.kindFilterLabel}
        value={selectedKind}
        onChange={(event) => onSelectKind(event.target.value)}
        sx={{ minWidth: { sm: 200 } }}
      >
        <MenuItem value={ALL_ASSET_KINDS_FILTER}>{sharedResourcesCopy.allKinds}</MenuItem>
        {kinds.map((kind) => (
          <MenuItem key={kind} value={kind}>
            {kind}
          </MenuItem>
        ))}
      </TextField>
      <TextField
        size="small"
        fullWidth
        label={sharedResourcesCopy.searchLabel}
        placeholder={sharedResourcesCopy.searchPlaceholder}
        value={query}
        onChange={(event) => onQueryChange(event.target.value)}
      />
    </Stack>
  )
})

export const SharedAssetListSection = memo(function SharedAssetListSection({
  assets,
  totalSizeBytes,
  loading,
  deletingAssetId,
  deleteError,
  deleteNotice,
  onClearDeleteError,
  onClearDeleteNotice,
  onDeleteAsset
}: SharedAssetListSectionProps): React.JSX.Element {
  useUiLanguage()
  const [selectedKind, setSelectedKind] = useState<string>(ALL_ASSET_KINDS_FILTER)
  const [query, setQuery] = useState('')
  const [confirmingAssetId, setConfirmingAssetId] = useState<string | null>(null)

  const kinds = useMemo(() => collectAssetKinds(assets), [assets])
  const effectiveKind =
    selectedKind === ALL_ASSET_KINDS_FILTER || kinds.includes(selectedKind)
      ? selectedKind
      : ALL_ASSET_KINDS_FILTER
  const filteredAssets = useMemo(
    () => filterSharedAssets(assets, { kind: effectiveKind, query }),
    [assets, effectiveKind, query]
  )

  const handleCancelDelete = useCallback((): void => {
    setConfirmingAssetId(null)
  }, [])

  const handleConfirmDelete = useCallback(
    (asset: SharedResourceAssetView): void => {
      void (async () => {
        await onDeleteAsset(asset)
        setConfirmingAssetId((current) => (current === asset.assetId ? null : current))
      })()
    },
    [onDeleteAsset]
  )

  const summaryLine = `${sharedResourcesCopy.assetsSummary(assets.length, formatResourceBytes(totalSizeBytes))}${
    filteredAssets.length !== assets.length
      ? ` · ${sharedResourcesCopy.assetsFilteredSummary(filteredAssets.length, assets.length)}`
      : ''
  }`

  useAppSnackbarMessage(deleteError, 'error', onClearDeleteError)
  useAppSnackbarMessage(deleteNotice, 'success', onClearDeleteNotice)

  return (
    <Paper variant="outlined" sx={{ borderRadius: 1.5, overflow: 'hidden' }}>
      <Stack spacing={2} sx={{ p: 2.5 }}>
        <Box>
          <Typography variant="subtitle1" sx={{ fontWeight: 600 }}>
            {sharedResourcesCopy.assetsTitle}
          </Typography>
          <Typography variant="body2" color="text.secondary">
            {summaryLine}
          </Typography>
        </Box>
        <AssetFilterToolbar
          kinds={kinds}
          selectedKind={effectiveKind}
          query={query}
          onSelectKind={setSelectedKind}
          onQueryChange={setQuery}
        />
      </Stack>
      <Divider />
      <SharedAssetListBody
        assets={assets}
        filteredAssets={filteredAssets}
        loading={loading}
        confirmingAssetId={confirmingAssetId}
        deletingAssetId={deletingAssetId}
        onRequestDelete={setConfirmingAssetId}
        onCancelDelete={handleCancelDelete}
        onConfirmDelete={handleConfirmDelete}
      />
    </Paper>
  )
})
