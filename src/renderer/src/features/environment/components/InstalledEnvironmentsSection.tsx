import { memo, useMemo, useRef, useState } from 'react'
import Box from '@mui/material/Box'
import Button from '@mui/material/Button'
import Chip from '@mui/material/Chip'
import CircularProgress from '@mui/material/CircularProgress'
import IconButton from '@mui/material/IconButton'
import InputAdornment from '@mui/material/InputAdornment'
import Paper from '@mui/material/Paper'
import Stack from '@mui/material/Stack'
import TextField from '@mui/material/TextField'
import Tooltip from '@mui/material/Tooltip'
import Typography from '@mui/material/Typography'

import { PhiIcons } from '../../../icons'
import { computeAsciiSearchMask } from '../../../lib/fastSubstringFilter'
import { getUiLocale, useUiLanguage } from '../../../lib/i18n'
import {
  ANIMATED_LIST_VIEWPORT_STYLE,
  ANIMATED_LIST_VIEWPORT_SX,
  useAnimatedList
} from '../../../lib/useAnimatedList'
import type {
  ManagedEnvironmentCheckResult,
  ManagedEnvironmentEntry
} from '../../../../../shared/environmentTypes'
import {
  formatBuildEstimate,
  formatEnvironmentSize,
  installedManagedEnvironments,
  managedEnvironmentSourceLabel,
  managedEnvironmentStateLabel,
  unifiedManagedEnvironmentList
} from '../lib/environmentPanel'
import { environmentUi } from '../lib/environmentUi'
import { EnvironmentBrandIcon } from './EnvironmentBrandIcon'

type InstalledFilter = 'all' | 'builtin' | 'extensions' | 'issues'

type InstalledEnvironmentsSectionProps = {
  environments: readonly ManagedEnvironmentEntry[]
  loading: boolean
  busyEnvId: string | null
  checkingEnvId: string | null
  trimmingCache: boolean
  checkResults: Readonly<Record<string, ManagedEnvironmentCheckResult>>
  remoteReadyHostsByRef?: Readonly<Record<string, readonly string[]>>
  remoteHostCount?: number
  onOpenRemoteSettings?: () => void
  onBuild: (entry: ManagedEnvironmentEntry) => void
  onCheck?: (entry: ManagedEnvironmentEntry) => void
  onRebuild?: (entry: ManagedEnvironmentEntry) => void
  onRemove: (entry: ManagedEnvironmentEntry) => void
  onOpen: (entry: ManagedEnvironmentEntry) => void
  onClean: () => void
  onTrimCache: () => void
}

const EXTENSION_SOURCES = new Set<ManagedEnvironmentEntry['source']>([
  'plugin',
  'skill',
  'mcp',
  'project'
])

function stateChipColor(
  state: ManagedEnvironmentEntry['state']
): 'default' | 'primary' | 'success' | 'warning' | 'error' {
  if (state === 'building') return 'primary'
  if (state === 'ready') return 'success'
  if (state === 'failed') return 'error'
  if (state === 'drifted') return 'warning'
  return 'default'
}

function matchesFilter(entry: ManagedEnvironmentEntry, filter: InstalledFilter): boolean {
  if (filter === 'builtin') return entry.source === 'official'
  if (filter === 'extensions') return EXTENSION_SOURCES.has(entry.source)
  if (filter === 'issues') {
    return entry.source === 'orphaned' || entry.state === 'failed' || entry.state === 'drifted'
  }
  return true
}

interface PreparedManagedEnvironmentItem {
  entry: ManagedEnvironmentEntry
  haystack: string
  asciiMask: number
}

function prepareManagedEnvironmentItem(
  entry: ManagedEnvironmentEntry,
  remoteReadyHosts?: readonly string[]
): PreparedManagedEnvironmentItem {
  const parts: string[] = [entry.ref, entry.envId]
  if (entry.label) parts.push(entry.label)
  if (entry.ownerLabel) parts.push(entry.ownerLabel)
  if (entry.pluginId) parts.push(entry.pluginId)
  if (entry.skillId) parts.push(entry.skillId)
  if (entry.mcpId) parts.push(entry.mcpId)
  if (remoteReadyHosts) {
    for (let i = 0; i < remoteReadyHosts.length; i += 1) parts.push(remoteReadyHosts[i])
  }
  for (let i = 0; i < entry.consumers.length; i += 1) {
    parts.push(entry.consumers[i].label || entry.consumers[i].name)
  }
  const haystack = parts.join('\n').toLowerCase()
  return {
    entry,
    haystack,
    asciiMask: computeAsciiSearchMask(haystack)
  }
}

function sourceBadgeLabel(environment: ManagedEnvironmentEntry): string {
  const base = managedEnvironmentSourceLabel(environment.source)
  return environment.ownerLabel ? `${base} · ${environment.ownerLabel}` : base
}

function InstalledRowInfo({
  environment,
  checkResult,
  remoteReadyHosts,
  onOpenRemoteSettings
}: {
  environment: ManagedEnvironmentEntry
  checkResult: ManagedEnvironmentCheckResult | undefined
  remoteReadyHosts?: readonly string[]
  onOpenRemoteSettings?: () => void
}): React.JSX.Element {
  const title = environment.label?.trim() || environment.ref
  const consumerCount = environment.consumers.length || environment.referrers.length
  return (
    <Stack direction="row" spacing={1.25} sx={{ minWidth: 0, flex: 1, alignItems: 'center' }}>
      <EnvironmentBrandIcon environment={environment} size={36} />
      <Box sx={{ minWidth: 0, flex: 1 }}>
        <Stack
          direction="row"
          spacing={0.75}
          useFlexGap
          sx={{ alignItems: 'center', flexWrap: 'wrap' }}
        >
          <Typography variant="subtitle2" sx={{ fontWeight: 700 }}>
            {title}
          </Typography>
          <Chip
            size="small"
            color={stateChipColor(environment.state)}
            variant="outlined"
            label={managedEnvironmentStateLabel(environment.state)}
          />
          {remoteReadyHosts && remoteReadyHosts.length > 0 ? (
            <Chip
              size="small"
              color="info"
              variant="outlined"
              clickable={Boolean(onOpenRemoteSettings)}
              data-phi-remote-ready-badge={environment.ref}
              label={environmentUi.remoteReadyBadge(remoteReadyHosts.join(', '))}
              onClick={
                onOpenRemoteSettings
                  ? (event) => {
                      event.stopPropagation()
                      onOpenRemoteSettings()
                    }
                  : undefined
              }
              onKeyDown={
                onOpenRemoteSettings
                  ? (event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.stopPropagation()
                      }
                    }
                  : undefined
              }
            />
          ) : null}
          <Chip size="small" variant="outlined" label={sourceBadgeLabel(environment)} />
          {checkResult ? (
            <Chip
              size="small"
              color={checkResult.ok ? 'success' : 'warning'}
              variant="outlined"
              label={
                checkResult.ok ? environmentUi.checkPassedShort : environmentUi.checkIssuesShort
              }
            />
          ) : null}
        </Stack>
        <Typography
          variant="caption"
          color="text.secondary"
          noWrap
          title={`${environment.ref} · ${environment.envId}`}
          sx={{
            display: 'block',
            mt: 0.4,
            fontFamily: 'var(--font-mono)'
          }}
        >
          {environment.ref} · {environment.envId}
        </Typography>
        <Typography
          variant="caption"
          color="text.secondary"
          noWrap
          sx={{ display: 'block', mt: 0.4 }}
        >
          {[
            environment.state === 'absent' && environment.estimate
              ? formatBuildEstimate(environment.estimate)
              : `${environmentUi.diskUsage} ${formatEnvironmentSize(environment.sizeBytes)}`,
            consumerCount > 0
              ? environmentUi.valueConsumers(consumerCount)
              : environmentUi.noConsumers,
            environment.updatedAt
              ? `${environmentUi.updatedAtLabel} ${new Date(environment.updatedAt).toLocaleString(getUiLocale())}`
              : ''
          ]
            .filter(Boolean)
            .join(' · ')}
        </Typography>
      </Box>
    </Stack>
  )
}

function InstalledRowActions({
  environment,
  busy,
  checking,
  onBuild,
  onRemove
}: {
  environment: ManagedEnvironmentEntry
  busy: boolean
  checking: boolean
  onBuild: () => void
  onRemove: () => void
}): React.JSX.Element {
  const canBuild = environment.source !== 'orphaned' && environment.state === 'absent'
  const canRemoveOrphan = environment.source === 'orphaned' && environment.state !== 'building'
  const canOpenDetail = environment.source !== 'orphaned'
  return (
    <Stack
      direction="row"
      spacing={0.5}
      sx={{ alignItems: 'center', flexShrink: 0, justifyContent: 'flex-end' }}
    >
      {canBuild ? (
        <Tooltip title={environmentUi.reviewEstimateAndBuild}>
          <span style={{ display: 'inline-flex' }}>
            <IconButton
              size="small"
              color="primary"
              aria-label={environmentUi.build}
              disabled={busy}
              onClick={(event) => {
                event.stopPropagation()
                onBuild()
              }}
              sx={{ width: 34, height: 34 }}
            >
              <PhiIcons.action.download size={18} aria-hidden />
            </IconButton>
          </span>
        </Tooltip>
      ) : null}
      {canRemoveOrphan ? (
        <Tooltip title={environmentUi.deleteEnvironment}>
          <span style={{ display: 'inline-flex' }}>
            <IconButton
              size="small"
              color="error"
              aria-label={environmentUi.deleteEnvironment}
              disabled={busy || checking}
              onClick={(event) => {
                event.stopPropagation()
                onRemove()
              }}
              data-phi-installed-environment-delete={environment.envId}
              sx={{ width: 34, height: 34 }}
            >
              <PhiIcons.action.delete size={18} aria-hidden />
            </IconButton>
          </span>
        </Tooltip>
      ) : null}
      {canOpenDetail ? (
        <Box
          aria-hidden
          sx={{
            display: 'inline-flex',
            alignItems: 'center',
            color: 'text.secondary',
            pl: 0.25
          }}
        >
          <PhiIcons.action.back size={16} aria-hidden />
        </Box>
      ) : null}
    </Stack>
  )
}

const CLICKABLE_ENV_ROW_SX = {
  cursor: 'pointer',
  transition: (theme: {
    transitions: {
      create: (props: string[], opts: { duration: number }) => string
      duration: { shortest: number }
    }
  }) =>
    theme.transitions.create(['border-color', 'background-color'], {
      duration: theme.transitions.duration.shortest
    }),
  '&:hover': {
    borderColor: 'primary.main',
    bgcolor: (theme: { palette: { primary: { main: string } } }) =>
      `color-mix(in srgb, ${theme.palette.primary.main} 8%, transparent)`
  },
  '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: 2 }
} as const

const InstalledEnvironmentRow = memo(function InstalledEnvironmentRow({
  environment,
  busy,
  checking,
  checkResult,
  remoteReadyHosts,
  onOpenRemoteSettings,
  onBuild,
  onRemove,
  onOpen
}: {
  environment: ManagedEnvironmentEntry
  busy: boolean
  checking: boolean
  checkResult: ManagedEnvironmentCheckResult | undefined
  remoteReadyHosts?: readonly string[]
  onOpenRemoteSettings?: () => void
  onBuild: (entry: ManagedEnvironmentEntry) => void
  onRemove: (entry: ManagedEnvironmentEntry) => void
  onOpen: (entry: ManagedEnvironmentEntry) => void
}): React.JSX.Element {
  const clickable = environment.source !== 'orphaned' && !busy
  return (
    <Paper
      variant="outlined"
      role={clickable ? 'button' : undefined}
      tabIndex={clickable ? 0 : undefined}
      aria-label={
        clickable
          ? `${environment.label?.trim() || environment.ref} ${environmentUi.viewDetailsShort}`
          : undefined
      }
      data-phi-installed-environment-row={environment.envId}
      onClick={clickable ? () => onOpen(environment) : undefined}
      onKeyDown={
        clickable
          ? (event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                onOpen(environment)
              }
            }
          : undefined
      }
      sx={{ p: 1.5, borderRadius: 1.5, ...(clickable ? CLICKABLE_ENV_ROW_SX : {}) }}
    >
      <Stack
        direction="row"
        spacing={1.5}
        sx={{ alignItems: 'center', justifyContent: 'space-between', minWidth: 0 }}
      >
        <InstalledRowInfo
          environment={environment}
          checkResult={checkResult}
          remoteReadyHosts={remoteReadyHosts}
          onOpenRemoteSettings={onOpenRemoteSettings}
        />
        <InstalledRowActions
          environment={environment}
          busy={busy}
          checking={checking}
          onBuild={() => onBuild(environment)}
          onRemove={() => onRemove(environment)}
        />
      </Stack>
    </Paper>
  )
})

function InstalledSectionActions({
  loading,
  trimmingCache,
  onClean,
  onTrimCache
}: {
  loading: boolean
  trimmingCache: boolean
  onClean: () => void
  onTrimCache: () => void
}): React.JSX.Element {
  return (
    <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center', flexShrink: 0 }}>
      <Tooltip title={`${environmentUi.trimCache}：${environmentUi.trimCacheTooltip}`}>
        <span style={{ display: 'inline-flex' }}>
          <IconButton
            size="small"
            aria-label={environmentUi.trimCache}
            disabled={loading || trimmingCache}
            onClick={onTrimCache}
            sx={{ width: 36, height: 36, color: 'text.secondary' }}
          >
            {trimmingCache ? (
              <CircularProgress size={16} color="inherit" />
            ) : (
              <PhiIcons.action.compact size={18} aria-hidden />
            )}
          </IconButton>
        </span>
      </Tooltip>
      <Tooltip title={`${environmentUi.cleanUpUnused}：${environmentUi.cleanUpTooltip}`}>
        <span style={{ display: 'inline-flex' }}>
          <IconButton
            size="small"
            color="warning"
            aria-label={environmentUi.cleanUpUnused}
            disabled={loading}
            onClick={onClean}
            sx={{ width: 36, height: 36 }}
          >
            <PhiIcons.action.delete size={18} aria-hidden />
          </IconButton>
        </span>
      </Tooltip>
    </Stack>
  )
}

function InstalledSectionToolbar({
  installedCount,
  totalBytes,
  loading,
  trimmingCache,
  remoteHostCount = 0,
  onOpenRemoteSettings,
  onClean,
  onTrimCache
}: {
  installedCount: number
  totalBytes: number
  loading: boolean
  trimmingCache: boolean
  remoteHostCount?: number
  onOpenRemoteSettings?: () => void
  onClean: () => void
  onTrimCache: () => void
}): React.JSX.Element {
  return (
    <Stack
      direction={{ xs: 'column', sm: 'row' }}
      spacing={1.5}
      sx={{ alignItems: { xs: 'flex-start', sm: 'center' }, justifyContent: 'space-between' }}
    >
      <Box sx={{ minWidth: 0 }}>
        <Stack
          direction="row"
          spacing={1}
          useFlexGap
          sx={{ alignItems: 'center', flexWrap: 'wrap' }}
        >
          <Typography id="installed-environments-title" variant="h6">
            {environmentUi.installedEnvironments}
          </Typography>
          <Chip
            size="small"
            variant="outlined"
            label={environmentUi.installedCountSummary(
              installedCount,
              formatEnvironmentSize(totalBytes)
            )}
          />
          {remoteHostCount > 0 && onOpenRemoteSettings ? (
            <Button
              size="small"
              variant="text"
              onClick={onOpenRemoteSettings}
              data-phi-open-remote-environments="true"
              sx={{ minHeight: 24, px: 0.75, py: 0, fontSize: '0.75rem' }}
            >
              {environmentUi.manageRemoteEnvironments}
            </Button>
          ) : null}
        </Stack>
        <Typography variant="body2" color="text.secondary" sx={{ mt: 0.25 }}>
          {environmentUi.installedEnvironmentsDescription}
        </Typography>
      </Box>
      <InstalledSectionActions
        loading={loading}
        trimmingCache={trimmingCache}
        onClean={onClean}
        onTrimCache={onTrimCache}
      />
    </Stack>
  )
}

function InstalledFilterBar({
  query,
  filter,
  onQueryChange,
  onFilterChange
}: {
  query: string
  filter: InstalledFilter
  onQueryChange: (value: string) => void
  onFilterChange: (value: InstalledFilter) => void
}): React.JSX.Element {
  const filterChips: Array<{ id: InstalledFilter; label: string }> = [
    { id: 'all', label: environmentUi.filterAll },
    { id: 'builtin', label: environmentUi.filterBuiltin },
    { id: 'extensions', label: environmentUi.filterExtensions },
    { id: 'issues', label: environmentUi.filterIssues }
  ]
  return (
    <Stack
      direction={{ xs: 'column', sm: 'row' }}
      spacing={1}
      sx={{ alignItems: { xs: 'stretch', sm: 'center' }, justifyContent: 'space-between' }}
    >
      <TextField
        size="small"
        value={query}
        onChange={(event) => onQueryChange(event.target.value)}
        placeholder={environmentUi.searchInstalledEnvironments}
        slotProps={{
          input: {
            startAdornment: (
              <InputAdornment position="start">
                <PhiIcons.action.search size={15} aria-hidden />
              </InputAdornment>
            )
          }
        }}
        sx={{ minWidth: { xs: '100%', sm: 260 } }}
      />
      <Stack direction="row" spacing={0.75} useFlexGap sx={{ flexWrap: 'wrap' }}>
        {filterChips.map((item) => (
          <Chip
            key={item.id}
            size="small"
            clickable
            color={filter === item.id ? 'primary' : 'default'}
            variant={filter === item.id ? 'filled' : 'outlined'}
            label={item.label}
            onClick={() => onFilterChange(item.id)}
          />
        ))}
      </Stack>
    </Stack>
  )
}

export function InstalledEnvironmentsSection({
  environments,
  loading,
  busyEnvId,
  checkingEnvId,
  trimmingCache,
  checkResults,
  remoteReadyHostsByRef,
  remoteHostCount = 0,
  onOpenRemoteSettings,
  onBuild,
  onRemove,
  onOpen,
  onClean,
  onTrimCache
}: InstalledEnvironmentsSectionProps): React.JSX.Element {
  useUiLanguage()
  const [filter, setFilter] = useState<InstalledFilter>('all')
  const [query, setQuery] = useState('')
  const listRef = useRef<HTMLDivElement | null>(null)
  const listTrackRef = useRef<HTMLDivElement | null>(null)

  const installed = useMemo(() => installedManagedEnvironments(environments), [environments])
  const listItems = useMemo(() => unifiedManagedEnvironmentList(environments), [environments])
  const preparedItems = useMemo(
    () =>
      listItems.map((entry) =>
        prepareManagedEnvironmentItem(entry, remoteReadyHostsByRef?.[entry.ref])
      ),
    [listItems, remoteReadyHostsByRef]
  )
  const totalBytes = useMemo(
    () => installed.reduce((sum, item) => sum + (item.sizeBytes ?? 0), 0),
    [installed]
  )
  const normalizedQuery = query.trim().toLowerCase()
  const filtered = useMemo(() => {
    const needleMask = normalizedQuery ? computeAsciiSearchMask(normalizedQuery) : 0
    const result: ManagedEnvironmentEntry[] = []
    for (let i = 0; i < preparedItems.length; i += 1) {
      const item = preparedItems[i]
      if (!matchesFilter(item.entry, filter)) continue
      if (
        normalizedQuery &&
        ((item.asciiMask & needleMask) !== needleMask || !item.haystack.includes(normalizedQuery))
      ) {
        continue
      }
      result.push(item.entry)
    }
    return result
  }, [preparedItems, filter, normalizedQuery])

  useAnimatedList(listRef, {
    contentRef: listTrackRef,
    resetKey: `${filter}:${normalizedQuery}`
  })

  return (
    <Stack
      component="section"
      spacing={1.25}
      aria-labelledby="installed-environments-title"
      data-phi-installed-environments-section=""
    >
      <InstalledSectionToolbar
        installedCount={installed.length}
        totalBytes={totalBytes}
        loading={loading}
        trimmingCache={trimmingCache}
        remoteHostCount={remoteHostCount}
        onOpenRemoteSettings={onOpenRemoteSettings}
        onClean={onClean}
        onTrimCache={onTrimCache}
      />
      {listItems.length > 0 ? (
        <InstalledFilterBar
          query={query}
          filter={filter}
          onQueryChange={setQuery}
          onFilterChange={setFilter}
        />
      ) : null}
      <Box
        ref={listRef}
        data-phi-animated-list="true"
        data-phi-installed-environments-viewport="true"
        style={ANIMATED_LIST_VIEWPORT_STYLE}
        sx={{
          position: 'relative',
          maxHeight: 'min(420px, 54vh)',
          overflowX: 'hidden',
          overflowY: 'auto',
          py: 0.5,
          px: 0.5,
          mx: -0.5,
          ...ANIMATED_LIST_VIEWPORT_SX
        }}
      >
        <Box ref={listTrackRef}>
          {listItems.length === 0 ? (
            <Typography variant="body2" color="text.secondary" sx={{ py: 1.5 }}>
              {environmentUi.noInstalledEnvironments}
            </Typography>
          ) : filtered.length === 0 ? (
            <Typography variant="body2" color="text.secondary" sx={{ py: 1.5 }}>
              {environmentUi.noEnvironmentsToManage}
            </Typography>
          ) : (
            <Stack spacing={1}>
              {filtered.map((environment) => (
                <Box key={environment.envId} data-phi-animated-row="true">
                  <InstalledEnvironmentRow
                    environment={environment}
                    busy={busyEnvId === environment.envId}
                    checking={checkingEnvId === environment.envId}
                    checkResult={checkResults[environment.envId]}
                    remoteReadyHosts={remoteReadyHostsByRef?.[environment.ref]}
                    onOpenRemoteSettings={onOpenRemoteSettings}
                    onBuild={onBuild}
                    onRemove={onRemove}
                    onOpen={onOpen}
                  />
                </Box>
              ))}
            </Stack>
          )}
        </Box>
      </Box>
    </Stack>
  )
}
